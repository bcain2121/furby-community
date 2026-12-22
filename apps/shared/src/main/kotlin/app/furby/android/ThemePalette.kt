package app.furby.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

internal data class ThemePalette(
    val background: Color,
    val surface: Color,
    val text: Color,
    val muted: Color,
    val positive: Color,
    val error: Color,
    val errorContainer: Color,
)

internal val DarkPalette =
    ThemePalette(
        Color(0xFF171716),
        Color(0xFF242422),
        Color(0xFFF6F1E7),
        Color(0xFFACA79D),
        Color(0xFFB5CBB7),
        Color(0xFFEEA08C),
        Color(0xFF51332B),
    )
internal val LightPalette =
    ThemePalette(
        Color(0xFFFBF8F2),
        Color(0xFFF0EBE2),
        Color(0xFF25241F),
        Color(0xFF686158),
        Color(0xFF3F6B47),
        Color(0xFFA6382A),
        Color(0xFFFFDAD1),
    )
internal val LocalPalette = staticCompositionLocalOf { DarkPalette }
internal val LocalMessageBackground = staticCompositionLocalOf<Color?> { null }

@Composable
@ReadOnlyComposable
internal fun messageTextColor(chosen: Color): Color {
    val background = LocalMessageBackground.current ?: return chosen
    return readableTextFor(chosen, background, LocalPalette.current.text)
}

// Keep the existing semantic colour names shared by all screens.
val Charcoal: Color
    @Composable @ReadOnlyComposable get() = LocalPalette.current.background
val Graphite: Color
    @Composable @ReadOnlyComposable get() = LocalPalette.current.surface
val Ivory: Color
    @Composable @ReadOnlyComposable get() = LocalPalette.current.text
val Stone: Color
    @Composable @ReadOnlyComposable get() = messageTextColor(LocalPalette.current.muted)
val Sage: Color
    @Composable @ReadOnlyComposable get() = messageTextColor(LocalPalette.current.positive)
val WarmError: Color
    @Composable @ReadOnlyComposable get() = messageTextColor(LocalPalette.current.error)
