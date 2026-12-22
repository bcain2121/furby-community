package app.furby.android

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** Expanding an activity never approves or repeats its saved operation. */
@Composable
internal fun ChatActivityLink(
    label: String,
    status: String? = null,
    description: String = label,
    expanded: Boolean = false,
    open: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = open)
            .padding(horizontal = 8.dp, vertical = 6.dp)
            .semantics {
                contentDescription = description
                stateDescription = if (expanded) "Details expanded" else "Details collapsed"
            },
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label,
            Modifier.weight(1f, fill = false),
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        status?.let {
            Text(" · ", color = Stone, style = MaterialTheme.typography.bodySmall)
            Text(
                it,
                color = if (it == "Completed") Sage else Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        Text(
            if (expanded) "  ⌃" else "  ›",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
}

@Composable
internal fun ChatActivityDisclosure(
    id: String,
    label: String,
    status: String? = null,
    description: String = label,
    details: @Composable () -> Unit,
) {
    var expanded by rememberSaveable(id) { mutableStateOf(false) }
    Column {
        ChatActivityLink(label, status, description, expanded) { expanded = !expanded }
        if (expanded) details()
    }
}

/** Only the saved task's actual worker is attributed behind the Companion. */
@Composable
internal fun ContributorAvatars(speaker: Agent, contributor: Agent?) {
    val worker = contributor?.takeUnless { it.id == speaker.id }
    if (worker == null) Avatar(speaker.look, 26.dp)
    else
        Box(
            Modifier.width(38.dp).height(34.dp).semantics {
                contentDescription = speaker.name + " with " + worker.name
            }
        ) {
            Avatar(
                worker.look,
                21.dp,
                Modifier.align(Alignment.TopEnd).background(Charcoal, CircleShape).padding(1.dp),
            )
            Avatar(
                speaker.look,
                26.dp,
                Modifier.align(Alignment.BottomStart)
                    .background(Charcoal, CircleShape)
                    .padding(1.dp),
            )
        }
}

/** Saved active assignments stay above the scrollback until finished or stopped. */
@Composable
internal fun ActiveMinionWork(vm: FurbyViewModel, tasks: List<WorkTask>) {
    if (tasks.isEmpty()) return
    Row(
        Modifier.fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 3.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (task in tasks) {
            val requester = vm.state.agents.find { it.id == task.delegatorId }
            val worker = vm.state.agents.find { it.id == task.executorId }
            val p =
                savedWorkPresentation(
                    task,
                    requester,
                    worker,
                    vm.directoryAccess.requests.any {
                        it.threadId == task.threadId && it.status == "pending"
                    },
                    task.latestRunId?.let { vm.state.progress[it] },
                )
            Row(
                Modifier.widthIn(max = 320.dp)
                    .heightIn(min = 44.dp)
                    .background(Graphite, RoundedCornerShape(24.dp))
                    .clickable(
                        role = Role.Button,
                        onClick = {
                            if (p.working && task.latestRunId != null) vm.openRun(task.latestRunId)
                            else vm.openTask(task.id)
                        },
                    )
                    .padding(horizontal = 12.dp, vertical = 6.dp)
                    .semantics {
                        contentDescription =
                            "Monitor " +
                                (worker?.name ?: "Saved worker") +
                                ": " +
                                task.title +
                                ". " +
                                p.state
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                worker?.let { Avatar(it.look, 20.dp, working = p.working) }
                Text(
                    if (p.working) (worker?.name ?: "Saved worker") + " is working…"
                    else (worker?.name ?: "Saved worker") + " · " + p.state,
                    Modifier.weight(1f, fill = false),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    color = if (p.needsOwnerInput) Apricot else Sage,
                    style = MaterialTheme.typography.labelMedium,
                )
                Text("›", color = Stone)
            }
        }
    }
}
