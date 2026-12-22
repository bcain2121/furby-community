package app.furby.android

import org.json.JSONObject

/** References and delivery bookkeeping only. Pairing secrets remain in Credentials. */
class BackgroundSettings(context: PlatformContext, namespace: String = "background-connection") {
    val preferences: PlatformPreferences =
        context.getSharedPreferences(namespace, PlatformContext.MODE_PRIVATE)

    fun enabled(installation: String) =
        preferences.getString("enabledInstallation", null) == installation

    fun enable(installation: String) {
        check(
            preferences
                .edit()
                .putString("enabledInstallation", installation)
                .putString("status", "Connecting")
                .commit()
        )
    }

    fun stop(status: String = "Stopped") {
        check(preferences.edit().remove("enabledInstallation").putString("status", status).commit())
    }

    fun status() = preferences.getString("status", "Stopped") ?: "Stopped"

    fun status(installation: String, value: String) {
        if (enabled(installation)) check(preferences.edit().putString("status", value).commit())
    }

    fun cursor(installation: String) = preferences.getLong("cursor:$installation", 0)

    fun advance(installation: String, seq: Long) {
        check(seq >= cursor(installation))
        check(preferences.edit().putLong("cursor:$installation", seq).commit())
    }

    /** An interrupted OS post is uncertain. Do not issue a second alert for that reference. */
    inline fun deliver(installation: String, seq: Long, post: () -> Unit) {
        if (seq <= cursor(installation)) return
        val pending = "posting:$installation"
        if (preferences.getLong(pending, 0) == seq) {
            check(
                preferences
                    .edit()
                    .putLong("cursor:$installation", seq)
                    .remove(pending)
                    .putLong("uncertain:$installation", seq)
                    .commit()
            )
            return
        }
        check(preferences.edit().putLong(pending, seq).commit())
        post()
        check(preferences.edit().putLong("cursor:$installation", seq).remove(pending).commit())
    }

    /** The old interrupted OS post must not be replayed during the first v2 bootstrap. */
    @Synchronized
    fun settleLegacy(installation: String) {
        val key = "posting:$installation"
        val pending = preferences.getLong(key, 0)
        if (pending > 0) {
            val edit = preferences.edit().remove(key)
            if (pending > cursor(installation))
                edit
                    .putLong("cursor:$installation", pending)
                    .putLong("uncertain:$installation", pending)
            check(edit.commit())
        }
    }

    fun needsDeliveryV2(installation: String) =
        preferences.getBoolean("delivery-v2:$installation", false)

    fun useDeliveryV2(installation: String) {
        check(preferences.edit().putBoolean("delivery-v2:$installation", true).commit())
    }

    @Synchronized
    fun posting(installation: String) =
        preferences.getString("notice-posting:$installation", null)?.let {
            NoticePosting.from(JSONObject(it))
        }

    @Synchronized
    fun recoverPosting(installation: String): NoticePosting? {
        val value = posting(installation) ?: return null
        if (value.stage != "posting") return value
        val uncertain = value.copy(stage = "uncertain")
        check(
            preferences
                .edit()
                .putString("notice-posting:$installation", uncertain.json().toString())
                .putString("notice-uncertain:$installation", value.id)
                .commit()
        )
        return uncertain
    }

    @Synchronized
    fun beginPosting(installation: String, deviceId: String, batch: NoticeBatch) {
        check(posting(installation) == null) { "A previous alert receipt still needs recovery" }
        val value = NoticePosting(batch.id, deviceId, batch.routeRevision, "posting")
        check(
            preferences
                .edit()
                .putString("notice-posting:$installation", value.json().toString())
                .commit()
        )
    }

    @Synchronized
    fun posted(installation: String, id: String) {
        val prior = posting(installation) ?: return
        check(prior.id == id && prior.stage == "posting") { "Alert posting changed" }
        check(
            preferences
                .edit()
                .putString(
                    "notice-posting:$installation",
                    prior.copy(stage = "posted").json().toString(),
                )
                .commit()
        )
    }

    @Synchronized
    fun seen(installation: String, deviceId: String, batch: NoticeBatch) {
        check(posting(installation) == null) { "A previous alert receipt still needs recovery" }
        val value = NoticePosting(batch.id, deviceId, batch.routeRevision, "seen")
        check(
            preferences
                .edit()
                .putString("notice-posting:$installation", value.json().toString())
                .commit()
        )
    }

    @Synchronized
    fun clearPosting(installation: String, value: NoticePosting) {
        if (posting(installation) == value)
            check(preferences.edit().remove("notice-posting:$installation").commit())
    }

    @Synchronized
    fun clearInstallation(installation: String) {
        val edit = preferences.edit()
        preferences.all.keys.filter { it.endsWith(":$installation") }.forEach { edit.remove(it) }
        if (enabled(installation)) edit.remove("enabledInstallation").putString("status", "Stopped")
        check(edit.commit())
    }
}
