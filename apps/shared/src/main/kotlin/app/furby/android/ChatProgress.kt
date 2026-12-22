package app.furby.android

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** Work is a small inspection affordance. Only user-visible answer text streams into chat. */
@Composable
internal fun ChatRunStatus(
    vm: FurbyViewModel,
    fallbackAgent: Agent,
    run: Run,
    viewport: ChatViewportState? = null,
) {
    val agent = vm.state.agents.find { it.id == run.agentId } ?: fallbackAgent
    val approval = vm.directoryAccess.requests.firstOrNull { it.runId == run.id }
    val progressStep = vm.state.progress[run.id]?.takeIf { it.isNotBlank() }
    val recentTools = vm.state.tools[run.id].orEmpty()
    val anim =
        inferProduceAnimation(
            run = run,
            progressLabel = progressStep,
            recentTools = recentTools,
            needsApproval = approval != null,
        )
    val stepDetail =
        progressStep
            ?: anim
                .takeIf {
                    it != ProduceTaskAnimation.Thinking &&
                        it != ProduceTaskAnimation.Idle &&
                        it != ProduceTaskAnimation.WaitingApproval &&
                        it != ProduceTaskAnimation.CelebratingDone
                }
                ?.label
    val label =
        when (run.status) {
            "queued" -> "Getting ready…"
            "running" ->
                when {
                    approval != null -> "Needs your approval"
                    stepDetail != null ->
                        agent.name +
                            " · " +
                            stepDetail +
                            (if (stepDetail.endsWith("…")) "" else "…")
                    else -> agent.name + " is working…"
                }
            "cancel_requested" -> "Stopping…"
            "cancelled" -> "Stopped"
            "interrupted" -> "Interrupted"
            "failed" -> "Couldn’t finish"
            else -> run.status
        }
    val motion = LocalCompanionMotion.current
    // Never animate size while tokens stream so LazyColumn height deltas stay crisp and immediate.
    Column(
        modifier =
            if (motion && run.output.isBlank())
                Modifier.animateContentSize(
                    animationSpec =
                        spring(
                            dampingRatio = Spring.DampingRatioNoBouncy,
                            stiffness = Spring.StiffnessMediumLow,
                        )
                )
            else Modifier,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (run.status != "completed" && (run.output.isBlank() || !run.active))
            Row(
                Modifier.fillMaxWidth().heightIn(min = 40.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    onClick = { vm.openRun(run.id) },
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                    modifier =
                        Modifier.semantics {
                            contentDescription = "Monitor " + agent.name + "’s work"
                        },
                ) {
                    Avatar(
                        agent.look,
                        28.dp,
                        working = run.status == "running" && approval == null,
                        animation = if (run.active) anim else ProduceTaskAnimation.Idle,
                    )
                    Spacer(Modifier.width(8.dp))
                    val displayLabel = if (run.retryOf != null) "Retry · " + label else label
                    if (motion) {
                        AnimatedContent(
                            targetState = displayLabel,
                            modifier = Modifier.weight(1f, fill = false),
                            transitionSpec = {
                                fadeIn(tween(150)) togetherWith fadeOut(tween(110))
                            },
                            label = "RunStepLabel",
                        ) { currentLabel ->
                            Text(
                                currentLabel,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                color = if (run.active) Sage else Stone,
                                style = MaterialTheme.typography.labelMedium,
                            )
                        }
                    } else {
                        Text(
                            displayLabel,
                            modifier = Modifier.weight(1f, fill = false),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            color = if (run.active) Sage else Stone,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    Text("›", color = Stone)
                }
            }
        val isDetached = viewport != null && !viewport.following
        val isScrollingDetached = viewport != null && !viewport.following && viewport.list.isScrollInProgress
        var displayedOutput by remember(run.id) { mutableStateOf(run.output) }
        val latestOutput by rememberUpdatedState(run.output)
        if (!run.active || !isDetached || displayedOutput.isEmpty()) {
            if (displayedOutput != run.output) displayedOutput = run.output
        }
        LaunchedEffect(run.id, isDetached, isScrollingDetached, run.active) {
            if (!run.active || !isDetached) {
                displayedOutput = latestOutput
            } else if (!isScrollingDetached) {
                while (true) {
                    if (displayedOutput != latestOutput) {
                        displayedOutput = latestOutput
                    }
                    kotlinx.coroutines.delay(120)
                }
            }
        }
        if (displayedOutput.isNotBlank())
            Row(Modifier.fillMaxWidth()) {
                Avatar(
                    agent.look,
                    26.dp,
                    working = run.status == "running" && approval == null,
                    animation = if (run.active) anim else ProduceTaskAnimation.Idle,
                )
                Spacer(Modifier.width(8.dp))
                Box(
                    Modifier.weight(1f, fill = false)
                        .widthIn(max = 650.dp)
                        .background(Graphite, RoundedCornerShape(18.dp))
                        .padding(horizontal = 12.dp, vertical = 10.dp)
                ) {
                    CompositionLocalProvider(LocalMessageBackground provides Graphite) {
                        MessageBody(
                            displayedOutput,
                            selectable =
                                !vm.chatInteractions.supported || reactionMessageTextSelectable,
                        )
                    }
                }
            }
        if (run.outputTruncated)
            Text(
                "Open work details for the full reply",
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        if (!run.active) ChatRunFailure(vm, run)
    }
}

/**
 * Main-chat work notices retain the original saved task link. The real requester and worker stay
 * visible while its state changes; opening the row only inspects work.
 */
@Composable
internal fun ChatWorkThreadCard(vm: FurbyViewModel, task: WorkTask) {
    val requester = vm.state.agents.find { it.id == task.delegatorId }
    val worker = vm.state.agents.find { it.id == task.executorId }
    val presentation =
        savedWorkPresentation(
            task,
            requester,
            worker,
            vm.directoryAccess.requests.any {
                it.agentId == task.executorId &&
                    it.threadId == task.threadId &&
                    it.status == "pending"
            },
            task.latestRunId?.let { vm.state.progress[it] },
        )
    LiveWorkTransition(vm.workTransitions, "handoff:" + task.id) {
        ChatWorkThreadContent(task.title, presentation, requester, worker) {
            if (presentation.working && task.latestRunId != null) vm.openRun(task.latestRunId)
            else vm.openTask(task.id)
        }
    }
}

@Composable
internal fun ChatAgentHeader(
    prefix: String,
    agent: Agent?,
    fallback: String = "Saved agent",
    suffix: String? = null,
    working: Boolean = false,
    highlight: androidx.compose.ui.graphics.Color = Stone,
    description: String? = null,
    open: (() -> Unit)? = null,
) {
    val labelDesc =
        description
            ?: listOfNotNull(
                    prefix.takeIf { it.isNotBlank() },
                    agent?.name ?: fallback,
                    suffix?.trim(),
                )
                .joinToString(" ")
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 36.dp)
            .let { mod ->
                if (open != null) mod.clickable(onClickLabel = "Open work details", onClick = open)
                else mod
            }
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .semantics { contentDescription = labelDesc },
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (prefix.isNotBlank()) {
            Text(
                prefix + " ",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
            )
        }
        if (agent != null) {
            Avatar(agent.look, 18.dp, working = working)
            Spacer(Modifier.width(5.dp))
        }
        Text(
            agent?.name ?: fallback,
            color = highlight,
            style = MaterialTheme.typography.labelMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        suffix?.let {
            Text(
                it,
                color = highlight,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun ChatWorkThreadContent(
    title: String,
    presentation: SavedWorkPresentation,
    requester: Agent?,
    worker: Agent?,
    open: () -> Unit,
) {
    val desc =
        presentation.handoff +
            ". " +
            title +
            ". " +
            presentation.state +
            (presentation.delivery?.let { ". " + it } ?: "")
    when {
        presentation.working ->
            ChatAgentHeader(
                prefix = "",
                agent = worker,
                fallback = "Saved worker",
                suffix = " is working…  ›",
                working = true,
                highlight = Sage,
                description = desc,
                open = open,
            )
        presentation.needsOwnerInput ->
            ChatAgentHeader(
                prefix = "",
                agent = worker,
                fallback = "Saved worker",
                suffix = " · " + presentation.state + "  ›",
                highlight = Apricot,
                description = desc,
                open = open,
            )
        else ->
            ChatAgentHeader(
                prefix = "Messaged",
                agent = worker,
                fallback = "Saved worker",
                suffix =
                    if (presentation.state in listOf("Couldn’t finish", "Stopped"))
                        " · " + presentation.state
                    else null,
                highlight = Stone,
                description = desc,
                open = open,
            )
    }
}

/** The Companion's reply keeps its avatar. This source link names whose work it brings back. */
@Composable
internal fun ChatWorkReturn(
    vm: FurbyViewModel,
    task: WorkTask?,
    runId: String?,
    content: @Composable () -> Unit,
) {
    if (task == null) {
        content()
        return
    }
    val worker = vm.state.agents.find { it.id == task.executorId }
    LiveWorkTransition(vm.workTransitions, "result:" + runId, result = true) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            ChatAgentHeader(
                prefix = "Message from",
                agent = worker,
                fallback = "saved worker",
                description = "Open original work: " + task.title,
            ) {
                vm.openTask(task.id)
            }
            content()
        }
    }
}

@Composable
internal fun ChatWorkSourceContent(title: String, attribution: String, open: () -> Unit) {
    ChatActivityLink(attribution, description = "Open original work: " + title, open = open)
}
