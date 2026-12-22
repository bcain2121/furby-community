package app.furby.android

import java.util.UUID
import org.json.JSONObject

internal enum class RootDestination {
    Chat,
    Activity,
    Minions,
    Files,
}

internal enum class MinionDestination {
    Chat,
    Activity,
    Files,
}

/** Existing wire names remain stable so a saved route survives an in-place update. */
internal enum class AppPage(val wire: String) {
    Workspace("workspace"),
    Setup("setup"),
    SetupAppearance("setup-appearance"),
    Profile("profile"),
    Appearance("appearance"),
    Instructions("instructions"),
    Models("models"),
    TaskModel("task-model"),
    Memory("memory"),
    Create("create"),
    Connection("connection"),
    Devices("devices"),
    Service("service"),
    Channels("channels"),
    Providers("providers"),
    Browser("browser"),
    BrowserStorage("browser-storage"),
    Environment("environment"),
    DebugHistory("debug-history"),
    Integrations("integrations"),
    Connections("connections"),
    Gmail("gmail"),
    GmailDrafts("gmail-drafts"),
    Schedules("schedules"),
    Notifications("notifications"),
    NoticeInbox("notice-inbox"),
    DirectoryAccess("directory-access"),
    Run("run"),
    Task("task"),
    Coordination("coordination"),
    Watches("watches"),
    Access("access"),
    Peers("peers"),
    Lifecycle("lifecycle"),
    Artifact("artifact"),
    Voice("voice"),
    Search("search");

    companion object {
        fun fromWire(value: String) =
            entries.firstOrNull { it.wire == value }
                ?: throw IllegalArgumentException("Unknown saved destination")
    }
}

@JvmInline
internal value class RouteId(val value: String) {
    init {
        require(runCatching { UUID.fromString(value).toString() == value }.getOrDefault(false))
    }
}

internal sealed interface AppDestination {
    val page: AppPage

    data class Page(override val page: AppPage) : AppDestination {
        init {
            require(page !in entityPages)
        }
    }

    data class Run(val id: RouteId) : AppDestination {
        override val page = AppPage.Run
    }

    data class Task(val id: RouteId, override val page: AppPage = AppPage.Task) : AppDestination {
        init {
            require(page in taskPages)
        }
    }

    data class Artifact(val versionId: RouteId) : AppDestination {
        override val page = AppPage.Artifact
    }

    data class Search(val scope: RouteId?) : AppDestination {
        override val page = AppPage.Search
    }

    data class Notices(val groupId: RouteId?) : AppDestination {
        override val page = AppPage.NoticeInbox
    }

    companion object {
        val taskPages = setOf(AppPage.Task, AppPage.TaskModel, AppPage.Coordination)
        val entityPages =
            taskPages + setOf(AppPage.Run, AppPage.Artifact, AppPage.Search, AppPage.NoticeInbox)
    }
}

internal data class MessageDestination(val messageId: RouteId, val threadId: RouteId)

/**
 * The selection behind a detail page is separate from the detail's own entity ID. A task page
 * always carries its own task as the task context, so each route has exactly one valid form and
 * leaving a task for one of its runs keeps that task.
 */
