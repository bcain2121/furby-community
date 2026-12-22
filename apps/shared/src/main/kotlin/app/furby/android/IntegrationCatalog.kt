package app.furby.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.unit.dp
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

data class IntegrationApp(
    val slug: String,
    val name: String,
    val category: String,
    val featured: Boolean,
) {
    fun json() = JSONObject().put("slug", slug).put("name", name).put("category", category)
}

/**
 * Public discovery metadata; actual connection availability is checked with the server on
 * selection.
 */
data class IntegrationCatalog(
    val updatedAt: String,
    val categories: List<String>,
    val items: List<IntegrationApp>,
) {
    companion object {
        fun load(context: PlatformContext): IntegrationCatalog {
            val data =
                JSONObject(
                    context.assets.open("integrations/catalog.json").bufferedReader().use {
                        it.readText()
                    }
                )
            return IntegrationCatalog(
                data.getString("updatedAt"),
                data.getJSONArray("categories").let { a ->
                    (0 until a.length()).map { a.getString(it) }
                },
                data.getJSONArray("items").items {
                    IntegrationApp(
                        it.getString("slug"),
                        it.getString("name"),
                        it.getString("category"),
                        it.getBoolean("featured"),
                    )
                },
            )
        }
    }

    fun filter(query: String, category: String): List<IntegrationApp> {
        val q = query.trim()
        return items.filter {
            (category == "All" || it.category == category) &&
                (q.isBlank() || it.name.contains(q, true) || it.slug.contains(q, true))
        }
    }
}

private val integrationImages = MemoryCache<String, ImageBitmap>(160)

@Composable
internal fun IntegrationLogo(
    slug: String,
    name: String,
    large: Boolean = false,
    api: FurbyApi? = null,
) {
    val context = LocalPlatformContext.current
    val bitmap by
        produceState<ImageBitmap?>(integrationImages.get(slug), slug, api?.base, api?.token) {
            value =
                withContext(Dispatchers.IO) {
                    integrationImages.get(slug)
                        ?: try {
                            val dir = File(context.cacheDir, "integration-logos")
                            val cached = File(dir, "$slug.png")
                            val bytes =
                                if (cached.isFile && cached.length() in 1..(256 * 1024)) {
                                    cached.readBytes()
                                } else if (api != null) {
                                    val downloaded = api.integrationLogoBytes(slug)
                                    runCatching {
                                        dir.mkdirs()
                                        val tmp = File(dir, "$slug.png.tmp")
                                        tmp.writeBytes(downloaded)
                                        tmp.renameTo(cached)
                                    }
                                    downloaded
                                } else {
                                    null
                                }
                            bytes
                                ?.let { decodeImage(it, 96).asImageBitmap() }
                                ?.also { integrationImages.put(slug, it) }
                        } catch (_: Exception) {
                            null
                        }
                }
        }
    Box(
        Modifier.size(if (large) 60.dp else 44.dp)
            .background(androidx.compose.ui.graphics.Color(0xFFF7F5EF), RoundedCornerShape(12.dp)),
        contentAlignment = Alignment.Center,
    ) {
        bitmap?.let {
            Image(
                it,
                contentDescription = null,
                modifier = Modifier.size(if (large) 42.dp else 30.dp),
            )
        } ?: Text(name.take(1), color = Graphite, style = MaterialTheme.typography.titleMedium)
    }
}
