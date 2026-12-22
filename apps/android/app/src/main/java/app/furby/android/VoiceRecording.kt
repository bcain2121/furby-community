package app.furby.android

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt
import org.json.JSONObject

/**
 * Foreground-only PCM capture; the WAV body can be recovered even if the process dies
 * mid-recording.
 */
class PcmCapture(
    private val file: File,
    private val level: (Int, Float) -> Unit,
    private val finished: (Boolean, String?) -> Unit,
) : VoiceCapture {
    private val stopping = AtomicBoolean(false)
    @Volatile private var interrupted = false
    @Volatile private var recorder: AudioRecord? = null

    @SuppressLint("MissingPermission")
    override fun start() {
        val minimum =
            AudioRecord.getMinBufferSize(
                16000,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
        require(minimum > 0) { "This microphone cannot record at 16 kHz" }
        val audio =
            AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(16000)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .build()
                )
                .setBufferSizeInBytes(maxOf(minimum, 6400))
                .build()
        check(audio.state == AudioRecord.STATE_INITIALIZED) {
            audio.release()
            "Microphone initialization failed"
        }
        val out =
            try {
                RandomAccessFile(file, "rw").apply {
                    setLength(0)
                    write(VoicePcm.header(0))
                    fd.sync()
                }
            } catch (e: Exception) {
                audio.release()
                throw e
            }
        try {
            audio.startRecording()
            check(audio.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                "Microphone did not start"
            }
        } catch (e: Exception) {
            out.close()
            audio.release()
            throw e
        }
        recorder = audio
        val worker =
            Thread(
                {
                    var bytes = 0
                    var error: String? = null
                    var synced = 0
                    try {
                        val samples = ShortArray(1600)
                        while (!stopping.get() && bytes < VoicePcm.maxBytes - 44) {
                            val count =
                                audio.read(samples, 0, samples.size, AudioRecord.READ_BLOCKING)
                            if (count < 0) {
                                if (!stopping.get()) error = "The microphone was interrupted"
                                break
                            }
                            if (count == 0) continue
                            val kept = minOf(count, (VoicePcm.maxBytes - 44 - bytes) / 2)
                            val buffer =
                                ByteBuffer.allocate(kept * 2).order(ByteOrder.LITTLE_ENDIAN)
                            var energy = 0.0
                            for (index in 0 until kept) {
                                buffer.putShort(samples[index])
                                energy += samples[index].toDouble() * samples[index]
                            }
                            out.write(buffer.array())
                            bytes += kept * 2
                            if (bytes - synced >= 32000) {
                                out.fd.sync()
                                synced = bytes
                            }
                            level(
                                bytes / 32,
                                (sqrt(energy / kept) / 32768.0).toFloat().coerceIn(0f, 1f),
                            )
                        }
                    } catch (_: Exception) {
                        error = "Recording stopped unexpectedly"
                    } finally {
                        try {
                            audio.stop()
                        } catch (_: Exception) {}
                        audio.release()
                        recorder = null
                        try {
                            out.seek(0)
                            out.write(VoicePcm.header(bytes))
                            out.fd.sync()
                        } catch (_: Exception) {
                            error = "The recording could not be finalized"
                        }
                        try {
                            out.close()
                        } catch (_: Exception) {}
                        finished(interrupted, error)
                    }
                },
                "FurbyVoicePCM",
            )
        try {
            worker.start()
        } catch (t: Throwable) {
            try {
                audio.stop()
            } catch (_: Exception) {}
            audio.release()
            recorder = null
            out.close()
            throw t
        }
    }

    override fun stop(interrupted: Boolean) {
        this.interrupted = this.interrupted || interrupted
        stopping.set(true)
        try {
            recorder?.stop()
        } catch (_: Exception) {}
    }
}
