package app.furby.android

import androidx.compose.material3.*
import androidx.compose.runtime.*

@Composable
internal fun InlineNoticeGroupCard(vm: FurbyViewModel, post: ChatCardPost) {
    val batch = NoticeBatch.from(post.value.getJSONObject("batch"))
    InlineNoticeGroupContent(
        vm.inlineServices.notices(batch.id),
        batch,
        { id -> vm.state.agents.find { it.id == id }?.name ?: "Saved agent" },
        vm::openNoticeSource,
    )
}

@Composable
internal fun InlineNoticeGroupContent(
    c: NoticeInboxController,
    batch: NoticeBatch,
    name: (String) -> String,
    open: (NoticeSource) -> Unit,
) {
    var expanded by remember(batch.id) { mutableStateOf(true) }
    LaunchedEffect(batch.id) { if (c.batch?.id != batch.id) c.open(batch.id) }
    SoftCard {
        Text("${batch.count} saved updates", style = MaterialTheme.typography.titleMedium)
        TextButton(onClick = { expanded = !expanded }) {
            Text(if (expanded) "Collapse updates" else "Show updates")
        }
        if (expanded) {
            if (c.busy) LinearProgressIndicator()
            c.error?.let { Text(it, color = WarmError) }
            for (source in c.sources) TextButton(onClick = { open(source) }) {
                Text(name(source.agentId) + " · " + source.label + " · " + source.createdAt)
            }
            if (c.next != null)
                TextButton(onClick = { c.open(batch.id, true) }, enabled = !c.busy) {
                    Text("More saved updates")
                }
            TextButton(onClick = { c.open(batch.id) }, enabled = !c.busy) {
                Text("Refresh saved updates")
            }
        }
    }
}
