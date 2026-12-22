package app.furby.android

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asComposeCanvas
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import java.awt.Taskbar
import java.io.File
import javax.imageio.ImageIO
import org.jetbrains.skia.EncodedImageFormat
import org.jetbrains.skia.Surface

internal fun renderCharacterIcon(
    context: PlatformContext,
    look: Look,
    dimension: Int = 512,
): ByteArray {
    val catalog = CharacterCatalog.load(context)
    val shape = catalog.shape(look.shape) ?: catalog.shapes.first()
    val color = runCatching { Color(parseArgb(look.color)) }.getOrDefault(BaseApricot)
    Surface.makeRasterN32Premul(dimension, dimension).use { surface ->
        CanvasDrawScope().draw(
            Density(1f),
            LayoutDirection.Ltr,
            surface.canvas.asComposeCanvas(),
            Size(dimension.toFloat(), dimension.toFloat()),
        ) {
            scale(dimension / 100f, dimension / 100f, pivot = Offset.Zero) {
                drawProduceBody(shape, color)
                drawCharacterFace(
                    look.copy(face = "quiet"),
                    shape.faceX,
                    shape.faceY,
                    shape.faceScale,
                    0f,
                    false,
                )
            }
        }
        surface.makeImageSnapshot().use { image ->
            return requireNotNull(image.encodeToData(EncodedImageFormat.PNG)).bytes
        }
    }
}

class LauncherAppearance(private val context: PlatformContext) {
    private var applied: String? = null

    fun apply(agent: Agent?) {
        val look = agent?.takeIf { it.role == "companion" }?.look ?: return
        if (look.mode != "character") return
        val key = "${look.shape}:${look.color}:${look.glasses}"
        if (applied == key) return
        val bytes = renderCharacterIcon(context, look)
        val file = File(context.cacheDir, "companion-icon.png")
        privateWrite(file, bytes)
        if (Taskbar.isTaskbarSupported())
            runCatching { Taskbar.getTaskbar().iconImage = ImageIO.read(bytes.inputStream()) }
        DesktopNative.library.furby_application_icon(file.absolutePath)
        applied = key
    }
}

object DesktopIconTool {
    @JvmStatic
    fun main(args: Array<String>) {
        require(args.size == 1)
        val folder = File(args[0]).apply { mkdirs() }
        val context =
            PlatformContext(File(System.getProperty("java.io.tmpdir"), "furby-icon-build"))
        for (size in listOf(16, 32, 128, 256, 512)) {
            File(folder, "icon_${size}x$size.png")
                .writeBytes(renderCharacterIcon(context, Look("apple", "#F4A66A"), size))
            File(folder, "icon_${size}x$size@2x.png")
                .writeBytes(renderCharacterIcon(context, Look("apple", "#F4A66A"), size * 2))
        }
    }
}
