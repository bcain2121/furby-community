package app.furby.android

import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.UUID
import org.json.JSONObject

data class VoiceJob(
    val id: String,
    val agentId: String,
    val threadId: String,
    val revision: Int,
    val status: String,
    val transcript: String?,
    val provider: String?,
    val model: String?,
    val error: String?,
    val appliedRunId: String?,
    val sha256: String,
    val mode: String = "review",
    val durationMs: Int = 0,
    val bytes: Int = 0,
    val audioAvailable: Boolean = false,
    val stopCommandId: String? = null,
    val createdAt: String = "",
) {
    fun json() =
        JSONObject()
            .put("id", id)
            .put("agentId", agentId)
            .put("threadId", threadId)
            .put("revision", revision)
            .put("status", status)
            .put("transcript", transcript)
            .put("provider", provider)
            .put("model", model)
            .put("error", error)
            .put("appliedRunId", appliedRunId)
            .put("sha256", sha256)
            .put("mode", mode)
            .put("durationMs", durationMs)
            .put("bytes", bytes)
            .put("audioAvailable", audioAvailable)
            .put("stopCommandId", stopCommandId)
            .put("createdAt", createdAt)

    companion object {
        fun from(j: JSONObject) =
            VoiceJob(
                j.getString("id"),
                j.getString("agentId"),
                j.getString("threadId"),
                j.getInt("revision"),
                j.getString("status"),
                j.optionalText("transcript"),
                j.optionalText("provider"),
                j.optionalText("model"),
                j.optionalText("error"),
                j.optionalText("appliedRunId"),
                j.getString("sha256"),
                j.optString("mode", "review"),
                j.optInt("durationMs"),
                j.optInt("bytes"),
                j.optBoolean("audioAvailable"),
                j.optionalText("stopCommandId"),
                j.optString("createdAt"),
            )
    }
}

data class VoiceDraft(
    val id: String,
    val key: String,
    val agentId: String,
    val threadId: String,
    val taskId: String?,
    val name: String,
    val phase: String = "recording",
    val durationMs: Int = 0,
    val sha256: String = "",
    val uploaded: Boolean = false,
    val interrupted: Boolean = false,
    val review: String = "",
    val job: VoiceJob? = null,
    val mode: String = "review",
    val replyToMessageId: String? = null,
) {
    fun json() =
        JSONObject()
            .put("id", id)
            .put("key", key)
            .put("agentId", agentId)
            .put("threadId", threadId)
            .put("taskId", taskId)
            .put("name", name)
            .put("phase", phase)
            .put("durationMs", durationMs)
            .put("sha256", sha256)
            .put("uploaded", uploaded)
            .put("interrupted", interrupted)
            .put("review", review)
            .put("job", job?.json())
            .put("mode", mode)
            .apply { if (replyToMessageId != null) put("replyToMessageId", replyToMessageId) }

    companion object {
        fun from(j: JSONObject) =
            VoiceDraft(
                j.getString("id"),
                j.getString("key"),
                j.getString("agentId"),
                j.getString("threadId"),
                j.optionalText("taskId"),
                j.getString("name"),
                j.getString("phase"),
                j.optInt("durationMs"),
                j.optString("sha256"),
                j.optBoolean("uploaded"),
                j.optBoolean("interrupted"),
                j.optString("review"),
                j.optJSONObject("job")?.let(VoiceJob::from),
                j.optString("mode", "review"),
                j.optionalText("replyToMessageId"),
            )
    }
}

object VoicePcm {
    const val maxSeconds = 600
    const val maxBytes = maxSeconds * 32000 + 44

    fun header(dataBytes: Int): ByteArray =
        ByteBuffer.allocate(44)
            .order(ByteOrder.LITTLE_ENDIAN)
            .apply {
                put("RIFF".toByteArray())
                putInt(dataBytes + 36)
                put("WAVEfmt ".toByteArray())
                putInt(16)
                putShort(1)
                putShort(1)
                putInt(16000)
                putInt(32000)
                putShort(2)
                putShort(16)
                put("data".toByteArray())
                putInt(dataBytes)
            }
            .array()

