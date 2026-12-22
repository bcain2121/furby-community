package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private fun peerExpiry(value: Long?) =
    value?.let {
        DateTimeFormatter.ofPattern("MMM d, yyyy · h:mm a")
            .withZone(ZoneId.systemDefault())
            .format(Instant.ofEpochMilli(it))
    } ?: "Until revoked"

private fun peerSource(value: String) =
    if (value == "owner-request") "Current owner request" else "Current task brief"

@Composable
internal fun PeerPolicyScreen(vm: FurbyViewModel) {
    PeerPolicyContent(vm.peers, vm.state.agents, vm::back)
}

@Composable
internal fun PeerPolicyContent(c: PeerPolicyController, agents: List<Agent>, back: () -> Unit) {
    val companion = agents.find { it.role == "companion" }
    val profile = agents.find { it.id == c.profileId }
    key(c.profileId, c.mode) {
        ScrollPage {
            BackTitle(
                when (c.mode) {
                    "edit" -> "Choose a direction"
                    "context" -> "Shared context"
                    "files" -> "Choose exact files"
                    "review" -> "Review permission"
                    "revoke" -> "Review revocation"
                    "pending" -> "Saved change"
                    "detail" -> "Messaging permission"
                    else -> "Peer messages"
                },
                back,
            )
            if (c.error != null)
                SoftCard {
                    Text(c.error!!, color = Apricot)
                    TextButton(onClick = c::clearError) { Text("Dismiss") }
                }
            if (c.notice != null) Text(c.notice!!, color = Sage)
            if (c.recoveryBlocked)
                Text(
                    "Permission editing is locked until the unreadable saved change is reconciled.",
                    color = Apricot,
                )
            if (c.busy || c.loading || c.inspecting || c.filesLoading)
                LinearProgressIndicator(
                    Modifier.fillMaxWidth(),
                    color = Apricot,
                    trackColor = Graphite,
                )
            c.pending?.let { pending ->
                if (c.mode != "pending")
                    SoftCard {
                        Text(
                            "A permission change needs its receipt",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Text(
                            "Review and retry the same saved change. Reconnecting does not submit it.",
                            color = Stone,
                        )
                        TextButton(onClick = c::inspectPending, enabled = !c.busy) {
                            Text("Review saved change")
                        }
                    }
            }
            when (c.mode) {
                "list" -> {
                    profile?.let {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Avatar(it.look, 56.dp)
                            Spacer(Modifier.width(12.dp))
                            Column {
                                Text(it.name, style = MaterialTheme.typography.titleLarge)
                                Text(
                                    if (it.role == "companion") "Main Companion"
                                    else "Minion · reports to " + companion?.name,
                                    color = Stone,
                                )
                            }
                        }
                    }
                    Text(
                        "Choose who can talk to whom",
                        style = MaterialTheme.typography.headlineSmall,
                    )
                    Text(
                        "Each permission allows one direction and a specific shared context. Minions keep their own memories, soul and private chats.",
                        color = Stone,
                    )
                    Primary(
                        "Add a direction",
                        !c.busy && c.pending == null && profile?.status == "active",
                        c::create,
                    )
                    if (c.draft != null && c.pending == null)
                        TextButton(onClick = c::resumeDraft) { Text("Continue saved draft") }
                    Row {
                        TextButton(onClick = { c.load(latest = true) }, enabled = !c.loading) {
                            Text("Refresh latest")
                        }
                        if (c.next != null)
                            TextButton(onClick = { c.load(older = true) }, enabled = !c.loading) {
                                Text("Older permissions")
                            }
                    }
                    if (c.before != null)
                        Text("Showing an older page of permissions", color = Stone)
                    if (c.links.isEmpty() && !c.loading)
                        SoftCard {
                            Text("No directions on this page")
                            Text(
                                "Ordinary Companion delegation still works. Add peer permissions when identities need to exchange scoped work.",
                                color = Stone,
                            )
                        }
                    for (link in c.links) SoftCard {
                        PeerDirection(link.senderId, link.recipientId, agents)
                        Text(link.purpose, style = MaterialTheme.typography.titleMedium)
                        Text(
                            peerStatus(link, agents) + " · revision " + link.revision,
                            color = if (link.status == "active") Sage else Stone,
                        )
                        Text(
                            (if (link.senderId == c.profileId) "Outgoing" else "Incoming") +
                                " · " +
                                peerExpiry(link.expiresAt),
                            color = Stone,
                        )
                        if (link.parentId != null)
                            Text(
                                "Allocated by " + companion?.name + " within owner policy",
                                color = Stone,
                            )
                        TextButton(onClick = { c.open(link.id) }) { Text("Inspect permission") }
                    }
                }
                "edit" ->
                    c.draft?.let { d ->
                        PeerDirection(d.senderId, d.recipientId, agents)
                        if (d.id == null) {
                            Text("Send to", style = MaterialTheme.typography.titleMedium)
                            for (agent in agents.filter { it.id != d.senderId }) OutlinedButton(
                                onClick = { c.edit { it.copy(recipientId = agent.id) } },
                                enabled = agent.status == "active" && c.pending == null,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Avatar(agent.look, 32.dp)
                                Spacer(Modifier.width(10.dp))
                                Text(
                                    (if (d.recipientId == agent.id) "✓ " else "") +
                                        agent.name +
                                        if (agent.status != "active") " · " + agent.status else ""
                                )
                            }
                            if (agents.none { it.id != d.senderId && it.status == "active" })
                                Text(
                                    "Create or resume another Minion before adding a direction.",
                                    color = Stone,
                                )
                        } else
                            Text(
                                "Editing revision " +
                                    d.revision +
                                    " · sender and recipient stay fixed",
                                color = Stone,
                            )
                        OutlinedTextField(
                            d.purpose,
                            { value -> c.edit { it.copy(purpose = value.take(240)) } },
                            Modifier.fillMaxWidth(),
                            label = { Text("Purpose") },
                            supportingText = {
                                Text(
                                    "What may these identities collaborate on? ${d.purpose.length}/240"
                                )
                            },
                            enabled = c.pending == null,
                        )
                        OutlinedButton(
                            onClick = c::context,
                            enabled = c.pending == null,
                            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                        ) {
                            Text(
                                "Shared context · ${d.sourceKinds.size} sources · ${d.artifactVersionIds.size} files"
                            )
                        }
                        Text("Expires", style = MaterialTheme.typography.titleMedium)
                        Text(peerExpiry(d.expiresAt), color = Stone)
                        FlowRow {
                            for ((hours, label) in
                                listOf(
                                    0 to "Until revoked",
                                    1 to "1 hour from now",
                                    24 to "24 hours from now",
                                )) TextButton(
                                onClick = {
                                    c.edit {
                                        it.copy(
                                            expiresAt =
                                                if (hours == 0) null
                                                else System.currentTimeMillis() + hours * 3600000L
                                        )
                                    }
                                },
                                enabled = c.pending == null,
                            ) {
                                Text(label)
                            }
                        }
                        Text("Work limits", style = MaterialTheme.typography.titleLarge)
                        Text(
                            "Limits include forwarding and replies. A direct request and reply use two messages and two hops. Every reply still needs reverse permission.",
                            color = Stone,
                        )
                        PeerLimit("Hops", d.maxHops, listOf(2, 4, 6)) { value ->
                            c.edit { it.copy(maxHops = value) }
                        }
                        PeerLimit("Messages", d.maxMessages, listOf(2, 4, 8)) { value ->
                            c.edit { it.copy(maxMessages = value) }
                        }
                        PeerLimit("Seconds per worker", d.maxSeconds, listOf(30, 60, 120)) { value
                            ->
                            c.edit { it.copy(maxSeconds = value) }
                        }
                        PeerLimit("Tool calls per worker", d.maxToolCalls, listOf(1, 4, 8)) { value
                            ->
                            c.edit { it.copy(maxToolCalls = value) }
                        }
                        Text(
                            "Context window and token capacity follow the worker’s model automatically. The conversation has a five-minute lifetime and at most two branches at a time.",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                        if (d.parentId == null)
                            PeerChoice(
                                "Let " +
                                    (companion?.name ?: "the Companion") +
                                    " allocate narrower permissions",
                                d.allowCompanionAllocation,
                                c.pending == null,
                            ) { checked ->
                                c.edit { it.copy(allowCompanionAllocation = checked) }
                            }
                        else
                            Text(
                                "This is an allocated direction. Changes must stay inside its standing owner policy; it cannot allocate further.",
                                color = Stone,
                            )
                        Text(
                            "Messaging does not grant memory, private chat, tools, service credentials or workspace access.",
                            color = Stone,
                        )
                        d.problem(agents)?.let { Text(it, color = Stone) }
                        Primary(
                            "Review permission",
                            !c.busy && c.pending == null && d.problem(agents) == null,
                        ) {
                            c.prepare(agents)
                        }
                    }
                "context" ->
                    c.draft?.let { d ->
                        Text(
                            "Only these sources may leave the sending identity",
                            style = MaterialTheme.typography.titleLarge,
                        )
                        PeerChoice("Current owner request", "owner-request" in d.sourceKinds) {
                            checked ->
                            c.edit {
                                it.copy(
                                    sourceKinds =
                                        if (checked) it.sourceKinds + "owner-request"
                                        else it.sourceKinds - "owner-request"
                                )
                            }
                        }
                        PeerChoice("Current task brief", "task-brief" in d.sourceKinds) { checked ->
                            c.edit {
                                it.copy(
                                    sourceKinds =
                                        if (checked) it.sourceKinds + "task-brief"
                                        else it.sourceKinds - "task-brief"
                                )
                            }
                        }
                        Text(
                            "At dispatch, the sender selects one allowed source from its current request or bound work thread. It cannot attach its private conversation.",
                            color = Stone,
                        )
                        OutlinedTextField(
                            d.ownerNote,
                            { value -> c.edit { it.copy(ownerNote = value.take(2000)) } },
                            Modifier.fillMaxWidth(),
                            label = { Text("Shared owner note (optional)") },
                            supportingText = {
                                Text(
                                    "Visible to the recipient and permitted forward/reply directions. ${d.ownerNote.length}/2000"
                                )
                            },
                            minLines = 3,
                        )
                        Text("Exact file versions", style = MaterialTheme.typography.titleMedium)
                        PeerFiles(d.artifactVersionIds, c.fileDetails, agents) { id ->
                            c.edit { it.copy(artifactVersionIds = it.artifactVersionIds - id) }
                        }
                        OutlinedButton(onClick = c::pickFiles, modifier = Modifier.fillMaxWidth()) {
                            Text("Choose registered files · up to 3")
                        }
                        Text(
                            "Text versions can be read in a peer work thread. Images, PDFs and other formats share metadata only. Selected versions stay pinned; newer versions are not added automatically.",
                            color = Stone,
                        )
                        Text(
                            "Private memory, soul, instructions, chat history and stored credentials are not added. Only select a request, note or file you intend to share.",
                            color = Stone,
                        )
                        Primary("Keep this context", d.sourceKinds.isNotEmpty()) { c.back() }
                    }
                "files" -> {
                    Text(
                        "Choose from your registered Files",
                        style = MaterialTheme.typography.titleLarge,
                    )
                    OutlinedTextField(
                        c.fileQuery,
                        c::searchFiles,
                        Modifier.fillMaxWidth(),
                        label = { Text("Find filename") },
                        singleLine = true,
                    )
                    Text(
                        "${c.draft?.artifactVersionIds?.size?:0} of 3 selected · 16 MiB combined limit",
                        color = Stone,
                    )
                    if (c.files.isEmpty() && !c.filesLoading)
                        Text("No files on this page.", color = Stone)
                    for (file in c.files) SoftCard {
                        PeerChoice(
                            file.name + " · v" + file.revision,
                            file.id in c.draft?.artifactVersionIds.orEmpty(),
                            file.available || file.id in c.draft?.artifactVersionIds.orEmpty(),
                        ) {
                            c.selectFile(file)
                        }
                        Text(
                            (agents.find { it.id == file.agentId }?.name
                                ?: "Identity unavailable") +
                                " · " +
                                fileSize(file.bytes) +
                                " · " +
                                file.availability,
                            color = Stone,
                        )
                    }
                    Row {
                        if (c.fileBefore != null)
                            TextButton(
                                onClick = { c.loadFiles(latest = true) },
                                enabled = !c.filesLoading,
                            ) {
                                Text("Latest files")
                            }
                        if (c.fileNext != null)
                            TextButton(
                                onClick = { c.loadFiles(older = true) },
                                enabled = !c.filesLoading,
                            ) {
                                Text("Older files")
                            }
                    }
                    Primary("Keep selected versions", !c.filesLoading) { c.back() }
                }
                "detail" ->
                    c.current?.let { link ->
                        PeerDirection(link.senderId, link.recipientId, agents)
                        Text(
                            peerStatus(link, agents),
                            color = if (link.status == "active") Sage else Apricot,
                            style = MaterialTheme.typography.titleMedium,
                        )
                        PeerSummary(link.draft(), c.fileDetails, agents, companion?.name)
                        Text(
                            "Permission ${link.id} · revision ${link.revision}",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                        if (link.parentId != null)
                            Text(
                                "Standing owner policy: ${link.parentId}",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        if (
                            c.draft?.id == link.id &&
                                c.draft?.revision != link.revision &&
                                link.status != "revoked"
                        ) {
                            Text(
                                "Your draft uses revision ${c.draft?.revision}. Review both versions before replacing the saved direction.",
                                color = Apricot,
                            )
                            SoftCard {
                                Text(
                                    "Your retained draft",
                                    style = MaterialTheme.typography.titleMedium,
                                )
                                PeerSummary(c.draft!!, c.fileDetails, agents, companion?.name)
                            }
                            Primary(
                                "Review my draft against revision ${link.revision}",
                                !c.busy && c.pending == null,
                            ) {
                                c.prepare(agents, rebase = true)
                            }
                        } else if (link.status != "revoked")
                            OutlinedButton(
                                onClick = { c.editCurrent() },
                                enabled = !c.busy && c.pending == null,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text("Edit this direction")
                            }
                        if (link.status == "active")
                            OutlinedButton(
                                onClick = { c.editCurrent(reverse = true) },
                                enabled = !c.busy && c.pending == null,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text("Review a reverse direction")
                            }
                        Text(
                            "A reverse direction is a separate permission with its own review. Existing reverse permissions are not changed.",
                            color = Stone,
                        )
                        if (link.status != "revoked")
                            OutlinedButton(
                                onClick = { c.prepare(agents, revoke = true) },
                                enabled = !c.busy && c.pending == null,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text("Revoke this direction")
                            }
                        if (link.status == "revoked")
                            Text(
                                "This direction cannot be reactivated. Add and review a new direction if needed.",
                                color = Stone,
                            )
                    }
                "review",
                "revoke",
                "pending" ->
                    c.review?.let { value ->
                        val revoke =
                            c.mode == "revoke" ||
                                c.mode == "pending" && c.pending?.method == "DELETE"
                        PeerDirection(value.draft.senderId, value.draft.recipientId, agents)
                        if (revoke) {
                            Text(
                                "Revoke this one direction",
                                style = MaterialTheme.typography.titleLarge,
                            )
                            Text(
                                "Future requests, file reads and replies using this direction stop. Already delivered context and saved owner history remain. Other directions are unchanged.",
                                color = Stone,
                            )
                        } else
                            Text(
                                "Allow this one direction",
                                style = MaterialTheme.typography.titleLarge,
                            )
                        PeerSummary(
                            value.draft,
                            c.fileDetails + value.files.associateBy { it.id },
                            agents,
                            companion?.name,
                        )
                        value.draft.id?.let {
                            Text(
                                "Permission $it · reviewed revision ${value.draft.revision}",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        Text(
                            "Replies require their own reverse permission. This change does not grant private memory, soul, chat history, tools or service credentials.",
                            color = Stone,
                        )
                        if (c.mode == "pending") {
                            Text(
                                "The earlier request may already be saved. Retry uses the same content and key to recover its receipt without duplicating the permission.",
                                color = Apricot,
                            )
                            Primary("Retry saved change", !c.busy, c::retry)
                        } else
                            Primary(
                                if (revoke) "Revoke direction"
                                else if (value.draft.id != null) "Save reviewed changes"
                                else "Allow direction",
                                !c.busy && c.pending == null,
                                c::confirm,
                            )
                        TextButton(onClick = back, enabled = !c.busy) {
                            Text(
                                if (c.mode == "pending") "Back to permissions"
                                else if (revoke) "Keep permission" else "Keep editing"
                            )
                        }
                    }
            }
        }
    }
}

private fun peerStatus(link: PeerLink, agents: List<Agent>) =
    when (link.status) {
        "active" -> "Allowed"
        "revoked" -> "Revoked"
        "expired" -> "Expired"
        "out_of_scope" -> "Standing owner policy changed · review needed"
        "suspended" ->
            "Suspended · " +
                listOf(link.senderId, link.recipientId)
                    .mapNotNull { id ->
                        agents
                            .find { it.id == id && it.status != "active" }
                            ?.let { it.name + " is " + it.status }
                    }
                    .joinToString()
                    .ifEmpty { "an identity is unavailable" }
        else -> link.status
    }

@Composable
private fun PeerDirection(sender: String, recipient: String, agents: List<Agent>) {
    SoftCard {
        for ((id, label) in listOf(sender to "From", recipient to "To")) Row(
            verticalAlignment = Alignment.CenterVertically
        ) {
            agents
                .find { it.id == id }
                ?.let {
                    Avatar(it.look, 42.dp)
                    Spacer(Modifier.width(12.dp))
                }
            Column(Modifier.weight(1f)) {
                Text(label, color = Stone, style = MaterialTheme.typography.labelMedium)
                Text(
                    agents.find { it.id == id }?.name
                        ?: if (id.isEmpty()) "Choose a recipient" else "Identity unavailable",
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            if (label == "From")
                Text("↓", color = Apricot, style = MaterialTheme.typography.titleLarge)
        }
    }
}

@Composable
private fun PeerSummary(
    d: PeerDraft,
    files: Map<String, ArtifactRecord>,
    agents: List<Agent>,
    companion: String?,
) {
    Text(d.purpose, style = MaterialTheme.typography.titleLarge)
    Text("Allowed sources · " + d.sourceKinds.joinToString { peerSource(it) }, color = Stone)
    if (d.ownerNote.isNotEmpty())
        SoftCard {
            Text("Shared owner note", style = MaterialTheme.typography.labelLarge)
            Text(d.ownerNote)
        }
    PeerFiles(d.artifactVersionIds, files, agents)
    Text("Expires · " + peerExpiry(d.expiresAt), color = Stone)
    Text(
        "${d.maxHops} hops · ${d.maxMessages} messages · ${d.maxSeconds}s per worker · ${d.maxToolCalls} tool calls per worker",
        color = Stone,
    )
    Text(
        if (d.allowCompanionAllocation)
            (companion ?: "The Companion") +
                " may allocate narrower permissions within this policy."
        else "No further permission allocation.",
        color = Stone,
    )
}

@Composable
private fun PeerFiles(
    ids: List<String>,
    files: Map<String, ArtifactRecord>,
    agents: List<Agent>,
    remove: ((String) -> Unit)? = null,
) {
    if (ids.isEmpty()) Text("No files shared", color = Stone)
    for (id in ids) SoftCard {
        val file = files[id]
        Text(
            file?.let { it.name + " · v" + it.revision }
                ?: "Selected version · details unavailable",
            style = MaterialTheme.typography.titleMedium,
        )
        if (file != null) {
            Text(
                (agents.find { it.id == file.agentId }?.name ?: "Identity unavailable") +
                    " · " +
                    fileSize(file.bytes) +
                    " · " +
                    file.availability,
                color = Stone,
            )
            Text(
                if (file.preview == "text") "UTF-8 text reader available"
                else "Metadata only in peer work",
                color = Stone,
            )
        }
        Text("Version $id", color = Stone, style = MaterialTheme.typography.bodySmall)
        if (remove != null) TextButton(onClick = { remove(id) }) { Text("Remove version") }
    }
}

@Composable
private fun PeerChoice(
    label: String,
    selected: Boolean,
    enabled: Boolean = true,
    change: (Boolean) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 52.dp)
            .toggleable(selected, enabled = enabled, role = Role.Checkbox, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(selected, null, enabled = enabled)
        Text(label, Modifier.weight(1f))
    }
}

@Composable
private fun PeerLimit(label: String, value: Int, options: List<Int>, change: (Int) -> Unit) {
    Text(label + " · " + value, style = MaterialTheme.typography.titleSmall)
    FlowRow {
        for (option in (options + value).distinct().sorted()) FilterChip(
            value == option,
            { change(option) },
            label = { Text(option.toString()) },
            modifier = Modifier.padding(end = 8.dp),
        )
    }
}
