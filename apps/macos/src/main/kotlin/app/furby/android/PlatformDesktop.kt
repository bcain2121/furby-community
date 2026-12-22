package app.furby.android

import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import java.awt.Desktop
import java.io.File
import java.io.InputStream
import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import kotlinx.coroutines.cancel
import org.json.JSONObject

/** Desktop client storage is independent of the server's database and Android's device token. */
open class PlatformContext(
    val dataRoot: File = File(System.getProperty("user.home"), "Library/Application Support/Furby"),
    val credentialNamespace: String = "default",
    cacheRoot: File? = null,
) {
    companion object {
        const val MODE_PRIVATE = 0
    }

    init {
        privateDirectory(dataRoot)
    }

    val applicationContext: PlatformContext
        get() = this

    val filesDir = privateDirectory(File(dataRoot, "files"))
    val noBackupFilesDir = privateDirectory(File(dataRoot, "private"))
    val cacheDir =
        privateDirectory(
            cacheRoot ?: File(System.getProperty("user.home"), "Library/Caches/app.furby.desktop")
        )
    val packageName = "app.furby.desktop"
    val assets = DesktopAssets()
    val contentResolver = DesktopFileResolver()
    private val preferences = mutableMapOf<String, PlatformPreferences>()

    @Synchronized
    fun getSharedPreferences(name: String, mode: Int = 0): PlatformPreferences {
        require(name.matches(Regex("[A-Za-z0-9_.-]{1,120}")))
        return preferences.getOrPut(name) {
            PlatformPreferences(File(privateDirectory(File(dataRoot, "preferences")), "$name.json"))
        }
    }

    fun openUrl(value: String) {
        val uri = URI(value)
        require(
            uri.scheme in setOf("https", "http", "mailto", "x-apple.systempreferences") &&
                uri.userInfo == null
        )
        Desktop.getDesktop().browse(uri)
    }

    fun openExternalLink(value: String) {
        openUrl(value.trim())
    }
}

typealias PlatformApplication = PlatformContext

typealias PlatformBitmap = ImageBitmap

open class PlatformViewModel(private val application: PlatformApplication) : ViewModel() {
    @Suppress("UNCHECKED_CAST") fun <T : PlatformApplication> getApplication(): T = application as T

    fun releaseDesktop() {
        onCleared()
        viewModelScope.cancel()
    }
}

class PlatformSavedState(private val preferences: PlatformPreferences? = null) {
    private val values = mutableMapOf<String, Any?>()

    init {
        preferences?.all?.forEach { (key, value) ->
            values[key] =
                when {
                    value is org.json.JSONArray ->
                        ArrayList((0 until value.length()).map { value.getString(it) })
                    key == "notificationSequence" && value is Number -> value.toLong()
                    else -> value
                }
        }
    }

    private fun persist() {
        preferences
            ?.edit()
            ?.apply {
                clear()
                values.forEach { (key, value) ->
                    when (value) {
                        null -> {}
                        is String -> putString(key, value)
                        is Boolean -> putBoolean(key, value)
                        is Long -> putLong(key, value)
                        is Int -> putInt(key, value)
                        is List<*> -> putString(key, org.json.JSONArray(value).toString())
                    }
                }
            }
            ?.apply()
    }

    @Suppress("UNCHECKED_CAST")
    operator fun <T> get(key: String): T? {
        val value = values[key]
        return (if (key == "routes" && value is String)
            ArrayList(
                org.json.JSONArray(value).let { array ->
                    (0 until array.length()).map { array.getString(it) }
                }
            )
        else value)
            as? T
    }

    operator fun <T> set(key: String, value: T?) {
        values[key] = value
        persist()
    }

    @Suppress("UNCHECKED_CAST")
    fun <T> remove(key: String): T? {
        val result = values.remove(key) as? T
        persist()
        return result
    }

    fun keys(): Set<String> = values.keys.toSet()
}

internal fun privateDirectory(file: File): File = file.apply {
    mkdirs()
    Files.setPosixFilePermissions(toPath(), PosixFilePermissions.fromString("rwx------"))
}

internal fun privateWrite(file: File, bytes: ByteArray) {
    privateDirectory(file.parentFile)
    val temporary = Files.createTempFile(file.parentFile.toPath(), ".furby-", ".tmp")
    try {
        Files.setPosixFilePermissions(temporary, PosixFilePermissions.fromString("rw-------"))
        java.io.FileOutputStream(temporary.toFile()).use {
            it.write(bytes)
            it.fd.sync()
        }
        Files.move(
            temporary,
            file.toPath(),
            StandardCopyOption.ATOMIC_MOVE,
            StandardCopyOption.REPLACE_EXISTING,
        )
    } finally {
        Files.deleteIfExists(temporary)
    }
}

