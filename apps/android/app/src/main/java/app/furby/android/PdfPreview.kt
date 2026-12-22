package app.furby.android

import android.app.Service
import android.content.*
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.*
import android.os.Message as ParcelMessage
import android.os.Process
import androidx.core.os.BundleCompat
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.*

private data class PdfFrameInfo(
    val page: Int,
    val pages: Int,
    val width: Int,
    val height: Int,
    val workerUid: Int,
)

/** Bound-only isolated UID: receives one selected descriptor, not paths, tokens or app storage. */
class PdfPreviewService : Service() {
    private val worker = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private var accepted = false
    private val messenger =
        Messenger(
            Handler(Looper.getMainLooper()) { request ->
                if (accepted) {
                    runCatching {
                        BundleCompat.getParcelable(
                                request.data,
                                "pdf",
                                ParcelFileDescriptor::class.java,
                            )
                            ?.close()
                    }
                    runCatching {
                        BundleCompat.getParcelable(
                                request.data,
                                "output",
                                ParcelFileDescriptor::class.java,
                            )
                            ?.close()
                    }
                    runCatching {
                        request.replyTo?.send(
                            ParcelMessage.obtain(null, 2).apply {
                                data = Bundle().apply { putString("error", "PDF preview is busy") }
                            }
                        )
                    }
                    true
                } else {
                    accepted = true
                    val pdf =
                        BundleCompat.getParcelable(
                            request.data,
                            "pdf",
                            ParcelFileDescriptor::class.java,
                        )
                    val output =
                        BundleCompat.getParcelable(
                            request.data,
                            "output",
                            ParcelFileDescriptor::class.java,
                        )
                    val pageIndex = request.data.getInt("page", 0)
                    val reply = request.replyTo
                    val watchdog = Runnable {
                        if (applicationInfo.uid != Process.myUid())
                            Process.killProcess(Process.myPid())
                    }
                    handler.postDelayed(watchdog, 12_000)
                    worker.execute {
                        var response: ParcelMessage? = null
                        try {
                            require(pdf != null && output != null) {
                                "PDF descriptor is unavailable"
                            }
                            PdfRenderer(pdf).use { renderer ->
                                require(renderer.pageCount in 1..500) {
                                    "PDF preview supports up to 500 pages"
                                }
                                require(pageIndex in 0 until renderer.pageCount) {
                                    "Page is outside this PDF"
                                }
                                renderer.openPage(pageIndex).use { page ->
                                    require(page.width > 0 && page.height > 0) {
                                        "PDF page has no dimensions"
                                    }
                                    val scale = minOf(1024.0 / page.width, 1024.0 / page.height)
                                    val bitmap =
                                        Bitmap.createBitmap(
                                            (page.width * scale).toInt().coerceAtLeast(1),
                                            (page.height * scale).toInt().coerceAtLeast(1),
                                            Bitmap.Config.ARGB_8888,
                                        )
                                    try {
                                        bitmap.eraseColor(Color.WHITE)
                                        page.render(
                                            bitmap,
                                            null,
                                            null,
                                            PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY,
                                        )
                                        val pixels = ByteBuffer.allocate(bitmap.byteCount)
                                        bitmap.copyPixelsToBuffer(pixels)
                                        ParcelFileDescriptor.AutoCloseOutputStream(output).use {
                                            it.write(pixels.array())
                                        }
                                        response =
                                            ParcelMessage.obtain(null, 1).apply {
                                                data =
                                                    Bundle().apply {
                                                        putInt("page", pageIndex)
                                                        putInt("pages", renderer.pageCount)
                                                        putInt("width", bitmap.width)
                                                        putInt("height", bitmap.height)
                                                        putInt("workerUid", Process.myUid())
                                                    }
                                            }
                                    } finally {
                                        bitmap.recycle()
                                    }
                                }
                            }
                        } catch (_: Throwable) {
                            response =
                                ParcelMessage.obtain(null, 2).apply {
                                    data =
                                        Bundle().apply {
                                            putString(
                                                "error",
                                                "This PDF cannot be previewed. Previews support up to 500 pages; password-protected or unsupported files can still be saved.",
                                            )
                                        }
                                }
                        } finally {
                            runCatching { output?.close() }
                            runCatching { pdf?.close() }
                            handler.removeCallbacks(watchdog)
                            // Release the worker before acknowledging completion. A client may
                            // request
                            // the next page immediately after this reply on another Binder thread.
                            handler.post {
                                accepted = false
                                try {
                                    response?.let { reply?.send(it) }
                                } catch (_: Exception) {}
                            }
                        }
                    }
                    true
                }
            }
        )

    override fun onBind(intent: Intent) = messenger.binder

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
        if (applicationInfo.uid != Process.myUid()) Process.killProcess(Process.myPid())
    }
}

