package app.furby.android

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun ChoiceOptionRow(
    letter: String,
    label: String,
    enabled: Boolean = true,
    selected: Boolean = false,
    description: String? = null,
    recommended: Boolean = false,
    choose: () -> Unit,
) {
    val interactionSource = remember { MutableInteractionSource() }
    val haptics = LocalAppHaptics.current
    Row(
        Modifier.fillMaxWidth()
            .tactilePress(interactionSource, enabled)
            .background(
                if (selected) Apricot.copy(alpha = .15f)
                else androidx.compose.ui.graphics.Color.Transparent,
                RoundedCornerShape(12.dp),
            )
            .clickable(
                interactionSource = interactionSource,
                indication = androidx.compose.foundation.LocalIndication.current,
                enabled = enabled,
                role = androidx.compose.ui.semantics.Role.Button,
                onClick = {
                    haptics.confirm()
                    choose()
                },
            )
            .heightIn(min = 48.dp)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            Modifier.size(26.dp)
                .background(
                    if (selected) Apricot else Stone.copy(alpha = .16f),
                    RoundedCornerShape(7.dp),
                ),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                letter,
                color = if (selected) Charcoal else Ivory,
                style = MaterialTheme.typography.labelMedium,
            )
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    label,
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (enabled || selected) Ivory else Stone,
                )
                if (recommended && !selected)
                    Text(
                        "Recommended",
                        style = MaterialTheme.typography.labelSmall,
                        color = Apricot,
                    )
            }
            if (!description.isNullOrBlank() && !selected)
                Text(
                    description,
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
        }
    }
}

@Composable
internal fun ChoiceCardContent(
    card: ChatChoice,
    enabled: Boolean,
    choose: (String) -> Unit,
    repost: () -> Unit,
    cancelTask: () -> Unit = {},
    author: String? = null,
) {
    val selected = card.selectedOption
    FurbyCardShell(
        badge = "Decision",
        title = card.title,
        author = author,
        statusPill = if (card.selected == null) "Choose one" else null,
        awaitingInput = card.selected == null,
        compactReceipt = if (selected != null) "Decision saved" else null,
        receiptPositive = true,
        cardKey = "choice:" + card.id,
        collapsedPreview =
            if (selected != null) {
                {
                    ChoiceOptionRow(
                        selected.first,
                        selected.second,
                        enabled = false,
                        selected = true,
                    ) {}
                }
            } else null,
    ) {
        if (card.body.isNotBlank()) MessageBody(card.body)
        for ((id, label) in card.options) ChoiceOptionRow(
            id,
            label,
            enabled && card.selected == null,
            card.selected == id,
            choose = { choose(id) },
            description = card.descriptions[id],
            recommended = id in card.recommended,
        )
        if (selected == null && card.selected != null)
            Text(
                when (card.selected) {
                    "reply" -> "Answered in chat"
                    "cancelled" -> "Question cancelled"
                    else -> "Answered · ${card.selected}"
                },
                style = MaterialTheme.typography.labelMedium,
                color = Sage,
            )
        else if (card.selected == null)
            Text("Or reply in chat", style = MaterialTheme.typography.bodySmall, color = Stone)
        if (card.canCancelTask && card.selected == null)
            TextButton(onClick = cancelTask, enabled = enabled) { Text("Cancel task") }
        if (selected == null) TextButton(onClick = repost, enabled = enabled) { Text("Show again") }
    }
}

