package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CoroutineScope

internal class InlineWatchSession(val watch: WatchController, val commands: CheckCardController) {
    var presentation by mutableStateOf<String?>(null)
    var expanded by mutableStateOf(false)
    var intent by mutableStateOf<String?>(null)

    fun open(key: String, id: String, action: String) {
        if (watch.busy || watch.pending != null || commands.busy || commands.pending != null) return
        presentation = key
        expanded = true
        intent = action
        commands.dismissReview()
        watch.open(id)
    }
}

internal class InlineScheduleSession(val controller: ScheduleController) {
    var presentation by mutableStateOf<String?>(null)
    var expanded by mutableStateOf(false)
    var intent by mutableStateOf<String?>(null)

    fun open(key: String, id: String, action: String) {
        if (controller.busy || controller.pending != null) return
        presentation = key
        expanded = true
        intent = action
        controller.open(id)
    }
}

/** Editors and exact reviews are scoped to one canonical rule, independent of placement. */
internal class InlineRuleSessions(
    private val context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val watches = LinkedHashMap<String, InlineWatchSession>(16, 0.75f, true)
    private val schedules = LinkedHashMap<String, InlineScheduleSession>(16, 0.75f, true)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var checkSupport = false
    var generation by mutableIntStateOf(0)
        private set

    fun bind(client: FurbyApi?, id: String?, checks: Boolean = false) {
        if (api === client && installation == id && checkSupport == checks) return
        api = client
        installation = id
        checkSupport = checks
        generation++
        watches.values.forEach {
            it.watch.bind(client, id)
            it.commands.bind(client, id, checks)
        }
        schedules.values.forEach { it.controller.bind(client, id) }
        if (client == null) {
            watches.clear()
            schedules.clear()
        }
    }

    fun watch(id: String): InlineWatchSession {
        watchUuid(id)
        return watches.getOrPut(id) {
            if (watches.size >= 64) {
                val old = watches.entries.first()
                old.value.watch.bind(null, null, false)
                old.value.commands.bind(null, null, false, false)
                watches.remove(old.key)
            }
            InlineWatchSession(
                WatchController(context, scope, denied, id).also { it.bind(api, installation) },
                CheckCardController(context, scope, denied, id).also {
                    it.bind(api, installation, checkSupport)
                },
            )
        }
    }

    fun schedule(id: String): InlineScheduleSession {
        scheduleUuid(id)
        return schedules.getOrPut(id) {
            if (schedules.size >= 64) {
                val old = schedules.entries.first()
                old.value.controller.bind(null, null, false)
                schedules.remove(old.key)
            }
            InlineScheduleSession(
                ScheduleController(context, scope, denied, id).also { it.bind(api, installation) }
            )
        }
    }

    fun updated(kind: String, id: String? = null) {
        if (kind == "watch") watches.values.filter { it.expanded }.forEach { it.watch.updated(id) }
        if (kind == "schedule")
            schedules.values.filter { it.expanded }.forEach { it.controller.updated(id) }
    }
}
