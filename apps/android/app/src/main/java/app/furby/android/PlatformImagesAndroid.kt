package app.furby.android

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import androidx.compose.ui.graphics.asImageBitmap as androidImageBitmap
import androidx.compose.ui.text.font.*
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal fun PlatformBitmap.asImageBitmap() = androidImageBitmap()

internal fun platformNunito() =
    FontFamily(
        Font(
            R.font.nunito,
            FontWeight.Normal,
            variationSettings = FontVariation.Settings(FontVariation.weight(400)),
        ),
        Font(
            R.font.nunito,
            FontWeight.Bold,
            variationSettings = FontVariation.Settings(FontVariation.weight(700)),
        ),
    )

internal fun decodeLiveBitmap(bytes: ByteArray): Bitmap =
    ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
        require(info.size.width == 1200 && info.size.height == 800)
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        decoder.setOnPartialImageListener { false }
    }

internal fun decodeImage(bytes: ByteArray, maximum: Int): Bitmap {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    require(bounds.outWidth in 1..maximum && bounds.outHeight in 1..maximum) {
        "Image dimensions exceed the app limit"
    }
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        ?: error("Image could not be decoded")
}

internal fun decodeImageFile(file: java.io.File) = BitmapFactory.decodeFile(file.absolutePath)

fun cropImage(source: Bitmap, crop: ImageCrop): Bitmap {
    val side =
        (minOf(source.width, source.height) / crop.zoom.coerceIn(1f, 4f))
            .roundToInt()
            .coerceAtLeast(1)
    val left = ((source.width - side) * crop.horizontal.coerceIn(0f, 1f)).roundToInt()
    val top = ((source.height - side) * crop.vertical.coerceIn(0f, 1f)).roundToInt()
    return Bitmap.createScaledBitmap(
        Bitmap.createBitmap(source, left, top, side, side),
        512,
        512,
        true,
    )
}

suspend fun decodeOwnerImage(context: PlatformContext, uri: PlatformUri): Bitmap =
    withContext(Dispatchers.IO) {
        val bytes =
            context.contentResolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val block = ByteArray(8192)
                var total = 0
                while (true) {
                    val count = input.read(block)
                    if (count < 0) break
                    total += count
                    require(total <= 32 * 1024 * 1024) { "Choose an image smaller than 32 MiB" }
                    out.write(block, 0, count)
                }
                out.toByteArray()
            } ?: error("This image could not be opened")
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) {
            decoder,
            info,
            _ ->
            require(info.size.width.toLong() * info.size.height <= 100_000_000) {
                "This image is too large to crop"
            }
            val scale = minOf(1.0, 1024.0 / maxOf(info.size.width, info.size.height))
            decoder.setTargetSize(
                (info.size.width * scale).toInt().coerceAtLeast(1),
                (info.size.height * scale).toInt().coerceAtLeast(1),
            )
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
    }

fun pngBytes(bitmap: Bitmap) =
    ByteArrayOutputStream().use {
        check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
        it.toByteArray()
    }

typealias PlatformAudioPlayer = android.media.MediaPlayer
