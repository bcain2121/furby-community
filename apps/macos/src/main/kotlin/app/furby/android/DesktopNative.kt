package app.furby.android

import androidx.compose.runtime.*
import com.sun.jna.*
import java.io.File
import org.json.JSONObject

internal interface FurbyNativeLibrary : Library {
    interface NoticeCallback : Callback {
        fun invoke(route: Pointer?)
    }

    interface MotionCallback : Callback {
        fun invoke(reduced: Int)
    }

    fun furby_motion_observe(callback: MotionCallback)

    fun furby_native_free(value: Pointer?)

    fun furby_keychain_save(namespace: String, value: String): Int

    fun furby_keychain_load(namespace: String): Pointer?

    fun furby_keychain_clear(namespace: String): Int

    fun furby_notification_initialize(callback: NoticeCallback)

    fun furby_notification_status(): Int

    fun furby_notification_refresh(): Long

    fun furby_notification_status_for_refresh(generation: Long): Int

    fun furby_notification_authorize()

    fun furby_notification_enqueue(id: String, title: String, body: String, route: String): Long

    fun furby_notification_delivery_status(token: Long): Int

    fun furby_notification_post(id: String, title: String, body: String, route: String): Int

    fun furby_private_window(enabled: Int)

    fun furby_microphone_status(): Int

    fun furby_microphone_authorize()

    fun furby_theme_observe(callback: MotionCallback)

    fun furby_theme_apply(followSystem: Int)

    fun furby_application_icon(path: String)

    fun furby_activate()

    fun furby_share_file(path: String)

    fun furby_image_thumbnail(path: String, output: String, maximum: Int): Int

    fun furby_pdf_render(path: String, page: Int, output: String): Int

    fun furby_pdf_create_blank(output: String, pages: Int): Int

    fun furby_media_open(path: String): Long

    fun furby_media_duration_ms(handle: Long): Long

    fun furby_media_position_ms(handle: Long): Long

    fun furby_media_video_width(handle: Long): Int

    fun furby_media_ended(handle: Long): Int

    fun furby_media_play(handle: Long): Int

    fun furby_media_pause(handle: Long): Int

    fun furby_media_seek_ms(handle: Long, ms: Long): Int

    fun furby_media_frame_png(handle: Long, output: String): Int

    fun furby_media_close(handle: Long)

    fun furby_desk_open(
        handle: Long,
        origin: String,
        host: String,
        port: Int,
        cookie: String,
        closed: DeskClosedCallback,
        done: DeskDoneCallback?,
    ): Int

    fun furby_desk_close(handle: Long): Int
}

internal object DesktopNative {
    fun libraryPath(): String {
        val supplied = System.getProperty("furby.native.library")
        val resources = System.getProperty("compose.application.resources.dir")
        val path =
            if (supplied != null) File(supplied)
            else
                File(resources ?: error("Native app resources are missing"), "libFurbyNative.dylib")
        check(path.isFile) { "The Mac platform library is missing. Reinstall Furby." }
        return path.absolutePath
    }

    val library: FurbyNativeLibrary by lazy {
        Native.load(libraryPath(), FurbyNativeLibrary::class.java)
    }
    var noticeAction: (String) -> Unit = {}
    private val callback =
        object : FurbyNativeLibrary.NoticeCallback {
            override fun invoke(route: Pointer?) {
                val value = route?.getString(0) ?: return
                javax.swing.SwingUtilities.invokeLater { noticeAction(value) }
            }
        }

    fun initialize() {
        library.furby_notification_initialize(callback)
    }

    fun readCredential(namespace: String): String? {
        val pointer = library.furby_keychain_load(namespace) ?: return null
        return try {
            val value = pointer.getString(0, "UTF-8")
            check(!JSONObject(value).has("keychainError")) {
                "Mac Keychain is locked or access was denied. Unlock the login keychain and reopen Furby."
            }
            value
        } finally {
            library.furby_native_free(pointer)
        }
    }
}

class Credentials(context: PlatformContext, namespace: String? = null) {
    private val name =
        (namespace ?: context.credentialNamespace).also {
            require(it.matches(Regex("[a-z0-9-]{1,80}")))
        }

    fun save(value: JSONObject) {
        check(DesktopNative.library.furby_keychain_save(name, value.toString()) == 0) {
            "Mac Keychain could not save this device’s access"
        }
    }

    fun load(): JSONObject? = DesktopNative.readCredential(name)?.let { JSONObject(it) }

    fun clear() = DesktopNative.library.furby_keychain_clear(name) == 0
}

/**
 * macOS keeps no app-switcher snapshot of window contents: Command-Tab shows icons, and Mission
 * Control shows windows live. A screen that must not linger blanks itself when the window loses
 * focus or is minimised (Compose desktop drops the lifecycle below RESUMED then), so nothing is
 * needed here, and screenshots stay allowed.
 */
@Composable internal fun SuppressRecentsSnapshot() {}

private var privateWindowUsers = 0

@Composable
internal fun ProtectPrivateSettings() {
    DisposableEffect(Unit) {
        privateWindowUsers++
        DesktopNative.library.furby_private_window(1)
        onDispose {
            privateWindowUsers--
            if (privateWindowUsers == 0) DesktopNative.library.furby_private_window(0)
        }
    }
}
