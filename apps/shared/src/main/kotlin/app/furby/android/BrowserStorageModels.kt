package app.furby.android

import java.time.Instant
import java.util.UUID
import org.json.JSONObject

internal fun browserStorageId(value: String) =
    UUID.fromString(value).toString().also { require(it == value) }

private fun count(value: JSONObject, name: String) = value.getLong(name).also { require(it >= 0) }

data class BrowserStorageUsage(
    val files: Long,
    val bytes: Long,
    val allocatedBytes: Long,
    val present: Boolean,
) {
    companion object {
        fun from(v: JSONObject) =
            BrowserStorageUsage(
                count(v, "files"),
                count(v, "bytes"),
                count(v, "allocatedBytes"),
                v.getBoolean("present"),
            )
    }
}

data class BrowserStorageInfo(
    val installationId: String,
    val runtime: BrowserStorageUsage,
    val engine: BrowserStorageUsage?,
    val profile: BrowserStorageUsage,
    val cache: BrowserStorageUsage,
    val running: Boolean,
) {
    companion object {
        fun from(v: JSONObject) =
            BrowserStorageInfo(
                browserStorageId(v.getString("installationId")),
                BrowserStorageUsage.from(v.getJSONObject("runtime")),
                v.optJSONObject("engine")?.let(BrowserStorageUsage::from),
                BrowserStorageUsage.from(v.getJSONObject("profile")),
                BrowserStorageUsage.from(v.getJSONObject("cache")),
                v.getBoolean("running"),
            )
    }
}

data class BrowserStorageReview(
    val id: String,
    val installationId: String,
    val kind: String,
    val bytes: Long,
    val expiresAt: Instant,
) {
    companion object {
        fun from(v: JSONObject): BrowserStorageReview {
            val kind = v.getString("kind")
            require(kind in listOf("cache", "profile"))
            require(v.getBoolean("removesLogins") == (kind == "profile"))
            return BrowserStorageReview(
                browserStorageId(v.getString("id")),
                browserStorageId(v.getString("installationId")),
                kind,
                count(v, "bytes"),
                Instant.parse(v.getString("expiresAt")),
            )
        }
    }
}

data class BrowserStorageReceipt(
    val id: String,
    val installationId: String,
    val requestKey: String,
    val reviewId: String,
    val kind: String,
    val status: String,
    val files: Long,
    val bytes: Long,
    val reason: String? = null,
) {
    val terminal
        get() = status != "clearing"

    companion object {
        fun from(v: JSONObject): BrowserStorageReceipt {
            val kind = v.getString("kind")
            require(kind in listOf("cache", "profile"))
            val status = v.getString("status")
            require(status in listOf("clearing", "completed", "failed", "interrupted"))
            return BrowserStorageReceipt(
                browserStorageId(v.getString("id")),
                browserStorageId(v.getString("installationId")),
                browserStorageId(v.getString("requestKey")),
                browserStorageId(v.getString("reviewId")),
                kind,
                status,
                count(v, "files"),
                count(v, "bytes"),
                v.optionalText("reason"),
            )
        }
    }
}
