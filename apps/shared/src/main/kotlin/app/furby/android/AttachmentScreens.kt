package app.furby.android

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun ChatAttachments(
    vm: FurbyViewModel,
    agent: Agent,
    thread: String,
    composer: @Composable (() -> Unit) -> Unit,
) {
    if ("attachments-v1" !in vm.state.features) {
        composer({})
        return
    }
    val files = vm.composerFiles
    val s = vm.state
    val haptics = LocalAppHaptics.current
    val motion = LocalCompanionMotion.current
    var choosing by remember { mutableStateOf(false) }
    var pickerAgent by rememberSaveable { mutableStateOf<String?>(null) }
    var pickerThread by rememberSaveable { mutableStateOf<String?>(null) }
    val document = rememberDocumentPicker { uri ->
        val target = s.agents.find { it.id == pickerAgent } ?: agent
        val targetThread = pickerThread ?: thread
        if (uri != null) {
            haptics.confirm()
            files.choose(uri, target, targetThread)
        }
        pickerAgent = null
        pickerThread = null
    }
    val photo = rememberPhotoPicker { uri ->
        val target = s.agents.find { it.id == pickerAgent } ?: agent
        val targetThread = pickerThread ?: thread
        if (uri != null) {
            haptics.confirm()
            files.choose(uri, target, targetThread)
        }
        pickerAgent = null
        pickerThread = null
    }
    LaunchedEffect(thread) { files.enter(thread) }
    val hasTray =
        files.selected.isNotEmpty() ||
            files.preparing ||
            files.transferring ||
            files.pending != null ||
            (files.error != null && !files.libraryOpen) ||
            s.voiceInDraft
    val trayContent: @Composable () -> Unit = {
        Column(
            Modifier.fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 4.dp)
                .then(
                    if (motion)
                        Modifier.animateContentSize(
                            spring(
                                dampingRatio = Spring.DampingRatioNoBouncy,
                                stiffness = Spring.StiffnessMediumLow,
                            )
                        )
                    else Modifier
                ),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (files.selected.isNotEmpty()) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (file in files.selected) {
                        val isImage =
                            file.category == "image" || file.mime.lowercase().startsWith("image/")
                        Row(
                            Modifier.widthIn(max = 260.dp)
                                .clip(RoundedCornerShape(16.dp))
                                .background(Graphite, RoundedCornerShape(16.dp))
                                .border(1.dp, Apricot.copy(alpha = 0.35f), RoundedCornerShape(16.dp))
                                .padding(start = 12.dp, top = 6.dp, bottom = 6.dp, end = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(
                                Modifier.weight(1f, fill = false)
                                    .clickable { vm.openArtifact(file.id) }
                            ) {
                                Text(
                                    (if (isImage) "Photo · " else "") + file.name,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    style = MaterialTheme.typography.labelLarge,
                                )
                                Text(
                                    fileSize(file.bytes) + " · ready to send",
                                    color = Sage,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                            TextButton(
                                onClick = {
                                    haptics.tick()
                                    files.remove(file.id)
                                },
                                enabled = !s.pendingSend && !files.transferring && !s.busy,
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                modifier =
                                    Modifier.heightIn(min = 34.dp).semantics {
                                        contentDescription = "Remove " + file.name
                                    },
                            ) {
                                Text("×", style = MaterialTheme.typography.titleMedium)
                            }
                        }
                    }
                }
            }
            val activeDraft = files.pending
            if (files.preparing || files.transferring || activeDraft != null) {
                Column(
                    Modifier.fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(Graphite, RoundedCornerShape(16.dp))
                        .border(1.dp, Stone.copy(alpha = 0.25f), RoundedCornerShape(16.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                activeDraft?.name ?: "Selected file",
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.labelLarge,
                            )
                            Text(
                                when {
                                    files.preparing -> "Preparing file…"
                                    files.transferring ->
                                        "Uploading" +
                                            (activeDraft?.let { " · " + fileSize(it.bytes) } ?: "") +
                                            "…"
                                    files.error != null -> "Upload paused"
                                    else ->
                                        activeDraft?.let { fileSize(it.bytes) + " · ready to attach" }
                                            ?: "Ready"
                                },
                                color = if (files.error != null) Apricot else Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        if (files.transferring) {
                            TextButton(onClick = files::stop) { Text("Stop") }
                        } else if (activeDraft != null) {
                            TextButton(onClick = files::upload) {
                                Text(if (files.error == null) "Attach" else "Retry")
                            }
                            TextButton(onClick = files::discard) { Text("Discard") }
                        }
                    }
                    if (files.preparing || files.transferring) {
                        LinearProgressIndicator(
                            Modifier.fillMaxWidth(),
                            color = Apricot,
                            trackColor = Charcoal,
                        )
                    }
                }
            }
            if (files.error != null && !files.libraryOpen) {
                Row(
                    Modifier.fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(MaterialTheme.colorScheme.errorContainer, RoundedCornerShape(14.dp))
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        files.error!!,
                        color = MaterialTheme.colorScheme.onErrorContainer,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = files::clearError) { Text("Dismiss") }
                }
            }
            if (s.voiceInDraft)
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("Reviewed voice text added", color = Stone, modifier = Modifier.weight(1f))
                    TextButton(onClick = vm::removeVoiceLink, enabled = !s.pendingSend && !s.busy) {
                        Text("Remove voice link")
                    }
                }
        }
    }
    if (motion) {
        AnimatedVisibility(
            visible = hasTray,
            enter = fadeIn() + expandVertically(),
            exit = fadeOut() + shrinkVertically(),
        ) {
            trayContent()
        }
    } else if (hasTray) {
        trayContent()
    }
    composer { choosing = true }
    val guidance =
        s.runs
            .firstOrNull { it.threadId == thread && it.status == "running" }
            ?.takeIf {
                s.draft.isNotBlank() &&
                    files.selected.isEmpty() &&
                    !s.pendingSend &&
                    !s.busy &&
                    agent.status == "active"
            }
    if (choosing)
        AlertDialog(
            onDismissRequest = { choosing = false },
            title = { Text(if (guidance != null) "Chat options" else "Attach for " + agent.name) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "Choose up to 3 photos or files (up to 16 MiB total). Selected items attach immediately above your message so you can send whenever you’re ready.",
                        color = Stone,
                    )
                    TextButton(
                        onClick = {
                            haptics.tick()
                            choosing = false
                            files.openLibrary(agent.id, thread)
                        }
                    ) {
                        Text("Choose from Files")
                    }
                    if (guidance != null)
                        TextButton(
                            onClick = {
                                haptics.confirm()
                                choosing = false
                                vm.guide(guidance)
                            }
                        ) {
                            Text("Use this draft as guidance for current work")
                        }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        haptics.tick()
                        pickerAgent = agent.id
                        pickerThread = thread
                        choosing = false
                        document.launch(arrayOf("*/*"))
                    }
                ) {
                    Text("Choose document")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        haptics.tick()
                        pickerAgent = agent.id
                        pickerThread = thread
                        choosing = false
                        photo.launch()
                    }
                ) {
                    Text("Choose photo")
                }
            },
        )
    if (files.libraryOpen) {
        val recipient = s.agents.find { it.id == files.libraryAgent }
        AlertDialog(
            onDismissRequest = files::closeLibrary,
            title = { Text("Files for " + (recipient?.name ?: "the selected conversation")) },
            text = {
                Column(
                    Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        "Send shares only the selected versions with this conversation. Other files, identities and work threads stay separate.",
                        color = Stone,
                    )
                    FilterChip(
                        selected = files.libraryAll,
                        onClick = { files.allOrigins(!files.libraryAll) },
                        label = { Text("Files from all identities") },
                    )
                    if (files.libraryLoading) LinearProgressIndicator(Modifier.fillMaxWidth())
                    if (files.library.isEmpty() && !files.libraryLoading)
                        Text("No files in this scope yet.", color = Stone)
                    files.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    for (file in files.library) TextButton(
                        onClick = { files.selectExisting(file) },
                        enabled = file.available && !files.libraryLoading,
                    ) {
                        Column {
                            Text(file.name, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Text(
                                (s.agents.find { it.id == file.agentId }?.name
                                    ?: "Saved identity") +
                                    " · v" +
                                    file.revision +
                                    " · " +
                                    fileSize(file.bytes),
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                    files.libraryNext?.let { next ->
                        TextButton(
                            onClick = { files.loadLibrary(next) },
                            enabled = !files.libraryLoading,
                        ) {
                            Text("Earlier files")
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = files::closeLibrary) { Text("Back to draft") } },
        )
    }
}

@Composable
internal fun MessageAttachmentCard(vm: FurbyViewModel, attachment: MessageAttachment) {
    val file = attachment.file
    val source = vm.state.agents.find { it.id == file.agentId }
    var removing by remember { mutableStateOf(false) }
    val kind = artifactViewKind(file)
    val isPlayableMedia =
        attachment.referenceStatus == "active" &&
            file.available &&
            (kind in setOf(ArtifactViewKind.Image, ArtifactViewKind.Video, ArtifactViewKind.Audio) ||
                file.mime.lowercase().startsWith("image/"))
    if (isPlayableMedia) {
        InlineMediaCard(
            file = file,
            authorName = source?.name ?: "Saved identity",
            artifacts = vm.files,
            open = vm::openArtifact,
        )
    }
    SoftCard {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            source?.let { Avatar(it.look, 32.dp) }
            Column(Modifier.weight(1f)) {
                TextButton(
                    onClick = { vm.openArtifact(file.id) },
                    contentPadding = PaddingValues(0.dp),
                ) {
                    Text(file.name, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                Text(
                    (source?.name ?: "Saved identity") +
                        " · v" +
                        file.revision +
                        " · " +
                        fileSize(file.bytes),
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
        Text(
            when {
                attachment.referenceStatus != "active" -> "Conversation reference removed"
                !file.available -> "Original unavailable"
                attachment.inputKind == "text" -> "Text input prepared"
                attachment.inputKind == "image" -> "Normalized image input prepared"
                attachment.inputKind == "reference" -> "Reference only · content reader unavailable"
                else -> "Attached · awaiting input preparation"
            },
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        if (attachment.referenceStatus == "active")
            TextButton(
                onClick = { removing = true },
                enabled = !vm.state.busy,
                modifier =
                    Modifier.semantics {
                        contentDescription = "Remove conversation reference to " + file.name
                    },
            ) {
                Text("Remove conversation reference")
            }
    }
    if (removing)
        AlertDialog(
            onDismissRequest = { removing = false },
            title = { Text("Remove this file reference?") },
            text = {
                Text(
                    "This conversation will lose its shared reference to " +
                        file.name +
                        ". Its saved history and owning identity’s Files access remain. An already running model cannot unsee prior input."
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        removing = false
                        vm.revokeAttachment(attachment)
                    }
                ) {
                    Text("Remove reference")
                }
            },
            dismissButton = {
                TextButton(onClick = { removing = false }) { Text("Keep reference") }
            },
        )
}