suspend fun renderPdfPreview(context: Context, file: File, page: Int): PdfPreview =
    withTimeout(15_000) {
        val pipe = ParcelFileDescriptor.createPipe()
        val input = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        try {
            coroutineScope {
                val bytes =
                    async(Dispatchers.IO) {
                        ParcelFileDescriptor.AutoCloseInputStream(pipe[0]).use { stream ->
                            val output = ByteArrayOutputStream()
                            val block = ByteArray(8192)
                            var total = 0
                            while (true) {
                                val count = stream.read(block)
                                if (count < 0) break
                                total += count
                                require(total <= 4 * 1024 * 1024) {
                                    "PDF preview exceeds its limit"
                                }
                                output.write(block, 0, count)
                            }
                            output.toByteArray()
                        }
                    }
                val metadata =
                    try {
                        suspendCancellableCoroutine<PdfFrameInfo> { continuation ->
                            var bound = false
                            lateinit var connection: ServiceConnection
                            fun unbind() {
                                if (bound) {
                                    bound = false
                                    try {
                                        context.unbindService(connection)
                                    } catch (_: Exception) {}
                                }
                            }
                            val reply =
                                Messenger(
                                    Handler(Looper.getMainLooper()) { message ->
                                        if (continuation.isActive) {
                                            if (message.what == 1)
                                                continuation.resume(
                                                    PdfFrameInfo(
                                                        message.data.getInt("page"),
                                                        message.data.getInt("pages"),
                                                        message.data.getInt("width"),
                                                        message.data.getInt("height"),
                                                        message.data.getInt("workerUid"),
                                                    )
                                                )
                                            else
                                                continuation.resumeWithException(
                                                    IllegalArgumentException(
                                                        message.data.getString("error")
                                                            ?: "PDF preview unavailable"
                                                    )
                                                )
                                        }
                                        unbind()
                                        true
                                    }
                                )
                            connection =
                                object : ServiceConnection {
                                    override fun onServiceConnected(
                                        name: ComponentName,
                                        binder: IBinder,
                                    ) {
                                        if (!continuation.isActive) {
                                            unbind()
                                            return
                                        }
                                        try {
                                            Messenger(binder)
                                                .send(
                                                    ParcelMessage.obtain(null, 1).apply {
                                                        replyTo = reply
                                                        data =
                                                            Bundle().apply {
                                                                putParcelable("pdf", input)
                                                                putParcelable("output", pipe[1])
                                                                putInt("page", page)
                                                            }
                                                    }
                                                )
                                            pipe[1].close()
                                            input.close()
                                        } catch (e: Exception) {
                                            if (continuation.isActive)
                                                continuation.resumeWithException(e)
                                            unbind()
                                        }
                                    }

                                    override fun onServiceDisconnected(name: ComponentName) {
                                        if (continuation.isActive)
                                            continuation.resumeWithException(
                                                IllegalArgumentException("PDF preview stopped")
                                            )
                                        unbind()
                                    }

                                    override fun onNullBinding(name: ComponentName) {
                                        onServiceDisconnected(name)
                                    }
                                }
                            continuation.invokeOnCancellation {
                                try {
                                    pipe[0].close()
                                    pipe[1].close()
                                    input.close()
                                } catch (_: Exception) {}
                                unbind()
                            }
                            bound =
                                context.bindService(
                                    Intent(context, PdfPreviewService::class.java),
                                    connection,
                                    Context.BIND_AUTO_CREATE,
                                )
                            if (!bound && continuation.isActive)
                                continuation.resumeWithException(
                                    IllegalArgumentException("PDF preview could not start")
                                )
                        }
                    } catch (e: Exception) {
                        bytes.cancel()
                        try {
                            pipe[0].close()
                        } catch (_: Exception) {}
                        throw e
                    }
                val data = bytes.await()
                require(
                    metadata.width in 1..1024 &&
                        metadata.height in 1..1024 &&
                        data.size == metadata.width * metadata.height * 4
                ) {
                    "PDF preview dimensions exceed the app limit"
                }
                require(
                    metadata.page >= 0 &&
                        metadata.pages in 1..500 &&
                        metadata.page < metadata.pages &&
                        metadata.workerUid != Process.myUid()
                ) {
                    "PDF preview worker returned invalid metadata"
                }
                val bitmap =
                    Bitmap.createBitmap(metadata.width, metadata.height, Bitmap.Config.ARGB_8888)
                bitmap.copyPixelsFromBuffer(ByteBuffer.wrap(data))
                PdfPreview(bitmap, metadata.page, metadata.pages, metadata.workerUid)
            }
        } finally {
            try {
                input.close()
                pipe[0].close()
                pipe[1].close()
            } catch (_: Exception) {}
        }
    }
