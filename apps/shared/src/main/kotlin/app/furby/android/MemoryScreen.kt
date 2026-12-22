package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

@Composable
internal fun MemoryScreen(vm: FurbyViewModel) {
    val s = vm.state
    val agent = s.profile ?: return
    var query by rememberSaveable(agent.id) { mutableStateOf(s.memoryQuery) }
    var editing by rememberSaveable(agent.id) { mutableStateOf<String?>(null) }
    var deleting by rememberSaveable(agent.id) { mutableStateOf<String?>(null) }
    var chooseOrigin by remember { mutableStateOf(false) }
    val origins =
        s.agents.filter {
            it.id == agent.id || agent.role == "companion" && it.parentId == agent.id
        }
    val selectedOrigin = origins.find { it.id == s.memoryOrigin }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item {
            BackTitle(agent.name + "’s learning", vm::back)
            Text(
                if (agent.role == "companion")
                    "Your own learning and learning from your Minions, with one source record."
                else
                    (s.companion?.name ?: "The Companion") +
                        " can retrieve this learning. Siblings keep separate learning.",
                color = Stone,
            )
        }
        if ("learning-v2" !in s.features)
            item {
                Text("Versioned learning needs the matching development server.", color = Stone)
            }
        else {
            item {
                Input(query, { query = it.take(500) }, "Search learning", single = true)
                TextButton(
                    onClick = { vm.filterMemories(query = query) },
                    enabled = !s.memoryLoading,
                ) {
                    Text("Search")
                }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (kind in listOf("all", "fact", "preference", "procedure")) FilterChip(
                        selected = s.memoryKind == kind,
                        onClick = { vm.filterMemories(kind = kind) },
                        label = {
                            Text(
                                if (kind == "all") "All kinds"
                                else kind.replaceFirstChar { it.uppercase() }
                            )
                        },
                    )
                }
                if (agent.role == "companion")
                    TextButton(onClick = { chooseOrigin = true }) {
                        Text("Origin: " + (selectedOrigin?.name ?: "All learning"))
                    }
                OutlinedButton(
                    onClick = {
                        val origin = selectedOrigin ?: agent
                        editing =
                            JSONObject()
                                .put("agentId", origin.id)
                                .put("revision", 0)
                                .put("kind", "fact")
                                .put("title", "")
                                .put("content", "")
                                .toString()
                    },
                    enabled = !s.busy,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                ) {
                    Text("Add learning or a procedure")
                }
                if (s.memoryEarlier)
                    TextButton(onClick = { vm.loadMemories() }) {
                        Text("Return to latest learning")
                    }
                if (s.memoryLoading) Text("Refreshing saved learning…", color = Stone)
            }
            if (s.memories.isEmpty() && !s.memoryLoading)
                item {
                    EmptyPanel(
                        "Room to learn",
                        "Save a fact, preference or reusable procedure for the selected identity.",
                    )
                }
            items(s.memories, key = { it.getString("id") }) { raw ->
                val memory = LearningRecord.from(raw)
                val source = s.agents.find { it.id == memory.agentId }
                SoftCard {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        source?.let { Avatar(it.look, 32.dp) }
                        Text(
                            (source?.name ?: "Saved origin") +
                                " · " +
                                memory.kind +
                                " · revision " +
                                memory.revision,
                            color = Stone,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                    if (memory.title.isNotBlank())
                        Text(memory.title, style = MaterialTheme.typography.titleMedium)
                    Text((memory.procedure?.whenToUse ?: memory.content).take(400))
                    memory.procedure?.let {
                        Text(
                            "${it.steps.size} saved ${if(it.steps.size==1)"step" else "steps"} · permissions checked when used",
                            color = Stone,
                        )
                    }
                    Row {
                        TextButton(
                            onClick = {
                                editing = raw.toString()
                                vm.inspectLearning(memory.id)
                            }
                        ) {
                            Text("View / edit")
                        }
                        TextButton(
                            onClick = {
                                deleting = raw.toString()
                                vm.inspectLearning(memory.id)
                            }
                        ) {
                            Text("Delete…")
                        }
                    }
                    memory.sourceRunId?.let { id ->
                        TextButton(onClick = { vm.openRun(id) }) { Text("Open source run") }
                    }
                }
            }
            if (s.memoryNext != null)
                item {
                    TextButton(onClick = { vm.loadMemories(true) }, enabled = !s.memoryLoading) {
                        Text("Earlier learning")
                    }
                }
        }
    }
    if (chooseOrigin)
        AlertDialog(
            onDismissRequest = { chooseOrigin = false },
            title = { Text("Learning origin") },
            text = {
                Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState())) {
                    TextButton(
                        onClick = {
                            chooseOrigin = false
                            vm.filterMemories(origin = null)
                        }
                    ) {
                        Text("All learning")
                    }
                    for (origin in origins) TextButton(
                        onClick = {
                            chooseOrigin = false
                            vm.filterMemories(origin = origin.id)
                        }
                    ) {
                        Text(origin.name + if (origin.status == "archived") " · archived" else "")
                    }
                }
            },
            confirmButton = { TextButton(onClick = { chooseOrigin = false }) { Text("Close") } },
        )
    editing?.let { MemoryEditor(vm, JSONObject(it), onClose = { editing = null }) }
    deleting?.let { frozen ->
        val memory = LearningRecord.from(JSONObject(frozen))
        val latest = s.memoryCurrent?.takeIf { it.optString("id") == memory.id }
        val changed = latest != null && latest.optInt("revision") != memory.revision
        val pending = vm.hasPendingLearning(memory.id)
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete saved learning?") },
            text = {
                Column(
                    Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        (s.agents.find { it.id == memory.agentId }?.name ?: "Origin") +
                            " · revision " +
                            memory.revision
                    )
                    Text(memory.title.ifBlank { memory.content.take(300) })
                    Text(
                        "This clears the saved record and its earlier learning revisions for this identity and upward retrieval. Original conversations, files and prior effects may still mention it.",
                        color = Stone,
                    )
                    if (pending)
                        Text(
                            "A saved change is awaiting confirmation. Retry checks the same request, including if deletion already happened.",
                            color = Stone,
                        )
                    if (changed && !pending) {
                        Text(
                            "This record changed. Review the latest saved version before deleting.",
                            color = MaterialTheme.colorScheme.error,
                        )
                        TextButton(
                            onClick = {
                                deleting = latest!!.toString()
                                vm.clearError()
                            }
                        ) {
                            Text("Review latest saved version")
                        }
                    }
                    s.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !s.busy && (pending || !changed),
                    onClick = {
                        vm.saveLearning(
                            memory.agentId,
                            memory.id,
                            null,
                            memory.revision,
                            retry = pending,
                            delete = true,
                            onSaved = { deleting = null },
                        )
                    },
                ) {
                    Text(if (pending) "Retry saved change" else "Delete learning")
                }
            },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Keep learning") } },
        )
    }
}

