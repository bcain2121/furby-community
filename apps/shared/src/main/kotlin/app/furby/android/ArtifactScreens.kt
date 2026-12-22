package app.furby.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun FilesScreen(vm: FurbyViewModel, agentId: String?) {
    val files = vm.files
    val s = vm.state
    val browser = files.browser
    val list = rememberLazyListState(browser.index, browser.scroll)
    var search by rememberSaveable(agentId) { mutableStateOf(browser.query) }
    var origins by remember { mutableStateOf(false) }
    var adding by remember { mutableStateOf(false) }
    var pickerTarget by rememberSaveable { mutableStateOf<String?>(null) }
    val document = rememberDocumentPicker { uri ->
        val agent = s.agents.find { it.id == pickerTarget }
        if (uri != null && agent != null) files.choose(uri, agent)
        pickerTarget = null
    }
    val photo = rememberPhotoPicker { uri ->
        val agent = s.agents.find { it.id == pickerTarget }
        if (uri != null && agent != null) files.choose(uri, agent)
        pickerTarget = null
    }
    LaunchedEffect(agentId, s.features) {
        if ("artifacts-v1" in s.features) {
            files.enter(agentId)
            search = files.browser.query
        }
    }
    LaunchedEffect(browser.scope, browser.origin, browser.query, browser.category, browser.before) {
        list.scrollToItem(files.browser.index, files.browser.scroll)
    }
    LaunchedEffect(list, agentId) {
        snapshotFlow { list.firstVisibleItemIndex to list.firstVisibleItemScrollOffset }
            .collect {
                if (files.browser.scope == agentId) {
                    files.scroll(it.first, it.second)
                    vm.rememberFileBrowser()
                }
            }
    }
    LaunchedEffect(browser.query, browser.category, browser.origin, browser.before) {
        vm.rememberFileBrowser()
    }
    val fixed = s.agents.find { it.id == agentId }
    val origin = s.agents.find { it.id == browser.origin }
    LazyColumn(
        Modifier.fillMaxSize(),
        state = list,
        contentPadding = PaddingValues(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if ("artifacts-v1" !in s.features)
            item {
                EmptyPanel(
                    "Files need the matching server",
                    "Update the development server to open this library.",
                )
            }
        else {
            item {
                if (fixed != null)
                    Text("Files created by or uploaded for " + fixed.name, color = Stone)
                else if (s.agents.any { it.role == "minion" } || browser.origin != null)
                    OutlinedButton(
                        onClick = { origins = true },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                    ) {
                        Text(origin?.name ?: "All identities")
                    }
                Input(
                    search,
                    { search = it.take(500) },
                    if (fixed == null) "Search files" else "Search " + fixed.name + "’s files",
                    single = true,
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    TextButton(onClick = { files.query(search) }, enabled = !files.loading) {
                        Text("Search")
                    }
                    TextButton(
                        onClick = { adding = true },
                        enabled =
                            files.pending == null &&
                                !files.preparing &&
                                !files.transferring &&
                                fixed?.status != "archived",
                    ) {
                        Text("+ Add file")
                    }
                }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for ((kind, label) in
                        listOf(
                            "all" to "All",
                            "document" to "Documents",
                            "image" to "Photos",
                            "audio" to "Audio",
                            "other" to "Other",
                        )) FilterChip(
                        selected = browser.category == kind,
                        onClick = { files.category(kind) },
                        label = { Text(label) },
                    )
                }
                if (browser.before != null)
                    TextButton(onClick = files::latest) { Text("Return to latest files") }
                if (files.loading)
                    LinearProgressIndicator(
                        Modifier.fillMaxWidth(),
                        color = Apricot,
                        trackColor = Graphite,
                    )
                if (files.preparing) Text("Preparing the selected file…", color = Stone)
            }
            files.notice?.let { message -> item { Text(message, color = Stone) } }
            files.browserError?.let { message ->
                item {
                    SoftCard {
                        Text(message, color = MaterialTheme.colorScheme.error)
                        TextButton(onClick = files::load) { Text("Refresh library") }
                    }
                }
            }
            if (files.pending == null)
                files.error?.let { message ->
                    item {
                        SoftCard {
                            Text(message, color = MaterialTheme.colorScheme.error)
                            TextButton(onClick = files::clearError) {
                                Text("Dismiss file action error")
                            }
                        }
                    }
                }
            if (browser.items.isEmpty() && !files.loading)
                item {
                    EmptyPanel(
                        "A little room for your files",
                        if (fixed == null)
                            "Real files from your Companion and Minions will appear here, with a path back to their work."
                        else "Files for " + fixed.name + " will appear here with their source.",
                    )
                }
            items(browser.items, key = { it.artifactId }) { file ->
                val source = s.agents.find { it.id == file.agentId }
                Box(
                    selectedWorkspaceItem(s.screen == "artifact" && s.artifactVersionId == file.id)
                        .clickable(role = Role.Button, onClickLabel = "Preview " + file.name) {
                            vm.openArtifact(file.id)
                        }
                ) {
                    SoftCard {
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            source?.let { Avatar(it.look, 44.dp) }
                            Column(Modifier.weight(1f)) {
                                Text(
                                    file.name,
                                    style = MaterialTheme.typography.titleMedium,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    (source?.name ?: "Saved identity") +
                                        " · " +
                                        if (file.source == "upload") "Uploaded" else "Created",
                                    color = Stone,
                                )
                                Text(
                                    "Version " + file.revision + " · " + fileSize(file.bytes),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Stone,
                                )
                                if (!file.available)
                                    Text(
                                        "Original unavailable",
                                        color = MaterialTheme.colorScheme.error,
                                    )
                            }
                            Text("›", color = Stone)
                        }
                    }
                }
            }
            if (browser.next != null)
                item {
                    TextButton(onClick = files::earlier, enabled = !files.loading) {
                        Text("Earlier files")
                    }
                }
            item {
                Text(
                    "Every file stays connected to its source.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
    }
    if (origins)
        AlertDialog(
            onDismissRequest = { origins = false },
            title = { Text("File origin") },
            text = {
                Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState())) {
                    TextButton(
                        onClick = {
                            origins = false
                            files.origin(null)
                        }
                    ) {
                        Text("All identities")
                    }
                    for (agent in s.agents) TextButton(
                        onClick = {
                            origins = false
                            files.origin(agent.id)
                        }
                    ) {
                        Text(agent.name + if (agent.status == "archived") " · archived" else "")
                    }
                }
            },
            confirmButton = { TextButton(onClick = { origins = false }) { Text("Close") } },
        )
    if (adding) {
        var target by rememberSaveable {
            mutableStateOf(agentId ?: browser.origin ?: s.companion?.id)
        }
        val agent = s.agents.find { it.id == target }
        AlertDialog(
            onDismissRequest = { adding = false },
            title = { Text("Add a file") },
            text = {
                Column(
                    Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        "Store for " +
                            (agent?.name ?: "an identity") +
                            ". This does not send a message or start work.",
                        color = Stone,
                    )
                    if (agentId == null)
                        for (candidate in s.agents.filter { it.status != "archived" }) FilterChip(
                            selected = target == candidate.id,
                            onClick = { target = candidate.id },
                            label = { Text(candidate.name) },
                        )
                    Text(
                        "Up to 16 MiB. Text, photos and PDFs have built-in previews; other originals can be saved or shared.",
                        color = Stone,
                    )
                }
            },
            confirmButton = {
                TextButton(
                    enabled = agent != null && agent.status != "archived",
                    onClick = {
                        pickerTarget = agent!!.id
                        adding = false
                        document.launch(arrayOf("*/*"))
                    },
                ) {
                    Text("Choose document")
                }
            },
            dismissButton = {
                TextButton(
                    enabled = agent != null && agent.status != "archived",
                    onClick = {
                        pickerTarget = agent!!.id
                        adding = false
                        photo.launch()
                    },
                ) {
                    Text("Choose photo")
                }
            },
        )
    }
    files.pending?.let { draft ->
        val recipient = s.agents.find { it.id == draft.agentId }
        AlertDialog(
            onDismissRequest = {},
            title = { Text(if (files.transferring) "Uploading file…" else "Ready to upload") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(draft.name, style = MaterialTheme.typography.titleMedium)
                    Text(
                        fileSize(draft.bytes) +
                            " · for " +
                            (recipient?.name ?: "the saved identity"),
                        color = Stone,
                    )
                    Text(
                        "The recipient and bytes are saved for retry. Uploading stores this file in their library; no message is sent. Discard removes the local copy; an accepted server version stays in Files.",
                        color = Stone,
                    )
                    if (files.transferring) LinearProgressIndicator(Modifier.fillMaxWidth())
                    files.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            },
            confirmButton = {
                TextButton(onClick = files::upload, enabled = !files.transferring) {
                    Text(if (files.error != null) "Retry same upload" else "Upload file")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        if (files.transferring) files.cancelTransfer() else files.discardUpload()
                    }
                ) {
                    Text(if (files.transferring) "Stop transfer" else "Discard local copy")
                }
            },
        )
    }
}

