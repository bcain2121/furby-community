package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

internal enum class ThemeMode(val stored: String, val label: String) {
    Dark("dark", "Dark"),
    System("system", "Follow system");

    fun dark(systemDark: Boolean) = this == Dark || systemDark

    companion object {
        fun from(value: String?) = entries.firstOrNull { it.stored == value } ?: Dark
    }
}

/** Device display preference only; independent of identity, pairing and server settings. */
internal class ThemeSettings(private val preferences: PlatformPreferences) {
    var mode by mutableStateOf(ThemeMode.from(preferences.getString("mode", null)))
        private set

    fun choose(value: ThemeMode) {
        check(preferences.edit().putString("mode", value.stored).commit()) {
            "The display preference could not be saved. Try again."
        }
        mode = value
    }
}

internal val LocalThemeSettings = staticCompositionLocalOf<ThemeSettings?> { null }

@Composable
internal fun FurbyClientTheme(context: PlatformContext, content: @Composable () -> Unit) {
    val settings =
        remember(context) {
            ThemeSettings(
                context.getSharedPreferences("display-theme", PlatformContext.MODE_PRIVATE)
            )
        }
    val systemDark = platformSystemDark()
    val dark = settings.mode.dark(systemDark)
    PlatformTheme(settings.mode, dark)
    FurbyDisplayTheme(settings, systemDark, content)
}

@Composable
internal fun FurbyDisplayTheme(
    settings: ThemeSettings,
    systemDark: Boolean,
    content: @Composable () -> Unit,
) {
    CompositionLocalProvider(LocalThemeSettings provides settings) {
        FurbyTheme(dark = settings.mode.dark(systemDark), content = content)
    }
}

@Composable
internal fun ThemeChoice() {
    val settings = LocalThemeSettings.current ?: return
    var error by remember { mutableStateOf<String?>(null) }
    SoftCard {
        Text("Display theme", style = MaterialTheme.typography.titleMedium)
        Text(
            "Choose how Furby looks on this device.",
            color = Stone,
        )
        Column(Modifier.fillMaxWidth().selectableGroup()) {
            for (mode in ThemeMode.entries) Row(
                Modifier.fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .selectable(settings.mode == mode, role = Role.RadioButton) {
                        try {
                            settings.choose(mode)
                            error = null
                        } catch (failure: Exception) {
                            error = failure.message
                        }
                    }
                    .padding(vertical = 8.dp),
                verticalAlignment = androidx.compose.ui.Alignment.CenterVertically,
            ) {
                RadioButton(selected = settings.mode == mode, onClick = null)
                Spacer(Modifier.width(8.dp))
                Text(mode.label)
            }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}
