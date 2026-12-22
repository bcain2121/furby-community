package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

internal fun emptyChatSuggestions(
    features: Set<String>,
    companion: Boolean,
    mailConnected: Boolean,
): List<String> = buildList {
    if (companion && mailConnected && "gmail-auth-v1" in features) add("Check my email")
    if ("task-threads" in features) add("Help me plan a task")
    if ("memory" in features) add("What do you remember about me?")
    if ("integration-catalog-v1" in features) add("What integrations are connected?")
}
    .take(3)

@Composable
internal fun EmptyChatSuggestions(vm: FurbyViewModel, agent: Agent) {
    val suggestions =
        emptyChatSuggestions(
            vm.state.features,
            agent.role == "companion",
            vm.integrations.gmail?.accounts?.isNotEmpty() == true,
        )
    if (suggestions.isEmpty() || vm.state.draft.isNotBlank() || vm.state.pendingSend) return
    Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (text in suggestions) AssistChip(
            onClick = { vm.editDraft(text) },
            label = { Text(text) },
        )
    }
}
