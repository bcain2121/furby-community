package app.furby.android

import java.time.Instant
import java.util.UUID
import org.json.JSONObject

internal fun serviceId(raw: String) = raw.also {
    require(UUID.fromString(it).toString() == it) { "Invalid service reference" }
}

private fun serviceTime(raw: String) = raw.also { Instant.parse(it) }

data class ServiceBuild(
    val releaseId: String,
    val commit: String,
    val digest: String,
    val generation: Int,
) {
    companion object {
        fun from(j: JSONObject) =
            ServiceBuild(
                    serviceId(j.getString("releaseId")),
                    j.getString("sourceCommit"),
                    j.getString("manifestSha256"),
                    j.getInt("stateGeneration"),
                )
                .also {
                    require(
                        it.commit.matches(Regex("[a-f0-9]{40}")) &&
                            it.digest.matches(Regex("[a-f0-9]{64}")) &&
                            it.generation in 1..10
                    )
                }
    }
}

data class ServiceWork(val queued: Int, val running: Int, val stopping: Int) {
    companion object {
        fun from(j: JSONObject) =
            ServiceWork(j.getInt("queued"), j.getInt("running"), j.getInt("stopping")).also {
                require(listOf(it.queued, it.running, it.stopping).all { n -> n >= 0 })
            }
    }
}

data class ServiceInfo(
    val installationId: String,
    val instanceId: String,
    val backend: ServiceBuild?,
    val startedAt: String,
    val observedAt: String,
    val work: ServiceWork,
    val schedules: Int,
    val watches: Int,
    val intake: Boolean,
    val notifications: Boolean,
    val restartSupported: Boolean,
    val restartReason: String,
) {
    companion object {
        fun from(j: JSONObject): ServiceInfo {
            val runtime = j.getJSONObject("runtime")
            val automation = runtime.getJSONObject("automation")
            val restart = j.getJSONObject("restart")
            val value =
                ServiceInfo(
                    serviceId(j.getString("installationId")),
                    serviceId(j.getString("instanceId")),
                    runtime.optJSONObject("backend")?.let(ServiceBuild::from),
                    serviceTime(runtime.getString("startedAt")),
                    serviceTime(runtime.getString("observedAt")),
                    ServiceWork.from(runtime.getJSONObject("work")),
                    automation.getInt("activeSchedules"),
                    automation.getInt("activeWatches"),
                    automation.getBoolean("sourceIntakeEnabled"),
                    runtime.getJSONObject("notifications").getBoolean("enabled"),
                    restart.getBoolean("supported"),
                    restart.getString("reason"),
                )
            require(
                runtime.getString("installationId") == value.installationId &&
                    runtime.getString("transport") == "app" &&
                    value.schedules >= 0 &&
                    value.watches >= 0
            )
            require(
                value.restartReason in
                    listOf("available", "unmanaged", "fixture", "manager-disconnected") &&
                    value.restartSupported == (value.restartReason == "available") &&
                    (!value.restartSupported || value.backend != null)
            )
            return value
        }
    }
}

data class ServiceDoctor(
    val installationId: String,
    val instanceId: String,
    val observedAt: String,
    val cached: Boolean,
    val checks: List<Pair<String, Boolean>>,
) {
    companion object {
        fun from(j: JSONObject) =
            ServiceDoctor(
                    serviceId(j.getString("installationId")),
                    serviceId(j.getString("instanceId")),
                    serviceTime(j.getString("observedAt")),
                    j.getBoolean("cached"),
                    j.getJSONArray("checks").items {
                        it.getString("id") to it.getBoolean("passed")
                    },
                )
                .also {
                    require(
                        it.checks.map { pair -> pair.first }.toSet() ==
                            setOf("sqlite-quick-check", "foreign-key-check") && it.checks.size == 2
                    )
                }
    }
}

data class RestartReview(
    val id: String,
    val requestKey: String,
    val installationId: String,
    val instanceId: String,
    val managerId: String,
    val backend: ServiceBuild,
    val work: ServiceWork,
    val createdAt: String,
    val expiresAt: String,
) {
    companion object {
        fun from(j: JSONObject) =
            RestartReview(
                    serviceId(j.getString("id")),
                    serviceId(j.getString("requestKey")),
                    serviceId(j.getString("installationId")),
                    serviceId(j.getString("instanceId")),
                    serviceId(j.getString("managerId")),
                    ServiceBuild.from(j.getJSONObject("backend")),
                    ServiceWork.from(j.getJSONObject("work")),
                    serviceTime(j.getString("createdAt")),
                    serviceTime(j.getString("expiresAt")),
                )
                .also {
                    require(
                        j.getString("impact") == "interrupt-active-retain-queued-v1" &&
                            Instant.parse(it.expiresAt) > Instant.parse(it.createdAt)
                    )
                }
    }
}

data class ServiceCommand(
    val id: String,
    val requestKey: String,
    val reviewId: String,
    val installationId: String,
    val oldInstanceId: String,
    val newInstanceId: String?,
    val backend: ServiceBuild,
    val status: String,
    val reason: String?,
    val updatedAt: String,
) {
    val terminal
        get() = status in listOf("completed", "interrupted", "failed")

    companion object {
        fun from(j: JSONObject) =
            ServiceCommand(
                    serviceId(j.getString("id")),
                    serviceId(j.getString("requestKey")),
                    serviceId(j.getString("reviewId")),
                    serviceId(j.getString("installationId")),
                    serviceId(j.getString("oldInstanceId")),
                    j.optionalText("newInstanceId")?.let(::serviceId),
                    ServiceBuild.from(j.getJSONObject("backend")),
                    j.getString("status"),
                    j.optionalText("reason"),
                    serviceTime(j.getString("updatedAt")),
                )
                .also {
                    require(
                        it.status in
                            listOf(
                                "accepted",
                                "draining",
                                "awaiting-restart",
                                "completed",
                                "interrupted",
                                "failed",
                            )
                    )
                    require((it.status == "completed") == (it.newInstanceId != null))
                    require(it.newInstanceId == null || it.newInstanceId != it.oldInstanceId)
                    require(
                        it.reason == null ||
                            it.reason in
                                listOf(
                                    "manager-unavailable",
                                    "shutdown-failed",
                                    "server-changed",
                                    "initiator-revoked",
                                )
                    )
                    require(it.status !in listOf("failed", "interrupted") || it.reason != null)
                }
    }
}
