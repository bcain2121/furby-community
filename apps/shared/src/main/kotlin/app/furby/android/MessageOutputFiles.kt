package app.furby.android

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable

/** These cards come only from registered immutable versions, never parsed assistant links. */
@Composable
internal fun MessageOutputFiles(
    outputs: MessageOutputs,
    agents: List<Agent>,
    open: (String) -> Unit,
    artifacts: ArtifactController? = null,
) {
    for (file in outputs.versions) {
        InlineMediaCard(
            file = file,
            authorName = agents.find { it.id == file.agentId }?.name ?: "Saved identity",
            artifacts = artifacts,
            open = open,
        )
    }
    if (outputs.truncated)
        Text(
            "Showing ${outputs.versions.size} of ${outputs.count} saved versions. Open Files for more.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
}
