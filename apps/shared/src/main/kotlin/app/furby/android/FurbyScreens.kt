package app.furby.android

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
fun FurbyApp(vm: FurbyViewModel) {
    // The accent follows the Companion's chosen character colour; it updates live when the look
    // changes.
    val palette = LocalPalette.current
    val platformContext = LocalPlatformContext.current
    val haptics = rememberPlatformHaptics()
    val externalLinkHandler: (String) -> Unit =
        remember(platformContext) { { url -> platformContext.openExternalLink(url) } }
    val accent =
        remember(vm.state.companion?.look?.color, palette) {
            accentFor(vm.state.companion?.look?.color, palette)
        }
    CompositionLocalProvider(
        LocalAvatarImages provides vm.avatarImages,
        LocalAppHaptics provides haptics,
        LocalExternalLinkHandler provides externalLinkHandler,
    ) {
        CompanionMotion { FurbyAccent(accent) { FurbyAppContent(vm) } }
    }
}

@Composable
private fun FurbyAppContent(vm: FurbyViewModel) {
    val s = vm.state
    if (s.connected) MinionDeletionDialog(vm.minionDeletion)
    val backAction = platformBackAction(vm::back)
    PlatformBackHandler(
        owner = vm.backOwner,
        enabled =
            vm.browserHandoffs.viewer != null || (s.screen != "setup" &&
                (s.pairingCode != null ||
                    ((s.connected ||
                        vm.hasPairedAccess &&
                            s.screen in listOf("debug-history", "service", "channels")) &&
                        (vm.canGoBack ||
                            s.screen != "workspace" ||
                            s.minionId != null ||
                            s.rootTab != "Chat")))),
    ) {
        if (s.pairingCode != null) vm.disconnect() else vm.back()
    }
    vm.browserHandoffs.viewer?.let { viewer ->
        BrowserHandoffScreen(viewer, vm.browserHandoffs::leave)
        return
    }
    val root = s.connected && s.screen == "workspace" && s.minionId == null
    val typing = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val chatVisible =
        s.screen == "task" ||
            s.screen == "workspace" && (if (s.minionId == null) s.rootTab else s.localTab) == "Chat"
    BoxWithConstraints(Modifier.fillMaxSize().background(Charcoal)) {
        val navigation = s.connected && s.screen !in listOf("setup", "setup-appearance")
        val measured = workspaceLayout(maxWidth.value, LocalDensity.current.fontScale)
        val layout = if (navigation) measured else measured.copy(wide = false)
        val section = supportingSection(s)
        val showingList =
            s.connected && s.screen == "workspace" && s.minionId == null && s.rootTab != "Chat"
        val approval = vm.directoryAccess.requests.any { it.expiresAt > System.currentTimeMillis() }
        Scaffold(
            modifier =
                Modifier.onPreviewKeyEvent { event ->
                        if (!PlatformInfo.enterSendsMessage && event.type == KeyEventType.KeyDown)
                            clientShortcut(
                                    event.key,
                                    event.isCtrlPressed,
                                    event.isShiftPressed,
                                    event.isAltPressed,
                                )
                                ?.let {
                                    if (it == ClientCommand.Back) backAction() else vm.perform(it)
                                    true
                                } ?: false
                        else false
                    }
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .imePadding(),
            containerColor = Charcoal,
            contentWindowInsets = WindowInsets(0, 0, 0, 0),
            bottomBar = {
                if (root && !typing && !layout.wide) RootBar(s.rootTab, vm::selectRoot, approval)
            },
        ) { padding ->
            Column(Modifier.fillMaxSize().padding(padding)) {
                if (s.connected) {
                    if (
                        s.executionMode == ServerExecutionMode.Fixture ||
                            !chatVisible && s.connection == "Reconnecting"
                    )
                        Text(
                            if (s.executionMode == ServerExecutionMode.Fixture)
                                "OFFLINE FIXTURE · No LLM or live services"
                            else "Reconnecting…",
                            Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                            style = MaterialTheme.typography.labelSmall,
                            color = Stone,
                        )
                    if (s.error != null && !chatVisible)
                        ErrorCard(
                            s.error,
                            vm::clearError,
                            if (s.errorNeedsReconnect || s.connection == "Reconnecting")
                                vm::reconnect
                            else null,
                        )
                    if (s.busy && !chatVisible)
                        LinearProgressIndicator(
                            Modifier.fillMaxWidth(),
                            color = Apricot,
                            trackColor = Graphite,
                        )
                }
                if (navigation) OwnerDesktopBar(vm.ownerDesktop, root && !typing)
                Box(Modifier.weight(1f)) {
                    AdaptiveWorkspaceFrame(
                        layout,
                        navigation && !typing,
                        section != null,
                        showingList,
                        rail = { RootRail(s.rootTab, vm::selectRoot, approval) },
                        list = { WorkspaceList(vm, layout.wide) },
                        detail = {
                            Box(Modifier.widthIn(max = 840.dp).fillMaxSize()) { RouteScreen(vm) }
                        },
                        empty = { UnselectedWorkspace(s.rootTab) },
                    )
                }
            }
        }
    }
}

@Composable
private fun RouteScreen(vm: FurbyViewModel) {
    val s = vm.state
    if (
        !s.connected &&
            vm.hasPairedAccess &&
            s.screen in listOf("debug-history", "service", "channels")
    ) {
        when (s.screen) {
            "service" -> ServiceScreen(vm)
            "channels" -> ChannelScreen(vm)
            else -> DebugHistoryScreen(vm)
        }
    } else if (!s.connected) ConnectScreen(vm)
    else {
        val motion = LocalCompanionMotion.current
        AnimatedContent(
            targetState = s.screen,
            transitionSpec = {
                if (!motion) {
                    EnterTransition.None togetherWith ExitTransition.None
                } else if (targetState == "workspace" && initialState != "workspace") {
                    (slideInHorizontally(tween(210)) { -it / 16 } + fadeIn(tween(180))) togetherWith
                        (slideOutHorizontally(tween(170)) { it / 12 } + fadeOut(tween(130)))
                } else if (initialState == "workspace" && targetState != "workspace") {
                    (slideInHorizontally(tween(220)) { it / 12 } + fadeIn(tween(180))) togetherWith
                        (slideOutHorizontally(tween(170)) { -it / 18 } + fadeOut(tween(130)))
                } else {
                    fadeIn(tween(170)) togetherWith fadeOut(tween(120))
                }
            },
            label = "RouteScreenTransition",
        ) { activeScreen ->
            when (activeScreen) {
                "setup" -> CompanionSetupScreen(vm.companionSetup, vm::openSetupLook, vm::disconnect)
                "setup-appearance" -> AppearanceEditor(vm, setup = true)
                "profile" -> ProfileScreen(vm)
                "appearance" -> AppearanceEditor(vm)
                "instructions" -> InstructionsScreen(vm)
                "models" -> ModelPolicyScreen(vm)
                "task-model" -> TaskModelScreen(vm)
                "memory" -> MemoryScreen(vm)
                "create" -> CreateScreen(vm)
                "connection" -> ConnectionScreen(vm)
                "devices" -> DeviceScreen(vm)
                "service" -> ServiceScreen(vm)
                "channels" -> ChannelScreen(vm)
                "providers" -> ProviderScreen(vm)
                "browser" -> BrowserScreen(vm)
                "browser-storage" -> BrowserStorageScreen(vm)
                "environment" -> EnvironmentScreen(vm)
                "debug-history" -> DebugHistoryScreen(vm)
                "integrations" -> IntegrationsScreen(vm)
                "connections" -> ConnectionsScreen(vm)
                "gmail" -> GmailScreen(vm)
                "gmail-drafts" -> GmailDraftScreen(vm)
                "schedules" -> ScheduleScreen(vm)
                "notifications" -> NotificationScreen(vm)
                "notice-inbox" -> NoticeInboxScreen(vm)
                "directory-access" -> DirectoryAccessScreen(vm)
                "run" -> RunScreen(vm)
                "task" -> WorkThreadScreen(vm)
                "coordination" -> CoordinationScreen(vm)
                "watches" -> WatchScreen(vm)
                "access" -> WorkspaceAccessScreen(vm)
                "peers" -> PeerPolicyScreen(vm)
                "lifecycle" -> IdentityLifecycleScreen(vm)
                "artifact" -> ArtifactPreviewScreen(vm)
                "voice" -> VoiceScreen(vm)
                "search" -> SearchScreen(vm)
                else -> Workspace(vm)
            }
        }
    }
}

