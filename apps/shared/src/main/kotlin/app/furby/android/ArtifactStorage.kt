package app.furby.android

import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/** Selected bytes only, scoped to one installation. Saved public exports are owned by the user. */
class ArtifactStorage(
    private val context: PlatformContext,
    uploadNamespace: String = "artifact-uploads",
) {
    init {
        require(uploadNamespace in setOf("artifact-uploads", "composer-uploads"))
    }

    private val cacheRoot = File(context.filesDir, "artifact-cache")
    private val uploadsRoot = File(context.filesDir, uploadNamespace)
    @Volatile private var installation: String? = null
    @Volatile private var epoch = 0

    private fun validId(id: String) = id.matches(Regex("[a-f0-9-]{36}"))

    fun bind(id: String?) {
        if (id != installation || id == null) {
            epoch++
            cacheRoot.deleteRecursively()
            uploadsRoot.listFiles()?.filter { it.name != id }?.forEach { it.deleteRecursively() }
            installation = id
        }
        if (id != null) {
            val draft = pending()
            val keep =
                if (draft == null) emptySet() else setOf("pending.json", draft.key + ".upload")
            File(uploadsRoot, id).listFiles()?.filter { it.name !in keep }?.forEach { it.delete() }
        }
    }

    private fun folder(root: File, id: String): File {
        require(validId(id))
        return File(root, id).apply { mkdirs() }
    }

    fun clear() {
        epoch++
        cacheRoot.deleteRecursively()
        uploadsRoot.deleteRecursively()
        installation = null
    }

    fun pending(): UploadDraft? {
        val id = installation ?: return null
        return try {
            val draft =
                UploadDraft.from(
                    JSONObject(File(folder(uploadsRoot, id), "pending.json").readText())
                )
            val blob = File(folder(uploadsRoot, id), draft.key + ".upload")
            if (
                validId(draft.key) &&
                    validId(draft.agentId) &&
                    validId(draft.threadId) &&
                    draft.bytes in 0..16L * 1024 * 1024 &&
                    draft.sha256.matches(Regex("[a-f0-9]{64}")) &&
                    blob.isFile &&
                    blob.length() == draft.bytes
            )
                draft
            else null
        } catch (_: Exception) {
            null
        }
    }

    fun discard() {
        val id = installation ?: return
        File(uploadsRoot, id).deleteRecursively()
    }

    suspend fun stage(
        uri: PlatformUri,
        agent: Agent,
        threadId: String = agent.mainThreadId,
    ): UploadDraft =
        withContext(Dispatchers.IO) {
            val id = installation ?: throw IllegalStateException("Connect before choosing a file")
            val generation = epoch
            require(validId(threadId))
            require(pending() == null) { "Resolve the prepared upload first" }
            val selection = selectedFile(context, uri)
            var name = selection.name
            name =
                name
                    .replace(Regex("[\\p{Cc}/\\\\\\u202a-\\u202e\\u2066-\\u2069]"), "_")
                    .trim()
                    .take(128)
                    .ifBlank { "upload.bin" }
            if (name.lastOrNull()?.isHighSurrogate() == true) name = name.dropLast(1)
            if (name.isBlank() || name == "." || name == "..") name = "upload.bin"
            val mime =
                selection.mime.substringBefore(';').lowercase().take(100).takeIf {
                    it.matches(Regex("[-\\w.+]+/[-\\w.+]+"))
                } ?: "application/octet-stream"
            val key = UUID.randomUUID().toString()
            val directory = folder(uploadsRoot, id)
            val file = File(directory, key + ".upload")
            try {
                var size = 0L
                val digest = MessageDigest.getInstance("SHA-256")
                selection.open()?.use { input ->
                    FileOutputStream(file).use { output ->
                        val block = ByteArray(8192)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val count = input.read(block)
                            if (count < 0) break
                            size += count
                            require(size <= 16L * 1024 * 1024) { "Choose a file up to 16 MiB" }
                            check(epoch == generation) {
                                "Connection changed while choosing this file"
                            }
                            output.write(block, 0, count)
                            digest.update(block, 0, count)
                        }
                        output.fd.sync()
                    }
                } ?: throw IllegalArgumentException("This selected file could not be opened")
                currentCoroutineContext().ensureActive()
                check(epoch == generation) { "Connection changed while choosing this file" }
                val draft =
                    UploadDraft(
                        key,
                        agent.id,
                        threadId,
                        name,
                        mime,
                        size,
                        digest.digest().joinToString("") { "%02x".format(it) },
                    )
                val pending = File(directory, "pending.json")
                val temporary = File(directory, "pending.tmp")
                FileOutputStream(temporary).use {
                    it.write(draft.json().toString().toByteArray(Charsets.UTF_8))
                    it.fd.sync()
                }
                check(temporary.renameTo(pending)) { "Could not save the upload for retry" }
                if (epoch != generation) {
                    directory.deleteRecursively()
                    throw IllegalStateException("Connection changed while preparing upload")
                }
                draft
            } catch (error: Exception) {
                file.delete()
                File(directory, "pending.tmp").delete()
                if (pending()?.key == key) File(directory, "pending.json").delete()
                throw error
            }
        }

    suspend fun uploadBytes(draft: UploadDraft): ByteArray =
        withContext(Dispatchers.IO) {
            require(pending() == draft) { "Prepared upload changed" }
            val id = installation ?: throw IllegalStateException("Connect first")
            File(folder(uploadsRoot, id), draft.key + ".upload").readBytes().also {
                require(
                    it.size.toLong() == draft.bytes &&
                        it.size <= 16 * 1024 * 1024 &&
                        MessageDigest.getInstance("SHA-256").digest(it).joinToString("") { byte ->
                            "%02x".format(byte)
                        } == draft.sha256
                ) {
                    "Prepared bytes changed; choose the file again"
                }
            }
        }

    suspend fun original(client: FurbyApi, record: ArtifactRecord): File =
        withContext(Dispatchers.IO) {
            val id = installation ?: throw IllegalStateException("Connect first")
            val generation = epoch
            require(validId(record.id))
            val fresh = ArtifactRecord.from(client.request("/v1/artifact-versions/" + record.id))
            require(
                fresh.available && fresh.sha256 == record.sha256 && fresh.bytes <= 16L * 1024 * 1024
            ) {
                "This version is unavailable or changed"
            }
            check(generation == epoch) { "Connection changed" }
            val directory = folder(cacheRoot, id)
            val target = File(directory, artifactCacheFileName(record))
            fun digest(data: ByteArray) =
                MessageDigest.getInstance("SHA-256").digest(data).joinToString("") {
                    "%02x".format(it)
                }
            fun matches(file: File) =
                file.isFile &&
                    file.length() == record.bytes &&
                    digest(file.readBytes()) == record.sha256
            if (matches(target)) {
                check(generation == epoch) { "Connection changed" }
                target.setLastModified(System.currentTimeMillis())
                return@withContext target
            }
            check(generation == epoch) { "Connection changed" }
            target.delete()
            val legacy = File(directory, record.id + ".content")
            if (legacy != target && matches(legacy)) {
                check(generation == epoch) { "Connection changed" }
                check(legacy.renameTo(target)) { "Could not prepare this media preview" }
                if (generation != epoch) {
                    target.delete()
                    throw IllegalStateException("Connection changed")
                }
                target.setLastModified(System.currentTimeMillis())
                return@withContext target
            }
            val bytes = client.artifactBytes(record.id)
            check(generation == epoch) { "Connection changed" }
            require(bytes.size.toLong() == record.bytes && digest(bytes) == record.sha256) {
                "Downloaded file did not match this version"
            }
            val temporary = File(directory, record.id + ".part")
            FileOutputStream(temporary).use {
                it.write(bytes)
                it.fd.sync()
            }
            check(temporary.renameTo(target)) { "Could not cache this file" }
            if (generation != epoch) {
                target.delete()
                throw IllegalStateException("Connection changed")
            }
            val files =
                directory
                    .listFiles()
                    ?.filter { it.isFile && it != target }
                    ?.sortedByDescending { it.lastModified() }
                    .orEmpty()
            var total = target.length()
            var count = 1
            for (file in files) {
                if (count < 8 && total + file.length() <= 32L * 1024 * 1024) {
                    count++
                    total += file.length()
                } else file.delete()
            }
            target
        }

    fun shareUri(file: File, name: String): PlatformUri = artifactShareUri(context, file, name)
}
