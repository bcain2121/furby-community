package app.furby.android

import java.util.UUID
import org.json.JSONObject

data class DeviceAccess(
    val id: String,
    val name: String,
    val status: String,
    val createdAt: String,
    val approvedAt: String?,
    val revokedAt: String?,
    val expiresAt: Long,
    val lastSeenAt: String?,
    val pairingChallenge: String? = null,
) {
    val canRevoke
        get() = status != "revoked"

    companion object {
        fun from(j: JSONObject) =
            DeviceAccess(
                j.getString("id"),
                j.getString("name"),
                j.getString("status"),
                j.getString("createdAt"),
                j.optionalText("approvedAt"),
                j.optionalText("revokedAt"),
                j.getLong("expiresAt"),
                j.optionalText("lastSeenAt"),
                j.optionalText("pairingChallenge"),
            )
    }
}

data class DeviceRevocation(val id: String, val name: String, val current: Boolean) {
    fun json() = JSONObject().put("id", id).put("name", name).put("current", current).toString()

    companion object {
        fun from(raw: String): DeviceRevocation {
            val j = JSONObject(raw)
            require(j.length() == 3)
            val id = j.getString("id")
            require(UUID.fromString(id).toString() == id)
            return DeviceRevocation(id, j.getString("name"), j.getBoolean("current"))
        }
    }
}