private fun editorDraft(source: JSONObject): JSONObject {
    val procedure = source.optJSONObject("procedure")
    return JSONObject()
        .put("revision", source.optInt("revision"))
        .put("kind", source.optString("kind", "fact"))
        .put("title", source.optString("title"))
        .put("content", source.optString("content"))
        .put("when", procedure?.optString("when") ?: "")
        .put("steps", procedure?.optJSONArray("steps") ?: JSONArray().put(""))
        .put("outcome", procedure?.optString("outcome") ?: "")
}

@Composable
private fun MemoryEditor(vm: FurbyViewModel, source: JSONObject, onClose: () -> Unit) {
    val s = vm.state
    val id = source.optionalText("id")
    val originId = source.getString("agentId")
    val target = id ?: "new:" + originId
    var draftJson by
        rememberSaveable(target) {
            mutableStateOf((vm.readLearningDraft(target) ?: editorDraft(source)).toString())
        }
    var review by rememberSaveable(target) { mutableStateOf(false) }
    val draft = JSONObject(draftJson)
    val kind = draft.getString("kind")
    val procedure = kind == "procedure"
    val origin = s.agents.find { it.id == originId }
    val latest = s.memoryCurrent?.takeIf { it.optString("id") == id }
    val deleted = latest?.optBoolean("deleted") == true
    val conflict = latest != null && latest.optInt("revision") != draft.getInt("revision")
    val pending = vm.hasPendingLearning(target)
    fun edit(name: String, value: Any) {
        val next = JSONObject(draftJson).put(name, value)
        draftJson = next.toString()
        vm.writeLearningDraft(target, next)
    }
    val steps = draft.getJSONArray("steps")
    val valid =
        if (procedure)
            draft.getString("title").isNotBlank() &&
                draft.getString("when").isNotBlank() &&
                (0 until steps.length()).all { steps.getString(it).isNotBlank() }
        else draft.getString("content").isNotBlank()
    AlertDialog(
        onDismissRequest = onClose,
        title = {
            Text(
                if (review) "Review saved learning"
                else if (id == null) "Teach " + origin?.name else "Edit learning"
            )
        },
        text = {
            Column(
                Modifier.heightIn(max = 490.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    "Origin: " +
                        (origin?.name ?: "Saved identity") +
                        if (id == null) " · new record"
                        else " · revision " + draft.getInt("revision"),
                    color = Stone,
                )
                Text(
                    "The Companion can retrieve this record. Sibling Minions cannot. Keep credentials out of learning.",
                    color = Stone,
                )
                if (review) {
                    Text(
                        kind.replaceFirstChar { it.uppercase() },
                        style = MaterialTheme.typography.titleMedium,
                    )
                    if (draft.getString("title").isNotBlank()) Text(draft.getString("title"))
                    if (draft.getString("content").isNotBlank()) Text(draft.getString("content"))
                    if (procedure) {
                        Text("When: " + draft.getString("when"))
                        for (index in 0 until steps.length()) Text(
                            "${index+1}. " + steps.getString(index)
                        )
                        if (draft.getString("outcome").isNotBlank())
                            Text("Expected result: " + draft.getString("outcome"))
                        Text(
                            "Steps are learned instructions. Saving them grants no tools and installs no executable code or global Pi skill.",
                            color = Stone,
                        )
                    }
                } else {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (option in listOf("fact", "preference", "procedure")) FilterChip(
                            selected = kind == option,
                            onClick = { edit("kind", option) },
                            enabled = !pending,
                            label = { Text(option.replaceFirstChar { it.uppercase() }) },
                        )
                    }
                    OutlinedTextField(
                        draft.getString("title"),
                        { edit("title", it.take(160)) },
                        label = { Text(if (procedure) "Procedure name" else "Title (optional)") },
                        enabled = !pending,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        draft.getString("content"),
                        { edit("content", it.take(8000)) },
                        label = { Text(if (procedure) "Notes (optional)" else "Memory") },
                        minLines = 3,
                        enabled = !pending,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (procedure) {
                        OutlinedTextField(
                            draft.getString("when"),
                            { edit("when", it.take(1000)) },
                            label = { Text("When to use this") },
                            enabled = !pending,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        for (index in 0 until steps.length()) {
                            OutlinedTextField(
                                steps.getString(index),
                                { value ->
                                    val changed =
                                        JSONArray(steps.toString()).put(index, value.take(1000))
                                    edit("steps", changed)
                                },
                                label = { Text("Step ${index+1}") },
                                enabled = !pending,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            if (steps.length() > 1)
                                TextButton(
                                    onClick = {
                                        val changed = JSONArray()
                                        for (n in 0 until steps.length()) if (n != index)
                                            changed.put(steps.getString(n))
                                        edit("steps", changed)
                                    },
                                    enabled = !pending,
                                ) {
                                    Text("Remove step ${index+1}")
                                }
                        }
                        if (steps.length() < 12)
                            TextButton(
                                onClick = { edit("steps", JSONArray(steps.toString()).put("")) },
                                enabled = !pending,
                            ) {
                                Text("Add step")
                            }
                        OutlinedTextField(
                            draft.getString("outcome"),
                            { edit("outcome", it.take(1000)) },
                            label = { Text("Expected result (optional)") },
                            enabled = !pending,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                if (conflict) {
                    Text(
                        if (deleted) "This record was deleted. Your local draft is retained."
                        else "The saved record has a newer revision. Your draft is retained.",
                        color = MaterialTheme.colorScheme.error,
                    )
                    if (!deleted && !pending) {
                        Text("Current saved content: " + latest!!.optString("content"))
                        latest.optJSONObject("procedure")?.let {
                            Text("Current saved procedure: " + it.toString())
                        }
                        TextButton(
                            onClick = {
                                edit("revision", latest.getInt("revision"))
                                review = false
                                vm.clearError()
                            }
                        ) {
                            Text("Keep my edits and use this revision")
                        }
                    }
                }
                if (id != null)
                    TextButton(onClick = { vm.inspectLearning(id) }, enabled = !s.busy) {
                        Text("Refresh saved record")
                    }
                if (review) TextButton(onClick = { review = false }) { Text("Return to edits") }
                s.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !s.busy && (pending || valid && !conflict && !deleted),
                onClick = {
                    if (pending)
                        vm.saveLearning(
                            originId,
                            id,
                            null,
                            draft.getInt("revision"),
                            retry = true,
                            onSaved = onClose,
                        )
                    else if (!review) review = true
                    else {
                        val payload =
                            JSONObject()
                                .put("kind", kind)
                                .put("title", draft.getString("title"))
                                .put("content", draft.getString("content"))
                                .put(
                                    "procedure",
                                    if (procedure)
                                        JSONObject()
                                            .put("when", draft.getString("when"))
                                            .put("steps", steps)
                                            .put("outcome", draft.getString("outcome"))
                                    else JSONObject.NULL,
                                )
                        vm.saveLearning(
                            originId,
                            id,
                            payload,
                            draft.getInt("revision"),
                            onSaved = onClose,
                        )
                    }
                },
            ) {
                Text(
                    if (pending) "Retry saved change" else if (review) "Save learning" else "Review"
                )
            }
        },
        dismissButton = { TextButton(onClick = onClose) { Text("Keep draft & close") } },
    )
}
