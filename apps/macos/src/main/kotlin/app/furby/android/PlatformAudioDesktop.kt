package app.furby.android

import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class NativeMediaPlayer private constructor(private var handle: Long) : AutoCloseable {
    companion object {
        @JvmStatic
        fun open(file: File): NativeMediaPlayer {
            val id = DesktopNative.library.furby_media_open(file.absolutePath)
            check(id > 0) { "This media file could not be opened." }
            return NativeMediaPlayer(id)
        }
    }

    val durationMs: Long
        @Synchronized get() = if (handle > 0) DesktopNative.library.furby_media_duration_ms(handle).coerceAtLeast(0L) else 0L

    val positionMs: Long
        @Synchronized get() = if (handle > 0) DesktopNative.library.furby_media_position_ms(handle).coerceAtLeast(0L) else 0L

    val videoWidth: Int
        @Synchronized get() = if (handle > 0) DesktopNative.library.furby_media_video_width(handle).coerceAtLeast(0) else 0

    val ended: Boolean
        @Synchronized get() = handle > 0 && DesktopNative.library.furby_media_ended(handle) == 1

    @Synchronized
    fun play() {
        if (handle > 0) DesktopNative.library.furby_media_play(handle)
    }

    @Synchronized
    fun pause() {
        if (handle > 0) DesktopNative.library.furby_media_pause(handle)
    }

    @Synchronized
    fun seekMs(ms: Long) {
        if (handle > 0) DesktopNative.library.furby_media_seek_ms(handle, ms.coerceAtLeast(0L))
    }

    @Synchronized
    fun renderFramePng(output: File): Boolean =
        handle > 0 && DesktopNative.library.furby_media_frame_png(handle, output.absolutePath) == 0

    @Synchronized
    override fun close() {
        val current = handle
        if (current > 0) {
            handle = 0
            DesktopNative.library.furby_media_close(current)
        }
    }
}

private val audioCompletionPoller =
    Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "furby-audio-completion").apply { isDaemon = true }
    }

class PlatformAudioPlayer {
    private var source: File? = null
    private var player: NativeMediaPlayer? = null
    private var watch: ScheduledFuture<*>? = null
    private var completed: (PlatformAudioPlayer) -> Unit = {}

    fun setDataSource(path: String) {
        source = File(path)
    }

    fun setOnCompletionListener(callback: (PlatformAudioPlayer) -> Unit) {
        completed = callback
    }

    fun prepare() {
        release()
        player = NativeMediaPlayer.open(requireNotNull(source))
    }

    fun start() {
        val active = player ?: return
        active.play()
        watch?.cancel(false)
        watch =
            audioCompletionPoller.scheduleAtFixedRate(
                {
                    if (active.ended) {
                        watch?.cancel(false)
                        javax.swing.SwingUtilities.invokeLater { completed(this) }
                    }
                },
                150,
                150,
                TimeUnit.MILLISECONDS,
            )
    }

    fun release() {
        watch?.cancel(false)
        watch = null
        player?.close()
        player = null
    }
}
