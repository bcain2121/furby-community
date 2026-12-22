package app.furby.android

import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** A bounded disposable worker receives only this selected cached PDF and output directory. */
suspend fun renderPdfPreview(context: PlatformContext, file: File, page: Int): PdfPreview =
    withContext(Dispatchers.IO) {
        val directory =
            java.nio.file.Files.createTempDirectory(context.cacheDir.toPath(), "pdf-preview-")
                .toFile()
        privateDirectory(directory)
        val nativeLibrary = DesktopNative.libraryPath()
        val process =
            ProcessBuilder(
                    File(System.getProperty("java.home"), "bin/java").absolutePath,
                    "-Xmx192m",
                    "-Djava.awt.headless=true",
                    "--enable-native-access=ALL-UNNAMED",
                    "-Dfurby.native.library=$nativeLibrary",
                    "-cp",
                    System.getProperty("java.class.path"),
                    "app.furby.android.DesktopPdfWorker",
                    file.absolutePath,
                    page.toString(),
                    directory.absolutePath,
                )
                .apply {
                    environment().clear()
                    redirectOutput(ProcessBuilder.Redirect.DISCARD)
                    redirectError(ProcessBuilder.Redirect.DISCARD)
                }
                .start()
        try {
            if (!process.waitFor(15, TimeUnit.SECONDS)) {
                process.destroyForcibly()
                error("This PDF took too long to preview")
            }
            check(process.exitValue() == 0) {
                "This PDF cannot be previewed. Password-protected or unsupported files can still be saved."
            }
            val info = JSONObject(File(directory, "page.json").readText())
            val bitmap = decodeImage(File(directory, "page.png").readBytes(), 1024)
            PdfPreview(bitmap, info.getInt("page"), info.getInt("pages"), -1)
        } finally {
            if (process.isAlive) process.destroyForcibly()
            directory.deleteRecursively()
        }
    }

object DesktopPdfWorker {
    @JvmStatic
    fun main(args: Array<String>) {
        try {
            require(args.size == 3)
            val page = args[1].toInt()
            val output = File(args[2])
            val png = File(output, "page.png")
            val pages = DesktopNative.library.furby_pdf_render(args[0], page, png.absolutePath)
            require(pages in 1..500 && png.isFile && png.length() > 0)
            File(output, "page.json")
                .writeText(JSONObject().put("page", page).put("pages", pages).toString())
        } catch (_: Throwable) {
            kotlin.system.exitProcess(1)
        }
    }
}
