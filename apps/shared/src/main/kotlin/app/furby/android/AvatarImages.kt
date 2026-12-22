package app.furby.android

import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

data class ImageCrop(val horizontal: Float = 0.5f, val vertical: Float = 0.5f, val zoom: Float = 1f)

/** Private bounded memory cache. Every new download still authenticates at the gateway. */
class AvatarImages {
    private val cache =
        object : MemoryCache<String, PlatformBitmap>(16 * 1024 * 1024) {
            override fun sizeOf(key: String, value: PlatformBitmap) = value.width * value.height * 4
        }
    @Volatile private var api: FurbyApi? = null
    @Volatile private var installation: String? = null
    @Volatile private var generation = 0

    fun bind(client: FurbyApi?, identity: String?) {
        if (api !== client || installation != identity) generation++
        if (installation != identity || client == null) cache.evictAll()
        api = client
        installation = identity
    }

    suspend fun bitmap(id: String, original: Boolean = false): PlatformBitmap? =
        withContext(Dispatchers.IO) {
            val client = api ?: return@withContext null
            val epoch = generation
            if (!original)
                cache.get(id)?.let {
                    return@withContext it
                }
            val bytes = client.appearanceBytes(id, original)
            val bitmap = decodeImage(bytes, 2048)
            if (epoch != generation) return@withContext null
            if (!original) cache.put(id, bitmap)
            bitmap
        }
}

val LocalAvatarImages = staticCompositionLocalOf<AvatarImages?> { null }
