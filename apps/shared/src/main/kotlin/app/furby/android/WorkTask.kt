package app.furby.android

import org.json.JSONObject

fun JSONObject.optionalText(key: String) =
    optString(key).takeUnless { it.isEmpty() || it == "null" }

data class WorkTask(
    val id: String,
    val title: String,
    val brief: String,
    val briefTruncated: Boolean,
    val delegatorId: String,
    val executorId: String,
    val threadId: String,
    val returnThreadId: String,
    val latestRunId: String?,
    val status: String,
    val reportStatus: String,
    val modelPin: String?,
    val requestedModel: String?,
    val effectiveModel: String?,
    val modelReason: String?,
    val maxSeconds: Int,
    val maxToolCalls: Int,
    val createdAt: String,
    val peer: PeerWork? = null,
    val modelBudget: RunModelBudget? = null,
    val modelSelection: TaskModelSelection? = null,
    val schedule: ScheduledTask? = null,
    val watch: WatchWork? = null,
    val pendingQuestion: ChatChoice? = null,
) {
    val displayStatus
        get() = peer?.status ?: status

    val active
        get() =
            displayStatus in
                listOf("queued", "running", "cancel_requested", "waiting", "reply_blocked")

    companion object {
        fun from(j: JSONObject) =
            WorkTask(
                j.getString("id"),
                j.getString("title"),
                j.getString("brief"),
                j.optBoolean("briefTruncated"),
                j.getString("delegatorId"),
                j.getString("executorId"),
                j.getString("threadId"),
                j.getString("returnThreadId"),
                j.optionalText("latestRunId"),
                j.getString("status"),
                j.getString("reportStatus"),
                j.optionalText("modelPin"),
                j.optionalText("requestedModel"),
                j.optionalText("effectiveModel"),
                j.optionalText("modelReason"),
                j.getInt("maxSeconds"),
                j.getInt("maxToolCalls"),
                j.getString("createdAt"),
                j.optJSONObject("peer")?.let(PeerWork::from),
                j.optJSONObject("modelPolicy")?.let(RunModelBudget::from),
                j.optJSONObject("modelSelection")?.let(TaskModelSelection::from),
                j.optJSONObject("schedule")?.let(ScheduledTask::from),
                j.optJSONObject("watch")?.let(WatchWork::from),
                j.optJSONObject("pendingQuestion")?.let(ChatChoice::from),
            )
    }
}

data class PeerWork(
    val id: String,
    val rootId: String,
    val senderId: String,
    val recipientId: String,
    val status: String,
    val replyStatus: String,
    val readOnlyReason: String,
    val rootRevision: Long = 0,
) {
    companion object {
        fun from(j: JSONObject) =
            PeerWork(
                j.getString("id"),
                j.getString("rootId"),
                j.getString("senderId"),
                j.getString("recipientId"),
                j.getString("status"),
                j.getString("replyStatus"),
                j.getString("readOnlyReason"),
                j.optLong("rootRevision"),
            )
    }
}

fun newerPeerTask(current: WorkTask?, incoming: WorkTask): WorkTask {
    if (current?.peer == null && incoming.peer == null) {
        val saved = current?.modelSelection
        return if (saved != null && saved.revision > (incoming.modelSelection?.revision ?: -1))
            incoming.copy(modelSelection = saved, modelPin = saved.modelPin)
        else incoming
    }
    val previous = current?.peer ?: return incoming
    val next = incoming.peer ?: return current
    return if (previous.rootId != next.rootId || previous.rootRevision > next.rootRevision) current
    else incoming
}

data class Coordination(
    val id: String,
    val kind: String,
    val senderId: String?,
    val recipientId: String,
    val status: String,
    val content: String,
    val sourceRunId: String?,
    val returnRunId: String?,
    val channel: String? = null,
    val peerRootId: String? = null,
    val peerThreadId: String? = null,
) {
    companion object {
        fun from(j: JSONObject) =
            Coordination(
                j.getString("id"),
                j.getString("kind"),
                j.optionalText("senderId"),
                j.getString("recipientId"),
                j.getString("status"),
                j.getString("content"),
                j.optionalText("sourceRunId"),
                j.optionalText("returnRunId"),
                j.optionalText("channel"),
                j.optionalText("peerRootId"),
                j.optionalText("peerThreadId"),
            )
    }
}
