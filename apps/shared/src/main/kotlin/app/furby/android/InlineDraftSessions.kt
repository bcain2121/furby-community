package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CoroutineScope

internal enum class DraftCardMode {
    Preview,
    Edit,
    Review,
    Decline,
    Receipt,
}

internal class InlineDraftSession(val controller: GmailDraftController) {
    var mode by mutableStateOf(DraftCardMode.Preview)
    var presentation by mutableStateOf<String?>(null)
    var reviewAfterRevision by mutableStateOf<Int?>(null)

    fun show(key: String, value: DraftCardMode) {
        if (controller.busy || controller.pending != null) return
        presentation = key
        mode = value
        if (value == DraftCardMode.Edit) controller.editReviewed()
    }

    fun done() {
        val c = controller
        if (c.busy || c.loading || c.pending != null || c.blocked || c.conflict) return
        if (c.changed) {
            reviewAfterRevision = (c.saved?.revision ?: return) + 1
            c.save()
        } else {
            mode = DraftCardMode.Review
            c.prepare()
        }
    }
}

/** One session per canonical draft, independent of card placement and other open editors. */
internal class InlineDraftSessions(
    private val context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val sessions = LinkedHashMap<String, InlineDraftSession>(16, 0.75f, true)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var shared = false
    var generation by mutableIntStateOf(0)
        private set

    fun bind(client: FurbyApi?, id: String?, adapter: Boolean = false) {
        if (api === client && installation == id && shared == adapter) return
        api = client
        installation = id
        shared = adapter
        generation++
        sessions.values.forEach { it.controller.bind(client, id, adapter) }
        if (client == null) sessions.clear()
    }

    fun session(id: String): InlineDraftSession {
        gmailUuid(id)
        return sessions.getOrPut(id) {
            if (sessions.size >= 128) {
                val entry = sessions.entries.first()
                entry.value.controller.bind(null, null, shared, false)
                sessions.remove(entry.key)
            }
            InlineDraftSession(
                GmailDraftController(context, scope, denied, id).also {
                    it.bind(api, installation, shared)
                }
            )
        }
    }
}
