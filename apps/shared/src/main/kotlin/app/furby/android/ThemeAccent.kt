package app.furby.android

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance

/** Today's default accent; also the fallback when a chosen colour cannot stay readable. */
val BaseApricot = Color(0xFFF4A66A)
internal val LocalAccent = staticCompositionLocalOf { BaseApricot }
/**
 * The app accent follows the Companion's chosen character colour. Existing Apricot uses pick it up
 * automatically.
 */
val Apricot: Color
    @Composable @ReadOnlyComposable get() = messageTextColor(LocalAccent.current)
/** Your own message bubbles retain readable text in either palette. */
val OwnerBubble: Color
    @Composable
    @ReadOnlyComposable
    get() = ownerBubbleFor(LocalAccent.current, LocalPalette.current)

internal fun contrast(a: Color, b: Color): Double {
    val x = a.luminance().toDouble()
    val y = b.luminance().toDouble()
    return (maxOf(x, y) + .05) / (minOf(x, y) + .05)
}

internal const val READABLE = 4.5

/** Readable text on a real bubble as well as on the app's ordinary surfaces. */
internal fun readableTextFor(chosen: Color, background: Color, foreground: Color): Color {
    for (step in 0..12) {
        val candidate = lerp(chosen, foreground, step * .08f)
        if (contrast(candidate, background) >= READABLE) return candidate
    }
    return foreground
}

private fun parseHex(hex: String?): Color? {
    val value = hex?.trim()?.removePrefix("#") ?: return null
    if (!Regex("[0-9A-Fa-f]{6}").matches(value)) return null
    return Color(0xFF000000L or value.toLong(16))
}

/**
 * Chosen colour as an accent, adjusted toward this palette's text only as much as readability
 * needs.
 */
internal fun accentFor(hex: String?, palette: ThemePalette = DarkPalette): Color {
    val chosen = parseHex(hex) ?: BaseApricot
    for (step in 0..12) {
        val candidate = lerp(chosen, palette.text, step * .08f)
        if (
            contrast(candidate, palette.background) >= READABLE &&
                contrast(candidate, palette.surface) >= READABLE
        )
            return candidate
    }
    return palette.text
}

internal fun ownerBubbleFor(accent: Color, palette: ThemePalette = DarkPalette): Color {
    for (step in 0..12) {
        val shade = lerp(palette.background, accent, .62f - step * .04f)
        if (contrast(palette.text, shade) >= READABLE) return shade
    }
    return palette.surface
}

/**
 * Applies the accent to both Furby's own colours and the Material theme. Shared by Android and Mac.
 */
@Composable
fun FurbyAccent(accent: Color, content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalAccent provides accent) {
        MaterialTheme(
            colorScheme = MaterialTheme.colorScheme.copy(primary = accent),
            typography = MaterialTheme.typography,
            content = content,
        )
    }
}
