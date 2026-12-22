package app.furby.android

import org.json.JSONObject

/**
 * The app's check of one `/v1/capabilities` answer: protocol 1, the paired [installationId], and
 * the advertised features. The first failure throws, with the same messages the connection shows.
 */
internal fun checkedCapabilityFeatures(caps: JSONObject, installationId: String): Set<String> {
    require(caps.getInt("protocol") == 1) {
        "This server needs a different app version."
    }
    val advertised = caps.getString("installationId")
    val features =
        caps.getJSONArray("features").let { items ->
            (0 until items.length()).map { items.getString(it) }.toSet()
        }
    require(advertised == installationId) {
        "Server identity changed. Pair again."
    }
    return features
}
