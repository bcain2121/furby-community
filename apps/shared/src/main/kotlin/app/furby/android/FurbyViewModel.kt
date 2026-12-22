package app.furby.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.viewModelScope
import java.io.File
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

class FurbyViewModel
/**
 * Tests may supply [loadCredentials] so no platform secure store is read. It is a primary
 * constructor value, so it is set before init starts loading saved access. When present it is the
 * only source: a null result means unpaired and never falls back to the secure store.
 *
 * Tests may also supply [savedAccessApi], which builds the API client for that saved access only
 * (base, token). Production passes null and uses the standard client.
 */
internal constructor(
    application: PlatformApplication,
    private val saved: PlatformSavedState,
    credentialNamespace: String?,
    private val savedAccessApi: ((String, String) -> FurbyApi)? = null,
    private val loadCredentials: (() -> JSONObject?)?,
) : PlatformViewModel(application) {
    @JvmOverloads
    constructor(
        application: PlatformApplication,
        saved: PlatformSavedState,
        credentialNamespace: String? = null,
    ) : this(application, saved, credentialNamespace, null, null)

    val avatarImages = AvatarImages()
    internal val workTransitions = ChatWorkTransitions()
    private val launcherAppearance = LauncherAppearance(application)

    private fun syncLauncher(agent: Agent?) {
        runCatching { launcherAppearance.apply(agent) }
            .onFailure {
                state =
                    state.copy(
                        error =
                            "The saved appearance could not update the app icon. Reconnect to try again."
                    )
            }
    }

    internal var state by
        mutableStateOf(NavigationEntry.restore(saved).applyTo(FurbyState(loadingAccess = true)))
        private set

    private val credentials = Credentials(application, credentialNamespace)
    private val drafts =
        application.getSharedPreferences("local-drafts", PlatformContext.MODE_PRIVATE)
    /**
     * The current connection's desktop takeover readiness (generation + pairing that advertised
     * the exact feature). Snapshot state, so the card recomposes when it changes. Cleared whenever
     * that connection ends, so it is never stale.
     */
    private var desktopReady by mutableStateOf<DesktopReadiness?>(null)
    internal val ownerDesktop = OwnerDesktopController(viewModelScope)
    private var ownerReady: DesktopReadiness? = null

    private fun invalidateDesktop(forget: Boolean = false) {
        desktopReady = null
        ownerReady = null
        ownerDesktop.detach(forget)
    }

    private fun bindOwnerDesktop() {
        val ready = ownerReady ?: return
        val bound = OwnerDesktopConnection.bind(
            api, desktopViewerHost, state.features, ready.pairing, ready.generation,
        ) { client, host, pairing, generation ->
            ownerReady === ready && client === api && host === desktopViewerHost &&
                pairing == pairingIdentity() && generation == connectionGeneration
        }
        ownerDesktop.bind(bound, ready.pairing)
    }

    /** Replacing the API client drops the viewer host and readiness at once, before any reconnect. */
    private var api: FurbyApi? = null
        set(value) {
            val replaced = field !== value
            field = value
            if (replaced) {
                invalidateDesktop()
                desktopSurfaces.drop()
            }
        }
    private var session: JSONObject? = null
    private var eventJob: Job? = null
    private var pairingJob: Job? = null
    private val historyReads = LiveHistoryReads()
    private var messagesThread: String? = null
    private var connectionGeneration = 0
    private val routes = NavigationHistory(saved.get<ArrayList<String>>("routes").orEmpty())
    val canGoBack
        get() = routes.canGoBack

    internal val backOwner
        get() = state.route

    private val effectSequences = mutableMapOf<String, Long>()
    private var accessGeneration = 0
    private var lifecycleGeneration = 0
    private var notificationOpening = false
    private var memoryGeneration = 0
    private var memoryInspectGeneration = 0
    val files = ArtifactController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val composerFiles =
        ComposerFiles(application, drafts, viewModelScope) { reason -> forgetAccess(reason) }
    val voiceMessages =
        VoiceMessagesController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val voice =
        VoiceController(
            application,
            viewModelScope,
            { reason -> forgetAccess(reason) },
            ::useVoiceTranscript,
            sent = {
                cancelReply()
                voiceMessages.refresh()
                loadMessages()
            },
        )
    val search =
        SearchController(viewModelScope, { reason -> forgetAccess(reason) }, { rememberSearch() })
    val peers = PeerPolicyController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val intelligence =
        ModelPolicyController(application, viewModelScope, { reason -> forgetAccess(reason) }) {
            agent ->
            state =
                state.copy(
                    agents =
                        state.agents.map {
                            if (it.id == agent.id && it.revision <= agent.revision) agent else it
                        }
                )
        }
    val taskIntelligence =
        TaskModelController(application, viewModelScope, { reason -> forgetAccess(reason) }) { id ->
            loadTask(id)
        }
    val devices = DeviceController(application, viewModelScope) { reason -> forgetAccess(reason) }
    internal val minionDeletion =
        MinionDeletionController(
            application,
            viewModelScope,
            { reason -> forgetAccess(reason) },
            ::removeDeletedMinions,
        )

    val service =
        ServiceController(
            viewModelScope,
            { key -> drafts.getString(key, null) },
            { key, value ->
                check(
                    drafts
                        .edit()
                        .apply { if (value == null) remove(key) else putString(key, value) }
                        .commit()
                ) {
                    "Could not save restart recovery on this device."
                }
            },
            { reason -> forgetAccess(reason) },
            ::reconnect,
        )
    val channels =
        ChannelController(
            viewModelScope,
            { key -> drafts.getString(key, null) },
            { key, value ->
                check(
                    drafts
                        .edit()
                        .apply { if (value == null) remove(key) else putString(key, value) }
                        .commit()
                ) {
                    "Could not save delivery recovery on this device."
                }
            },
            { reason -> forgetAccess(reason) },
        )
    val environment =
        EnvironmentController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val providers =
        ProviderController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val connections =
        ConnectionController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val gmail = GmailController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val gmailDrafts =
        GmailDraftController(application, viewModelScope) { reason -> forgetAccess(reason) }
    internal val inlineServices =
        InlineServiceSessions(application, viewModelScope) { reason -> forgetAccess(reason) }
    internal val inlineDrafts =
        InlineDraftSessions(application, viewModelScope) { reason -> forgetAccess(reason) }
    val chatInteractions =
        ChatInteractionsController(
            application,
            viewModelScope,
            { reason -> forgetAccess(reason) },
        ) { thread ->
            if (state.chatThreadId == thread) loadMessages()
        }
    internal val runRetries: RunRetryController =
        RunRetryController(
            application,
            viewModelScope,
            { reason -> forgetAccess(reason) },
            observed = { run ->
                state = state.copy(runs = state.runs.filterNot { it.id == run.id } + run)
            },
            accepted = { originalId, run ->
                state = stateAfterAcceptedRetry(state, originalId, run)
                chatInteractions.refresh()
                if (state.chatThreadId == run.threadId) {
                    if (
                        state.screen == "workspace" ||
                            state.screen == "run" && state.runId == originalId
                    )
                        showRetryInChat(run)
                    else loadMessages()
                } else if (runRetryScopeAllowed(state, run)) {
                    presentLinkedRetry(run)
                }
            },
        )
    val messageCards = MessageDraftCards(viewModelScope) { reason -> forgetAccess(reason) }
    val schedules =
        ScheduleController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val watches = WatchController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val checkCards =
        CheckCardController(application, viewModelScope) { reason -> forgetAccess(reason) }
    internal val inlineRules =
        InlineRuleSessions(application, viewModelScope) { reason -> forgetAccess(reason) }
    val ruleDraftCards = RuleDraftCards(viewModelScope) { reason -> forgetAccess(reason) }
    val serverRoutes = ServerRouteController(viewModelScope, ::adoptServerRoute)
    val notifications =
        NotificationController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val notificationPolicy =
        NotificationPolicyController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val noticeInbox = NoticeInboxController(viewModelScope) { reason -> forgetAccess(reason) }
    val directoryAccess =
        DirectoryAccessController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val taskCapabilities =
        TaskCapabilityController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val triggerHandoffs =
        TriggerHandoffController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val integrations =
        IntegrationController(application, viewModelScope) { reason -> forgetAccess(reason) }
    val browser = BrowserController(viewModelScope) { reason -> forgetAccess(reason) }
    /** Local trial opt-in for the live browser viewer. Off by default; no setting exposes it. */
    @Volatile internal var liveBrowserTrialOptIn = false

    internal val browserHandoffs =
        BrowserHandoffController(
            viewModelScope,
            binding = {
                val client = api
                val thread = chatInteractions.threadId
                val pairing = pairingIdentity()
                if (
                    client == null ||
                        thread == null ||
                        pairing == null ||
                        "browser-handoff-v1" !in state.features
                )
                    null
                else
                    BrowserHandoffBinding(
                        pairing,
                        connectionGeneration,
                        thread,
                        FurbyBrowserHandoffs(client),
                        "browser-handoff-check-v1" in state.features,
                        state.features
                            .takeIf {
                                liveBrowserTrialOptIn &&
                                    "browser-live-credit-v1" in it &&
                                    "browser-handoff-v1" in it
                            }
                            ?.let { features ->
                                { chat, id, lease ->
                                    client.liveBrowserTrial(features, chat, id, lease)?.let { trial ->
                                        object : LiveRunner {
                                            override suspend fun run(
                                                present: suspend (LiveOffer) -> LiveDecision?
                                            ) = trial.use { it.run(present) }

                                            override fun close() = trial.close()
                                        }
                                    }
                                }
                            },
                    )
            },
            refresh = { chatInteractions.refresh() },
            show = { chatInteractions.showHandoff(it) },
            blocked = { desktopHandoffs.busy },
        )

    /** Viewer hosts for an attached platform surface. None by default: the legacy path is exact. */
    private val desktopSurfaces =
        DesktopSurfaceBinder { origin, surface ->
            origin.takeIf(::desktopSaveOrigin)?.let { NativeDesktopViewerHost(it, surface, viewModelScope) }
        }

    /**
     * The viewer host for the attached surface, the current API origin and the current pairing.
     * A pure read, safe from composition: it never builds or closes a host, and a stale one is
     * never returned. Null without a surface, and then the browser handoff behaves exactly as
     * before. No user setting or server value attaches a surface.
     */
    internal val desktopViewerHost: DesktopViewerHost?
        get() = desktopSurfaces.host(api?.base, pairingIdentity())

    /**
     * Attaches the platform's desktop viewer surface, or detaches it with null. Any takeover in
     * progress is dropped and the old host closed. Call from the UI thread.
     */
    internal fun attachDesktopSurface(surface: DesktopViewerSurface?) {
        if (!desktopSurfaces.attach(surface)) return
        ownerDesktop.detach()
        desktopHandoffs.reset()
        syncDesktopHost()
        bindOwnerDesktop()
    }

    /** After the API origin or pairing changed: a stale host closes at once, a current one is built. */
    private fun syncDesktopHost() = desktopSurfaces.sync(api?.base, pairingIdentity())

    internal val desktopHandoffs: DesktopHandoffCoordinator =
        DesktopHandoffCoordinator(
            viewModelScope,
            binding = {
                // Default path stays cheap: without readiness nothing else is computed.
                desktopReady?.let { ready ->
                    desktopBinding(
                        api,
                        chatInteractions.threadId,
                        pairingIdentity(),
                        desktopViewerHost,
                        ready,
                        connectionGeneration,
                    )
                }
            },
            legacyBusy = {
                browserHandoffs.pending != null ||
                    browserHandoffs.viewer != null ||
                    browserHandoffs.unconfirmedExit != null ||
                    browserHandoffs.uncertainResume != null
            },
        )

    /**
     * Which pairing this app is acting as: the installation plus a digest of this device's access
     * token. It changes with any new pairing or credential, and not when only the API client or
     * route is rebuilt, so authority never crosses a pairing change.
     */
    private fun pairingIdentity(): String? {
        val saved = session ?: return null
        if (saved.optionalText("pairingId") != null) return null
        val installation = saved.optionalText("installationId") ?: return null
        val token = saved.optionalText("token") ?: return null
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(token.toByteArray())
        return installation + ":" + digest.joinToString("") { "%02x".format(it) }
    }

    val browserStorage =
        BrowserStorageController(
            viewModelScope,
            { key -> drafts.getString(key, null) },
            { key, value ->
                check(
                    drafts
                        .edit()
                        .apply { if (value == null) remove(key) else putString(key, value) }
                        .commit()
                ) {
                    "Could not save browser cleanup recovery on this device."
                }
            },
            { reason -> forgetAccess(reason) },
        )
    val inputJournal = InputJournal(application)
    val debugHistory =
        DebugHistoryController(application, inputJournal, viewModelScope) { reason ->
            forgetAccess(reason)
        }
    val chatStops =
        ChatStopController(
            application,
            viewModelScope,
            { reason -> forgetAccess(reason) },
            inputJournal,
        ) { thread, text ->
            session?.optionalText("installationId")?.let { installation ->
                val key = "$installation:$thread"
                if (drafts.getString("draft:" + key, "")?.trim() == text) {
                    check(drafts.edit().remove("draft:" + key).remove("voice:" + key).commit()) {
                        "Could not confirm the stop command locally"
                    }
                }
                if (state.chatThreadId == thread) restoreDraft()
            }
        }
    val companionSetup =
        CompanionSetupController(
            viewModelScope,
            { key -> drafts.getString(key, null) },
            { key, value ->
                check(
                    drafts
                        .edit()
                        .apply { if (value == null) remove(key) else putString(key, value) }
                        .commit()
                ) {
                    "Could not save setup recovery on this device."
                }
            },
            { reason -> forgetAccess(reason) },
            { agent ->
                state = state.copy(agents = state.agents.filterNot { it.id == agent.id } + agent)
                syncLauncher(agent)
            },
            ::finishCompanionSetup,
        )

    private val profilePages =
        ProfilePageDispatch(
            peers,
            intelligence,
            devices,
            service,
            browserStorage,
            channels,
            providers,
            environment,
            integrations,
            connections,
            gmail,
        )

    private fun finishCompanionSetup() {
        if (state.screen !in listOf("setup", "setup-appearance")) return
        routes.clear()
        go(push = false) {
            moveTo(
                page = AppPage.Workspace,
                root = RootDestination.Chat,
                minionId = null,
                profileId = null,
                taskId = null,
                runId = null,
            )
        }
        navigation()
        restoreDraft()
        loadMessages()
        consumeNotification()
    }

    fun openSetupLook() {
        if (!companionSetup.editable) return
        go { moveTo(page = AppPage.SetupAppearance) }
        navigation()
    }

    val hasPairedAccess
        get() = session != null && session?.optionalText("pairingId") == null

    internal val installationId
        get() = session?.optionalText("installationId")

    val serverAddress
        get() = session?.optString("server") ?: PlatformInfo.defaultServer

    val defaultDeviceName
        get() = PlatformInfo.defaultDeviceName

    init {
        viewModelScope.launch { loadSavedAccess() }
    }

    private suspend fun loadSavedAccess() {
        session =
            try {
                withContext(Dispatchers.IO) {
                    val loader = loadCredentials
                    if (loader != null) loader() else credentials.load()
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                state = state.copy(error = e.message ?: "Device access could not be read securely")
                null
            }
        state = state.copy(loadingAccess = false)
        session?.let {
            val previousInstallation = saved.get<String>("navigationInstallation")
            if (
                previousInstallation != null &&
                    previousInstallation != it.optionalText("installationId")
            ) {
                routes.clear()
                state = NavigationEntry().applyTo(state)
                navigation()
            }
            state = state.copy(executionMode = serverExecutionMode(it))
            api =
                savedAccessApi?.invoke(it.getString("server"), it.getString("token"))
                    ?: FurbyApi(it.getString("server"), it.getString("token"))
            serverRoutes.bind(it, it.optionalText("publicOrigin"))
            if (hasPairedAccess) {
                inputJournal.bind(it.optionalText("installationId"))
                debugHistory.bind(api, it.optionalText("installationId"))
                if (state.screen == "debug-history") debugHistory.enter(null, true)
            }
            if (hasPairedAccess) {
                service.bind(api, it.optionalText("installationId"))
                if (state.screen == "service") service.enter()
            }
            if (hasPairedAccess) {
                channels.bind(api, it.optionalText("installationId"))
                if (state.screen == "channels") channels.enter()
            }
            if (it.optString("pairingId").isNotEmpty()) pollPairing() else reconnect()
        }
    }

    private fun navigation() {
        saved["navigationEntry"] = state.route.encode()
        session?.optionalText("installationId")?.let { saved["navigationInstallation"] = it }
        saved["rootTab"] = state.rootTab
        saved["minionId"] = state.minionId
        saved["localTab"] = state.localTab
        saved["screen"] = state.screen
        saved["profileId"] = state.profileId
        saved["runId"] = state.runId
        saved["taskId"] = state.taskId
        saved["routes"] = routes.saved()
        saved["artifactVersionId"] = state.artifactVersionId
        saved["noticeGroupId"] = state.noticeGroupId
        saved["searchScope"] = state.searchScope
        saved["messageAnchorId"] = state.messageAnchorId
        saved["messageAnchorThreadId"] = state.messageAnchorThreadId
    }

    private fun pushRoute() {
        routes.push(state.route)
    }

    /**
     * Replaces the route and any accompanying fields in one assignment. Only building the next
     * entry is guarded: an impossible route leaves the current route and history unchanged.
     */
    private fun go(
        push: Boolean = true,
        extra: FurbyState.() -> FurbyState = { this },
        next: NavigationEntry.() -> NavigationEntry,
    ): Boolean {
        val entry =
            try {
                state.route.next()
            } catch (rejected: IllegalArgumentException) {
                navigationRejected()
                return false
            }
        if (push) pushRoute()
        state = state.copy(route = entry).extra()
        return true
    }

    private fun navigationRejected() {
        state = state.copy(error = "That page is unavailable.")
    }

    private fun report(error: Throwable, finishOperation: Boolean = false) {
        if (error is CancellationException) return
        if (error is ApiFailure && error.status == 401) {
            forgetAccess(error.message ?: "Pair this device again")
            return
        }
        state =
            state.copy(
                error = error.message ?: "Something went wrong",
                busy = if (finishOperation) false else state.busy,
                connecting = false,
                errorNeedsReconnect =
                    error is java.io.IOException && error !is ApiFailure ||
                        error is ApiFailure && error.status >= 500,
            )
    }

    fun clearError() {
        state = state.copy(error = null, errorNeedsReconnect = false)
    }

    fun openNotification(installation: String, seq: Long) {
        if (
            runCatching { UUID.fromString(installation).toString() == installation }
                .getOrDefault(false) && seq in 1..999999999999999L
        ) {
            saved["notificationInstallation"] = installation
            saved["notificationSequence"] = seq
            saved.remove<String>("notificationBatch")
            if (state.connected) consumeNotification()
        }
    }

    private fun notificationIdentity(): String? {
        val installation = saved.get<String>("notificationInstallation") ?: return null
        return installation +
            ":" +
            (saved.get<String>("notificationBatch")
                ?: saved.get<Long>("notificationSequence")?.toString()
                ?: return null)
    }

    fun openNotificationBatch(installation: String, batch: String) {
        if (
            runCatching {
                gmailUuid(installation)
                gmailUuid(batch)
            }
                .isFailure
        )
            return
        saved["notificationInstallation"] = installation
        saved["notificationBatch"] = batch
        saved.remove<Long>("notificationSequence")
        if (state.connected) consumeNotification()
    }

    private fun consumeNotification() {
        if (companionSetup.required) return
        if (notificationOpening) return
        if (saved.get<String>("notificationBatch") != null) {
            consumeNotificationBatch()
            return
        }
        val target = saved.get<String>("notificationInstallation") ?: return
        val seq = saved.get<Long>("notificationSequence") ?: return
        if (target != session?.optionalText("installationId")) {
            saved.remove<String>("notificationInstallation")
            saved.remove<Long>("notificationSequence")
            state =
                state.copy(error = "That notification belongs to a different Furby installation.")
            return
        }
        val client = api ?: return
        val generation = connectionGeneration
        val identity = notificationIdentity()
        notificationOpening = true
        viewModelScope.launch {
            try {
                val item =
                    client.request(
                        "/v1/attention/$seq" +
                            noticeSourceQuery(
                                "watch-attention-v1" in state.features,
                                inAppNotices = "in-app-notices-v1" in state.features,
                            )
                    )
                if (
                    generation != connectionGeneration ||
                        target != session?.optionalText("installationId") ||
                        identity != notificationIdentity()
                )
                    return@launch
                require(item.getLong("seq") == seq)
                check(state.agents.any { it.id == item.getString("agentId") }) {
                    "The source identity is unavailable"
                }
                val source = NoticeSource.from(item)
                resolveChatAction(
                    source.targetKind,
                    source.targetId,
                    preferredThreadId = source.destination?.threadId,
                )
                if (identity == notificationIdentity()) {
                    saved.remove<String>("notificationInstallation")
                    saved.remove<Long>("notificationSequence")
                }
            } catch (e: Exception) {
                if (generation == connectionGeneration && identity == notificationIdentity())
                    report(e)
            } finally {
                notificationOpening = false
                if (
                    generation == connectionGeneration &&
                        state.connected &&
                        notificationIdentity() != null &&
                        notificationIdentity() != identity
                )
                    consumeNotification()
            }
        }
    }

    private fun consumeNotificationBatch() {
        val installation = saved.get<String>("notificationInstallation") ?: return
        val id = saved.get<String>("notificationBatch") ?: return
        if (installation != session?.optionalText("installationId")) {
            saved.remove<String>("notificationInstallation")
            saved.remove<String>("notificationBatch")
            state = state.copy(error = "That alert belongs to a different Furby installation.")
            return
        }
        val client = api ?: return
        val generation = connectionGeneration
        val identity = notificationIdentity()
        notificationOpening = true
        viewModelScope.launch {
            try {
                val page =
                    client.request(
                        "/v1/attention/deliveries/$id/items" +
                            noticeSourceQuery(
                                "watch-attention-v1" in state.features,
                                inAppNotices = "in-app-notices-v1" in state.features,
                            )
                    )
                val group = NoticeBatch.from(page.getJSONObject("batch"))
                require(group.id == id)
                val items = page.getJSONArray("items").items(NoticeSource::from)
                if (
                    generation != connectionGeneration ||
                        installation != session?.optionalText("installationId") ||
                        identity != notificationIdentity()
                )
                    return@launch
                if (group.count == 1 && items.size == 1) {
                    val source = items.single()
                    resolveChatAction(
                        source.targetKind,
                        source.targetId,
                        preferredThreadId = source.destination?.threadId,
                    )
                } else resolveChatAction("notice-group", id)
                if (identity == notificationIdentity()) {
                    saved.remove<String>("notificationInstallation")
                    saved.remove<String>("notificationBatch")
                }
            } catch (e: Exception) {
                if (generation == connectionGeneration && identity == notificationIdentity())
                    report(e)
            } finally {
                notificationOpening = false
                if (
                    generation == connectionGeneration &&
                        state.connected &&
                        notificationIdentity() != null &&
                        notificationIdentity() != identity
                )
                    consumeNotification()
            }
        }
    }

    fun pair(address: String, name: String) {
        if (state.connecting || state.loadingAccess) return
        state = state.copy(connecting = true, error = null)
        viewModelScope.launch {
            try {
                val base = FurbyApi.normalizeAddress(address)
                val client = FurbyApi(base)
                val result =
                    client.request(
                        "/v1/pairing",
                        "POST",
                        JSONObject().put("name", name.trim().ifEmpty { defaultDeviceName }),
                    )
                val mode = serverExecutionMode(result)
                state = state.copy(executionMode = mode)
                session =
                    JSONObject()
                        .put("executionMode", mode.wire)
                        .put("server", base)
                        .put("token", result.getString("token"))
                        .put("installationId", result.getString("installationId"))
                        .put("pairingId", result.getString("id"))
                        .put("code", result.getString("code"))
                credentials.save(session!!)
                api = FurbyApi(base, result.getString("token"))
                pollPairing()
            } catch (e: Exception) {
                report(e)
            }
        }
    }

    private fun pollPairing() {
        pairingJob?.cancel()
        state =
            state.copy(
                connecting = true,
                pairingCode = session?.optString("code"),
                connection = "Waiting for owner approval",
            )
        pairingJob = viewModelScope.launch {
            try {
                while (isActive) {
                    val result = api!!.request("/v1/pairing/" + session!!.getString("pairingId"))
                    when (result.getString("status")) {
                        "active" -> {
                            session!!.remove("pairingId")
                            session!!.remove("code")
                            credentials.save(session!!)
                            state = state.copy(pairingCode = null)
                            reconnect()
                            return@launch
                        }
                        "expired",
                        "revoked" ->
                            throw IllegalStateException(
                                "This pairing request expired or was revoked. Connect again."
                            )
                    }
                    delay(1500)
                }
            } catch (e: Exception) {
                report(e)
            }
        }
    }

    fun disconnect() {
        workTransitions.reset()
        browserHandoffs.reset()
        invalidateDesktop(forget = true)
        desktopHandoffs.reset()
        desktopSurfaces.drop()
        browser.bind(null)
        browserStorage.bind(null, null)
        val journalErased =
            session?.optionalText("installationId")?.let {
                runCatching {
                    inputJournal.clear(it)
                    BackgroundSettings(getApplication()).clearInstallation(it)
                }
                    .isSuccess
            } ?: true
        BackgroundConnectionService.stop(getApplication())
        connectionGeneration++
        pairingJob?.cancel()
        eventJob?.cancel()
        api?.closeStream()
        clearPrivateDrafts()
        api = null
        session = null
        val erased = credentials.clear()
        companionSetup.bind(null, null)
        avatarImages.bind(null, null)
        files.bind(null, null)
        composerFiles.bind(null, null)
        voice.bind(null, null)
        voiceMessages.bind(null, null)
        search.bind(null, null)
        peers.bind(null, null)
        intelligence.bind(null, null)
        taskIntelligence.bind(null, null)
        devices.bind(null, null)
        minionDeletion.bind(null, null)
        service.bind(null, null)
        channels.bind(null, null)
        providers.bind(null, null)
        environment.bind(null, null)
        inlineServices.bind(null, null)
        integrations.bind(null, null)
        connections.bind(null, null)
        gmail.bind(null, null)
        gmailDrafts.bind(null, null)
        inlineDrafts.bind(null, null)
        chatInteractions.bind(null, null)
        runRetries.bind(null, null)
        messageCards.bind(null, null)
        inlineRules.bind(null, null)
        ruleDraftCards.bind(null, null)
        checkCards.bind(null, null)
        schedules.bind(null, null)
        watches.bind(null, null)
        serverRoutes.bind(null, null)
        notifications.bind(null, null)
        notificationPolicy.bind(null, null)
        noticeInbox.bind(null, null)
        directoryAccess.bind(null, null)
        taskCapabilities.bind(null, null)
        triggerHandoffs.bind(null, null)
        chatStops.bind(null, null)
        inputJournal.bind(null)
        debugHistory.bind(null, null)
        saved.keys().filter { it.startsWith("chatViewport:") }.forEach { saved.remove<String>(it) }
        saved.remove<String>("fileBrowsers")
        saved.remove<String>("fileInstallation")
        saved.remove<String>("searchBrowsers")
        saved.remove<String>("searchInstallation")
        routes.clear()
        saved.remove<String>("notificationInstallation")
        saved.remove<String>("notificationBatch")
        saved.remove<Long>("notificationSequence")
        saved.remove<Boolean>("directNoticeGroup")
        effectSequences.clear()
        state =
            FurbyState(
                error =
                    if (!erased)
                        "Local access storage could not be erased. Revoke this phone from the server."
                    else if (!journalErased)
                        "Phone debug history could not be erased. Clear this app’s local data if needed."
                    else null
            )
        messagesThread = null
        historyReads.invalidate()
        navigation()
    }

    private fun forgetAccess(reason: String) {
        disconnect()
        state = state.copy(error = reason, connection = "Access needs pairing")
    }

    private fun clearPrivateDrafts() {
        val installation = session?.optString("installationId") ?: return
        val edit = drafts.edit()
        drafts.all.keys.filter { it.contains(installation) }.forEach { edit.remove(it) }
        edit.apply()
        File(getApplication<PlatformApplication>().filesDir, "appearance-drafts")
            .listFiles()
            ?.filter { it.name.startsWith(installation + "-") }
            ?.forEach { it.delete() }
    }

    private fun adoptServerRoute(next: JSONObject) {
        val original =
            session ?: throw IllegalStateException("Reconnect before changing this device’s route")
        require(
            next.getString("installationId") == original.getString("installationId") &&
                next.getString("token") == original.getString("token")
        ) {
            "This phone’s access changed"
        }
        credentials.save(next)
        api?.closeStream()
        session = next
        serverRoutes.bind(next, next.optionalText("publicOrigin"))
        api = FurbyApi(next.getString("server"), next.getString("token"))
        reconnect()
        BackgroundConnectionService.refresh(getApplication(), next.getString("installationId"))
    }

    fun reconnect() {
        if (api == null) return
        browserHandoffs.connectionChanged()
        desktopHandoffs.connectionChanged()
        workTransitions.beginStream(null)
        eventJob?.cancel()
        api?.closeStream()
        val generation = ++connectionGeneration
        invalidateDesktop()
        state = state.copy(connecting = true, error = null, connection = "Connecting")
        eventJob = viewModelScope.launch {
            var backoff = 1000L
            while (isActive) {
                workTransitions.beginStream(null)
                var connectionStep = "checking Furby’s address"
                try {
                    val client = api ?: return@launch
                    // The pairing this capabilities request is made for.
                    val desktopPairing = pairingIdentity()
                    state = state.copy(connection = "Checking Furby’s address")
                    val caps = client.request("/v1/capabilities")
                    val mode = serverExecutionMode(caps)
                    val features = checkedCapabilityFeatures(caps, session!!.getString("installationId"))
                    val installationId = caps.getString("installationId")
                    val publicOrigin =
                        caps.optionalText("publicOrigin")?.let {
                            FurbyApi.normalizeAddress(it).also { origin ->
                                require(origin.startsWith("https://")) {
                                    "The server advertised an invalid HTTPS route"
                                }
                            }
                        }
                    if (session!!.optionalText("publicOrigin") != publicOrigin) {
                        val next =
                            JSONObject(session.toString())
                                .put("publicOrigin", publicOrigin ?: JSONObject.NULL)
                        credentials.save(next)
                        session = next
                    }
                    if (session!!.optString("executionMode") != mode.wire) {
                        val next = JSONObject(session.toString()).put("executionMode", mode.wire)
                        credentials.save(next)
                        session = next
                    }
                    serverRoutes.bind(session, publicOrigin)
                    avatarImages.bind(client, installationId)
                    files.bind(client, installationId)
                    composerFiles.bind(client, installationId)
                    voice.bind(client, installationId)
                    voiceMessages.bind(client, installationId, "voice-messages-v1" in features)
                    search.bind(client, installationId)
                    peers.bind(client, installationId)
                    intelligence.bind(client, installationId)
                    taskIntelligence.bind(client, installationId)
                    devices.bind(client, installationId, "pairing-enrollment-v1" in features)
                    if ("service-admin-v1" in features)
                        service.bind(
                            client,
                            installationId,
                            if ("service-reader-10" in features) 10
                            else if ("trigger-handoff-v1" in features) 9
                            else if ("minion-deletion-v1" in features) 8 else 7,
                        )
                    else service.bind(null, null)
                    channels.bind(
                        client,
                        installationId,
                        "telegram-channel-v1" in features,
                        "telegram-delivery-controls-v1" in features,
                    )
                    providers.bind(client, installationId)
                    environment.bind(client, installationId)
                    inlineServices.bind(client, installationId)
                    integrations.bind(client, installationId)
                    connections.bind(client, installationId)
                    gmail.bind(client, installationId)
                    gmailDrafts.bind(client, installationId, "message-drafts-v1" in features)
                    inlineDrafts.bind(client, installationId, "message-drafts-v1" in features)
                    // A rebuilt connection never inherits an open browser view or its authority.
                    browserHandoffs.connectionChanged()
                    desktopHandoffs.connectionChanged()
                    syncDesktopHost()
                    chatInteractions.bind(
                        client,
                        installationId,
                        "chat-interactions-v1" in features,
                        "chat-owner-actions-v1" in features,
                        chatOptInKinds(features),
                        pairingIdentity(),
                    )
                    runRetries.bind(client, installationId)
                    minionDeletion.bind(client, installationId, "minion-deletion-v1" in features)
                    messageCards.bind(client, installationId, "message-drafts-v1" in features)
                    ruleDraftCards.bind(client, installationId, "rule-drafts-v1" in features)
                    checkCards.bind(client, installationId, "chat-check-controls-v1" in features)
                    inlineRules.bind(client, installationId, "chat-check-controls-v1" in features)
                    schedules.bind(client, installationId)
                    watches.bind(client, installationId)
                    notifications.bind(client, installationId)
                    notificationPolicy.bind(
                        client,
                        installationId,
                        "attention-policy-v1" in features,
                    )
                    noticeInbox.bind(
                        client,
                        installationId,
                        "watch-attention-v1" in features,
                        "in-app-notices-v1" in features,
                    )
                    directoryAccess.bind(client, installationId)
                    taskCapabilities.bind(
                        client,
                        installationId,
                        TASK_CAPABILITY_FEATURE in features,
                    )
                    triggerHandoffs.bind(
                        client,
                        installationId,
                        TRIGGER_HANDOFF_FEATURE in features,
                    )
                    browser.bind(
                        if ("camoufox-browser-v1" in features) client else null,
                        "browser-start-progress-v1" in features,
                    )
                    if ("browser-storage-v1" in features)
                        browserStorage.bind(client, installationId)
                    else browserStorage.bind(null, null)
                    inputJournal.bind(installationId)
                    debugHistory.bind(client, installationId, "debug-history-v1" in features)
                    chatStops.bind(client, installationId, "debug-history-v1" in features)
                    connectionStep = "confirming this device"
                    state = state.copy(connection = "Confirming this device")
                    client.request("/v1/session/refresh", "POST")
                    connectionStep = "loading your conversations"
                    state = state.copy(connection = "Loading your conversations")
                    val snapshot = client.request("/v1/snapshot")
                    if (generation != connectionGeneration) return@launch
                    val snapshotAgents = snapshot.getJSONArray("agents").items(Agent::from)
                    val setupRaw =
                        if ("companion-setup-v1" in features)
                            snapshot.getJSONObject("companionSetup")
                        else null
                    val setupRecord = setupRaw?.let { CompanionSetupRecord.from(it) }
                    if (setupRecord != null)
                        require(
                            setupRecord.installationId == caps.getString("installationId") &&
                                snapshotAgents.singleOrNull { it.role == "companion" } ==
                                    setupRecord.agent
                        ) {
                            "The setup record does not match this installation’s Companion. Reconnect to load it again."
                        }
                    // Readiness belongs to this connection only: the same client, pairing and
                    // generation that issued the capabilities request, checked after every suspension.
                    desktopReady =
                        if (client === api && generation == connectionGeneration && desktopPairing != null &&
                            desktopPairing == pairingIdentity()
                        )
                            desktopReadiness(features, generation, desktopPairing)
                        else null
                    ownerReady = if (client === api && generation == connectionGeneration &&
                        desktopPairing != null && desktopPairing == pairingIdentity() &&
                        OwnerDesktopFeature in features && DesktopTakeoverFeature !in features
                    ) DesktopReadiness(generation, desktopPairing) else null
                    state =
                        state.copy(
                            connected = true,
                            connecting = false,
                            connection = "Connected",
                            error = null,
                            agents = snapshotAgents,
                            tasks = snapshot.optJSONArray("tasks")?.items(WorkTask::from).orEmpty(),
                            runs = snapshot.getJSONArray("runs").items(Run::from),
                            cursor = snapshot.getLong("cursor"),
                            progress =
                                snapshot
                                    .optJSONObject("progress")
                                    ?.let { j ->
                                        j.keys().asSequence().associateWith { j.getString(it) }
                                    }
                                    .orEmpty(),
                            features = features,
                            executionMode = mode,
                            voiceReady = caps.optJSONObject("voice")?.optBoolean("ready") == true,
                        )
                    bindOwnerDesktop()
                    syncLauncher(state.companion)
                    if (!state.route.available(state.agents)) {
                        routes.clear()
                        state =
                            NavigationEntry()
                                .applyTo(state)
                                .copy(
                                    error =
                                        "The saved identity is no longer available. Your drafts remain saved to their original conversations."
                                )
                        navigation()
                    }
                    if ("companion-setup-v1" in state.features) {
                        if (setupRecord!!.required) {
                            routes.clear()
                            go(push = false) {
                                moveTo(
                                    page =
                                        if (state.screen == "setup-appearance")
                                            AppPage.SetupAppearance
                                        else AppPage.Setup,
                                    root = RootDestination.Chat,
                                    minionId = null,
                                    profileId = null,
                                    taskId = null,
                                    runId = null,
                                )
                            }
                            navigation()
                        }
                        companionSetup.bind(client, installationId)
                        companionSetup.acceptServer(setupRaw)
                    } else {
                        companionSetup.bind(null, null)
                        if (state.screen in listOf("setup", "setup-appearance")) {
                            go(push = false) { moveTo(page = AppPage.Workspace) }
                            navigation()
                        }
                    }
                    restoreDraft()
                    // Back online: read again any handoff card whose Resume or exit is uncertain.
                    browserHandoffs.recheck()
                    loadMessages()
                    if (saved.get<String>("fileInstallation") == caps.getString("installationId"))
                        files.restoreBrowsers(saved["fileBrowsers"])
                    search.restore(
                        if (
                            saved.get<String>("searchInstallation") ==
                                caps.getString("installationId")
                        )
                            saved["searchBrowsers"]
                        else
                            drafts.getString(
                                "search-navigation:" + caps.getString("installationId"),
                                null,
                            )
                    )
                    if (state.screen == "search") search.enter(state.searchScope)
                    if (state.screen == "artifact") state.artifactVersionId?.let { files.open(it) }
                    if (
                        state.screen == "workspace" &&
                            (state.rootTab == "Files" && state.minionId == null ||
                                state.minionId != null && state.localTab == "Files")
                    )
                        files.enter(state.minionId)
                    state.taskId?.let { loadTask(it) }
                    if (state.screen == "access") loadAccess()
                    profilePages.resumeAfterReconnect(
                        AppPage.fromWire(state.screen),
                        state.features,
                        state.profile,
                    )
                    if (state.screen == "task-model" && "task-model-v1" in state.features)
                        state.task?.let { taskIntelligence.enter(it) }
                    if (state.screen == "debug-history") {
                        debugHistory.refresh()
                        debugHistory.refreshPhone()
                    }
                    if (state.screen == "gmail-drafts" && "gmail-drafts-v1" in state.features)
                        state.recipient?.let {
                            gmailDrafts.resume(
                                if (it.role == "companion") null else it.id,
                                it.mainThreadId,
                            )
                        }
                    if (state.screen == "schedules" && "schedules-v1" in state.features)
                        schedules.resume()
                    if (state.screen == "watches" && "watch-analysis-v1" in state.features)
                        watches.resume()
                    if (state.screen == "notifications" && "attention-v1" in state.features) {
                        notifications.enter()
                        notificationPolicy.enter()
                    }
                    if (state.screen == "notice-inbox" && "attention-policy-v1" in state.features) {
                        state.noticeGroupId?.let { noticeInbox.open(it) } ?: noticeInbox.list()
                    }
                    if ("directory-access-v1" in state.features) directoryAccess.refresh()
                    consumeNotification()
                    if (state.screen == "lifecycle") loadLifecycle()
                    state.runId?.let { loadEffects(it) }
                    backoff = 1000
                    try {
                        client.watchEvents(
                            state.cursor,
                            receive = { event ->
                                withContext(Dispatchers.Main.immediate) {
                                    if (generation == connectionGeneration) applyEvent(event)
                                }
                            },
                            replayBoundary = { boundary ->
                                withContext(Dispatchers.Main.immediate) {
                                    if (generation == connectionGeneration)
                                        workTransitions.beginStream(boundary)
                                }
                            },
                        )
                    } finally {
                        if (generation == connectionGeneration) workTransitions.beginStream(null)
                    }
                    if (generation != connectionGeneration) return@launch
                    state = state.copy(connection = "Reconnecting")
                    search.connectionLost()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (generation != connectionGeneration) return@launch
                    if (e is ApiFailure && e.status == 401) {
                        forgetAccess(e.message ?: "Pair this device again")
                        return@launch
                    }
                    val reason =
                        if (
                            e is java.net.SocketTimeoutException ||
                                e.message?.contains("timeout", ignoreCase = true) == true
                        )
                            "Timed out while $connectionStep. Your pairing is kept."
                        else e.message
                    state =
                        state.copy(connecting = false, connection = "Reconnecting", error = reason)
                    search.connectionLost()
                }
                if (generation != connectionGeneration) return@launch
                // The event stream is gone: an open browser view closes and parks before backoff.
                invalidateDesktop()
                browserHandoffs.connectionChanged()
                desktopHandoffs.connectionChanged()
                state = state.copy(retryAt = System.currentTimeMillis() + backoff)
                delay(backoff)
                if (generation == connectionGeneration) state = state.copy(retryAt = null)
                backoff = (backoff * 2).coerceAtMost(15000)
            }
        }
    }

    private fun applyEvent(event: JSONObject) {
        val frame = EventFrame.from(event)
        val seq = frame.seq
        if (seq <= state.cursor) return
        state = state.copy(cursor = seq)
        val data = frame.data ?: return
        if (
            state.screen == "debug-history" &&
                frame.type in listOf("debug.input", "run.accepted", "run.updated")
        ) {
            debugHistory.refresh()
            debugHistory.refreshPhone()
        }
        when (frame.type) {
            "notification-route.updated" ->
                if (state.screen == "notifications") notifications.enter()
            "notification-policy.updated" ->
                if (state.screen == "notifications") notificationPolicy.enter()
            "environment.updated" -> {
                inlineServices.updated()
                chatInteractions.refresh()
                if (state.screen in listOf("environment", "workspace", "task"))
                    environment.refresh()
            }
            "directory.requested",
            "directory.updated" -> {
                if ("directory-access-v1" in state.features) directoryAccess.refresh()
                chatInteractions.refresh()
            }
            "schedule.updated" -> {
                inlineRules.updated("schedule", data.optionalText("id"))
                if (chatInteractions.cards.any { it.kind == "rule-draft" })
                    chatInteractions.refresh()
                if (state.screen == "schedules") schedules.updated(data.optionalText("id"))
                if (
                    ruleDraftCards.items.any {
                        it.kind == "schedule" && it.ruleId == data.optionalText("id")
                    }
                )
                    ruleDraftCards.refresh()
            }
            "watch.updated" -> {
                inlineRules.updated("watch", data.optionalText("id"))
                if (chatInteractions.cards.any { it.kind == "rule-draft" })
                    chatInteractions.refresh()
                if (state.screen == "watches") watches.updated(data.optionalText("id"))
                if (
                    ruleDraftCards.items.any {
                        it.kind == "watch" && it.ruleId == data.optionalText("id")
                    }
                )
                    ruleDraftCards.refresh()
            }
            "custom_card.updated",
            "chat.updated" -> {
                if (event.optionalText("threadId") == state.chatThreadId) {
                    data.optionalText("deletedMessageId")?.let { deletedId ->
                        state =
                            state.copy(
                                pendingDeleteMessage =
                                    state.pendingDeleteMessage?.takeUnless { it.id == deletedId },
                                replyingTo =
                                    state.replyingTo?.takeUnless { it.id == deletedId },
                                replyingToThreadId =
                                    if (state.replyingTo?.id == deletedId) null
                                    else state.replyingToThreadId,
                                messages =
                                    state.messages
                                        .filterNot { it.id == deletedId }
                                        .map { m ->
                                            if (m.replyTo?.messageId == deletedId)
                                                m.copy(
                                                    replyTo =
                                                        m.replyTo.copy(
                                                            deleted = true,
                                                            excerpt = "",
                                                        )
                                                )
                                            else m
                                        },
                            )
                    }
                    chatInteractions.refresh()
                    loadMessages()
                } else if (
                    "chat-owner-actions-v1" in state.features &&
                        state.recipient?.role == "companion"
                )
                    chatInteractions.refresh()
            }
            "chat.recents.updated" -> chatInteractions.refresh()
            "rule-draft.created" ->
                if (
                    data.optionalText("threadId") == state.chatThreadId ||
                        "chat-owner-actions-v1" in state.features &&
                            state.recipient?.role == "companion"
                )
                    ruleDraftCards.refresh()
            "gmail.authorization" ->
                if (state.screen == "gmail") {
                    gmail.refresh()
                    if (gmail.setup?.id == data.getString("id")) gmail.observe()
                }
            "gmail.draft",
            "gmail.action" -> {
                chatInteractions.refresh()
                messageCards.refresh()
                if (state.screen == "gmail-drafts") gmailDrafts.refresh()
            }
            "extension.updated" -> if (state.screen == "integrations") integrations.loadExtensions()
            "integration.updated" -> {
                chatInteractions.refresh()
                if (state.screen == "integrations") integrations.refresh()
            }
            "connection.updated" -> {
                inlineServices.connectionsUpdated()
                chatInteractions.refresh()
                if (state.screen == "connections") connections.refresh()
            }
            "connection.operation" ->
                if (state.screen == "connections") {
                    connections.refresh()
                    if (connections.operation?.id == data.getString("id")) connections.observe()
                }
            "provider.updated" -> {
                if (state.screen == "providers") providers.refresh()
                if (state.screen == "models") intelligence.refresh()
            }
            "pairing-window.updated" -> if (state.screen == "devices") devices.enrollment.refresh()
            "device.updated" -> if (state.screen == "devices") devices.updated(data.getString("id"))
            "service.command.updated" -> service.updated(data.getString("requestKey"))
            "browser.storage.updated" ->
                if (state.screen == "browser-storage") browserStorage.enter()
            "telegram.delivery.controlled" ->
                if (state.screen == "channels" || channels.unresolved)
                    channels.updated(data.getString("requestKey"))
            "voice.updated" -> {
                voiceMessages.refresh()
                if (voice.draft?.job?.id == data.optString("id")) voice.resume()
                if (!state.viewingEarlier) loadMessages()
            }
            "attachment.revoked" ->
                if (event.optionalText("threadId") == state.chatThreadId) loadMessages()
            "artifact.created" ->
                if (
                    state.screen in listOf("workspace", "artifact") &&
                        (state.rootTab == "Files" && state.minionId == null ||
                            state.minionId != null && state.localTab == "Files")
                )
                    files.load()
            "access.updated" -> if (state.screen == "access") loadAccess()
            "peer-link.updated" -> if (state.screen == "peers") peers.updated(data.getString("id"))
            "model-policy.updated" -> {
                if (state.screen == "models" && intelligence.agent?.id == data.getString("agentId"))
                    intelligence.refresh()
                if (
                    state.screen == "task-model" &&
                        taskIntelligence.agent?.id == data.getString("agentId")
                )
                    taskIntelligence.refresh()
            }
            "peer.updated",
            "peer.request.saved" -> {
                loadTasks()
                state.taskId?.let { loadTask(it) }
            }
            "file.effect" -> {
                val effect = FileEffect.from(data)
                effectSequences[effect.id] = seq
                if (effectSequences.size > 5000)
                    effectSequences.remove(effectSequences.keys.first())
                cacheEffects(
                    effect.runId,
                    state.effects[effect.runId].orEmpty().filterNot { it.id == effect.id } + effect,
                )
            }
            "companion-setup.completed" ->
                if ("companion-setup-v1" in state.features) companionSetup.acceptServer(data)
            "agent.deleted" -> {
                removeDeletedMinions(
                    data.getJSONArray("agentIds").let { a ->
                        (0 until a.length()).map { apiRecordId(a.getString(it)) }.toSet()
                    }
                )
            }
            "agent.created",
            "agent.updated" -> {
                val agent = Agent.from(data)
                companionSetup.identityUpdated(agent)
                state = state.copy(agents = state.agents.filterNot { it.id == agent.id } + agent)
                syncLauncher(agent)
                if (state.screen == "peers") peers.identityUpdated(agent.id)
                if (state.screen == "models" && intelligence.agent?.id == agent.id)
                    intelligence.refresh()
                if (state.screen == "task-model" && taskIntelligence.agent?.id == agent.id)
                    taskIntelligence.refresh()
                if (state.screen == "lifecycle" && state.profile?.id == agent.id) loadLifecycle()
                if (state.screen == "schedules") schedules.loadCatalog()
                if (state.screen == "watches") watches.loadCatalog()
            }
            "run.accepted",
            "run.updated" -> {
                val incoming = Run.from(data)
                val run = incoming.withKnownRetryOf(state.runs.find { it.id == incoming.id })
                if (
                    run.origin == "return" &&
                        run.status == "completed" &&
                        state.runs.any { it.id == run.id && it.active } &&
                        liveWorkVisible(run.threadId)
                )
                    workTransitions.offer("result:" + run.id, seq)
                val all = state.runs.filterNot { it.id == run.id } + run
                state =
                    state.copy(
                        runs = (all.filter { it.active } + all.takeLast(100)).distinctBy { it.id },
                        sendEcho = state.sendEcho?.acceptedBy(run),
                        tasks =
                            state.tasks.map { task ->
                                if (task.id == run.taskId && run.threadId == task.threadId)
                                    task.copy(
                                        latestRunId = run.id,
                                        status = run.status,
                                        requestedModel = run.requestedModel,
                                        effectiveModel = run.model,
                                        modelReason = run.modelReason,
                                        modelBudget = run.modelBudget,
                                        reportStatus =
                                            if (task.latestRunId != run.id) "none"
                                            else task.reportStatus,
                                    )
                                else task
                            },
                    )
                if (run.threadId == state.chatThreadId) refreshFromWorkEvent(run.threadId)
                if (!run.active && "chat-owner-actions-v1" in state.features)
                    chatInteractions.refresh()
                if (state.screen == "lifecycle" && state.profile?.id == run.agentId) loadLifecycle()
            }
            "task.created",
            "task.updated" -> {
                val task = WorkTask.from(data)
                if (
                    frame.type == "task.created" &&
                        state.tasks.none { it.id == task.id } &&
                        liveWorkVisible(task.returnThreadId)
                )
                    workTransitions.offer("handoff:" + task.id, seq)
                state =
                    state.copy(
                        tasks = (state.tasks.filterNot { it.id == task.id } + task).takeLast(210)
                    )
                if (state.taskId == task.id) loadTask(task.id)
                if (state.screen == "task-model" && taskIntelligence.task?.id == task.id)
                    taskIntelligence.refresh()
                if (task.returnThreadId == state.chatThreadId) refreshFromWorkEvent(task.returnThreadId)
            }
            "run.delta" ->
                state =
                    state.copy(
                        runs =
                            state.runs.map {
                                if (it.id == event.optString("runId"))
                                    it.copy(output = it.output + data.getString("text"))
                                else it
                            }
                    )
            "memory.updated" -> if (state.screen == "memory") loadMemories()
            "run.progress" -> {
                val id = event.getString("runId")
                val label = data.getString("label")
                if (label.length in 1..80)
                    state =
                        state.copy(
                            progress =
                                (state.progress + (id to label)).filterKeys { key ->
                                    state.runs.any { it.id == key && it.active }
                                }
                        )
            }
            "run.tool" -> {
                val id = event.getString("runId")
                val entries =
                    (state.tools[id].orEmpty() +
                            (data.getString("name") + " · " + data.getString("phase")))
                        .takeLast(64)
                state = state.copy(tools = state.tools + (id to entries))
            }
        }
    }

    private fun liveWorkVisible(thread: String): Boolean {
        val visible = ConversationVisibility.snapshot()
        return state.connected &&
            !state.viewingEarlier &&
            state.chatThreadId == thread &&
            visible != null &&
            visible.thread == thread &&
            visible.installation == installationId
    }

    private fun draftKey(thread: String) = session!!.getString("installationId") + ":" + thread

    private fun restoreDraft() {
        val thread = state.chatThreadId ?: return
        composerFiles.enter(thread)
        voiceMessages.enter(thread)
        voice.resume()
        chatStops.enter(thread, state.recipient)
        chatInteractions.enter(thread)
        desktopHandoffs.chatEntered(thread)
        runRetries.enter(thread)
        messageCards.enter(thread)
        ruleDraftCards.enter(
            thread,
            if ("chat-owner-actions-v1" in state.features && state.recipient?.role == "companion")
                state.agents
                    .filter { it.id == state.recipient?.id || it.parentId == state.recipient?.id }
                    .map { it.id }
                    .toSet()
            else emptySet(),
        )
        if (
            "environment-v1" in state.features &&
                state.screen in listOf("workspace", "task") &&
                environment.agentId != state.recipient?.id
        )
            state.recipient?.let { environment.enter(it.id) }
        state =
            state.copy(
                draft = drafts.getString("draft:" + draftKey(thread), "") ?: "",
                pendingSend = drafts.contains("pending:" + draftKey(thread)),
                voiceInDraft = drafts.contains("voice:" + draftKey(thread)),
            )
    }

    fun editDraft(text: String) {
        val thread = state.chatThreadId ?: return
        if (protectedAuthInput(text)) {
            state =
                state.copy(
                    error =
                        "Use the protected sign-in form in Connections or Provider setup. The authorization URL was not added to this chat."
                )
            return
        }
        drafts.edit().putString("draft:" + draftKey(thread), text).apply()
        state = state.copy(draft = text)
    }

    fun openVoice() {
        val agent = state.recipient ?: return
        val thread = state.chatThreadId ?: return
        voice.open(agent, thread, state.taskId)
        go { moveTo(page = AppPage.Voice) }
        navigation()
    }

    fun voicePermissionDenied() {
        state =
            state.copy(
                error =
                    "Microphone permission is off. Enable it in Android app settings when you want to record."
            )
    }

    fun startVoiceMessage() {
        val agent = state.recipient ?: return
        val thread = state.chatThreadId ?: return
        if ("voice-messages-v1" !in state.features) {
            state = state.copy(error = "Update the Furby server to send voice messages directly.")
            return
        }
        if (!state.voiceReady || agent.status != "active" || voice.draft != null) return
        val replyId =
            state.replyingTo
                ?.takeIf {
                    state.replyingToThreadId == thread &&
                        "chat-message-replies-v1" in state.features
                }
                ?.id
        voice.open(agent, thread, state.taskId)
        voice.start(message = true, replyToMessageId = replyId)
    }

    fun removeVoiceLink() {
        val thread = state.chatThreadId ?: return
        if (state.pendingSend) return
        drafts.edit().remove("voice:" + draftKey(thread)).commit()
        restoreDraft()
    }

    private fun useVoiceTranscript(clip: VoiceDraft, job: VoiceJob, text: String) {
        val agent =
            state.agents.find { it.id == clip.agentId }
                ?: throw IllegalStateException("Reconnect to load this recipient")
        val key = draftKey(clip.threadId)
        require(!drafts.contains("pending:" + key)) {
            "Resolve this conversation’s pending message first"
        }
        require(!drafts.contains("voice:" + key)) {
            "Send the existing voice draft before adding another"
        }
        val existing = drafts.getString("draft:" + key, "").orEmpty()
        val combined = if (existing.isBlank()) text else existing.trimEnd() + "\n" + text
        require(!protectedAuthInput(combined)) {
            "Use the protected sign-in form for authorization callbacks. This was not added to chat."
        }
        require(combined.length <= 32000) {
            "The combined message exceeds 32,000 characters. Shorten its draft first"
        }
        check(
            drafts
                .edit()
                .putString("draft:" + key, combined)
                .putString(
                    "voice:" + key,
                    JSONObject().put("id", job.id).put("revision", job.revision).toString(),
                )
                .commit()
        ) {
            "Could not save the reviewed voice draft"
        }
        if (clip.taskId != null) {
            routes.clear()
            openTask(clip.taskId)
        } else {
            routes.clear()
            go(push = false) {
                moveTo(
                    page = AppPage.Workspace,
                    root =
                        if (agent.role == "companion") RootDestination.Chat
                        else RootDestination.Minions,
                    minionId = if (agent.role == "minion") agent.id else null,
                    local = MinionDestination.Chat,
                    profileId = null,
                    runId = null,
                    taskId = null,
                )
            }
            navigation()
            restoreDraft()
            loadMessages()
        }
    }

    fun selectRoot(tab: String) {
        if (RootDestination.entries.none { it.name == tab }) return navigationRejected()
        routes.clear()
        go(push = false) {
            moveTo(
                root = RootDestination.valueOf(tab),
                minionId = null,
                page = AppPage.Workspace,
                profileId = null,
                runId = null,
                taskId = null,
            )
        }
        navigation()
        restoreDraft()
        loadMessages()
        if (tab == "Activity") loadTasks()
    }

    fun openMinion(agent: Agent) {
        if (
            agent.role != "minion" || state.agents.none { it.id == agent.id && it.role == "minion" }
        )
            return
        if (
            !go(extra = { copy(messages = emptyList()) }) {
                moveTo(
                    minionId = agent.id,
                    local = MinionDestination.Activity,
                    page = AppPage.Workspace,
                    profileId = null,
                    runId = null,
                    taskId = null,
                )
            }
        )
            return
        navigation()
        restoreDraft()
        loadMessages()
        loadTasks()
    }

    fun selectLocal(tab: String) {
        if (!go(push = false) { moveTo(local = MinionDestination.valueOf(tab)) }) return
        navigation()
        if (tab == "Chat") loadMessages()
    }

    fun openProfile(id: String? = state.recipient?.id) {
        if (id == null || state.agents.none { it.id == id }) return
        if (
            !go(
                extra = {
                    copy(
                        memories = emptyList(),
                        memoryCurrent = null,
                        memoryQuery = "",
                        memoryKind = "all",
                        memoryOrigin = null,
                        memoryNext = null,
                        memoryEarlier = false,
                    )
                }
            ) {
                moveTo(profileId = id, page = AppPage.Profile)
            }
        )
            return
        navigation()
    }

    fun openGmailDrafts(agentId: String? = null) {
        val agent = if (agentId == null) state.companion else state.agents.find { it.id == agentId }
        if (agent == null) return
        val scope = agent.id.takeIf { agent.role == "minion" }
        saved["directDraft"] = false
        go {
            moveTo(
                page = AppPage.GmailDrafts,
                root = if (scope == null) RootDestination.Chat else RootDestination.Minions,
                minionId = scope,
                taskId = null,
                runId = null,
                profileId = null,
            )
        }
        navigation()
        gmailDrafts.enter(scope, agent.mainThreadId)
        if ("gmail-auth-v1" in state.features) gmail.refresh()
    }

    fun openMessageDraft(card: MessageDraftCard, review: Boolean = false) {
        if (gmailDrafts.busy) return
        openGmailDrafts(if (state.companion?.id == card.draft.agentId) null else card.draft.agentId)
        saved["directDraft"] = true
        gmailDrafts.open(card.draft.id, review, card.draft.revision)
    }

    fun openDraftSource(draft: GmailDraftRecord) {
        draft.taskId?.let {
            openTask(it)
            return
        }
        val owner = state.agents.find { it.id == draft.agentId } ?: return
        go(extra = { copy(messages = emptyList()) }) {
            moveTo(
                page = AppPage.Workspace,
                root =
                    if (owner.role == "companion") RootDestination.Chat
                    else RootDestination.Minions,
                minionId = if (owner.role == "minion") owner.id else null,
                local = MinionDestination.Chat,
                taskId = null,
                runId = null,
                profileId = null,
            )
        }
        navigation()
        restoreDraft()
        loadMessages()
    }

    fun openNoticeHistory() {
        go { moveTo(page = AppPage.NoticeInbox, noticeGroupId = null) }
        saved["directNoticeGroup"] = false
        navigation()
        noticeInbox.list()
    }

    fun openNoticeGroup(id: String) {
        gmailUuid(id)
        val outside = state.screen != "notice-inbox"
        val direct = outside || saved.get<Boolean>("directNoticeGroup") == true
        if (!go(push = outside) { moveTo(page = AppPage.NoticeInbox, noticeGroupId = id) }) return
        saved["directNoticeGroup"] = direct
        navigation()
        noticeInbox.open(id, replace = true)
    }

    fun openNoticeSource(source: NoticeSource) {
        openChatActionAt(source.targetKind, source.targetId, source.destination?.threadId)
    }

    fun openDirectoryRequest(id: String) {
        openChatAction("directory", id)
    }

    fun openKeySetup(request: KeySetup) {
        openChatAction("key-setup", request.id)
    }

    private var chatActionRequest = 0

    fun openChatAction(kind: String, id: String) = openChatActionAt(kind, id, null)

    private fun openChatActionAt(kind: String, id: String, preferredThreadId: String?) {
        gmailUuid(id)
        val request = ++chatActionRequest
        viewModelScope.launch {
            try {
                resolveChatAction(kind, id, request, preferredThreadId)
            } catch (e: Exception) {
                if (request == chatActionRequest) report(e)
            }
        }
    }

    private suspend fun resolveChatAction(
        kind: String,
        id: String,
        request: Int? = null,
        preferredThreadId: String? = null,
    ) {
        val client = api ?: return
        val generation = connectionGeneration
        val preferred = (preferredThreadId ?: state.chatThreadId)?.let { "&threadId=$it" }.orEmpty()
        val value =
            client.request(
                "/v1/chat-actions/resolve?kind=$kind&id=$id$preferred" +
                    chatIncludeQuery(chatOptInKinds(state.features), false)
            )
        if (generation != connectionGeneration || request != null && request != chatActionRequest)
            return
        val thread = gmailUuid(value.getString("threadId"))
        val card = ChatCardPost.from(value.getJSONObject("card"))
        require(
            card.threadId == thread &&
                value.getJSONObject("source").getString("id") == id &&
                value.getJSONObject("source").getString("kind") == kind
        )
        if (
            state.chatThreadId != thread ||
                state.screen !in listOf("workspace", "task") ||
                state.screen == "workspace" &&
                    (if (state.minionId == null) state.rootTab else state.localTab) != "Chat"
        ) {
            val agent =
                state.agents.find { it.mainThreadId == thread }
                    ?: throw IllegalStateException("The source conversation is unavailable")
            if (
                !go(
                    extra = {
                        copy(messages = emptyList(), viewingEarlier = false, nextBefore = null)
                    }
                ) {
                    moveTo(
                        page = AppPage.Workspace,
                        root =
                            if (agent.role == "companion") RootDestination.Chat
                            else RootDestination.Minions,
                        minionId = if (agent.role == "minion") agent.id else null,
                        local = MinionDestination.Chat,
                        taskId = null,
                        runId = null,
                        profileId = null,
                        messageAnchorId = null,
                        messageAnchorThreadId = null,
                    )
                }
            )
                return
            navigation()
            restoreDraft()
            loadMessages()
        }
        chatInteractions.showResolved(card, kind, id)
        state = state.copy(actionAnchorKey = chatActionRowKey(card), actionAnchorThreadId = thread)
        navigation()
    }

    fun openComposioProjectSetup() {
        val owner = state.companion ?: return
        go { moveTo(page = AppPage.Environment, profileId = owner.id) }
        navigation()
        environment.enter(owner.id)
    }

    fun openScreen(screen: String) {
        val page = AppPage.fromWire(screen)
        require(page !in AppDestination.entityPages)
        go { moveTo(page = page) }
        navigation()
        profilePages.enterFresh(page, state.features, state.profile)
        if (screen == "memory") loadMemories()
        if (screen == "access") loadAccess()
        if (screen == "lifecycle") loadLifecycle()
    }

    private fun removeDeletedMinions(ids: Set<String>) {
        minionDeletion.identitiesDeleted(ids)
        val minions =
            state.agents.filter { it.role == "minion" && it.id in ids }.map { it.id }.toSet()
        if (minions.isEmpty()) return
        val selected =
            state.minionId in minions ||
                state.profileId in minions ||
                state.task?.executorId in minions ||
                state.runs.find { it.id == state.runId }?.agentId in minions
        routes.clear()
        state =
            state.copy(
                agents = state.agents.filterNot { it.id in minions },
                runs = state.runs.filterNot { it.agentId in minions },
                tasks =
                    state.tasks.filterNot { it.executorId in minions || it.delegatorId in minions },
                lifecycle = state.lifecycle?.takeUnless { it.agent.id in minions },
            )
        if (selected) selectRoot("Minions") else navigation()
        chatInteractions.refresh()
        loadTasks()
    }

    fun loadLifecycle() {
        val agent = state.profile ?: return
        val client = api ?: return
        val connection = connectionGeneration
        val request = ++lifecycleGeneration
        viewModelScope.launch {
            try {
                val value =
                    AgentLifecycle.from(client.request("/v1/agents/" + agent.id + "/lifecycle"))
                if (
                    connection == connectionGeneration &&
                        request == lifecycleGeneration &&
                        state.screen == "lifecycle" &&
                        state.profile?.id == agent.id &&
                        (state.profile?.revision ?: 0) <= value.agent.revision
                )
                    state =
                        state.copy(
                            lifecycle = value,
                            agents =
                                state.agents.map { if (it.id == agent.id) value.agent else it },
                        )
            } catch (e: Exception) {
                if (connection == connectionGeneration) report(e)
            }
        }
    }

    fun setLifecycle(agent: Agent, status: String) = operation {
        val client = api ?: return@operation
        val connection = connectionGeneration
        try {
            val updated =
                Agent.from(
                    client.request(
                        "/v1/agents/" + agent.id,
                        "PATCH",
                        JSONObject().put("revision", agent.revision).put("status", status),
                    )
                )
            if (connection == connectionGeneration)
                state =
                    state.copy(
                        agents =
                            state.agents.map {
                                if (it.id == agent.id && it.revision <= updated.revision) updated
                                else it
                            }
                    )
        } finally {
            if (
                connection == connectionGeneration &&
                    state.screen == "lifecycle" &&
                    state.profile?.id == agent.id
            )
                loadLifecycle()
        }
    }

    fun stopIdentity(agent: Agent, includeQueued: Boolean) = operation {
        val client = api ?: return@operation
        val connection = connectionGeneration
        val cursor = state.cursor
        try {
            val result =
                client.request(
                    "/v1/agents/" + agent.id + "/stop",
                    "POST",
                    JSONObject()
                        .put("revision", agent.revision)
                        .put("includeQueued", includeQueued),
                )
            if (connection == connectionGeneration && cursor == state.cursor) {
                val runs = result.getJSONArray("runs").items(Run::from)
                state =
                    state.copy(
                        runs = state.runs.filterNot { old -> runs.any { it.id == old.id } } + runs
                    )
            }
        } finally {
            if (
                connection == connectionGeneration &&
                    state.screen == "lifecycle" &&
                    state.profile?.id == agent.id
            )
                loadLifecycle()
        }
    }

    internal fun canRetryInCurrentChat(run: Run) =
        state.connected &&
            !state.connecting &&
            state.connection == "Connected" &&
            runRetryScopeAllowed(state, run)

    private fun presentLinkedRetry(run: Run) {
        val client = api ?: return
        val thread = state.chatThreadId ?: return
        val generation = connectionGeneration
        val destination = state.route
        if (state.recipient?.role != "companion" || !runRetryScopeAllowed(state, run)) return
        viewModelScope.launch {
            try {
                val card = readRetryInConversation(client, run, thread)
                if (
                    generation != connectionGeneration ||
                        state.chatThreadId != thread ||
                        chatInteractions.threadId != thread ||
                        state.route != destination ||
                        !runRetryScopeAllowed(state, run)
                )
                    return@launch
                // Preserve the current composer, anchors and bottom-follow choice.
                chatInteractions.showResolved(card, "run", run.id)
            } catch (error: Exception) {
                if (
                    generation == connectionGeneration &&
                        state.chatThreadId == thread &&
                        state.route == destination &&
                        runRetryScopeAllowed(state, run) &&
                        error !is CancellationException
                )
                    report(error)
            }
        }
    }

    internal fun showSavedRetry(run: Run) {
        val id = runRetries.view(run.id).retryRunId ?: run.recovery?.retryRunId ?: return
        openChatAction("run", id)
    }

    internal fun showRetryInChat(run: Run) {
        val agent =
            state.agents.find { it.id == run.agentId && it.mainThreadId == run.threadId } ?: return
        if (
            state.screen != "workspace" ||
                if (agent.role == "companion") state.rootTab != "Chat" || state.minionId != null
                else state.minionId != agent.id || state.localTab != "Chat"
        ) {
            if (agent.role == "companion") selectRoot("Chat")
            else {
                if (state.minionId != agent.id || state.screen != "workspace") openMinion(agent)
                selectLocal("Chat")
            }
        }
        runRetries.showLatest(run.threadId)
        loadMessages()
    }

    fun openRun(id: String) {
        if (!go { moveTo(runId = id, page = AppPage.Run) }) return
        navigation()
        val client = api ?: return
        val generation = connectionGeneration
        loadEffects(id)
        viewModelScope.launch {
            try {
                val full = Run.from(client.request("/v1/runs/" + id))
                require(full.id == id) { "The returned run does not match the selected result." }
                if (generation == connectionGeneration && state.runId == id)
                    state = state.copy(runs = state.runs.filterNot { it.id == id } + full)
            } catch (e: Exception) {
                if (generation == connectionGeneration && state.runId == id) report(e)
            }
        }
    }

    fun openDebugHistory(agentId: String? = null, phoneOnly: Boolean = false) {
        go { moveTo(page = AppPage.DebugHistory) }
        navigation()
        debugHistory.enter(agentId, phoneOnly)
    }

    fun openArtifact(id: String) {
        if (!go { moveTo(page = AppPage.Artifact, artifactVersionId = id) }) return
        navigation()
    }

    fun openSearch(agentId: String?) {
        if (agentId != null && state.agents.none { it.id == agentId }) return
        if (!go { moveTo(page = AppPage.Search, searchScope = agentId) }) return
        navigation()
        search.enter(agentId)
    }

    private fun rememberSearch() {
        val installation = session?.optionalText("installationId") ?: return
        val navigation = search.saved()
        saved["searchBrowsers"] = navigation
        saved["searchInstallation"] = installation
        drafts.edit().putString("search-navigation:" + installation, navigation).apply()
    }

    fun openSearchHit(hit: SearchHit) {
        if (hit.kind == "file") {
            hit.artifactVersionId?.let(::openArtifact)
            return
        }
        val agent = state.agents.find { it.id == hit.agentId } ?: return
        if (
            !go(
                extra = { copy(messages = emptyList(), viewingEarlier = false, nextBefore = null) }
            ) {
                moveTo(
                    page = if (hit.taskId != null) AppPage.Task else AppPage.Workspace,
                    root =
                        if (agent.role == "companion") RootDestination.Chat
                        else RootDestination.Minions,
                    minionId = if (agent.role == "minion") agent.id else null,
                    local = MinionDestination.Chat,
                    taskId = hit.taskId,
                    runId = null,
                    profileId = null,
                    artifactVersionId = null,
                    messageAnchorId = hit.messageId,
                    messageAnchorThreadId = if (hit.messageId != null) hit.threadId else null,
                )
            }
        )
            return
        navigation()
        restoreDraft()
        if (hit.taskId != null) loadTask(hit.taskId) else loadMessages()
    }

    fun selectArtifactVersion(id: String) {
        go(push = false) { moveTo(artifactVersionId = id) }
        navigation()
    }

    fun rememberFileBrowser() {
        saved["fileBrowsers"] = files.savedBrowsers()
        saved["fileInstallation"] = session?.optString("installationId")
    }

    fun openArtifactSource(file: ArtifactRecord) {
        file.taskId?.let {
            openTask(it)
            return
        }
        val agent = state.agents.find { it.id == file.agentId } ?: return
        go(extra = { copy(messages = emptyList()) }) {
            moveTo(
                page = AppPage.Workspace,
                root =
                    if (agent.role == "companion") RootDestination.Chat
                    else RootDestination.Minions,
                minionId = if (agent.role == "minion") agent.id else null,
                local = MinionDestination.Chat,
                taskId = null,
                runId = null,
                profileId = null,
                artifactVersionId = null,
            )
        }
        navigation()
        restoreDraft()
        loadMessages()
    }

    private fun accessKey() =
        "access-create:" + session!!.getString("installationId") + ":" + state.profile!!.id

    fun loadAccess() {
        val agent = state.profile ?: return
        val client = api ?: return
        val generation = connectionGeneration
        val requestGeneration = ++accessGeneration
        state = state.copy(pendingAccess = drafts.contains(accessKey()))
        viewModelScope.launch {
            try {
                val grants =
                    client
                        .request("/v1/workspace-access?agentId=" + agent.id)
                        .getJSONArray("grants")
                        .items(WorkspaceGrant::from)
                if (
                    generation == connectionGeneration &&
                        requestGeneration == accessGeneration &&
                        state.profile?.id == agent.id
                )
                    state = state.copy(grants = grants)
            } catch (e: Exception) {
                report(e)
            }
        }
    }

    fun saveAccess(fields: JSONObject?, retry: Boolean = false) = operation {
        val agent = state.profile ?: return@operation
        val key = accessKey()
        val pending = drafts.getString(key, null)?.let(::JSONObject)
        val payload =
            if (retry) pending ?: return@operation
            else {
                val fresh = fields ?: return@operation
                if (pending != null) {
                    val comparable = JSONObject(pending.toString()).apply { remove("requestKey") }
                    require(comparable.toString() == fresh.toString()) {
                        "Retry the saved access change before submitting different access."
                    }
                }
                pending
                    ?: JSONObject(fresh.toString()).put("requestKey", UUID.randomUUID().toString())
            }
        require(payload.getString("agentId") == agent.id) {
            "Access target changed. Reopen its profile."
        }
        check(drafts.edit().putString(key, payload.toString()).commit()) {
            "Could not save access for a safe retry"
        }
        state = state.copy(pendingAccess = true)
        try {
            api!!.request("/v1/workspace-access", "POST", payload)
        } catch (error: ApiFailure) {
            if (error.status in listOf(400, 413, 422)) {
                drafts.edit().remove(key).commit()
                state = state.copy(pendingAccess = false)
            }
            throw error
        }
        drafts.edit().remove(key).apply()
        state = state.copy(pendingAccess = false)
        loadAccess()
    }

    fun revokeAccess(grant: WorkspaceGrant) = operation {
        api!!.request(
            "/v1/workspace-access/" + grant.id,
            "DELETE",
            JSONObject().put("revision", grant.revision),
        )
        loadAccess()
    }

    private fun loadEffects(id: String) {
        if ("file-effects" !in state.features) return
        val client = api ?: return
        val generation = connectionGeneration
        val cursor = state.cursor
        viewModelScope.launch {
            try {
                val effects =
                    client
                        .request("/v1/runs/" + id + "/file-effects")
                        .getJSONArray("effects")
                        .items(FileEffect::from)
                if (generation != connectionGeneration) return@launch
                val newer =
                    state.effects[id].orEmpty().filter { (effectSequences[it.id] ?: 0) > cursor }
                cacheEffects(id, effects.filterNot { e -> newer.any { it.id == e.id } } + newer)
            } catch (e: Exception) {
                report(e)
            }
        }
    }

    fun reconcileEffect(effect: FileEffect) = operation {
        val saved =
            FileEffect.from(api!!.request("/v1/file-effects/" + effect.id + "/reconcile", "POST"))
        cacheEffects(
            saved.runId,
            state.effects[saved.runId].orEmpty().map { if (it.id == saved.id) saved else it },
        )
    }

    private fun cacheEffects(id: String, values: List<FileEffect>) {
        state =
            state.copy(
                effects =
                    (state.effects.filterKeys { it != id } + (id to values.takeLast(100)))
                        .entries
                        .toList()
                        .takeLast(20)
                        .associate { it.toPair() }
            )
    }

    fun openTask(id: String) {
        if (
            !go(extra = { copy(messages = emptyList(), coordination = emptyList()) }) {
                moveTo(page = AppPage.Task, taskId = id, runId = null, profileId = null)
            }
        )
            return
        navigation()
        restoreDraft()
        loadTask(id)
    }

    fun openTaskModel() {
        val task = state.task ?: return
        if (task.peer != null || task.watch != null) return
        go { moveTo(page = AppPage.TaskModel) }
        navigation()
        if ("task-model-v1" in state.features) taskIntelligence.enter(task)
    }

    fun openSchedules(agentId: String?) {
        if (schedules.busy) return
        go { moveTo(page = AppPage.Schedules) }
        navigation()
        schedules.enter(agentId)
    }

    fun openWatches(agentId: String? = null) {
        if (watches.busy) return
        go { moveTo(page = AppPage.Watches) }
        navigation()
        watches.enter(agentId)
    }

    fun openWatch(id: String) {
        if (watches.busy) return
        watchUuid(id)
        go { moveTo(page = AppPage.Watches) }
        navigation()
        watches.enter(null)
        watches.open(id)
    }

    fun openWatchDraft(id: String) {
        if (gmailDrafts.busy) return
        watchUuid(id)
        saved["directDraft"] = true
        gmailDrafts.open(id)
    }

    fun openSchedule(id: String) {
        if (schedules.busy) return
        go { moveTo(page = AppPage.Schedules) }
        navigation()
        schedules.enter(state.minionId)
        schedules.open(id)
    }

    private fun loadTask(id: String) {
        val client = api ?: return
        val generation = connectionGeneration
        viewModelScope.launch {
            try {
                val incoming = WorkTask.from(client.request("/v1/tasks/" + id))
                require(incoming.id == id) {
                    "The returned work thread does not match the selected thread."
                }
                if (generation != connectionGeneration) return@launch
                val task = newerPeerTask(state.tasks.find { it.id == id }, incoming)
                state = state.copy(tasks = state.tasks.filterNot { it.id == id } + task)
                if (state.taskId == id) {
                    restoreDraft()
                    loadMessages()
                    if (state.screen == "coordination") loadCoordination()
                }
            } catch (e: Exception) {
                report(e)
            }
        }
    }

    fun loadTasks(older: Boolean = false) {
        val client = api ?: return
        val generation = connectionGeneration
        val before = if (older) state.nextTasksBefore ?: return else null
        viewModelScope.launch {
            try {
                val page = client.request("/v1/tasks" + (before?.let { "?before=" + it } ?: ""))
                if (generation != connectionGeneration) return@launch
                val tasks =
                    page.getJSONArray("tasks").items(WorkTask::from).map {
                        newerPeerTask(state.tasks.find { old -> old.id == it.id }, it)
                    }
                state =
                    state.copy(
                        tasks =
                            (tasks +
                                    state.tasks.filter {
                                        (it.active || it.id == state.taskId) &&
                                            tasks.none { fresh -> fresh.id == it.id }
                                    })
                                .distinctBy { it.id },
                        nextTasksBefore = page.optionalText("nextBefore"),
                    )
            } catch (e: Exception) {
                report(e)
            }
        }
    }

    fun openCoordination() {
        if (
            !go(extra = { copy(coordination = emptyList()) }) {
                moveTo(page = AppPage.Coordination)
            }
        )
            return
        navigation()
        loadCoordination()
    }

    fun loadCoordination(older: Boolean = false) {
        val id = state.taskId ?: return
        val client = api ?: return
        val generation = connectionGeneration
        val before = if (older) state.nextCoordinationBefore ?: return else null
        viewModelScope.launch {
            try {
                val page =
                    client.request(
                        "/v1/tasks/" +
                            id +
                            "/coordination" +
                            (before?.let { "?before=" + it } ?: "")
                    )
                if (generation != connectionGeneration || state.taskId != id) return@launch
                state =
                    state.copy(
                        coordination = page.getJSONArray("messages").items(Coordination::from),
                        nextCoordinationBefore = page.optionalText("nextBefore"),
                    )
            } catch (e: Exception) {
                report(e)
            }
        }
    }

    fun stopTask() = operation {
        val id = state.taskId ?: return@operation
        val task = WorkTask.from(api!!.request("/v1/tasks/" + id + "/stop", "POST"))
        state = state.copy(tasks = state.tasks.filterNot { it.id == id } + task)
    }

    fun returnToMainChat() {
        val task = state.task ?: return
        val owner = state.agents.find { it.mainThreadId == task.returnThreadId } ?: return
        routes.clear()
        go(push = false) {
            moveTo(
                root =
                    if (owner.role == "companion") RootDestination.Chat
                    else RootDestination.Minions,
                minionId = if (owner.role == "minion") owner.id else null,
                local = MinionDestination.Chat,
                page = AppPage.Workspace,
                taskId = null,
                runId = null,
                profileId = null,
            )
        }
        navigation()
        restoreDraft()
        loadMessages()
    }

    /** Controllers resolve their own editor/review pages before the app pops a destination. */
    private fun consumeInternalBack(page: AppPage): Boolean =
        when (page) {
            AppPage.Notifications -> notificationPolicy.back()
            AppPage.NoticeInbox -> {
                val direct = saved.get<Boolean>("directNoticeGroup") == true && !noticeInbox.busy
                val consumed = noticeInbox.back()
                if (consumed && !direct) {
                    go(push = false) { moveTo(noticeGroupId = null) }
                    navigation()
                }
                if (direct) saved["directNoticeGroup"] = false
                consumed && !direct
            }
            AppPage.DebugHistory -> debugHistory.back()
            AppPage.DirectoryAccess -> directoryAccess.back()
            AppPage.TaskModel -> taskIntelligence.back()
            AppPage.GmailDrafts -> {
                val direct =
                    saved.get<Boolean>("directDraft") == true &&
                        !gmailDrafts.busy &&
                        gmailDrafts.review == null &&
                        gmailDrafts.action == null &&
                        !gmailDrafts.picking
                val consumed = gmailDrafts.back()
                if (direct) saved["directDraft"] = false
                consumed && !direct
            }
            AppPage.Schedules -> schedules.back()
            AppPage.Watches -> watches.back()
            else -> profilePages.consumeBack(page)
        }

    fun back() {
        if (browserHandoffs.viewer != null) {
            browserHandoffs.leave()
            return
        }
        if (state.screen == "setup") return
        if (state.screen == "setup-appearance") {
            routes.clear()
            go(push = false) { moveTo(page = AppPage.Setup) }
            navigation()
            return
        }
        if (consumeInternalBack(AppPage.fromWire(state.screen))) return
        if (state.screen == "voice") voice.background()
        val previous = routes.pop { it.available(state.agents) }
        if (previous != null) state = previous.applyTo(state)
        else
            go(push = false) {
                when {
                    taskId != null &&
                        destination.page in listOf(AppPage.Run, AppPage.Coordination) ->
                        moveTo(page = AppPage.Task)
                    taskId != null ->
                        moveTo(page = AppPage.Workspace, taskId = null, profileId = null)
                    destination.page == AppPage.Profile ->
                        moveTo(page = AppPage.Workspace, profileId = null)
                    destination.page !in listOf(AppPage.Workspace, AppPage.Create, AppPage.Run) ->
                        moveTo(page = AppPage.Profile)
                    destination.page != AppPage.Workspace ->
                        moveTo(page = AppPage.Workspace, taskId = null)
                    minionId != null ->
                        moveTo(
                            minionId = null,
                            root = RootDestination.Minions,
                            local = MinionDestination.Activity,
                            page = AppPage.Workspace,
                        )
                    else -> moveTo(root = RootDestination.Chat)
                }
            }
        navigation()
        restoreDraft()
        loadMessages()
        state.taskId?.let { loadTask(it) }
        if (state.screen == "search") search.enter(state.searchScope)
        profilePages.restoreAfterBack(AppPage.fromWire(state.screen), state.features)
        if (state.screen == "schedules" && "schedules-v1" in state.features) schedules.resume()
        if (state.screen == "watches" && "watch-analysis-v1" in state.features) watches.resume()
    }

    private fun refreshFromWorkEvent(thread: String?) {
        if (thread == null || state.viewingEarlier) return
        if (!historyReads.joinHint(thread, connectionGeneration)) loadMessages()
    }

    fun loadMessages(older: Boolean = false, aroundMessageId: String? = null) {
        val thread = state.chatThreadId ?: return
        if (messagesThread != thread) {
            messagesThread = thread
            state =
                state.copy(
                    messages = emptyList(),
                    nextBefore = null,
                    historyLoading = false,
                    viewingEarlier = false,
                    replyingTo = null,
                    replyingToThreadId = null,
                    pendingDeleteMessage = null,
                    deletingMessageId = null,
                    highlightedMessageId = null,
                )
        }
        if (state.messageAnchorThreadId != thread)
            go(push = false) { moveTo(messageAnchorId = null, messageAnchorThreadId = null) }
        if (state.actionAnchorThreadId != thread)
            state = state.copy(actionAnchorKey = null, actionAnchorThreadId = null)
        if (state.replyingToThreadId != thread && state.replyingTo != null)
            state = state.copy(replyingTo = null, replyingToThreadId = null)
        if (older && (state.historyLoading || state.nextBefore == null)) return
        if (!older && aroundMessageId == null && state.viewingEarlier) return
        val before = if (older) state.nextBefore else null
        val around = aroundMessageId ?: if (!older) state.messageAnchorId else null
        val read = historyReads.begin(thread, connectionGeneration, !older && around == null)
        val client = api
        state = state.copy(historyLoading = true)
        viewModelScope.launch {
            try {
                val result =
                    client!!.request(
                        "/v1/threads/" +
                            thread +
                            "/messages" +
                            (before?.let { "?before=" + it }
                                ?: around?.let { "?around=" + it }
                                ?: "")
                    )
                if (historyReads.current(read, state.chatThreadId, connectionGeneration)) {
                    val page = result.getJSONArray("messages").items(Message::from)
                    // Older history is an explicit bounded page, separate from the live window.
                    state =
                        state.copy(
                            messages = page,
                            historyLoading = false,
                            viewingEarlier = older || around != null,
                            sendEcho =
                                state.sendEcho?.reconciled(state.runs)?.takeUnless {
                                    it.threadId != thread || it.deliveredIn(page)
                                },
                            nextBefore =
                                result.optString("nextBefore").takeUnless {
                                    it.isEmpty() || it == "null"
                                },
                        )
                }
            } catch (e: Exception) {
                if (historyReads.current(read, state.chatThreadId, connectionGeneration)) {
                    state = state.copy(historyLoading = false)
                    report(e)
                } else if (
                    read.connection == connectionGeneration && e is ApiFailure && e.status == 401
                ) {
                    report(e)
                }
            } finally {
                if (historyReads.finish(read, state.chatThreadId, connectionGeneration) && isActive)
                    loadMessages()
            }
        }
    }

    private fun viewportKey(thread: String) =
        "chatViewport:" + session?.optionalText("installationId") + ":" + thread

    internal fun chatViewport(thread: String) =
        saved.get<String>(viewportKey(thread))?.let(ChatViewportSnapshot::from)

    internal fun saveChatViewport(thread: String, position: ChatViewportSnapshot) {
        if (
            session?.optionalText("installationId") != null &&
                (state.agents.any { it.mainThreadId == thread } ||
                    state.tasks.any { it.threadId == thread })
        )
            saved[viewportKey(thread)] = position.json()
    }

    internal fun clearActionAnchor() {
        if (state.actionAnchorKey != null || state.actionAnchorThreadId != null) {
            state = state.copy(actionAnchorKey = null, actionAnchorThreadId = null)
        }
    }

    internal fun clearMessageHighlight() {
        if (state.highlightedMessageId != null) {
            state = state.copy(highlightedMessageId = null)
        }
    }

    fun startReply(message: Message) {
        val thread = state.chatThreadId ?: return
        if ("chat-message-replies-v1" !in state.features) return
        if (message.role !in listOf("user", "assistant", "guidance")) return
        state = state.copy(replyingTo = message, replyingToThreadId = thread, error = null)
    }

    fun cancelReply() {
        if (state.replyingTo != null || state.replyingToThreadId != null) {
            state = state.copy(replyingTo = null, replyingToThreadId = null)
        }
    }

    fun jumpToMessage(messageId: String) {
        val thread = state.chatThreadId ?: return
        val rowKey = "message:$messageId"
        if (state.messages.any { it.id == messageId }) {
            state =
                state.copy(
                    actionAnchorKey = rowKey,
                    actionAnchorThreadId = thread,
                    highlightedMessageId = messageId,
                )
        } else {
            state =
                state.copy(
                    actionAnchorKey = rowKey,
                    actionAnchorThreadId = thread,
                    highlightedMessageId = messageId,
                )
            loadMessages(aroundMessageId = messageId)
        }
    }

    fun askDeleteMessage(message: Message) {
        if ("chat-message-delete-v1" !in state.features) return
        if (message.role !in listOf("user", "assistant", "guidance")) return
        if (message.runId != null && state.runs.any { it.id == message.runId && it.active }) {
            state =
                state.copy(
                    error = "Wait for this reply to finish before deleting this message."
                )
            return
        }
        state = state.copy(pendingDeleteMessage = message, error = null)
    }

    fun dismissDeleteMessage() {
        if (state.deletingMessageId == null && state.pendingDeleteMessage != null) {
            state = state.copy(pendingDeleteMessage = null)
        }
    }

    fun confirmDeleteMessage() {
        val message = state.pendingDeleteMessage ?: return
        val thread = state.chatThreadId ?: return
        val client = api ?: return
        if (state.deletingMessageId != null) return
        val generation = connectionGeneration
        val requestKey = UUID.randomUUID().toString()
        state = state.copy(deletingMessageId = message.id, error = null)
        viewModelScope.launch {
            try {
                client.request(
                    "/v1/threads/$thread/chat/messages/${message.id}/delete",
                    "POST",
                    JSONObject().put("requestKey", requestKey),
                )
                if (generation != connectionGeneration) return@launch
                state =
                    state.copy(
                        pendingDeleteMessage = null,
                        deletingMessageId = null,
                        replyingTo =
                            state.replyingTo?.takeUnless { it.id == message.id },
                        replyingToThreadId =
                            if (state.replyingTo?.id == message.id) null
                            else state.replyingToThreadId,
                        messages =
                            state.messages
                                .filterNot { it.id == message.id }
                                .map { m ->
                                    if (m.replyTo?.messageId == message.id)
                                        m.copy(
                                            replyTo =
                                                m.replyTo.copy(deleted = true, excerpt = "")
                                        )
                                    else m
                                },
                    )
                if (state.chatThreadId == thread && !state.viewingEarlier) loadMessages()
            } catch (e: Exception) {
                if (generation != connectionGeneration) return@launch
                state = state.copy(pendingDeleteMessage = null, deletingMessageId = null)
                report(e)
            }
        }
    }

    fun latestMessages() {
        state =
            state.copy(
                actionAnchorKey = null,
                actionAnchorThreadId = null,
                highlightedMessageId = null,
            )
        state.chatThreadId?.let { saved.remove<String>(viewportKey(it)) }
        go(push = false, extra = { copy(viewingEarlier = false) }) {
            moveTo(messageAnchorId = null, messageAnchorThreadId = null)
        }
        navigation()
        loadMessages()
    }

    fun send(retry: Boolean = false) {
        val agent = state.recipient ?: return
        if (state.busy || composerFiles.preparing || composerFiles.transferring) return
        val thread = state.chatThreadId ?: return
        val key = draftKey(thread)
        if (!retry && isChatStop(state.draft) && composerFiles.selections(thread).isEmpty()) {
            if (state.pendingSend && state.runs.none { it.threadId == thread && it.active }) {
                state =
                    state.copy(
                        error = "Reconnect to check the pending message before stopping its work."
                    )
                return
            }
            chatStops.stop(thread, state.runs, state.draft.trim(), agent)
            return
        }
        val previous = drafts.getString("pending:" + key, null)?.let(::JSONObject)
        val content = if (retry) previous?.getString("text") ?: return else state.draft.trim()
        if (protectedAuthInput(content)) {
            state =
                state.copy(
                    error =
                        "Use the protected sign-in form. This authorization input cannot be sent to a conversation."
                )
            return
        }
        val selected =
            if (retry)
                previous
                    ?.optJSONArray("attachmentVersionIds")
                    ?.let { ids -> (0 until ids.length()).map { ids.getString(it) } }
                    .orEmpty()
            else composerFiles.selections(thread).map { it.id }
        if (content.isEmpty() && selected.isEmpty()) return
        if (content.length > 32000) {
            state = state.copy(error = "Messages can contain up to 32,000 characters.")
            return
        }
        val previousFiles =
            previous
                ?.optJSONArray("attachmentVersionIds")
                ?.let { ids -> (0 until ids.length()).map { ids.getString(it) } }
                .orEmpty()
        val voiceSource =
            if (retry) previous?.optJSONObject("voiceSource")
            else drafts.getString("voice:" + key, null)?.let(::JSONObject)
        val activeReply =
            if (retry) null
            else
                state.replyingTo?.takeIf {
                    state.replyingToThreadId == thread &&
                        "chat-message-replies-v1" in state.features
                }
        val replyToMessageId =
            if (retry) previous?.optionalText("replyToMessageId")
            else activeReply?.id
        if (
            previous != null &&
                (previous.getString("text") != content ||
                    previousFiles != selected ||
                    previous.optJSONObject("voiceSource")?.toString() != voiceSource?.toString() ||
                    previous.optionalText("replyToMessageId") != replyToMessageId)
        ) {
            state =
                state.copy(
                    error = "Resolve the pending message with Retry before sending a different one."
                )
            return
        }
        val payload =
            previous
                ?: JSONObject()
                    .put("text", content)
                    .put("requestKey", UUID.randomUUID().toString())
                    .apply {
                        if (selected.isNotEmpty())
                            put("attachmentVersionIds", org.json.JSONArray(selected))
                        if (voiceSource != null) put("voiceSource", voiceSource)
                        if (replyToMessageId != null) put("replyToMessageId", replyToMessageId)
                    }
        if (payload.toString().toByteArray(Charsets.UTF_8).size > 65536) {
            state =
                state.copy(error = "This message is too large to send. Shorten it and try again.")
            return
        }
        if (!drafts.edit().putString("pending:" + key, payload.toString()).commit()) {
            state =
                state.copy(
                    error = "Could not save this message for a safe retry. Check available storage."
                )
            return
        }
        saved.remove<String>(viewportKey(thread))
        // Show the message right away and clear the composer; the saved pending copy stays the
        // retry source.
        val refreshLatest =
            state.viewingEarlier || state.messageAnchorId != null || state.actionAnchorKey != null
        val echoReply =
            activeReply?.let(::messageToReplyPreview)
                ?: replyToMessageId?.let { targetId ->
                    state.messages.find { it.id == targetId }?.let(::messageToReplyPreview)
                }
        go(
            push = false,
            extra = {
                copy(
                    busy = true,
                    pendingSend = true,
                    error = null,
                    viewingEarlier = false,
                    actionAnchorKey = null,
                    actionAnchorThreadId = null,
                    replyingTo = null,
                    replyingToThreadId = null,
                    sendEcho =
                        SendEcho(
                            thread,
                            content,
                            selected.size,
                            requestKey = payload.getString("requestKey"),
                            replyTo = echoReply,
                            replyAgentName = agent.name,
                        ),
                    draft = "",
                )
            },
        ) {
            moveTo(messageAnchorId = null, messageAnchorThreadId = null)
        }
        val client = api ?: return
        if (refreshLatest) loadMessages()
        val generation = connectionGeneration
        val taskId = state.tasks.firstOrNull { it.threadId == thread }?.id
        viewModelScope.launch {
            try {
                val installation = key.substringBefore(':')
                val envelope =
                    InputEnvelope(
                        installation,
                        payload.getString("requestKey"),
                        agent.id,
                        agent.name,
                        thread,
                        "message",
                        content,
                        selected,
                        voiceSource?.optionalText("id"),
                        taskId = taskId,
                    )
                val result =
                    inputJournal.transmit(
                        envelope,
                        submit = {
                            client.request("/v1/threads/" + thread + "/messages", "POST", payload)
                        },
                    ) { response ->
                        val accepted = response.getJSONObject("run")
                        require(
                            accepted.getString("threadId") == thread &&
                                accepted.getString("agentId") == agent.id &&
                                accepted.getString("requestKey") == payload.getString("requestKey")
                        ) {
                            "The message receipt did not match its intended conversation"
                        }
                        accepted.getString("id")
                    }
                if (generation != connectionGeneration) return@launch
                val run = Run.from(result.getJSONObject("run"))
                val edit = drafts.edit().remove("pending:" + key)
                // IMEs commonly leave a trailing space/newline. Compare the same normalized
                // content we sent, while retaining a different draft typed during acceptance.
                if (drafts.getString("draft:" + key, "")?.trim() == content)
                    edit.remove("draft:" + key)
                if (composerFiles.selections(thread).map { it.id } == selected)
                    edit.remove(composerFiles.key(thread))
                if (
                    voiceSource != null &&
                        drafts.getString("voice:" + key, null) == voiceSource.toString()
                )
                    edit.remove("voice:" + key)
                check(edit.commit()) {
                    "The message was accepted but its local confirmation could not be saved. Retry checks the same message."
                }
                chatStops.newMessage(thread)
                state =
                    state.copy(
                        busy = false,
                        runs = state.runs.filterNot { it.id == run.id } + run,
                        sendEcho =
                            state.sendEcho?.takeIf { it.threadId == thread }?.copy(runId = run.id),
                    )
                restoreDraft()
                loadMessages()
            } catch (e: Exception) {
                if (generation != connectionGeneration) return@launch
                if (
                    e is ApiFailure &&
                        e.fromFurby &&
                        (e.status in listOf(400, 404, 413) ||
                            e.code in
                                listOf(
                                    "attachment_unavailable",
                                    "voice_review_conflict",
                                    "voice_target_conflict",
                                ))
                ) {
                    drafts.edit().remove("pending:" + key).commit()
                    restoreDraft()
                }
                state =
                    state.copy(
                        sendEcho =
                            state.sendEcho
                                ?.takeIf {
                                    it.threadId == thread && drafts.contains("pending:" + key)
                                }
                                ?.copy(failed = true)
                    )
                report(e, true)
            }
        }
    }

    fun revokeAttachment(file: MessageAttachment) {
        val thread = state.chatThreadId ?: return
        val client = api ?: return
        val generation = connectionGeneration
        operation {
            client.request(
                "/v1/threads/" + thread + "/attachments/" + file.file.id,
                "DELETE",
                JSONObject().put("revision", file.referenceRevision),
            )
            if (generation == connectionGeneration) loadMessages()
        }
    }

    private val stoppingRuns = mutableSetOf<String>()

    fun stop(run: Run) {
        val client = api ?: return
        val installation = session?.optionalText("installationId") ?: return
        val generation = connectionGeneration
        val key = "run-stop:$installation:${run.id}"
        if (!stoppingRuns.add(key)) return
        val name = state.agents.find { it.id == run.agentId }?.name ?: run.agentId
        val atomic = "debug-history-v1" in state.features
        viewModelScope.launch {
            try {
                if (generation != connectionGeneration) return@launch
                val requestKey =
                    drafts.getString(key, null)
                        ?: UUID.randomUUID().toString().also {
                            check(drafts.edit().putString(key, it).commit()) {
                                "Could not save this exact run-stop request"
                            }
                        }
                val input =
                    InputEnvelope(
                        installation,
                        requestKey,
                        run.agentId,
                        name,
                        run.threadId,
                        "run-stop",
                        "stop",
                        targets = listOf(run.id),
                        taskId = run.taskId,
                    )
                inputJournal.transmit(
                    input,
                    atomic,
                    submit = {
                        if (atomic)
                            client.request(
                                "/v1/threads/${run.threadId}/stop",
                                "POST",
                                JSONObject()
                                    .put("requestKey", requestKey)
                                    .put("text", "stop")
                                    .put("targets", org.json.JSONArray(listOf(run.id))),
                            )
                        else client.request("/v1/runs/${run.id}/stop", "POST")
                    },
                ) { receipt ->
                    val stopped =
                        if (atomic) {
                            require(
                                receipt.getString("requestKey") == requestKey &&
                                    receipt.getString("threadId") == run.threadId
                            )
                            require(receipt.getJSONArray("runs").length() == 1)
                            receipt.getJSONArray("runs").getJSONObject(0)
                        } else receipt
                    require(
                        stopped.getString("id") == run.id &&
                            stopped.getString("threadId") == run.threadId &&
                            stopped.getString("status") in
                                listOf(
                                    "cancel_requested",
                                    "cancelled",
                                    "completed",
                                    "failed",
                                    "interrupted",
                                )
                    )
                    run.id
                }
                if (generation == connectionGeneration) drafts.edit().remove(key).apply()
            } catch (e: Exception) {
                if (generation == connectionGeneration) report(e)
            } finally {
                stoppingRuns.remove(key)
            }
        }
    }

    fun guide(run: Run) {
        val text = state.draft.trim()
        if (text.isEmpty()) return
        if (protectedAuthInput(text)) {
            state =
                state.copy(
                    error =
                        "Use the protected sign-in form. Authorization input cannot be guidance."
                )
            return
        }
        val client = api ?: return
        val installation = session?.optionalText("installationId") ?: return
        val generation = connectionGeneration
        val agent = state.agents.find { it.id == run.agentId } ?: return
        operation {
            if (generation != connectionGeneration) return@operation
            val key = "guidance:$installation:${run.threadId}:${run.id}"
            val pending = drafts.getString(key, null)?.let(::JSONObject)
            require(pending == null || pending.getString("text") == text) {
                "Retry the pending guidance before changing it."
            }
            val payload =
                pending
                    ?: JSONObject()
                        .put("text", text)
                        .put("requestKey", UUID.randomUUID().toString())
            check(drafts.edit().putString(key, payload.toString()).commit()) {
                "Could not save guidance for a safe retry"
            }
            val envelope =
                InputEnvelope(
                    installation,
                    payload.getString("requestKey"),
                    run.agentId,
                    agent.name,
                    run.threadId,
                    "guidance",
                    text,
                    targets = listOf(run.id),
                    taskId = run.taskId,
                )
            val receipt =
                inputJournal.transmit(
                    envelope,
                    submit = { client.request("/v1/runs/${run.id}/steer", "POST", payload) },
                ) { response ->
                    require(
                        response.getString("runId") == run.id &&
                            response.getString("requestKey") == payload.getString("requestKey")
                    )
                    run.id
                }
            if (generation != connectionGeneration) return@operation
            require(receipt.getString("status") == "delivered") {
                receipt.optString("error").takeUnless { it.isEmpty() || it == "null" }
                    ?: "Guidance delivery is still being resolved. Retry to check its receipt."
            }
            drafts.edit().remove(key).apply()
            if (state.chatThreadId == run.threadId && state.draft.trim() == text) editDraft("")
        }
    }

    fun saveAgent(
        agent: Agent,
        patch: JSONObject,
        destination: String = "profile",
        onSaved: () -> Unit = {},
    ) {
        val client = api ?: return
        val generation = connectionGeneration
        val origin = state.route
        val page = AppPage.fromWire(destination)
        val payload = JSONObject(patch.toString()).put("revision", agent.revision)
        operation {
            val updated = Agent.from(client.request("/v1/agents/" + agent.id, "PATCH", payload))
            if (generation != connectionGeneration) return@operation
            val result = applyIdentityUpdate(state, agent, updated, origin, page)
            state = result.state
            syncLauncher(state.agents.find { it.id == updated.id })
            if (result.sameRoute && origin.destination.page != page) routes.discardLast()
            onSaved()
            navigation()
        }
    }

    suspend fun uploadAppearance(
        agent: Agent,
        bytes: ByteArray,
        key: String,
        crop: ImageCrop,
    ): Look {
        val client = api ?: throw IllegalStateException("Connect before uploading an image")
        val generation = connectionGeneration
        val result = client.uploadAppearance(agent.id, bytes, key, crop)
        require(generation == connectionGeneration) {
            "Connection changed while uploading. Try again."
        }
        return agent.look.copy(mode = "image", imageId = result.getString("id"))
    }

    fun appearanceDraftFile(agentId: String): File {
        require(agentId.matches(Regex("[a-f0-9-]{36}")))
        val installation =
            session?.getString("installationId")
                ?: throw IllegalStateException("Connect before editing appearance")
        return File(
            File(getApplication<PlatformApplication>().filesDir, "appearance-drafts").apply {
                mkdirs()
            },
            installation + "-" + agentId + ".png",
        )
    }

    suspend fun appearanceCrop(id: String): ImageCrop {
        val crop = api!!.request("/v1/appearance-images/" + id).getJSONObject("crop")
        return ImageCrop(
            crop.getDouble("horizontal").toFloat(),
            crop.getDouble("vertical").toFloat(),
            crop.getDouble("zoom").toFloat(),
        )
    }

    fun createMinion(name: String, purpose: String) = operation {
        val parent = state.companion ?: return@operation
        val key = "create-minion:" + session!!.getString("installationId")
        val pending = drafts.getString(key, null)?.let(::JSONObject)
        require(
            pending == null ||
                (pending.getString("name") == name.trim() &&
                    pending.getString("purpose") == purpose.trim())
        ) {
            "Retry the pending Minion creation with the same name and purpose."
        }
        val payload =
            pending
                ?: JSONObject()
                    .put("name", name.trim())
                    .put("purpose", purpose.trim())
                    .put("model", parent.model)
                    .put("requestKey", UUID.randomUUID().toString())
        check(drafts.edit().putString(key, payload.toString()).commit()) {
            "Could not save Minion creation for a safe retry"
        }
        val created = Agent.from(api!!.request("/v1/agents", "POST", payload))
        drafts.edit().remove(key).apply()
        routes.clear()
        go(
            push = false,
            extra = { copy(agents = state.agents.filterNot { it.id == created.id } + created) },
        ) {
            moveTo(page = AppPage.Workspace, root = RootDestination.Minions)
        }
        openMinion(created)
    }

    fun filterMemories(
        query: String = state.memoryQuery,
        kind: String = state.memoryKind,
        origin: String? = state.memoryOrigin,
    ) {
        state =
            state.copy(
                memoryQuery = query,
                memoryKind = kind,
                memoryOrigin = origin,
                memoryNext = null,
                memoryEarlier = false,
            )
        loadMemories()
    }

    fun loadMemories(older: Boolean = false) {
        val agent = state.profile ?: return
        val client = api ?: return
        val connection = connectionGeneration
        val generation = ++memoryGeneration
        val before = if (older) state.memoryNext else null
        if (older && before == null) return
        val origin =
            state.memoryOrigin?.takeIf { id -> agent.role == "companion" || id == agent.id }
        val params =
            listOfNotNull(
                    "q=" + java.net.URLEncoder.encode(state.memoryQuery, "UTF-8"),
                    "kind=" + state.memoryKind,
                    origin?.let { "originId=" + it },
                    before?.let { "before=" + java.net.URLEncoder.encode(it, "UTF-8") },
                )
                .joinToString("&")
        state = state.copy(memoryLoading = true)
        viewModelScope.launch {
            try {
                val result = client.request("/v1/agents/" + agent.id + "/memory?" + params)
                if (
                    connection == connectionGeneration &&
                        generation == memoryGeneration &&
                        state.profile?.id == agent.id
                )
                    state =
                        state.copy(
                            memories = result.getJSONArray("memories").items { it },
                            memoryNext = result.optionalText("nextBefore"),
                            memoryEarlier = older,
                            memoryLoading = false,
                        )
            } catch (e: Exception) {
                if (connection == connectionGeneration && generation == memoryGeneration) {
                    state = state.copy(memoryLoading = false)
                    report(e)
                }
            }
        }
    }

    fun inspectLearning(id: String) {
        val client = api ?: return
        val connection = connectionGeneration
        val generation = ++memoryInspectGeneration
        state = state.copy(memoryCurrent = null)
        viewModelScope.launch {
            try {
                val record = client.request("/v1/learning/" + id)
                if (connection == connectionGeneration && generation == memoryInspectGeneration)
                    state = state.copy(memoryCurrent = record)
            } catch (e: Exception) {
                if (connection == connectionGeneration) report(e)
            }
        }
    }

    private fun learningKey(target: String) =
        "learning:" + session!!.getString("installationId") + ":" + target

    fun readLearningDraft(target: String): JSONObject? =
        drafts.getString(learningKey(target) + ":draft", null)?.let(::JSONObject)

    fun writeLearningDraft(target: String, fields: JSONObject) {
        drafts.edit().putString(learningKey(target) + ":draft", fields.toString()).apply()
    }

    fun hasPendingLearning(target: String) = drafts.contains(learningKey(target) + ":pending")

    fun saveLearning(
        originId: String,
        id: String?,
        fields: JSONObject?,
        revision: Int,
        retry: Boolean = false,
        delete: Boolean = false,
        onSaved: () -> Unit,
    ) = operation {
        val client = api ?: return@operation
        val connection = connectionGeneration
        val target = id ?: "new:" + originId
        val key = learningKey(target) + ":pending"
        val previous = drafts.getString(key, null)?.let(::JSONObject)
        val pending =
            if (retry) previous ?: return@operation
            else {
                require(previous == null) {
                    "Retry the saved learning change before submitting another change."
                }
                val body = if (delete) JSONObject() else JSONObject(fields!!.toString())
                body.put("requestKey", UUID.randomUUID().toString())
                if (id != null) body.put("revision", revision)
                JSONObject()
                    .put(
                        "route",
                        if (id == null) "/v1/agents/" + originId + "/memory"
                        else "/v1/learning/" + id,
                    )
                    .put("method", if (delete) "DELETE" else if (id == null) "POST" else "PATCH")
                    .put("body", body)
            }
        check(drafts.edit().putString(key, pending.toString()).commit()) {
            "Could not save learning change for a safe retry"
        }
        try {
            client.request(
                pending.getString("route"),
                pending.getString("method"),
                pending.getJSONObject("body"),
            )
            drafts.edit().remove(key).remove(learningKey(target) + ":draft").apply()
            if (connection == connectionGeneration) {
                onSaved()
                if (state.screen == "memory") loadMemories()
            }
        } catch (e: Exception) {
            if (
                e is ApiFailure &&
                    (e.status in listOf(400, 413, 422) || e.code == "learning_conflict")
            )
                drafts.edit().remove(key).apply()
            if (connection == connectionGeneration && id != null) inspectLearning(id)
            throw e
        }
    }

    private fun operation(block: suspend () -> Unit) {
        if (state.busy) return
        val generation = connectionGeneration
        state = state.copy(busy = true, error = null)
        viewModelScope.launch {
            try {
                if (generation != connectionGeneration) return@launch
                block()
                if (generation == connectionGeneration) state = state.copy(busy = false)
            } catch (e: Exception) {
                if (generation == connectionGeneration) report(e, true)
            }
        }
    }

    override fun onCleared() {
        invalidateDesktop(forget = true)
        desktopHandoffs.reset()
        desktopSurfaces.attach(null)
        voice.close()
        search.close()
        debugHistory.close()
        inputJournal.close()
        api?.closeStream()
        super.onCleared()
    }
}