@Composable
internal fun ArtifactPreviewScreen(vm: FurbyViewModel) {
    val files = vm.files
    val id = vm.state.artifactVersionId ?: return
    val context = LocalPlatformContext.current
    val file = files.selected
    var choosingVersion by remember { mutableStateOf(false) }
    var details by rememberSaveable(id) { mutableStateOf(false) }
    var exportRecord by rememberSaveable { mutableStateOf<String?>(null) }
    val destination =
        rememberSavePicker(file?.mime ?: "application/octet-stream") { uri ->
            val record =
                files.versions.find { it.id == exportRecord }
                    ?: files.selected?.takeIf { it.id == exportRecord }
            if (uri != null && record != null) files.save(record, uri)
            exportRecord = null
        }
    LaunchedEffect(id) { files.open(id) }
    DisposableEffect(id) { onDispose { files.closePreview() } }
    val source = vm.state.agents.find { it.id == file?.agentId }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(20.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        item { BackTitle(file?.name ?: "File", vm::back, maxLines = 1) }
        if (file != null) {
            item {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        "Version " + file.revision + " · " + fileSize(file.bytes),
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    TextButton(onClick = { details = !details }) {
                        Text(if (details) "Hide details" else "Details")
                    }
                }
            }
            if (details)
                item {
                    SoftCard {
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            source?.let { Avatar(it.look, 42.dp) }
                            Column {
                                Text(
                                    source?.name ?: "Saved identity",
                                    style = MaterialTheme.typography.titleMedium,
                                )
                                Text(file.sourceTitle, color = Stone)
                            }
                        }
                        Text(file.name, style = MaterialTheme.typography.bodyMedium, color = Stone)
                        Text(
                            (if (file.source == "upload") "Uploaded" else "Created") +
                                " · Version " +
                                file.revision +
                                " of " +
                                file.latestRevision +
                                " · " +
                                fileSize(file.bytes),
                            color = Stone,
                        )
                        if (files.versions.size > 1)
                            TextButton(onClick = { choosingVersion = true }) {
                                Text("Inspect versions")
                            }
                    }
                }
            if (files.inspecting)
                item {
                    LinearProgressIndicator(
                        Modifier.fillMaxWidth(),
                        color = Apricot,
                        trackColor = Graphite,
                    )
                }
            if (!file.available)
                item {
                    Text(
                        "The original bytes are unavailable. Its saved provenance and source remain.",
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            files.text?.let { page ->
                item {
                    if (artifactViewKind(file) == ArtifactViewKind.Markdown) MessageBody(page.text)
                    else
                        Text(
                            page.text.ifEmpty { "Empty document" },
                            style = MaterialTheme.typography.bodyLarge,
                        )
                }
                item {
                    Row {
                        if (page.offset > 0)
                            TextButton(onClick = { files.open(id, 0) }) {
                                Text("Start of document")
                            }
                        page.next?.let { offset ->
                            TextButton(onClick = { files.open(id, offset) }) { Text("More text") }
                        }
                    }
                }
            }
            files.image?.let { bitmap ->
                item {
                    Image(
                        bitmap.asImageBitmap(),
                        "Preview of " + file.name,
                        Modifier.fillMaxWidth().heightIn(max = 560.dp),
                    )
                }
            }
            files.html?.let { html -> item { ArtifactHtmlPreview(html) } }
            files.officeText?.let { text ->
                item {
                    Text(
                        "Document text preview · embedded objects and page layout are not included",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                item { Text(text, style = MaterialTheme.typography.bodyLarge) }
            }
            files.contentFile?.let { original ->
                item {
                    if (artifactViewKind(file) == ArtifactViewKind.Video)
                        ArtifactVideoPreview(original, file.name)
                    else ArtifactAudioPreview(original, file.name)
                }
            }
            files.pdf?.let { page ->
                item {
                    Image(
                        page.bitmap.asImageBitmap(),
                        "PDF page " + (page.page + 1),
                        Modifier.fillMaxWidth().heightIn(max = 640.dp),
                    )
                }
                item {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(
                            onClick = { files.open(id, pdfPage = page.page - 1) },
                            enabled = page.page > 0,
                        ) {
                            Text("Previous")
                        }
                        Text("${page.page+1} / ${page.pages}", color = Stone)
                        TextButton(
                            onClick = { files.open(id, pdfPage = page.page + 1) },
                            enabled = page.page + 1 < page.pages,
                        ) {
                            Text("Next")
                        }
                    }
                }
            }
            if (artifactViewKind(file) == ArtifactViewKind.Unsupported)
                item {
                    Text(
                        "This format has no built-in preview. You can save or share its original.",
                        color = Stone,
                    )
                }
            files.previewError?.let { message ->
                item {
                    Text(message, color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = { files.open(id) }) { Text("Retry preview") }
                }
            }
            files.error?.let { message ->
                item {
                    Text(message, color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = files::clearError) { Text("Dismiss file action error") }
                }
            }
            files.notice?.let { message -> item { Text(message, color = Stone) } }
            item {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    OutlinedButton(
                        onClick = {
                            exportRecord = file.id
                            destination.launch(file.name)
                        },
                        enabled = file.available && !files.transferring && !files.inspecting,
                    ) {
                        Text(if (files.transferring) "Preparing…" else "Save")
                    }
                    OutlinedButton(
                        onClick = {
                            files.original(file) { original ->
                                val uri = files.storage.shareUri(original, file.name)
                                context.shareFile(uri, file.name, file.mime)
                            }
                        },
                        enabled = file.available && !files.transferring && !files.inspecting,
                    ) {
                        Text("Share")
                    }
                }
            }
            if (details) {
                item {
                    TextButton(onClick = { vm.openArtifactSource(file) }) {
                        Text("Open source thread")
                    }
                }
                file.runId?.let { runId ->
                    item { TextButton(onClick = { vm.openRun(runId) }) { Text("Open source run") } }
                }
                source?.let { agent ->
                    item {
                        TextButton(onClick = { vm.openProfile(agent.id) }) {
                            Text("Open " + agent.name)
                        }
                    }
                }
            }
        } else if (files.inspecting) item { Text("Opening saved version…", color = Stone) }
        else
            item {
                Text(files.previewError ?: "This file version could not be opened", color = Stone)
            }
    }
    if (choosingVersion)
        AlertDialog(
            onDismissRequest = { choosingVersion = false },
            title = { Text("Saved versions") },
            text = {
                Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState())) {
                    for (version in files.versions) TextButton(
                        onClick = {
                            choosingVersion = false
                            vm.selectArtifactVersion(version.id)
                        }
                    ) {
                        Text(
                            "Version " +
                                version.revision +
                                " · " +
                                version.name +
                                " · " +
                                fileSize(version.bytes)
                        )
                    }
                }
            },
            confirmButton = { TextButton(onClick = { choosingVersion = false }) { Text("Close") } },
        )
}