    fun repair(file: File): Int {
        require(file.isFile && file.length() in 44..maxBytes.toLong()) {
            "The private recording is unavailable"
        }
        val bytes = ((file.length() - 44) / 2 * 2).toInt()
        RandomAccessFile(file, "rw").use {
            it.setLength(bytes + 44L)
            it.seek(0)
            it.write(header(bytes))
            it.fd.sync()
        }
        return bytes / 32
    }

    fun hash(file: File) =
        file.inputStream().use { input ->
            val hash = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(8192)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                hash.update(buffer, 0, n)
            }
            hash.digest().joinToString("") { "%02x".format(it) }
        }
}

class VoiceStorage(context: PlatformContext) {
    private val root = File(context.filesDir, "voice-drafts")
    private var installation: String? = null

    private fun valid(id: String) = runCatching {
        UUID.fromString(id).toString() == id
    }
        .getOrDefault(false)

    fun bind(id: String?) {
        require(id == null || valid(id))
        if (id != installation || id == null) {
            root.listFiles()?.filter { it.name != id }?.forEach { it.deleteRecursively() }
            installation = id
        }
    }

    private fun directory(): File {
        val id = installation ?: throw IllegalStateException("Connect before recording")
        return File(root, id).apply { mkdirs() }
    }

    fun file(draft: VoiceDraft): File {
        require(valid(draft.id))
        return File(directory(), draft.id + ".wav")
    }

    fun save(draft: VoiceDraft) {
        require(listOf(draft.id, draft.key, draft.agentId, draft.threadId).all(::valid))
        require(draft.review.length <= 32000)
        val directory = directory()
        val target = File(directory, "recording.json")
        val temporary = File(directory, "recording.tmp")
        FileOutputStream(temporary).use {
            it.write(draft.json().toString().toByteArray(Charsets.UTF_8))
            it.fd.sync()
        }
        check(temporary.renameTo(target)) { "Could not save the recording draft" }
    }

    fun load(): VoiceDraft? {
        return try {
            val manifest = File(directory(), "recording.json")
            require(manifest.length() <= 256 * 1024)
            var draft = VoiceDraft.from(JSONObject(manifest.readText()))
            require(listOf(draft.id, draft.key, draft.agentId, draft.threadId).all(::valid))
            if (draft.phase == "recording") {
                draft =
                    try {
                        val duration = VoicePcm.repair(file(draft))
                        draft.copy(
                            phase = "recorded",
                            durationMs = duration,
                            sha256 = VoicePcm.hash(file(draft)),
                            interrupted = true,
                        )
                    } catch (_: Exception) {
                        draft.copy(phase = "error", interrupted = true)
                    }
                save(draft)
            }
            if (draft.phase == "uploading") {
                draft =
                    draft.copy(
                        phase = if (draft.job == null) "recorded" else "transcribing",
                        interrupted = true,
                    )
                save(draft)
            }
            draft
        } catch (_: Exception) {
            null
        }
    }

    fun complete(draft: VoiceDraft, interrupted: Boolean): VoiceDraft {
        val duration = VoicePcm.repair(file(draft))
        return draft
            .copy(
                phase = "recorded",
                durationMs = duration,
                sha256 = VoicePcm.hash(file(draft)),
                interrupted = interrupted,
            )
            .also(::save)
    }

    fun bytes(draft: VoiceDraft): ByteArray {
        val file = file(draft)
        require(
            file.length() in 44..VoicePcm.maxBytes.toLong() && VoicePcm.hash(file) == draft.sha256
        ) {
            "The saved recording changed. Record again"
        }
        return file.readBytes()
    }

    fun clear() {
        installation?.let { File(root, it).deleteRecursively() }
    }
}

interface VoiceCapture {
    fun start()

    fun stop(interrupted: Boolean = false)
}
