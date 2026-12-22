package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

data class EmojiEntry(
    val emoji: String,
    val name: String,
    val group: String,
    val keywords: String = name.lowercase(),
)

internal fun searchEmojis(entries: List<EmojiEntry>, query: String): List<EmojiEntry> {
    val words = query.trim().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    return if (words.isEmpty()) entries
    else
        entries.filter { e ->
            words.all {
                e.emoji.contains(it) || e.name.contains(it, true) || e.keywords.contains(it, true)
            }
        }
}

internal object EmojiCatalog {
    @Volatile private var cache: List<EmojiEntry>? = null

    @Synchronized
    fun load(context: PlatformContext): List<EmojiEntry> {
        cache?.let {
            return it
        }
        val data =
            JSONObject(
                context.assets.open("emoji-catalog.json").bufferedReader().use { it.readText() }
            )
        return data
            .getJSONArray("items")
            .items {
                EmojiEntry(
                    it.getString("emoji"),
                    it.getString("name"),
                    it.getString("group"),
                    it.getString("keywords"),
                )
            }
            .filter { it.emoji.length in 1..32 && emojiGlyphAvailable(it.emoji) }
            .also {
                require(it.size > 500)
                cache = it
            }
    }
}

@Composable
internal fun rememberEmojiCatalog(): List<EmojiEntry> {
    val context = LocalPlatformContext.current
    val entries by
        produceState<List<EmojiEntry>>(emptyList(), context) {
            value = withContext(Dispatchers.IO) { EmojiCatalog.load(context) }
        }
    return entries
}
