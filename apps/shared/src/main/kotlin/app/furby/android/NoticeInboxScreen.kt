package app.furby.android

import androidx.compose.material3.*
import androidx.compose.runtime.Composable

@Composable
internal fun NoticeInboxScreen(vm: FurbyViewModel) {
    val c = vm.noticeInbox
    ScrollPage {
        BackTitle(if (c.batch == null) "Alert history" else "Saved updates", vm::back)
        c.error?.let { Text(it, color = Apricot) }
        if (c.busy) LinearProgressIndicator()
        val batch = c.batch
        if (batch == null) {
            Text(
                "Your updates stay saved even if the device cannot confirm an alert. Posting an alert does not mark it as read.",
                color = Stone,
            )
            for (item in c.history) ActionRow(
                "${item.count} update(s) · " +
                    when {
                        item.outcome == "seen" -> "Read in conversation"
                        item.outcome == "posted" -> "Alert posted"
                        item.outcome == "uncertain" -> "Alert not confirmed"
                        item.state == "suppressed" -> "Muted"
                        item.state == "retired" -> "Earlier destination"
                        item.state == "obsolete" -> "Already handled"
                        else -> "Awaiting alert"
                    },
                item.createdAt,
            ) {
                vm.openNoticeGroup(item.id)
            }
            if (c.history.isEmpty() && !c.busy)
                EmptyPanel(
                    "No alert groups yet",
                    "Your updates stay in Activity even when alerts are off.",
                )
            if (c.historyNext != null)
                TextButton(onClick = { c.list(true) }, enabled = !c.busy) { Text("Earlier alerts") }
            TextButton(onClick = { c.list() }, enabled = !c.busy) { Text("Refresh alert history") }
        } else {
            Text(
                "${batch.availableCount} update(s) still available",
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                when {
                    batch.outcome == "seen" ->
                        "These updates were already visible in chat, so no notification was posted."
                    batch.outcome == "posted" ->
                        "The device reported posting this alert. This does not confirm it was read."
                    batch.outcome == "uncertain" ->
                        "The device could not confirm the alert. It will not post it again."
                    batch.state == "suppressed" ->
                        "Alerts were muted for these updates. Their saved sources remain available."
                    batch.state == "retired" ->
                        "This group belonged to an earlier notification destination."
                    batch.state == "obsolete" ->
                        "These updates were handled before an alert was posted."
                    else -> "An alert has not been confirmed yet."
                },
                color = Stone,
            )
            for (item in c.sources) {
                val name = vm.state.agents.find { it.id == item.agentId }?.name ?: "Saved identity"
                ActionRow(
                    name + " · " + item.label,
                    item.createdAt + if (item.available) "" else " · already handled",
                ) {
                    vm.openNoticeSource(item)
                }
            }
            if (c.next != null)
                TextButton(onClick = { c.open(batch.id, true) }, enabled = !c.busy) {
                    Text("More saved updates")
                }
            TextButton(onClick = { c.open(batch.id) }, enabled = !c.busy) {
                Text("Refresh this group")
            }
        }
    }
}