internal data class NavigationEntry(
    val destination: AppDestination = AppDestination.Page(AppPage.Workspace),
    val root: RootDestination = RootDestination.Chat,
    val local: MinionDestination = MinionDestination.Activity,
    val minionId: RouteId? = null,
    val taskContext: RouteId? = null,
    val profileId: RouteId? = null,
    val anchor: MessageDestination? = null,
) {
    init {
        require(destination !is AppDestination.Task || taskContext == destination.id)
    }

    val taskId
        get() = taskContext

    /** Opening a saved entry restores it exactly and returns to the latest messages. */
    fun applyTo(state: FurbyState) = state.copy(route = this, viewingEarlier = false)

    /**
     * A live transition. Unnamed parts keep their current value, and a detail page's ID only
     * applies on that page. An impossible route throws IllegalArgumentException.
     */
    fun moveTo(
        page: AppPage = destination.page,
        root: RootDestination = this.root,
        local: MinionDestination = this.local,
        minionId: String? = this.minionId?.value,
        taskId: String? = this.taskId?.value,
        profileId: String? = this.profileId?.value,
        runId: String? = (destination as? AppDestination.Run)?.id?.value,
        artifactVersionId: String? = (destination as? AppDestination.Artifact)?.versionId?.value,
        searchScope: String? = (destination as? AppDestination.Search)?.scope?.value,
        noticeGroupId: String? = (destination as? AppDestination.Notices)?.groupId?.value,
        messageAnchorId: String? = anchor?.messageId?.value,
        messageAnchorThreadId: String? = anchor?.threadId?.value,
    ) =
        build(
            page,
            root,
            local,
            minionId,
            taskId,
            profileId,
            runId,
            artifactVersionId,
            searchScope,
            noticeGroupId,
            messageAnchorId,
            messageAnchorThreadId,
        )

    fun available(agents: List<Agent>): Boolean =
        (minionId == null || agents.any { it.id == minionId.value && it.role == "minion" }) &&
            (profileId == null || agents.any { it.id == profileId.value }) &&
            ((destination as? AppDestination.Search)?.scope?.let { scope ->
                agents.any { it.id == scope.value }
            } != false)

    fun encode(): String =
        JSONObject()
            .put("version", 1)
            .put("root", root.name)
            .put("local", local.name)
            .put("screen", destination.page.wire)
            .put("minion", minionId?.value)
            .put("task", taskId?.value)
            .put("profile", profileId?.value)
            .put("run", (destination as? AppDestination.Run)?.id?.value)
            .put("artifact", (destination as? AppDestination.Artifact)?.versionId?.value)
            .put("searchScope", (destination as? AppDestination.Search)?.scope?.value)
            .put("noticeGroup", (destination as? AppDestination.Notices)?.groupId?.value)
            .put("anchor", anchor?.messageId?.value)
            .put("anchorThread", anchor?.threadId?.value)
            .toString()

    companion object {
        fun restore(saved: PlatformSavedState): NavigationEntry {
            return runCatching {
                saved.get<String>("navigationEntry")?.let {
                    return@runCatching decode(it) ?: NavigationEntry()
                }
                fromFields(
                    saved["screen"] ?: "workspace",
                    saved["rootTab"] ?: "Chat",
                    saved["localTab"] ?: "Activity",
                    saved["minionId"],
                    saved["taskId"],
                    saved["profileId"],
                    saved["runId"],
                    saved["artifactVersionId"],
                    saved["searchScope"],
                    saved["noticeGroupId"],
                    saved["messageAnchorId"],
                    saved["messageAnchorThreadId"],
                )
            }
                .getOrElse { NavigationEntry() }
        }

        fun decode(value: String): NavigationEntry? = runCatching {
            require(value.length <= 8192)
            val json = JSONObject(value)
            require(!json.has("version") || json.getInt("version") == 1)
            fromFields(
                json.getString("screen"),
                json.getString("root"),
                json.getString("local"),
                json.optionalText("minion"),
                json.optionalText("task"),
                json.optionalText("profile"),
                json.optionalText("run"),
                json.optionalText("artifact"),
                json.optionalText("searchScope"),
                json.optionalText("noticeGroup"),
                json.optionalText("anchor"),
                json.optionalText("anchorThread"),
            )
        }
            .getOrNull()

        private fun fromFields(
            screen: String,
            root: String,
            local: String,
            minion: String?,
            task: String?,
            profile: String?,
            run: String?,
            artifact: String?,
            search: String?,
            notices: String?,
            message: String?,
            thread: String?,
        ) =
            build(
                AppPage.fromWire(screen),
                RootDestination.valueOf(root),
                MinionDestination.valueOf(local),
                minion,
                task,
                profile,
                run,
                artifact,
                search,
                notices,
                message,
                thread,
            )

        private fun build(
            page: AppPage,
            root: RootDestination,
            local: MinionDestination,
            minion: String?,
            task: String?,
            profile: String?,
            run: String?,
            artifact: String?,
            search: String?,
            notices: String?,
            message: String?,
            thread: String?,
        ): NavigationEntry {
            val taskId = task?.let(::RouteId)
            val destination =
                when (page) {
                    AppPage.Run -> AppDestination.Run(RouteId(requireNotNull(run)))
                    AppPage.Task,
                    AppPage.TaskModel,
                    AppPage.Coordination -> AppDestination.Task(requireNotNull(taskId), page)
                    AppPage.Artifact -> AppDestination.Artifact(RouteId(requireNotNull(artifact)))
                    AppPage.Search -> AppDestination.Search(search?.let(::RouteId))
                    AppPage.NoticeInbox -> AppDestination.Notices(notices?.let(::RouteId))
                    else -> AppDestination.Page(page)
                }
            require((message == null) == (thread == null))
            return NavigationEntry(
                destination,
                root,
                local,
                minion?.let(::RouteId),
                taskId,
                profile?.let(::RouteId),
                message?.let { MessageDestination(RouteId(it), RouteId(requireNotNull(thread))) },
            )
        }
    }
}

internal class NavigationHistory(saved: List<String> = emptyList()) {
    private val entries = saved.takeLast(24).mapNotNull(NavigationEntry::decode).toMutableList()
    val canGoBack
        get() = entries.isNotEmpty()

    fun clear() = entries.clear()

    fun push(entry: NavigationEntry) {
        if (entries.lastOrNull() == entry) return
        entries.add(entry)
        if (entries.size > 24) entries.removeAt(0)
    }

    fun pop(available: (NavigationEntry) -> Boolean = { true }): NavigationEntry? {
        while (entries.isNotEmpty()) {
            val entry = entries.removeAt(entries.lastIndex)
            if (available(entry)) return entry
        }
        return null
    }

    fun discardLast() {
        if (entries.isNotEmpty()) entries.removeAt(entries.lastIndex)
    }

    fun saved() = ArrayList(entries.map(NavigationEntry::encode))
}
