package app.furby.android

import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asComposeImageBitmap
import androidx.compose.ui.graphics.toAwtImage
import androidx.compose.ui.graphics.toComposeImageBitmap
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.platform.Font
import java.awt.RenderingHints
import java.awt.image.BufferedImage
import java.awt.image.ComponentColorModel
import java.awt.image.DataBufferByte
import java.awt.image.DataBufferInt
import java.awt.image.DataBufferShort
import java.awt.image.DataBufferUShort
import java.awt.image.PixelInterleavedSampleModel
import java.io.ByteArrayOutputStream
import javax.imageio.ImageIO
import javax.imageio.stream.MemoryCacheImageInputStream
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.ColorAlphaType
import org.jetbrains.skia.ImageInfo

internal fun PlatformBitmap.asImageBitmap() = this

internal fun platformNunito(): FontFamily {
    val bytes = DesktopAssets().open("nunito.ttf").use { it.readBytes() }
    return FontFamily(
        Font("Nunito", bytes, FontWeight.Normal),
        Font("Nunito-bold", bytes, FontWeight.Bold),
    )
}

internal fun decodeLiveBitmap(bytes: ByteArray): ImageBitmap = readLiveStrict(bytes, 1200, ::liveBitmap)

internal const val ImageLimitMessage = "Image dimensions exceed the app limit"
internal const val ImageWarningMessage = "ImageIO reported a warning"

/**
 * Strict live reader, shared by the viewer and its test benchmark: in memory only (never ImageIO
 * disk caching), dimensions bounded before decoding, any ImageIO warning rejects (a warned picture
 * can be partially filled), and the decoded raster is cleared whatever [convert] does. [convert]
 * must return a copy that does not alias the raster.
 */
internal fun <T> readLiveStrict(bytes: ByteArray, maximum: Int, convert: (BufferedImage) -> T): T {
    MemoryCacheImageInputStream(bytes.inputStream()).use { input ->
        val reader =
            ImageIO.getImageReaders(input).asSequence().firstOrNull()
                ?: error("Image could not be decoded")
        try {
            var warned = false
            reader.addIIOReadWarningListener { _, _ -> warned = true }
            reader.input = input
            require(reader.getWidth(0) in 1..maximum && reader.getHeight(0) in 1..maximum) {
                ImageLimitMessage
            }
            val decoded = reader.read(0)
            try {
                require(!warned) { ImageWarningMessage }
                return convert(decoded)
            } finally {
                clearRaster(decoded)
            }
        } finally {
            reader.dispose()
        }
    }
}

private fun clearRaster(image: BufferedImage) {
    when (val buffer = image.raster.dataBuffer) {
        is DataBufferByte -> for (bank in 0 until buffer.numBanks) buffer.getData(bank).fill(0)
        is DataBufferInt -> for (bank in 0 until buffer.numBanks) buffer.getData(bank).fill(0)
        is DataBufferUShort -> for (bank in 0 until buffer.numBanks) buffer.getData(bank).fill(0)
        is DataBufferShort -> for (bank in 0 until buffer.numBanks) buffer.getData(bank).fill(0)
        else -> {}
    }
}

/** The live picture as a new Compose bitmap: the exact fast layout, else Compose's converter. */
internal fun liveBitmap(image: BufferedImage): ImageBitmap =
    fastLiveBgr(image) ?: image.toComposeImageBitmap()

/**
 * Exactly what Compose 1.12.2 `BufferedImage.toComposeImageBitmap()` produces (S32 UNPREMUL bytes
 * B, G, R, 255 from per-pixel getRGB), read straight from the array for the decoder's own 1200 x 800
 * sRGB 8-bit TYPE_3BYTE_BGR interleaved raster. Null for any other layout. Never modifies [image];
 * the result owns a new Skia bitmap (as Compose's converter does) and the staging copy is cleared.
 */