@Composable
internal fun RootBar(selected: String, select: (String) -> Unit, approvalNeeded: Boolean = false) {
    val haptics = LocalAppHaptics.current
    Row(
        Modifier.fillMaxWidth().selectableGroup().padding(horizontal = 12.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.SpaceEvenly,
    ) {
        for (tab in listOf("Chat", "Activity", "Minions", "Files")) {
            val chosen = selected == tab
            val tabInteraction = remember { MutableInteractionSource() }
            Column(
                Modifier.weight(1f)
                    .padding(horizontal = 3.dp)
                    .tactilePress(tabInteraction)
                    .background(
                        if (chosen) Apricot else Color.Transparent,
                        RoundedCornerShape(16.dp),
                    )
                    .selectable(
                        selected = chosen,
                        interactionSource = tabInteraction,
                        indication = LocalIndication.current,
                        role = Role.Tab,
                        onClick = {
                            if (!chosen) haptics.tick()
                            select(tab)
                        },
                    )
                    .semantics {
                        if (tab == "Activity" && approvalNeeded)
                            stateDescription = "Approval needed"
                    }
                    .heightIn(min = 48.dp)
                    .padding(vertical = 6.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box {
                    Glyph(tab, if (chosen) Charcoal else Stone, dimension = 20.dp)
                    if (tab == "Activity" && approvalNeeded)
                        Box(
                            Modifier.align(Alignment.TopEnd)
                                .size(6.dp)
                                .background(
                                    if (chosen) Charcoal else Apricot,
                                    RoundedCornerShape(3.dp),
                                )
                        )
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    tab,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (chosen) Charcoal else Stone,
                )
            }
        }
    }
}

@Composable
private fun ConnectScreen(vm: FurbyViewModel) {
    if (vm.state.loadingAccess) {
        Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center) {
            Text("Opening Furby", style = MaterialTheme.typography.headlineMedium)
            Spacer(Modifier.height(16.dp))
            Text(
                "Reading this device’s saved access. Approve any system secure-storage prompt to continue.",
                color = Stone,
            )
            Spacer(Modifier.height(20.dp))
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot)
        }
        return
    }
    if (vm.hasPairedAccess) {
        PairedReconnectScreen(vm)
        return
    }
    val s = vm.state
    var address by rememberSaveable { mutableStateOf(vm.serverAddress) }
    var phone by rememberSaveable { mutableStateOf(vm.defaultDeviceName) }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.Start,
    ) {
        Avatar(Look("bean", "#B5CBB7"), 100.dp)
        Spacer(Modifier.height(30.dp))
        if (s.executionMode == ServerExecutionMode.Fixture)
            Text(
                "OFFLINE FIXTURE · No LLM or live services",
                color = Apricot,
                style = MaterialTheme.typography.labelLarge,
            )
        Text(
            if (s.pairingCode != null) "Approve this device" else "Meet your Companion",
            style = MaterialTheme.typography.headlineLarge,
        )
        Spacer(Modifier.height(12.dp))
        Text(
            if (s.pairingCode != null)
                "Approve this request using your server’s owner controls. This device cannot grant itself access."
            else "Connect to your Furby server. Your Companion and its work stay on your server.",
            color = Stone,
        )
        Spacer(Modifier.height(24.dp))
        if (s.pairingCode == null && vm.serverRoutes.bound) ServerRouteControls(vm.serverRoutes)
        if (s.pairingCode != null) {
            SoftCard {
                Text("Pairing request", color = Stone)
                Text(s.pairingCode, style = MaterialTheme.typography.titleLarge)
                Text("Waiting for owner approval", color = Sage)
            }
            Spacer(Modifier.height(16.dp))
            TextButton(onClick = vm::disconnect) { Text("Cancel pairing") }
        } else {
            Input(address, { address = it }, "Server address", single = true)
            Spacer(Modifier.height(12.dp))
            Input(phone, { phone = it }, "Device name", single = true)
            Spacer(Modifier.height(20.dp))
            Primary("Connect securely", !s.connecting && address.isNotBlank()) {
                vm.pair(address, phone)
            }
            Spacer(Modifier.height(12.dp))
            Text(
                if (BuildConfig.DEBUG)
                    "For USB testing, use http://127.0.0.1:3210 after configuring USB forwarding from your development computer."
                else if (PlatformInfo.localHttpAllowed)
                    "This device can use its local Furby server, or your server’s HTTPS address."
                else "Use the HTTPS address from your Furby server setup.",
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        }
        if (s.connecting) {
            Spacer(Modifier.height(18.dp))
            CircularProgressIndicator(Modifier.size(28.dp), color = Apricot)
        }
        s.error?.let {
            Spacer(Modifier.height(18.dp))
            Text(it, color = MaterialTheme.colorScheme.error)
        }
        Text(
            if (BuildConfig.DEBUG) "Development installation" else PlatformInfo.buildLabel,
            Modifier.padding(top = 24.dp),
            style = MaterialTheme.typography.labelSmall,
            color = Stone,
        )
    }
}

@Composable
private fun PairedReconnectScreen(vm: FurbyViewModel) {
    val s = vm.state
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        if (s.executionMode == ServerExecutionMode.Fixture)
            Text(
                "OFFLINE FIXTURE · No LLM or live services",
                color = Apricot,
                style = MaterialTheme.typography.labelLarge,
            )
        Text("Reconnecting to Furby", style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(12.dp))
        Text(
            "This device is paired. Your saved conversations and accepted work stay on your server.",
            color = Stone,
        )
        Spacer(Modifier.height(16.dp))
        Text(s.connection, color = Sage)
        s.error?.let {
            Spacer(Modifier.height(12.dp))
            Text(it, color = Stone)
        }
        Spacer(Modifier.height(16.dp))
        if (vm.serverRoutes.bound) ServerRouteControls(vm.serverRoutes)
        Primary("Try reconnecting", !s.connecting, vm::reconnect)
        TextButton(onClick = { vm.openDebugHistory(phoneOnly = true) }) {
            Text("Device debug history")
        }
        TextButton(onClick = vm::disconnect) { Text("Disconnect this device") }
    }
}

@Composable
private fun Workspace(vm: FurbyViewModel) {
    val s = vm.state
    val agent = s.recipient
    val local = s.minionId != null
    val tab = if (local) s.localTab else s.rootTab
    Column(Modifier.fillMaxSize()) {
        if (local) {
            TextButton(onClick = vm::back) { Text("← Back") }
            IdentityHeader(agent, s.companion?.name, vm)
            Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp)) {
                for (item in listOf("Chat", "Activity", "Files")) FilterChip(
                    selected = tab == item,
                    onClick = { vm.selectLocal(item) },
                    label = { Text(item) },
                    modifier = Modifier.padding(end = 8.dp),
                )
            }
        } else if (tab == "Chat") IdentityHeader(agent, null, vm)
        else
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    tab,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.titleLarge,
                    maxLines = 1,
                )
                if (tab == "Minions" && s.agents.any { it.role == "minion" })
                    TextButton(onClick = { vm.openScreen("create") }) { Text("+ Add") }
                if ("search-v1" in s.features)
                    IconButton(
                        onClick = { vm.openSearch(null) },
                        modifier = Modifier.semantics { contentDescription = "Search Furby" },
                    ) {
                        Glyph("Search", Apricot)
                    }
                s.companion?.let { main ->
                    Box(
                        Modifier.size(48.dp)
                            .clickable { vm.openProfile(main.id) }
                            .semantics { contentDescription = "Open " + main.name + "'s profile" },
                        contentAlignment = Alignment.Center,
                    ) {
                        Avatar(main.look, 44.dp)
                    }
                }
            }
        val holder = rememberSaveableStateHolder()
        val scope = if (local) agent?.id.orEmpty() else "root"
        val motion = LocalCompanionMotion.current
        // Single unconditional AnimatedContent so ON_PAUSE never unmounts ChatScreen or file pickers!
        Box(Modifier.weight(1f)) {
            AnimatedContent(
                targetState = tab,
                transitionSpec = {
                    if (motion) {
                        fadeIn(tween(170)) togetherWith fadeOut(tween(120))
                    } else {
                        EnterTransition.None togetherWith ExitTransition.None
                    }
                },
                label = "WorkspaceTabTransition",
            ) { animatedTab ->
                holder.SaveableStateProvider(scope + ":" + animatedTab) {
                    when (animatedTab) {
                        "Chat" -> ChatScreen(vm)
                        "Activity" -> ActivityScreen(vm, if (local) agent?.id else null)
                        "Minions" -> MinionsScreen(vm)
                        "Files" -> FilesScreen(vm, if (local) agent?.id else null)
                    }
                }
            }
        }
    }
}