class PlatformPreferences(private val file: File) {
    private var data = if (file.isFile) JSONObject(file.readText()) else JSONObject()
    val all: Map<String, Any>
        @Synchronized get() = data.keys().asSequence().associateWith { data.get(it) }

    @Synchronized fun contains(key: String) = data.has(key)

    @Synchronized
    fun getString(key: String, fallback: String?): String? =
        if (data.has(key)) data.optString(key) else fallback

    @Synchronized fun getBoolean(key: String, fallback: Boolean) = data.optBoolean(key, fallback)

    @Synchronized fun getLong(key: String, fallback: Long) = data.optLong(key, fallback)

    @Synchronized fun getInt(key: String, fallback: Int) = data.optInt(key, fallback)

    fun edit() = Editor()

    inner class Editor {
        private val changes = linkedMapOf<String, Any?>()
        private var clear = false

        fun putString(key: String, value: String?) = apply { changes[key] = value }

        fun putBoolean(key: String, value: Boolean) = apply { changes[key] = value }

        fun putLong(key: String, value: Long) = apply { changes[key] = value }

        fun putInt(key: String, value: Int) = apply { changes[key] = value }

        fun remove(key: String) = apply { changes[key] = null }

        fun clear() = apply { clear = true }

        fun commit(): Boolean =
            synchronized(this@PlatformPreferences) {
                try {
                    // Editor operations replace top-level values, never mutate them. Copy
                    // entries without re-encoding and parsing every other retained draft.
                    // Publish the new view only after the same atomic, synced write succeeds.
                    val next = JSONObject()
                    if (!clear) data.keys().forEach { key -> next.put(key, data.get(key)) }
                    changes.forEach { (key, value) ->
                        if (value == null) next.remove(key) else next.put(key, value)
                    }
                    privateWrite(file, next.toString().toByteArray())
                    data = next
                    true
                } catch (_: Exception) {
                    false
                }
            }

        fun apply() {
            check(commit()) { "Could not save local client settings" }
        }
    }
}

class DesktopAssets {
    fun open(path: String): InputStream {
        require(!path.startsWith('/') && !path.split('/').contains(".."))
        return javaClass.classLoader.getResourceAsStream(path)
            ?: throw java.io.FileNotFoundException(path)
    }
}

data class PlatformUri(private val uri: URI) {
    val scheme
        get() = uri.scheme

    val host
        get() = uri.host

    val userInfo
        get() = uri.userInfo

    val path
        get() = uri.path

    val lastPathSegment
        get() = uri.path?.substringAfterLast('/')

    val port
        get() = uri.port

    override fun toString() = uri.toString()

    fun file(): File {
        require(uri.scheme == "file") { "Choose a local file" }
        return File(uri)
    }

    companion object {
        fun parse(value: String) = PlatformUri(URI(value))

        fun fromFile(file: File) = PlatformUri(file.toURI())
    }
}

class DesktopFileResolver {
    fun openInputStream(uri: PlatformUri) = uri.file().inputStream()

    fun openOutputStream(uri: PlatformUri, mode: String = "wt") = uri.file().outputStream()
}

object BuildConfig {
    val DEBUG = System.getProperty("furby.dev.fixture") == "true"
}

object PlatformInfo {
    val defaultDeviceName = "Mac"
    val defaultServer = "http://127.0.0.1:3210"
    const val localHttpAllowed = true
    const val buildLabel = "Furby for Mac"
    const val deviceLabel = "Mac"
    const val enterSendsMessage = true
}

val LocalPlatformContext =
    staticCompositionLocalOf<PlatformContext> { error("Desktop platform context was not provided") }

internal class DesktopBackHandlers {
    val handlers = mutableListOf<() -> Unit>()

    fun back(): Boolean =
        handlers.lastOrNull()?.let {
            it()
            true
        } ?: false
}

internal val LocalDesktopBackHandlers =
    staticCompositionLocalOf<DesktopBackHandlers> { error("Desktop navigation was not provided") }

@Composable
internal fun PlatformBackHandler(enabled: Boolean = true, owner: Any? = null, onBack: () -> Unit) {
    val host = LocalDesktopBackHandlers.current
    val current by rememberUpdatedState(onBack)
    DisposableEffect(enabled, host) {
        val handler: () -> Unit = { current() }
        if (enabled) host.handlers.add(handler)
        onDispose { host.handlers.remove(handler) }
    }
}

@Composable
internal fun platformBackAction(fallback: () -> Unit): () -> Unit {
    val host = LocalDesktopBackHandlers.current
    val current by rememberUpdatedState(fallback)
    return remember(host) { { if (!host.back()) current() } }
}

@Composable internal fun rememberPlatformHaptics(): AppHaptics = NoOpAppHaptics
