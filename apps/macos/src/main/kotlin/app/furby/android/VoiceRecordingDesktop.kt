package app.furby.android

import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import javax.sound.sampled.*
import kotlin.math.sqrt

/** Same recoverable 16 kHz PCM/WAV format and hold/release semantics as Android. */
class PcmCapture(
    private val file: File,
    private val level: (Int, Float) -> Unit,
    private val finished: (Boolean, String?) -> Unit,
) : VoiceCapture {
    private val stopping = AtomicBoolean(false)
    @Volatile private var interrupted = false
    @Volatile private var audio: TargetDataLine? = null

    override fun start() {
        check(DesktopNative.library.furby_microphone_status() == 1) {
            "Allow Furby microphone access in Mac settings before recording"
        }
        val format = AudioFormat(16000f, 16, 1, true, false)
        val line = AudioSystem.getTargetDataLine(format)
        line.open(format, 6400)
        val out =
            try {
                RandomAccessFile(file, "rw").apply {
                    setLength(0)
                    write(VoicePcm.header(0))
                    fd.sync()
                }
            } catch (e: Exception) {
                line.close()
                throw e
            }
        audio = line
        line.start()
        Thread(
                {
                    var bytes = 0
                    var error: String? = null
                    var synced = 0
                    try {
                        val block = ByteArray(3200)
                        while (!stopping.get() && bytes < VoicePcm.maxBytes - 44) {
                            val n =
                                line.read(
                                    block,
                                    0,
                                    minOf(block.size, VoicePcm.maxBytes - 44 - bytes),
                                )
                            if (n <= 0) continue
                            val kept = n / 2 * 2
                            out.write(block, 0, kept)
                            bytes += kept
                            var energy = 0.0
                            val samples =
                                ByteBuffer.wrap(block, 0, kept).order(ByteOrder.LITTLE_ENDIAN)
                            while (samples.remaining() >= 2) {
                                val value = samples.short.toDouble()
                                energy += value * value
                            }
                            if (bytes - synced >= 32000) {
                                out.fd.sync()
                                synced = bytes
                            }
                            level(
                                bytes / 32,
                                (sqrt(energy / (kept / 2)) / 32768).toFloat().coerceIn(0f, 1f),
                            )
                        }
                    } catch (_: Exception) {
                        if (!stopping.get()) error = "The microphone was interrupted"
                    } finally {
                        runCatching { line.stop() }
                        line.close()
                        audio = null
                        try {
                            out.seek(0)
                            out.write(VoicePcm.header(bytes))
                            out.fd.sync()
                        } catch (_: Exception) {
                            error = "The recording could not be finalized"
                        }
                        out.close()
                        finished(interrupted, error)
                    }
                },
                "FurbyVoicePCM",
            )
            .apply {
                isDaemon = true
                start()
            }
    }

    override fun stop(interrupted: Boolean) {
        this.interrupted = this.interrupted || interrupted
        stopping.set(true)
        audio?.let {
            runCatching {
                it.stop()
                it.close()
            }
        }
    }
}
