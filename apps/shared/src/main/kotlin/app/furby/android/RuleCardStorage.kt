package app.furby.android

import org.json.JSONObject

/** Transfer an old screen's retained edit/command to its canonical inline card. */
internal fun migrateRuleCardStore(
    storage: PlatformPreferences,
    installation: String?,
    cardId: String?,
) {
    val install = installation ?: return
    val id = cardId ?: return
    val old = install + ":"
    val target = old + "card:" + id + ":"
    val edit = storage.edit()
    var changed = false
    if (!storage.getBoolean(target + "migrated", false)) {
        val oldEditor = old + "edit:" + id
        storage.getString(oldEditor, null)?.let { value ->
            if (storage.getString(target + "edit:" + id, null) == null)
                edit.putString(target + "edit:" + id, value).remove(oldEditor)
        }
        storage.getString(old + "navigation", null)?.let { value ->
            val nav = JSONObject(value)
            if (
                nav.optionalText("id") == id &&
                    storage.getString(target + "navigation", null) == null
            ) {
                nav.optionalText("editor")?.let { key ->
                    require(key == oldEditor)
                    nav.put("editor", target + "edit:" + id)
                }
                edit.putString(target + "navigation", nav.toString())
            }
        }
        edit.putBoolean(target + "migrated", true)
        changed = true
    }
    storage.getString(old + "pending", null)?.let { value ->
        if (JSONObject(value).optionalText("id") == id) {
            val current = storage.getString(target + "pending", null)
            if (current == null || current == value) {
                edit.putString(target + "pending", value).remove(old + "pending")
                changed = true
            }
        }
    }
    if (changed) check(edit.commit()) { "Could not retain the existing rule edit in this card" }
}