internal class HeaderCelebrationTracker {
    var lastObservedActiveRunId by mutableStateOf<String?>(null)
        private set

    var celebrating by mutableStateOf(false)
        private set

    var sequence by mutableIntStateOf(0)
        private set

    fun observe(activeRuns: List<Run>, allRuns: List<Run>) {
        val currentActive = activeRuns.firstOrNull { it.status == "running" } ?: activeRuns.firstOrNull()
        if (currentActive != null) {
            lastObservedActiveRunId = currentActive.id
            if (celebrating) celebrating = false
            return
        }
        val observedId = lastObservedActiveRunId ?: return
        if (activeRuns.isEmpty() && allRuns.any { it.id == observedId && it.status == "completed" }) {
            lastObservedActiveRunId = null
            celebrating = true
            sequence++
        } else if (activeRuns.isEmpty() && allRuns.any { it.id == observedId && !it.active }) {
            lastObservedActiveRunId = null
            celebrating = false
        }
    }

    fun finish(expectedSequence: Int) {
        if (sequence == expectedSequence) {
            celebrating = false
        }
    }
}

@Composable
private fun IdentityHeader(agent: Agent?, parent: String?, vm: FurbyViewModel) {
    if (agent == null) return
    val active = vm.state.runs.filter { it.agentId == agent.id && it.active }
    val approval = vm.directoryAccess.requests.any { it.agentId == agent.id }
    val runningRun = active.firstOrNull { it.status == "running" } ?: active.firstOrNull()
    val working = !approval && active.any { it.status == "running" }
    val celebration = remember(agent.id) { HeaderCelebrationTracker() }
    celebration.observe(active, vm.state.runs)
    val celebrating = celebration.celebrating
    val celebrationSeq = celebration.sequence
    LaunchedEffect(celebrationSeq) {
        if (celebrationSeq > 0) {
            try {
                kotlinx.coroutines.delay(1600)
            } finally {
                celebration.finish(celebrationSeq)
            }
        }
    }
    val headerAnimation =
        when {
            vm.voice.recording -> ProduceTaskAnimation.ListeningVoice
            approval -> ProduceTaskAnimation.WaitingApproval
            runningRun != null ->
                inferProduceAnimation(
                    run = runningRun,
                    progressLabel = vm.state.progress[runningRun.id],
                    recentTools = vm.state.tools[runningRun.id].orEmpty(),
                    needsApproval = false,
                )
            celebrating -> ProduceTaskAnimation.CelebratingDone
            else -> ProduceTaskAnimation.Idle
        }
    val status =
        when {
            vm.voice.recording -> "Listening…"
            approval -> "Needs your approval"
            working ->
                runningRun?.let { vm.state.progress[it.id] }
                    ?: headerAnimation
                        .takeIf {
                            it != ProduceTaskAnimation.Thinking && it != ProduceTaskAnimation.Idle
                        }
                        ?.let { it.label + "…" }
                    ?: "Working…"
            active.any { it.status == "cancel_requested" } -> "Stopping…"
            active.isNotEmpty() -> "Getting ready…"
            celebrating -> "Done!"
            agent.role == "companion" -> "Main Companion"
            else -> "Minion · reports to " + parent
        }
    val motion = LocalCompanionMotion.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(agent.look, 44.dp, working = working, animation = headerAnimation)
        Column(Modifier.weight(1f).padding(start = 10.dp)) {
            Text(
                agent.name,
                style = MaterialTheme.typography.titleLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                val statusColor =
                    if (active.isNotEmpty() || vm.voice.recording || celebrating) Sage else Stone
                if (motion) {
                    AnimatedContent(
                        targetState = status,
                        modifier = Modifier.weight(1f, fill = false),
                        transitionSpec = { fadeIn(tween(150)) togetherWith fadeOut(tween(110)) },
                        label = "HeaderStatusText",
                    ) { text ->
                        Text(
                            text,
                            style = MaterialTheme.typography.bodySmall,
                            color = statusColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                } else {
                    Text(
                        status,
                        Modifier.weight(1f, fill = false),
                        style = MaterialTheme.typography.bodySmall,
                        color = statusColor,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (working && (agent.look.mode == "image" || agent.look.glasses != "none")) {
                    Spacer(Modifier.width(6.dp))
                    WorkingDots()
                }
            }
        }
        // Compact icons so the header never clips at large text sizes or on the folded phone.
        if ("search-v1" in vm.state.features)
            IconButton(
                onClick = { vm.openSearch(agent.id) },
                modifier =
                    Modifier.semantics {
                        contentDescription = "Search " + agent.name + "'s conversations"
                    },
            ) {
                Glyph("Search", Apricot)
            }
        IconButton(
            onClick = { vm.openProfile(agent.id) },
            modifier =
                Modifier.semantics { contentDescription = "Open " + agent.name + "'s profile" },
        ) {
            Glyph("Profile", Apricot)
        }
    }
}

@Composable
internal fun ChatScreen(vm: FurbyViewModel) {
    val s = vm.state
    val agent = s.recipient ?: return
    var highlightedAnchor by
        remember(s.messageAnchorId, s.chatThreadId) { mutableStateOf(s.messageAnchorId) }
    val anchorLoaded = s.messageAnchorId != null && s.messages.any { it.id == s.messageAnchorId }
    LaunchedEffect(s.messageAnchorId, s.chatThreadId, anchorLoaded) {
        if (anchorLoaded) {
            kotlinx.coroutines.delay(3500)
            highlightedAnchor = null
        }
    }
    val replyHighlightLoaded =
        s.highlightedMessageId != null && s.messages.any { it.id == s.highlightedMessageId }
    LaunchedEffect(s.highlightedMessageId, s.chatThreadId, replyHighlightLoaded) {
        if (replyHighlightLoaded) {
            kotlinx.coroutines.delay(2200)
            vm.clearMessageHighlight()
        }
    }
    val emojiCatalog = rememberEmojiCatalog()
    val thread = s.chatThreadId ?: return
    val peer = s.task?.peer
    val watch = s.task?.watch
    // Keep live-observed runs with streamed output visible only while loadMessages() fetches their
    // saved reply.
    val liveObservedRunIds = remember(thread) { mutableSetOf<String>() }
    val streamedRunIds = remember(thread) { mutableSetOf<String>() }
    val echoedRunIds = remember(thread) { mutableSetOf<String>() }
    for (r in s.runs) {
        if (r.threadId == thread && r.active) liveObservedRunIds.add(r.id)
        if (r.threadId == thread && r.output.isNotBlank() && (r.active || r.id in liveObservedRunIds)) {
            streamedRunIds.add(r.id)
        }
    }
    s.sendEcho
        ?.reconciled(s.runs)
        ?.takeIf { it.threadId == thread }
        ?.runId
        ?.let { id ->
            liveObservedRunIds.add(id)
            echoedRunIds.add(id)
        }
    if (!s.historyLoading) {
        liveObservedRunIds.removeAll { id -> s.runs.none { it.id == id && it.active } }
    }
    val chatCards =
        if (vm.chatInteractions.threadId == thread) vm.chatInteractions.cards else emptyList()
    val permissions =
        vm.directoryAccess.requests.filter {
            it.threadId == thread && it.agentId == agent.id ||
                agent.role == "companion" &&
                    s.agents.any { owner ->
                        owner.id == it.agentId &&
                            (owner.id == agent.id || owner.parentId == agent.id)
                    }
        }
    val runs =
        s.runs
            .filter { r ->
                r.threadId == thread &&
                    (r.active ||
                        isPendingCompletionBridge(
                            r,
                            s.messages,
                            s.historyLoading,
                            s.viewingEarlier,
                            liveObservedRunIds,
                        )) &&
                    shouldShowActiveRunIndicator(
                        r,
                        s.messages,
                        chatCards,
                        permissions,
                        s.historyLoading,
                        s.viewingEarlier,
                        liveObservedRunIds,
                    )
            }
            .sortedBy { it.createdAt }
    val viewport =
        rememberChatViewport(thread, vm.chatViewport(thread)) { vm.saveChatViewport(thread, it) }
    LaunchedEffect(thread, vm.chatInteractions.latestRequested) {
        if (vm.chatInteractions.threadId == thread && vm.chatInteractions.latestRequested) {
            viewport.followLatest()
            vm.latestMessages()
            vm.chatInteractions.acknowledgeLatest()
        }
    }
    LaunchedEffect(thread, vm.runRetries.latestThread) {
        if (vm.runRetries.latestThread == thread) {
            viewport.followLatest()
            vm.latestMessages()
            vm.runRetries.acknowledgeLatest()
        }
    }
    val echo =
        s.sendEcho?.reconciled(s.runs)?.takeIf {
            it.threadId == thread && !s.viewingEarlier && !it.deliveredIn(s.messages)
        }
    val echoRun =
        echo?.runId?.let { id ->
            s.runs.firstOrNull { r ->
                r.id == id &&
                    shouldShowActiveRunIndicator(
                        r,
                        s.messages,
                        chatCards,
                        permissions,
                        s.historyLoading,
                        s.viewingEarlier,
                        liveObservedRunIds,
                    )
            }
        }
    val orphans =
        if (s.viewingEarlier) emptyList()
        else
            runs
                .filter { run -> run.id != echo?.runId && s.messages.none { it.runId == run.id } }
                .asReversed()
    val cards =
        if ("chat-owner-actions-v1" !in s.features && vm.messageCards.threadId == thread)
            vm.messageCards.items
        else emptyList()
    val proposals =
        if ("chat-owner-actions-v1" !in s.features && vm.ruleDraftCards.threadId == thread)
            vm.ruleDraftCards.items
        else emptyList()
    val voiceActions = rememberVoiceActions(vm, thread)
    val voiceMessages =
        if (vm.voiceMessages.threadId == thread) vm.voiceMessages.items else emptyList()
    val visibleRuns =
        s.messages.filter { it.role == "assistant" }.mapNotNull { it.runId }.toSet() +
            permissions.map { it.runId }
    val visibleDrafts =
        cards.map { it.draft.id }.toSet() +
            vm.chatInteractions.cards
                .filter { it.kind == "message-draft" && it.threadId == thread }
                .map { it.referenceId }
    val visibleRowKeys by
        remember(viewport.list, thread) {
            derivedStateOf { viewport.list.layoutInfo.visibleItemsInfo.map { it.key }.toSet() }
        }
    val visibleActions =
        vm.chatInteractions.cards
            .filter {
                it.threadId == thread && chatActionRowKey(it) in visibleRowKeys
            }
            .map { it.kind + ":" + it.referenceId }
            .toSet() +
            permissions
                .filter { "permission:" + it.id in visibleRowKeys }
                .map { "directory:" + it.id }
    val visible =
        remember(
            vm.installationId,
            thread,
            visibleRuns,
            visibleDrafts,
            visibleActions,
            s.viewingEarlier,
            viewport.following,
        ) {
            vm.installationId
                ?.takeUnless { s.viewingEarlier || !viewport.following }
                ?.let {
                    VisibleConversation(it, thread, visibleRuns, visibleDrafts, visibleActions)
                }
        }
    DisposableEffect(visible) {
        visible?.let { ConversationVisibility.show(it) }
        onDispose { visible?.let { ConversationVisibility.hide(it) } }
    }
    val receipt =
        vm.directoryAccess.pending
            ?.takeIf { it.optString("threadId", thread) == thread }
            ?.optString("id")
    val rawTimeline =
        conversationTimeline(
            s.messages,
            orphans,
            cards,
            s.viewingEarlier,
            proposals,
            permissions,
            receipt,
            voiceMessages,
            chatCards,
        )
    // Emit active turn runs as dedicated rows in the exact slot where their saved assistant reply
    // will land, keeping user prompt indices fixed and preventing completion height/scroll jumps.
    val timeline = buildList {
        val activeTurnRunsById =
            rawTimeline
                .mapNotNull { entry ->
                    val msg = entry.message
                    if (
                        msg != null &&
                            msg.role in listOf("user", "guidance", "assignment") &&
                            msg.runId != null
                    ) {
                        s.runs
                            .find { r ->
                                r.id == msg.runId &&
                                    shouldShowActiveRunIndicator(
                                        r,
                                        s.messages,
                                        chatCards,
                                        permissions,
                                        s.historyLoading,
                                        s.viewingEarlier,
                                        liveObservedRunIds,
                                    )
                            }
                            ?.let { msg.runId to it }
                    } else null
                }
                .toMap()
        val emittedTurnRunIds = mutableSetOf<String>()
        for (entry in rawTimeline) {
            val associatedRunId =
                entry.message?.runId
                    ?: entry.permission?.runId
                    ?: entry.draft?.draft?.runId
                    ?: entry.ruleDraft?.sourceRunId
                    ?: entry.chatCard?.let { card ->
                        card.value.optionalText("runId")
                            ?: card.value.optJSONObject("draft")?.optionalText("runId")
                            ?: card.value.optJSONObject("answer")?.optionalText("id")
                    }
            if (associatedRunId != null && associatedRunId !in emittedTurnRunIds) {
                activeTurnRunsById[associatedRunId]?.let { turnRun ->
                    emittedTurnRunIds.add(associatedRunId)
                    add(
                        ConversationRow(
                            "turn-run:" + turnRun.id,
                            turnRun.createdAt,
                            size,
                            run = turnRun,
                        )
                    )
                }
            }
            add(entry)
        }
    }
    // The just-sent echo is the newest row, so following and scroll restore stay index-consistent.
    val rowKeys = listOfNotNull(echo?.let { "send-echo" }) + timeline.map { it.key }
    val newestTurnIdentity =
        when {
            echo != null -> "echo:" + (echo.runId ?: echo.requestKey ?: "echo")
            else -> {
                val first = timeline.firstOrNull()
                when {
                    first?.run != null -> "turn:" + first.run.id
                    first?.message?.role == "assistant" && first.message.runId != null ->
                        "turn:" + first.message.runId
                    else -> first?.key
                }
            }
        }
    Column(Modifier.fillMaxSize()) {
        if (s.messageAnchorId != null) TextButton(onClick = vm::back) { Text("← Back to search") }
        ActiveMinionWork(
            vm,
            s.tasks.filter {
                it.returnThreadId == thread && it.executorId != agent.id && it.active
            },
        )
        val initialThreadMessageIds =
            remember(thread) { s.messages.map { it.id }.toSet() }
        ChatTimeline(
            viewport,
            rowKeys.firstOrNull(),
            rowKeys,
            s.messageAnchorId,
            s.viewingEarlier,
            rowKeys.isEmpty(),
            vm::latestMessages,
            Modifier.weight(1f).fillMaxWidth(),
            actionAnchor = s.actionAnchorKey,
            onClearActionAnchor = vm::clearActionAnchor,
            newestTurnIdentity = newestTurnIdentity,
        ) {
            if (echo != null)
                item(key = "send-echo") {
                    ChatVisibleRow(viewport, "send-echo") {
                        Box(Modifier.cardEntrance("send-echo:" + (echo.requestKey ?: echo.runId ?: "echo"))) {
                            SendEchoTurn(echo) {
                                echoRun?.let { ChatRunStatus(vm, agent, it, viewport) }
                            }
                        }
                    }
                }
            if (timeline.isEmpty() && echo == null)
                item {
                    Column(Modifier.padding(top = 32.dp)) {
                        Avatar(agent.look, 78.dp)
                        Spacer(Modifier.height(18.dp))
                        Text(
                            if (s.historyLoading || s.taskId != null) "Loading saved messages…"
                            else "A little help, whenever you need it.",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Spacer(Modifier.height(8.dp))
                        if (s.taskId == null && !s.historyLoading) {
                            Text("Message " + agent.name + " to get started.", color = Stone)
                            EmptyChatSuggestions(vm, agent)
                        }
                    }
                }
            items(timeline, key = { it.key }) { entry ->
                ChatVisibleRow(viewport, entry.key) {
                    if (entry.chatCard != null) RepostChatCard(vm, entry.chatCard)
                    else if (entry.permission != null)
                        InlinePermissionCard(
                            vm.directoryAccess,
                            entry.permission,
                            s.agents.find { it.id == entry.permission.agentId }?.name
                                ?: "Saved agent",
                        )
                    else if (entry.permissionReceipt) InlinePermissionReceipt(vm.directoryAccess)
                    else if (entry.ruleDraft != null) ConversationRuleCard(vm, entry.ruleDraft)
                    else if (entry.draft != null) ConversationDraftCard(vm, entry.draft)
                    else if (entry.run != null) ChatRunStatus(vm, agent, entry.run, viewport)
                    else {
                        val message = entry.message!!
                        val interactiveRole =
                            message.role in listOf("user", "assistant", "guidance")
                        val reactionSupported = vm.chatInteractions.supported && interactiveRole
                        val canReact =
                            reactionSupported &&
                                !vm.chatInteractions.busy &&
                                !vm.chatInteractions.blocked &&
                                vm.chatInteractions.pending == null
                        val canReply =
                            interactiveRole &&
                                "chat-message-replies-v1" in s.features &&
                                agent.status == "active" &&
                                watch == null &&
                                peer == null
                        val messageRunActive =
                            message.runId != null && s.runs.any { it.id == message.runId && it.active }
                        val canDelete =
                            interactiveRole &&
                                "chat-message-delete-v1" in s.features &&
                                !messageRunActive &&
                                s.deletingMessageId == null
                        val isHighlighted =
                            message.id == highlightedAnchor || message.id == s.highlightedMessageId
                        Column(
                            if (isHighlighted)
                                Modifier.background(
                                        Apricot.copy(alpha = .12f),
                                        RoundedCornerShape(18.dp),
                                    )
                                    .border(
                                        1.dp,
                                        Apricot.copy(alpha = .5f),
                                        RoundedCornerShape(18.dp),
                                    )
                                    .semantics {
                                        stateDescription =
                                            if (message.id == highlightedAnchor) "Search result"
                                            else "Replied message"
                                    }
                            else Modifier,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (message.id == s.messageAnchorId)
                                Text(
                                    "Search result",
                                    color = Apricot,
                                    style = MaterialTheme.typography.labelLarge,
                                )
                            val owner = message.role in listOf("user", "guidance")
                            val task = s.tasks.find { it.id == message.taskId }
                            val speaker =
                                if (message.role == "assignment")
                                    s.agents.find { it.id == task?.delegatorId } ?: agent
                                else agent
                            if (message.role == "coordination") {
                                if (task != null && task.watch != null) {
                                    ChatWorkReturn(vm, task, message.runId) {
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Avatar(agent.look, 26.dp)
                                            MessageBody(message.text, Modifier.weight(1f))
                                        }
                                    }
                                } else if (task != null) ChatWorkThreadCard(vm, task)
                                else
                                    TextButton(onClick = { message.taskId?.let(vm::openTask) }) {
                                        Text(
                                            message.text,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                            } else {
                                if (message.role == "assignment")
                                    ChatAgentHeader(
                                        prefix =
                                            if (task?.peer != null) "Peer message from"
                                            else "Message from",
                                        agent = s.agents.find { it.id == task?.delegatorId },
                                        fallback = "Companion",
                                    )
                                if (message.role == "guidance")
                                    Text(
                                        "Your guidance",
                                        color = Stone,
                                        style = MaterialTheme.typography.labelMedium,
                                    )
                                Column {
                                    ChatWorkReturn(
                                        vm,
                                        task?.takeIf {
                                            message.role == "assistant" &&
                                                it.returnThreadId == thread
                                        },
                                        message.runId,
                                    ) {
                                        MessageTimestampRevealRow(message.createdAt, owner) {
                                            MessageSwipeActionsRow(
                                                canReply = canReply,
                                                canDelete = canDelete,
                                                onReply = { vm.startReply(message) },
                                                onAskDelete = { vm.askDeleteMessage(message) },
                                            ) {
                                                val alreadyPresentedLive =
                                                    if (owner) message.runId in echoedRunIds
                                                    else message.runId in streamedRunIds
                                                Row(
                                                    Modifier.fillMaxWidth()
                                                        .then(
                                                            if (
                                                                message.id !in initialThreadMessageIds &&
                                                                    !alreadyPresentedLive
                                                            )
                                                                Modifier.cardEntrance("msg:" + message.id)
                                                            else Modifier
                                                        ),
                                                    horizontalArrangement =
                                                        if (owner) Arrangement.End
                                                        else Arrangement.Start,
                                                ) {
                                                    if (!owner) {
                                                        ContributorAvatars(
                                                            speaker,
                                                            task
                                                                ?.takeIf {
                                                                    it.returnThreadId == thread
                                                                }
                                                                ?.let { t ->
                                                                    s.agents.find {
                                                                        it.id == t.executorId
                                                                    }
                                                                },
                                                        )
                                                        Spacer(Modifier.width(8.dp))
                                                    }
                                                    val visibleText =
                                                        if (
                                                            task?.peer != null &&
                                                                message.role == "assignment"
                                                        )
                                                            message.peerAssignment?.displayText
                                                                ?: message.text
                                                        else message.text
                                                    MessageReactionTarget(
                                                        message,
                                                        canReact,
                                                        { vm.chatInteractions.react(message, it) },
                                                        modifier =
                                                            Modifier.weight(1f, fill = false)
                                                                .widthIn(max = 650.dp),
                                                        recent = vm.chatInteractions.recentReactions,
                                                        catalog = emojiCatalog,
                                                        bubble = true,
                                                        onReply =
                                                            if (canReply) {
                                                                { vm.startReply(message) }
                                                            } else null,
                                                        onDelete =
                                                            if (canDelete) {
                                                                { vm.askDeleteMessage(message) }
                                                            } else null,
                                                    ) {
                                                        Column(
                                                            verticalArrangement =
                                                                Arrangement.spacedBy(8.dp)
                                                        ) {
                                                            if (message.replyTo != null)
                                                                QuotedReplyHeader(
                                                                    replyTo = message.replyTo,
                                                                    agentName = speaker.name,
                                                                    onOwnerBubble = owner,
                                                                    onClick =
                                                                        if (!message.replyTo.deleted) {
                                                                            {
                                                                                vm.jumpToMessage(
                                                                                    message.replyTo.messageId
                                                                                )
                                                                            }
                                                                        } else null,
                                                                )
                                                            if (visibleText.isNotEmpty())
                                                                MessageBody(
                                                                    visibleText,
                                                                    selectable =
                                                                        !reactionSupported ||
                                                                            reactionMessageTextSelectable,
                                                                )
                                                            if (message.voiceSource != null)
                                                                Box(Modifier.align(Alignment.End)) {
                                                                    VoiceMemoBadge(
                                                                        vm.voiceMessages,
                                                                        message.voiceSource,
                                                                    )
                                                                }
                                                            if (message.attachments.isNotEmpty())
                                                                Text(
                                                                    "Your attachments",
                                                                    color = Stone,
                                                                    style =
                                                                        MaterialTheme.typography
                                                                            .labelMedium,
                                                                )
                                                            for (file in
                                                                message
                                                                    .attachments) MessageAttachmentCard(
                                                                vm,
                                                                file,
                                                            )
                                                            if (message.role == "assistant")
                                                                MessageOutputFiles(
                                                                    message.outputs,
                                                                    s.agents,
                                                                    vm::openArtifact,
                                                                    vm.files,
                                                                )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }

                                }
                            }
                        }
                    }
                }
            }
            if (vm.chatInteractions.threadId == thread && vm.chatInteractions.next != null)
                item(key = "earlier-cards") {
                    TextButton(onClick = { vm.chatInteractions.refresh(true) }) {
                        Text("Earlier cards")
                    }
                }
            if (vm.ruleDraftCards.threadId == thread && vm.ruleDraftCards.next != null)
                item(key = "earlier-proposals") {
                    TextButton(
                        onClick = { vm.ruleDraftCards.refresh(true) },
                        enabled = !vm.ruleDraftCards.loading,
                    ) {
                        Text("Earlier setup proposals")
                    }
                }
            if (vm.messageCards.threadId == thread && vm.messageCards.more)
                item(key = "more-drafts") {
                    TextButton(
                        onClick = {
                            vm.openGmailDrafts(if (agent.role == "minion") agent.id else null)
                        }
                    ) {
                        Text("All drafts & approvals")
                    }
                }
            if (s.nextBefore != null)
                item(key = "earlier") {
                    TextButton(onClick = { vm.loadMessages(true) }, enabled = !s.historyLoading) {
                        Text(
                            if (s.historyLoading) "Loading earlier messages…"
                            else "Earlier messages"
                        )
                    }
                }
        }
        ChatRecoveryStrip(vm, agent, thread)
        if (watch != null) {
            Column(
                Modifier.fillMaxWidth().padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    "This thread analyzes one reviewed source observation. Ask in the main chat for a separate follow-up.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                TextButton(onClick = { vm.openWatch(watch.watchId) }) {
                    Text("Inspect source rule")
                }
                TextButton(onClick = vm::returnToMainChat) { Text("Companion’s chat") }
            }
        } else if (peer != null) {
            Column(
                Modifier.fillMaxWidth().padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(peer.readOnlyReason, color = Stone, style = MaterialTheme.typography.bodySmall)
                TextButton(onClick = vm::returnToMainChat) { Text("Requesting identity’s chat") }
            }
        } else {
            val activeReply =
                s.replyingTo?.takeIf {
                    s.replyingToThreadId == thread && "chat-message-replies-v1" in s.features
                }
            VoiceDraftStrip(vm, thread)
            if (activeReply != null) {
                ComposerReplyBar(
                    message = activeReply,
                    agentName = agent.name,
                    onCancel = vm::cancelReply,
                )
            }
            ChatAttachments(vm, agent, thread) { attach ->
                val available =
                    agent.status == "active" &&
                        !s.busy &&
                        !s.pendingSend &&
                        !vm.composerFiles.preparing &&
                        !vm.composerFiles.transferring
                CompactComposer(
                    s.draft,
                    if (s.taskId != null) "Guide this work thread" else "Message " + agent.name,
                    vm::editDraft,
                    agent.status == "active",
                    (s.draft.isNotBlank() || vm.composerFiles.selected.isNotEmpty()) && available,
                    available &&
                        "attachments-v1" in s.features &&
                        (vm.composerFiles.pending == null || !vm.composerFiles.transferring) &&
                        vm.composerFiles.selected.size < 3,
                    available &&
                        "voice-messages-v1" in s.features &&
                        s.voiceReady &&
                        !s.voiceInDraft &&
                        (vm.voice.draft == null || vm.voice.recording) &&
                        pendingServerVoiceJob(vm, thread) == null,
                    vm.composerFiles.selected.isNotEmpty(),
                    {
                        viewport.followLatest()
                        vm.send()
                    },
                    attach,
                    voiceActions.toggle,
                    voiceActions.start,
                    {
                        viewport.followLatest()
                        voiceActions.release()
                    },
                    voiceActions.cancel,
                    onEscape = if (activeReply != null) vm::cancelReply else null,
                )
            }
        }
    }
    s.pendingDeleteMessage?.let { target ->
        DeleteMessageConfirmDialog(
            message = target,
            deleting = s.deletingMessageId == target.id,
            onDismiss = vm::dismissDeleteMessage,
            onConfirm = vm::confirmDeleteMessage,
        )
    }
}

@Composable
internal fun ActivityScreen(vm: FurbyViewModel, agentId: String?) {
    val s = vm.state
    val runs =
        s.runs
            .filter { it.taskId == null && (agentId == null || it.agentId == agentId) }
            .sortedByDescending { it.createdAt }
    val tasks =
        s.tasks
            .filter { agentId == null || it.executorId == agentId }
            .sortedWith(
                compareByDescending<WorkTask> { it.active }.thenByDescending { it.createdAt }
            )
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            Text(
                if (agentId == null) "Everyone’s work, together" else "Work and threads",
                color = Stone,
            )
        }
        if (agentId == null && "camoufox-browser-v1" in s.features)
            item {
                ActionRow("Companion browser", "Live web view · view or take control") {
                    vm.openScreen("browser")
                }
            }
        if ("schedules-v1" in s.features)
            item {
                ActionRow(
                    "Schedules",
                    if (agentId == null) "Timing, work threads and saved results"
                    else
                        "Scheduled work for " +
                            (s.agents.find { it.id == agentId }?.name ?: "this Minion"),
                ) {
                    vm.openSchedules(agentId)
                }
            }
        if ("watch-analysis-v1" in s.features)
            item {
                ActionRow("Proactive help", "Recurring checks and saved updates") {
                    vm.openWatches(agentId)
                }
            }
        if ("gmail-drafts-v1" in s.features)
            item {
                ActionRow(
                    "Drafts & approvals",
                    "Review and approve messages before sending",
                ) {
                    vm.openGmailDrafts(agentId)
                }
            }
        if (runs.isEmpty() && tasks.isEmpty())
            item {
                EmptyPanel(
                    "Nothing underway",
                    "Ask your Companion to start a work thread. Assignments and saved results will appear here.",
                )
            }
        items(tasks, key = { it.id }) { task -> WorkTaskCard(vm, task) }
        if (s.nextTasksBefore != null)
            item { TextButton(onClick = { vm.loadTasks(true) }) { Text("Earlier work threads") } }
        if (runs.isNotEmpty())
            item { Text("Conversations", style = MaterialTheme.typography.titleMedium) }
        items(runs, key = { it.id }) { run ->
            val agent = s.agents.find { it.id == run.agentId }
            SoftCard(
                onClick = { vm.openRun(run.id) },
                modifier = selectedWorkspaceItem(s.screen == "run" && s.runId == run.id),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (agent != null) Avatar(agent.look, 38.dp)
                    Column(Modifier.weight(1f).padding(start = 12.dp)) {
                        Text(
                            run.input,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Text(
                            (agent?.name ?: "Identity") + " · " + run.status.replace('_', ' '),
                            color = if (run.active) Sage else Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    Text("→", color = Apricot)
                }
            }
        }
    }
}

@Composable
internal fun MinionsScreen(vm: FurbyViewModel, compact: Boolean = false) {
    var archived by rememberSaveable { mutableStateOf(false) }
    val all = vm.state.agents.filter { it.role == "minion" }
    val minions = all.filter { (it.status == "archived") == archived }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item {
            Text(
                if (archived) "Archived Minions · history kept"
                else "Little helpers. Their own space.",
                color = Stone,
            )
            if (archived || all.any { it.status == "archived" })
                TextButton(onClick = { archived = !archived }) {
                    Text(
                        if (archived) "Back to Minions"
                        else "Archived (" + all.count { it.status == "archived" } + ")"
                    )
                }
        }
        item { MinionDeletionControl(vm.minionDeletion, all, all = true) }
        if (minions.isEmpty())
            item {
                EmptyPanel(
                    if (archived) "No archived Minions" else "A little help, when you want it",
                    if (archived) "Archived history stays available here."
                    else
                        (vm.state.companion?.name ?: "Your Companion") +
                            " can work on its own. Add a Minion for a lasting helper with its own memory and threads.",
                )
                Primary("Create a Minion") { vm.openScreen("create") }
            }
        items(minions, key = { it.id }) { agent ->
            val selected =
                vm.state.minionId == agent.id ||
                    vm.state.task?.executorId == agent.id ||
                    vm.state.profileId == agent.id
            SoftCard(
                onClick = { vm.openMinion(agent) },
                modifier = selectedWorkspaceItem(selected),
            ) {
                Row(verticalAlignment = Alignment.Top) {
                    Avatar(agent.look, if (compact) 36.dp else 58.dp)
                    Column(Modifier.weight(1f).padding(start = if (compact) 10.dp else 14.dp)) {
                        Text(
                            agent.name,
                            style =
                                if (compact) MaterialTheme.typography.titleMedium
                                else MaterialTheme.typography.titleLarge,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            agent.purpose,
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val current =
                            vm.state.runs.lastOrNull { it.agentId == agent.id && it.active }
                        Text(
                            if (current != null) current.status + " · " + current.input
                            else if (agent.status != "active")
                                agent.status.replaceFirstChar { it.uppercase() }
                            else "Open workspace →",
                            color = if (current != null) Sage else Apricot,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ProfileScreen(vm: FurbyViewModel) {
    val agent = vm.state.profile ?: return
    ScrollPage(agent.name + "’s profile", vm::back) {
        Avatar(agent.look, 96.dp)
        TextButton(onClick = { vm.openScreen("appearance") }) { Text("Change look") }
        Text(agent.name, style = MaterialTheme.typography.headlineLarge)
        Text(
            if (agent.role == "companion") "Main Companion"
            else "Minion · reports to " + vm.state.companion?.name,
            color = Stone,
        )
        Spacer(Modifier.height(12.dp))
        if (agent.role == "companion" && vm.ownerDesktop.access == DesktopAccess.Idle)
            ActionRow("Open Desktop", "Use the Raspberry Pi and pause automation", vm.ownerDesktop::open)
        Text("Make it yours", style = MaterialTheme.typography.titleMedium)
        ActionRow("Appearance", "Character or your own image") { vm.openScreen("appearance") }
        if (agent.role == "companion") ThemeChoice()
        ActionRow("Soul & instructions", agent.purpose) { vm.openScreen("instructions") }
        ActionRow("Models & thinking", agent.model) { vm.openScreen("models") }
        if ("providers-v1" in vm.state.features)
            ActionRow("Provider setup", "AI model sign-ins and accounts") {
                vm.openScreen("providers")
            }
        if ("integration-catalog-v1" in vm.state.features)
            ActionRow("Integrations", "Extensions · Pi MCP · Composio") {
                vm.openScreen("integrations")
            }
        else if ("connections-v1" in vm.state.features)
            ActionRow("Connections", "Connected tools and reviewed access") {
                vm.openScreen("connections")
            }
        ActionRow("Memory", "What " + agent.name + " learns") { vm.openScreen("memory") }
        if (agent.role == "companion" && "camoufox-browser-v1" in vm.state.features)
            ActionRow("Browser", "Live web view · view or take control") {
                vm.openScreen("browser")
            }
        if ("schedules-v1" in vm.state.features)
            ActionRow("Schedules", "Work and run history for " + agent.name) {
                vm.openSchedules(agent.id)
            }
        if ("watch-analysis-v1" in vm.state.features)
            ActionRow("Proactive help", "What " + agent.name + " may watch, analyze and prepare") {
                vm.openWatches(agent.id)
            }
        if ("workspace-access" in vm.state.features)
            ActionRow("Tools & permissions", "Allowed workspace files and delegation") {
                vm.openScreen("access")
            }
        if (agent.role == "companion" && "directory-access-v1" in vm.state.features)
            ActionRow("File access", "Shared vault and folder permissions") {
                vm.openScreen("directory-access")
                vm.directoryAccess.review(null)
            }
        if ("identity-lifecycle" in vm.state.features)
            ActionRow(
                "Work & lifecycle",
                if (agent.role == "minion") agent.status + " · pause, stop, archive or restore"
                else "Stop current or queued work",
            ) {
                vm.openScreen("lifecycle")
            }
        ActionRow("Server connection", vm.serverAddress) { vm.openScreen("connection") }
        if ("telegram-channel-v1" in vm.state.features)
            ActionRow("Channels", "Telegram and connected messaging") {
                vm.openScreen("channels")
            }
        if (agent.role == "companion" && "attention-v1" in vm.state.features)
            ActionRow("Notifications", "Stay connected · private alerts on this device") {
                vm.openScreen("notifications")
                vm.notifications.enter()
            }
        if ("devices-v2" in vm.state.features)
            ActionRow("Device access", "Paired phones, Macs and access") {
                vm.openScreen("devices")
            }
        ProfileAdvancedSettings(agent, vm.state.features, vm::openScreen) {
            vm.openDebugHistory(if (agent.role == "companion") null else agent.id)
        }
    }
}

@Composable
private fun InstructionsScreen(vm: FurbyViewModel) {
    val agent = vm.state.profile ?: return
    var name by rememberSaveable(agent.id, agent.revision) { mutableStateOf(agent.name) }
    var purpose by rememberSaveable(agent.id, agent.revision) { mutableStateOf(agent.purpose) }
    var soul by rememberSaveable(agent.id, agent.revision) { mutableStateOf(agent.soul) }
    var instructions by
        rememberSaveable(agent.id, agent.revision) { mutableStateOf(agent.instructions) }
    ScrollPage("Soul & instructions", vm::back) {
        Avatar(agent.look, 52.dp)
        Input(name, { name = it }, "Name", single = true)
        Input(purpose, { purpose = it }, "Purpose")
        Input(soul, { soul = it }, "Soul", minLines = 3)
        Input(instructions, { instructions = it }, "System instructions", minLines = 5)
        Text("Permissions are controlled separately.", color = Stone)
        Primary("Save changes", name.isNotBlank() && !vm.state.busy) {
            vm.saveAgent(
                agent,
                JSONObject()
                    .put("name", name.trim())
                    .put("purpose", purpose.trim())
                    .put("soul", soul)
                    .put("instructions", instructions),
            )
        }
    }
}

@Composable
private fun CreateScreen(vm: FurbyViewModel) {
    var name by rememberSaveable { mutableStateOf("") }
    var purpose by rememberSaveable { mutableStateOf("") }
    var review by rememberSaveable { mutableStateOf(false) }
    ScrollPage(
        if (review) "Review Minion" else "Create a Minion",
        { if (review) review = false else vm.back() },
    ) {
        Avatar(
            Look(if ("produce-appearance-v1" in vm.state.features) "pear" else "bean", "#B5CBB7"),
            90.dp,
        )
        if (review) {
            Text(name, style = MaterialTheme.typography.titleLarge)
            Text(purpose, color = Stone)
            SoftCard {
                Text("Reports to " + vm.state.companion?.name)
                Text("Own memory, conversation and task threads")
                Text("No delegated tools or peer access", color = Stone)
            }
            Text("Not created yet", color = Stone)
            Primary("Create Minion", !vm.state.busy) { vm.createMinion(name, purpose) }
            TextButton(onClick = { review = false }) { Text("Go back and edit") }
        } else {
            Input(name, { name = it }, "Name your Minion", single = true)
            Input(purpose, { purpose = it }, "What should it help with?", minLines = 3)
            Text(
                "It keeps its own learning. " +
                    vm.state.companion?.name +
                    " can use what it learns.",
                color = Stone,
            )
            Primary("Review Minion", name.isNotBlank() && purpose.isNotBlank()) { review = true }
        }
    }
}

@Composable
private fun ConnectionScreen(vm: FurbyViewModel) {
    ScrollPage("Server connection", vm::back) {
        Avatar(vm.state.companion?.look ?: Look(), 90.dp)
        Text(vm.state.connection, style = MaterialTheme.typography.titleLarge)
        Text(vm.serverAddress, color = Stone)
        ServerRouteControls(vm.serverRoutes)
        if ("telegram-channel-v1" in vm.state.features || vm.channels.kind != null)
            ActionRow("Channels", "Inspect routing and saved delivery recovery") {
                vm.openScreen("channels")
            }
        Text(
            "Accepted work stays on your server even if this device disconnects. Reconnecting fetches saved state without resending a task.",
            color = Stone,
        )
        Primary("Reconnect", !vm.state.connecting, vm::reconnect)
        TextButton(onClick = vm::disconnect) { Text("Disconnect this app") }
        Text(
            "This removes the saved device credential from this device. It does not delete server history.",
            style = MaterialTheme.typography.bodySmall,
            color = Stone,
        )
    }
}

@Composable
private fun RunScreen(vm: FurbyViewModel) {
    val run = vm.state.runs.find { it.id == vm.state.runId }
    ScrollPage("Run details", vm::back) {
        if (run == null)
            Text("This task is not in the current activity page. Reconnect to refresh.")
        else {
            val agent = vm.state.agents.find { it.id == run.agentId }
            if (agent != null) {
                Avatar(agent.look, 60.dp)
                Text(agent.name, style = MaterialTheme.typography.titleLarge)
            }
            if (run.origin == "return") Text("Returning a saved work-thread result")
            else Text(run.input)
            run.retryOf?.let { original ->
                TextButton(onClick = { vm.openRun(original) }) { Text("Original saved attempt") }
            }
            run.taskId?.let { id ->
                TextButton(onClick = { vm.openTask(id) }) { Text("Open work thread") }
            }
            Text(run.status.replace('_', ' '), color = if (run.active) Sage else Stone)
            for (request in vm.directoryAccess.requests.filter { it.runId == run.id }) ActionRow(
                "Needs your approval",
                request.targets.firstOrNull()?.path.orEmpty(),
            ) {
                vm.openDirectoryRequest(request.id)
            }
            Text(
                run.model ?: "Model chosen when work starts",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            run.requestedModel?.let {
                Text("Requested: " + it, color = Stone, style = MaterialTheme.typography.bodySmall)
            }
            run.modelReason?.let {
                Text(it, color = Stone, style = MaterialTheme.typography.bodySmall)
            }
            run.modelBudget?.let { RunModelBudgetContent(it) }
            if (run.output.isNotBlank()) SoftCard { MessageBody(run.output) }
            run.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            RunRetryControls(
                run,
                vm.runRetries.view(run.id),
                vm.canRetryInCurrentChat(run) && !vm.runRetries.blocked,
                { vm.runRetries.retry(run, vm.state.chatThreadId ?: run.threadId) },
                { vm.runRetries.check(run.id) },
                { vm.showSavedRetry(run) },
            )
            vm.state.progress[run.id]?.let { step ->
                Text(
                    "Current step: " + step,
                    color = Sage,
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            val toolEntries = vm.state.tools[run.id].orEmpty()
            Text("Tool calls", style = MaterialTheme.typography.titleMedium)
            if (toolEntries.isEmpty()) {
                Text(
                    if (run.active) "Waiting for tool activity…"
                    else "No live tool calls recorded in this session.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            } else {
                SoftCard {
                    for (entry in toolEntries) {
                        Text(entry, color = Stone, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            val effects = vm.state.effects[run.id].orEmpty()
            if (effects.isNotEmpty())
                Text("Recent file operations", style = MaterialTheme.typography.titleMedium)
            for (effect in effects) SoftCard {
                Text(effect.path, style = MaterialTheme.typography.titleMedium)
                Text(
                    if (effect.reconciled) "Saved file state confirmed"
                    else effect.status.replace('_', ' '),
                    color = Stone,
                )
                effect.error?.let { Text(it, color = Stone) }
                if (effect.status == "uncertain")
                    TextButton(onClick = { vm.reconcileEffect(effect) }, enabled = !vm.state.busy) {
                        Text("Check saved file state")
                    }
            }
            if (run.active) Primary("Stop work", run.status != "cancel_requested") { vm.stop(run) }
        }
    }
}

@Composable
internal fun BackTitle(title: String, back: () -> Unit, maxLines: Int = 2) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        TextButton(
            onClick = back,
            modifier =
                Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp).semantics {
                    contentDescription = "Back"
                },
        ) {
            Text("←")
        }
        Text(
            title,
            style = MaterialTheme.typography.titleMedium,
            maxLines = maxLines,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun ScrollPage(
    title: String? = null,
    back: (() -> Unit)? = null,
    maxLines: Int = 2,
    content: @Composable ColumnScope.() -> Unit,
) {
    val scroll = rememberSaveable(saver = ScrollState.Saver) { ScrollState(0) }
    Column(Modifier.fillMaxSize()) {
        if (title != null && back != null) {
            Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                BackTitle(title, back, maxLines)
            }
        }
        Column(
            Modifier.weight(1f)
                .fillMaxWidth()
                .verticalScroll(scroll)
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            content = content,
        )
    }
}

@Composable
internal fun SoftCard(
    onClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier
            .fillMaxWidth()
            .background(Graphite, RoundedCornerShape(20.dp))
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        content = content,
    )
}

@Composable
internal fun EmptyPanel(title: String, body: String) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 28.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(title, style = MaterialTheme.typography.titleMedium)
        Text(body, color = Stone)
    }
}

@Composable
internal fun Input(
    value: String,
    change: (String) -> Unit,
    label: String,
    single: Boolean = false,
    minLines: Int = 1,
) {
    OutlinedTextField(
        value,
        change,
        Modifier.fillMaxWidth(),
        label = { Text(label) },
        singleLine = single,
        minLines = minLines,
        maxLines = if (single) 1 else 12,
        shape = RoundedCornerShape(18.dp),
    )
}

@Composable
internal fun Primary(label: String, enabled: Boolean = true, click: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    val haptics = LocalAppHaptics.current
    Button(
        onClick = {
            haptics.confirm()
            click()
        },
        enabled = enabled,
        interactionSource = interaction,
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).tactilePress(interaction, enabled),
        shape = RoundedCornerShape(18.dp),
    ) {
        Text(label)
    }
}

@Composable
internal fun ActionRow(title: String, subtitle: String, click: () -> Unit) {
    SoftCard(onClick = click) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleMedium)
                Text(subtitle, color = Stone, style = MaterialTheme.typography.bodySmall)
            }
            Text("→", color = Apricot)
        }
    }
}

@Composable
private fun ChoiceRow(options: List<String>, selected: String, change: (String) -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (option in options) FilterChip(
            selected == option,
            { change(option) },
            label = { Text(option.replaceFirstChar { it.uppercase() }) },
        )
    }
}

@Composable
private fun ErrorCard(text: String, dismiss: () -> Unit, reconnect: (() -> Unit)?) {
    Column(
        Modifier.fillMaxWidth()
            .padding(horizontal = 16.dp)
            .background(Graphite, RoundedCornerShape(18.dp))
            .padding(12.dp)
    ) {
        Text(text, style = MaterialTheme.typography.bodySmall)
        Row {
            if (reconnect != null) TextButton(onClick = reconnect) { Text("Reconnect") }
            TextButton(onClick = dismiss) { Text("Dismiss") }
        }
    }
}
