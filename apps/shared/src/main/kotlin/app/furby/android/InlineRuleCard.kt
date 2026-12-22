@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.unit.dp

@Composable
internal fun ConversationRuleCard(
    vm: FurbyViewModel,
    card: RuleDraftCard,
    presentation: String = "rule-draft:" + card.id,
) {
    val name: (String) -> String = { id ->
        vm.state.agents.find { it.id == id }?.name ?: "Saved executor"
    }
    if (card.kind == "watch")
        InlineWatchCard(
            vm.inlineRules.watch(card.ruleId),
            card,
            presentation,
            name,
            vm.inlineRules.generation,
            vm.state.connected,
        )
    else
        InlineScheduleCard(
            vm.inlineRules.schedule(card.ruleId),
            card,
            presentation,
            name,
            vm.inlineRules.generation,
            vm.state.connected,
        )
}

@Composable
internal fun InlineRuleConfirmation(
    action: String,
    enabled: Boolean,
    confirm: () -> Unit,
    cancel: () -> Unit,
) {
    Text(
        when (action) {
            "run-now" -> "Run once now?"
            "stop" -> "Stop current work?"
            "revoke" -> "Revoke this authority?"
            "pause" -> "Pause future work?"
            else -> "Archive this rule?"
        },
        style = MaterialTheme.typography.titleMedium,
    )
    Text(
        when (action) {
            "run-now" ->
                "Starts one occurrence using the existing reviewed permissions. Future timing stays the same."
            "stop" ->
                "Stops current and queued work. Saved results remain, and future timing stays the same."
            "revoke" ->
                "Ends future source authority and withholds pending work. Saved history remains."
            "pause" -> "Pauses future starts. Already running work can finish."
            else -> "Ends future starts and retains the saved history."
        },
        color = Stone,
    )
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(onClick = confirm, enabled = enabled) {
            Text(
                when (action) {
                    "run-now" -> "Run once"
                    "stop" -> "Stop work"
                    "revoke" -> "Revoke"
                    "pause" -> "Pause"
                    else -> "Archive"
                }
            )
        }
        TextButton(onClick = cancel, enabled = enabled) { Text("Cancel") }
    }
}
