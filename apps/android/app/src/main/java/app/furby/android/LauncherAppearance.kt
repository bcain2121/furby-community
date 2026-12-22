package app.furby.android

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager

/** Saved Companion state only. Minion edits and unsaved editor previews cannot select an icon. */
internal class LauncherAppearance(private val context: Context) {
    private val default = "app.furby.android.launcher.Default"

    fun apply(agent: Agent?) {
        if (agent?.role != "companion") return
        select(component(agent.look))
    }

    internal fun component(look: Look): String {
        val catalog = CharacterCatalog.load(context)
        val color = catalog.colors.find { it.hex.equals(look.color, true) }
        if (
            look.mode != "character" ||
                catalog.shape(look.shape) == null ||
                color == null ||
                catalog.glasses.none { it.id == look.glasses }
        )
            return default
        return "app.furby.android.launcher.Produce_${look.shape.replace('-','_')}_${color.hex.substring(1).lowercase()}_${look.glasses.replace('-','_')}"
    }

    private fun select(name: String) {
        val pm = context.packageManager
        val nextComponent = ComponentName(context.packageName, name)
        // Read enabled launcher entries from PackageManager, so a lost local write or app update
        // cannot leave duplicate icons. Never request all 2,880 disabled activity definitions.
        val old =
            pm.queryIntentActivities(
                    Intent(Intent.ACTION_MAIN)
                        .addCategory(Intent.CATEGORY_LAUNCHER)
                        .setPackage(context.packageName),
                    0,
                )
                .map { ComponentName(context.packageName, it.activityInfo.name) }
                .filter {
                    it.className == default ||
                        it.className.startsWith("app.furby.android.launcher.Produce_")
                }
                .distinct()
        if (old == listOf(nextComponent)) return
        // Separate component changes also notify launchers that cache aliases by target activity.
        // Enable first so a failed update always leaves a launchable icon.
        pm.setComponentEnabledSetting(
            nextComponent,
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
            PackageManager.DONT_KILL_APP,
        )
        try {
            old.filter { it != nextComponent }
                .forEach {
                    pm.setComponentEnabledSetting(
                        it,
                        PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                        PackageManager.DONT_KILL_APP,
                    )
                }
        } catch (error: Exception) {
            old.forEach {
                pm.setComponentEnabledSetting(
                    it,
                    PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                    PackageManager.DONT_KILL_APP,
                )
            }
            if (nextComponent !in old)
                pm.setComponentEnabledSetting(
                    nextComponent,
                    PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                    PackageManager.DONT_KILL_APP,
                )
            throw error
        }
    }
}