internal fun fastLiveBgr(image: BufferedImage): ImageBitmap? {
    if (image.width != 1200 || image.height != 800 || image.type != BufferedImage.TYPE_3BYTE_BGR) return null
    val cm = image.colorModel as? ComponentColorModel ?: return null
    if (!cm.colorSpace.isCS_sRGB || cm.hasAlpha() || cm.componentSize.any { it != 8 }) return null
    val raster = image.raster
    val sm = raster.sampleModel as? PixelInterleavedSampleModel ?: return null
    val buffer = raster.dataBuffer as? DataBufferByte ?: return null
    val w = image.width
    val h = image.height
    if (raster.minX != 0 || raster.minY != 0 || raster.sampleModelTranslateX != 0 ||
        raster.sampleModelTranslateY != 0 || buffer.numBanks != 1 || buffer.offset != 0 ||
        sm.pixelStride != 3 || sm.scanlineStride != w * 3 ||
        !sm.bandOffsets.contentEquals(intArrayOf(2, 1, 0)) || sm.width != w || sm.height != h
    ) return null
    val src = buffer.data
    if (src.size < w * h * 3) return null
    val out = ByteArray(w * h * 4)
    try {
        var s = 0
        var d = 0
        for (i in 0 until w * h) {
            out[d] = src[s]
            out[d + 1] = src[s + 1]
            out[d + 2] = src[s + 2]
            out[d + 3] = -1
            s += 3
            d += 4
        }
        val bitmap = Bitmap()
        check(bitmap.allocPixels(ImageInfo.makeS32(w, h, ColorAlphaType.UNPREMUL)))
        check(bitmap.installPixels(out))
        return bitmap.asComposeImageBitmap()
    } finally {
        out.fill(0)
    }
}

internal fun decodeImage(bytes: ByteArray, maximum: Int) = readBitmap(bytes, maximum, false)

private fun readBitmap(bytes: ByteArray, maximum: Int, strict: Boolean): ImageBitmap {
    // The in-memory decoder also serves private browser frames; never use ImageIO disk caching.
    MemoryCacheImageInputStream(bytes.inputStream()).use { input ->
        val reader =
            ImageIO.getImageReaders(input).asSequence().firstOrNull()
                ?: error("Image could not be decoded")
        try {
            reader.input = input
            require(reader.getWidth(0) in 1..maximum && reader.getHeight(0) in 1..maximum) {
                "Image dimensions exceed the app limit"
            }
            // ImageIO can return a partially filled picture with only a warning.
            var warned = false
            if (strict) reader.addIIOReadWarningListener { _, _ -> warned = true }
            val decoded = reader.read(0)
            require(!warned)
            return decoded.toComposeImageBitmap()
        } finally {
            reader.dispose()
        }
    }
}

internal fun decodeImageFile(file: java.io.File) =
    if (file.isFile) decodeImage(file.readBytes(), 2048) else null

private fun resize(source: BufferedImage, w: Int, h: Int): BufferedImage =
    BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB).apply {
        createGraphics().apply {
            setRenderingHint(
                RenderingHints.KEY_INTERPOLATION,
                RenderingHints.VALUE_INTERPOLATION_BICUBIC,
            )
            drawImage(source, 0, 0, w, h, null)
            dispose()
        }
    }

fun cropImage(source: ImageBitmap, crop: ImageCrop): ImageBitmap {
    val side =
        (minOf(source.width, source.height) / crop.zoom.coerceIn(1f, 4f))
            .roundToInt()
            .coerceAtLeast(1)
    val left = ((source.width - side) * crop.horizontal.coerceIn(0f, 1f)).roundToInt()
    val top = ((source.height - side) * crop.vertical.coerceIn(0f, 1f)).roundToInt()
    return resize(source.toAwtImage().getSubimage(left, top, side, side), 512, 512)
        .toComposeImageBitmap()
}

suspend fun decodeOwnerImage(context: PlatformContext, uri: PlatformUri): ImageBitmap =
    withContext(Dispatchers.IO) {
        val output =
            java.nio.file.Files.createTempFile(context.cacheDir.toPath(), "photo-", ".png").toFile()
        try {
            check(
                DesktopNative.library.furby_image_thumbnail(
                    uri.file().absolutePath,
                    output.absolutePath,
                    1024,
                ) == 0
            ) {
                "This image could not be opened. Choose a supported photo under 32 MiB and 100 megapixels."
            }
            decodeImage(output.readBytes(), 1024)
        } finally {
            output.delete()
        }
    }

fun pngBytes(bitmap: ImageBitmap) =
    ByteArrayOutputStream().use {
        check(ImageIO.write(bitmap.toAwtImage(), "png", it))
        it.toByteArray()
    }
