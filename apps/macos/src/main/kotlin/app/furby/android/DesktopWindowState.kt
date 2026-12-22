package app.furby.android

import java.awt.Rectangle
import org.json.JSONObject

internal data class SavedDesktopWindow(
    val x: Int,
    val y: Int,
    val width: Int,
    val height: Int,
    val maximized: Boolean = false,
) {
    fun json() =
        JSONObject()
            .put("x", x)
            .put("y", y)
            .put("width", width)
            .put("height", height)
            .put("maximized", maximized)
            .toString()

    companion object {
        fun from(raw: String) = runCatching {
            JSONObject(raw).let {
                SavedDesktopWindow(
                    it.getInt("x"),
                    it.getInt("y"),
                    it.getInt("width"),
                    it.getInt("height"),
                    it.getBoolean("maximized"),
                )
            }
        }
            .getOrNull()
    }
}

/** Keep the title bar reachable after screen removal or changed desktop resolution. */
internal fun restoreDesktopWindow(
    saved: SavedDesktopWindow?,
    displays: List<Rectangle>,
): SavedDesktopWindow {
    val screens =
        displays
            .filter { it.width >= 320 && it.height >= 320 }
            .ifEmpty { listOf(Rectangle(0, 0, 1440, 900)) }
    val desired =
        saved
            ?: screens.first().let {
                SavedDesktopWindow(
                    it.x + (it.width - 980).coerceAtLeast(0) / 2,
                    it.y + (it.height - 840).coerceAtLeast(0) / 2,
                    980,
                    840,
                )
            }
    val requested =
        Rectangle(
            desired.x,
            desired.y,
            desired.width.coerceAtLeast(1),
            desired.height.coerceAtLeast(1),
        )
    val screen =
        screens.maxByOrNull {
            val i = it.intersection(requested)
            if (i.isEmpty) 0L else i.width.toLong() * i.height
        } ?: screens.first()
    val width = desired.width.coerceIn(480.coerceAtMost(screen.width), screen.width)
    val height = desired.height.coerceIn(620.coerceAtMost(screen.height), screen.height)
    return SavedDesktopWindow(
        desired.x.coerceIn(screen.x, screen.x + screen.width - width),
        desired.y.coerceIn(screen.y, screen.y + screen.height - height),
        width,
        height,
        desired.maximized,
    )
}
