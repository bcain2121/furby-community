package app.furby.android

import java.util.UUID

/** A bounded read window. The next cursor changes only after a complete accepted page. */
data class WatchPageWindow<T>(
    val items: List<T> = emptyList(),
    val next: String? = null,
    val trimmed: Boolean = false,
    private val requested: Set<String> = emptySet(),
) {
    fun accept(
        rows: List<T>,
        nextBefore: String?,
        before: String?,
        older: Boolean,
        key: (T) -> String,
    ): WatchPageWindow<T> {
        require(rows.size <= 20) { "Source history page exceeds its supported size." }
        require(rows.map(key).toSet().size == rows.size) {
            "Source history repeated an entry within a page."
        }
        for (cursor in listOfNotNull(before, nextBefore)) require(
            UUID.fromString(cursor).toString() == cursor
        ) {
            "Invalid source-history cursor."
        }
        require(!older || before != null && before == next) {
            "Source history changed before this page arrived. Refresh its newest entries."
        }
        require(older || before == null) {
            "Newest source history must start without an older cursor."
        }
        val seen = if (older) requested else emptySet()
        require(
            nextBefore == null || rows.isNotEmpty() && nextBefore != before && nextBefore !in seen
        ) {
            "Source history did not advance. Its previous page is retained."
        }
        val visited = if (before == null) seen else seen + before
        require(visited.size <= 2048) {
            "Source history exceeds the supported paging limit. Refresh its newest entries."
        }
        val ids = if (older) items.map(key).toSet() else emptySet()
        require(rows.none { key(it) in ids }) {
            "Source history repeated an earlier entry. Its previous page is retained."
        }
        val joined = (if (older) items else emptyList()) + rows
        return WatchPageWindow(
            joined.takeLast(100),
            nextBefore,
            older && (trimmed || joined.size > 100),
            visited,
        )
    }
}
