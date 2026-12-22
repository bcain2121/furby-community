package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun ConversationDraftCard(
    vm: FurbyViewModel,
    card: MessageDraftCard,
    presentation: String = "draft:" + card.id,
) {
    val session = vm.inlineDrafts.session(card.draft.id)
    InlineMessageDraftCard(
        session,
        card,
        presentation,
        { id -> vm.state.agents.find { it.id == id }?.name ?: "Saved identity" },
        card.draft.agentId.takeUnless { it == vm.state.companion?.id },
        vm.inlineDrafts.generation,
        vm.state.connected,
    )
}

@Composable
internal fun MessageDraftCardView(
    card: MessageDraftCard,
    author: String,
    edit: () -> Unit,
    review: () -> Unit,
    source: () -> Unit,
) {
    val draft = card.draft
    FurbyCardShell(
        badge = draft.content.displayChannel,
        title = draft.content.displayTitle,
        author =
            (if (draft.sourceKind == "owner") "Prepared by you for " else "Prepared by ") + author,
        awaitingInput = draft.status == "pending",
        cardKey = "draft-view:" + card.id,
    ) {
        if (draft.content.contextSummary.isNotBlank())
            Text(
                draft.content.contextSummary,
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        if (draft.content.account.isNotBlank())
            Text(
                "From · " + draft.content.account,
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        Text(
            "To · " + draft.content.to.joinToString(", "),
            style = MaterialTheme.typography.bodySmall,
            color = Stone,
        )
        if (draft.content.cc.isNotEmpty())
            Text(
                "Cc · " + draft.content.cc.joinToString(", "),
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        if (draft.content.bcc.isNotEmpty())
            Text(
                "Bcc · " + draft.content.bcc.joinToString(", "),
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        HorizontalDivider(color = Graphite)
        SelectionContainer {
            Text(draft.content.body, maxLines = 10, overflow = TextOverflow.Ellipsis)
        }
        for (file in draft.files) Text(
            file.name + " · version ${file.revision} · " + fileSize(file.bytes),
            style = MaterialTheme.typography.bodySmall,
            color = Stone,
        )
        Text(
            card.stateLabel + " · version ${draft.revision}",
            style = MaterialTheme.typography.labelMedium,
            color = if (card.action?.status == "uncertain") Apricot else Sage,
        )
        if (card.action?.status == "uncertain")
            Text(
                "This message may already have been sent. Checking delivery will not send it again.",
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(onClick = edit, modifier = Modifier.weight(1f)) {
                Text(if (draft.status == "pending") "Edit / decline" else "View draft & delivery")
            }
            if (card.canReview)
                Button(onClick = review, modifier = Modifier.weight(1f)) { Text("Review & send") }
        }
        TextButton(onClick = source) { Text("Open source conversation") }
    }
}