@Composable
internal fun RepostChatCard(vm: FurbyViewModel, post: ChatCardPost) {
    val c = vm.chatInteractions
    when (post.kind) {
        "choice" -> {
            val choice = ChatChoice.from(post.value)
            val sourceAgentId =
                post.value.optionalText("agentId")?.takeIf { it != vm.state.recipient?.id }
            val sourceAgent = sourceAgentId?.let { id -> vm.state.agents.find { it.id == id } }
            val sourceThreadId = post.value.optionalText("threadId")
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (sourceAgentId != null) {
                    ChatAgentHeader(
                        prefix = "Message from",
                        agent = sourceAgent,
                        fallback = "Saved agent",
                    )
                }
                if (
                    sourceThreadId != null &&
                        sourceThreadId != post.threadId &&
                        !choice.contextText.isNullOrBlank() &&
                        choice.contextText != choice.body
                ) {
                    Row(Modifier.fillMaxWidth()) {
                        sourceAgent?.let {
                            Avatar(it.look, 26.dp)
                            Spacer(Modifier.width(8.dp))
                        }
                        Surface(
                            color = Graphite,
                            shape = RoundedCornerShape(18.dp),
                            modifier = Modifier.widthIn(max = 650.dp),
                        ) {
                            Box(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                                MessageBody(choice.contextText)
                            }
                        }
                    }
                }
                ChoiceCardContent(
                    choice,
                    !c.busy &&
                        !c.blocked &&
                        c.pending == null &&
                        vm.state.recipient?.status == "active",
                    { c.choose(choice, it) },
                    { c.repost(post.kind, post.referenceId) },
                    { c.cancelTask(choice) },
                    author = sourceAgent?.name?.let { "From $it" },
                )
                if (choice.selectedOption == null)
                    post.value.optJSONObject("answer")?.let { answer ->
                        val run = Run.from(answer)
                        var result by remember(run.id) { mutableStateOf(false) }
                        Text(
                            if (run.active) "Working on your answer…"
                            else "Follow-up · " + run.status.replaceFirstChar { it.uppercase() },
                            color = Stone,
                            style = MaterialTheme.typography.labelSmall,
                        )
                        if (!run.active) {
                            TextButton(onClick = { result = !result }) {
                                Text(if (result) "Hide result" else "Show result")
                            }
                            if (result) {
                                if (run.output.isNotBlank()) MessageBody(run.output)
                                ChatRunFailure(vm, run)
                                answer.optJSONObject("outputs")?.let {
                                    MessageOutputFiles(
                                        MessageOutputs.from(it),
                                        vm.state.agents,
                                        vm::openArtifact,
                                        vm.files,
                                    )
                                }
                            }
                        }
                    }
            }
        }
        "composio-action" ->
            ComposioActionContent(vm.inlineServices.action(post.referenceId), post.value) { id ->
                vm.state.agents.find { it.id == id }?.name ?: "Saved agent"
            }
        "message-draft" ->
            ConversationDraftCard(vm, MessageDraftCard.from(post.value), "chat-card:" + post.id)
        "rule-draft" ->
            ConversationRuleCard(vm, RuleDraftCard.from(post.value), "chat-card:" + post.id)
        "key-setup" ->
            InlineKeySetupCard(
                vm.inlineServices.key(post.referenceId),
                KeySetup.from(post.value),
            ) { id ->
                vm.state.agents.find { it.id == id }?.name ?: "Saved agent"
            }
        "integration" ->
            InlineIntegrationCard(vm.inlineServices.integration(post.referenceId), post) { id ->
                vm.state.agents.find { it.id == id }?.name ?: "Saved agent"
            }
        "capability-request" ->
            TaskCapabilityCard(vm.taskCapabilities, post) { id ->
                vm.state.agents.find { it.id == id }?.name ?: "Saved agent"
            }
        "browser-handoff" -> BrowserHandoffCard(vm, post)
        "trigger-handoff-draft" -> TriggerHandoffCard(vm.triggerHandoffs, post)
        "connection-setup" -> InlineConnectionCard(vm, post)
        "notice-group" -> InlineNoticeGroupCard(vm, post)
        "run-result" -> {
            val saved = Run.from(post.value)
            val run = vm.state.runs.find { it.id == saved.id } ?: saved
            SoftCard {
                Text(
                    "Saved result · " +
                        (vm.state.agents.find { it.id == run.agentId }?.name ?: "Saved agent"),
                    style = MaterialTheme.typography.labelMedium,
                    color = Stone,
                )
                Text(
                    run.status.replaceFirstChar { it.uppercase() },
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
                if (run.output.isNotBlank()) MessageBody(run.output)
                ChatRunFailure(vm, run)
                post.value.optJSONObject("outputs")?.let {
                    MessageOutputFiles(
                        MessageOutputs.from(it),
                        vm.state.agents,
                        vm::openArtifact,
                        vm.files,
                    )
                }
                if (run.error == null)
                    TextButton(onClick = { vm.openRun(run.id) }) { Text("Inspect work details") }
            }
        }
        "directory" -> {
            val request = DirectoryRequest.from(post.value)
            InlinePermissionCard(
                vm.directoryAccess,
                request,
                vm.state.agents.find { it.id == request.agentId }?.name ?: "Saved agent",
            )
        }
        "custom-card" -> {
            val custom = CustomCard.from(post.value)
            val sourceAgentId = custom.agentId.takeIf { it != vm.state.recipient?.id }
            val sourceAgent = sourceAgentId?.let { id -> vm.state.agents.find { it.id == id } }
            val authorName = vm.state.agents.find { it.id == custom.agentId }?.name ?: "Companion"
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (sourceAgentId != null) {
                    ChatAgentHeader(
                        prefix = "Card from",
                        agent = sourceAgent,
                        fallback = "Saved agent",
                    )
                }
                CustomCardContent(
                    card = custom,
                    authorName = authorName,
                    enabled =
                        !c.busy &&
                            !c.blocked &&
                            c.pending == null &&
                            vm.state.recipient?.status == "active",
                    artifacts = vm.files,
                    openArtifact = vm::openArtifact,
                    submit = { actionId, values -> c.respondCustomCard(custom, actionId, values) },
                    cancelTask = { c.cancelCustomCardTask(custom) },
                )
            }
        }
    }
}
