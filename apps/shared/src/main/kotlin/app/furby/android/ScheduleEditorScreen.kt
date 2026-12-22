package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.time.*
import java.time.format.TextStyle
import java.util.Locale

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ScheduleEditorContent(c: ScheduleController, inline: Boolean = false) {
    val d = c.editor ?: return
    val enabled = !c.busy && !c.loading && c.pending == null && !c.blocked
    val locale = platformLocale()
    var picker by rememberSaveable(d.source) { mutableStateOf<String?>(null) }
    var advanced by rememberSaveable(d.source) { mutableStateOf(false) }
    var zoneQuery by rememberSaveable(d.source) { mutableStateOf("") }
    var modelQuery by rememberSaveable(d.source) { mutableStateOf("") }
    val executor = c.agents.find { it.id == d.executorId }
    val companion = c.agents.firstOrNull { it.role == "companion" }
    SoftCard(onClick = { if (enabled) picker = "executor" }) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            executor?.let { Avatar(it.look, 48.dp) }
            Column(Modifier.weight(1f)) {
                Text("Run with", color = Stone)
                Text(
                    executor?.name ?: "Loading executor…",
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            Text("Change", color = Apricot)
        }
        if (executor?.status == "archived")
            Text(
                "${executor.name} is archived. Your local draft is kept. Restore the identity or intentionally choose another executor before saving.",
                color = Apricot,
            )
        else if (executor?.status == "paused")
            Text(
                "${executor.name} is paused. You can save an inactive draft; activation waits until the identity is active.",
                color = Apricot,
            )
    }
    if (inline && picker == "executor") InlineSchedulePicker(c, "executor") { picker = null }
    OutlinedTextField(
        d.title,
        { v -> c.edit { it.copy(title = v.take(160)) } },
        label = { Text("Task name") },
        singleLine = true,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth(),
    )
    OutlinedTextField(
        d.brief,
        { v -> c.edit { it.copy(brief = v.take(16000)) } },
        label = { Text("What should ${executor?.name?:"the executor"} do?") },
        minLines = 4,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth(),
    )
    Text("When", style = MaterialTheme.typography.titleMedium)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((kind, label) in
            listOf(
                "once" to "Once",
                "calendar" to "Daily / weekly",
                "interval" to "Interval",
            )) FilterChip(
            d.kind == kind,
            { c.edit { it.copy(kind = kind) } },
            label = { Text(label) },
            enabled = enabled,
        )
    }
    if (d.kind != "calendar") {
        ActionRow(if (d.kind == "once") "Date" else "First date", d.date) {
            if (enabled) picker = "date"
        }
        if (inline && picker == "date") InlineSchedulePicker(c, "date") { picker = null }
    }
    ActionRow(if (d.kind == "interval") "First time" else "Local time", d.time) {
        if (enabled) picker = "time"
    }
    if (inline && picker == "time") InlineSchedulePicker(c, "time") { picker = null }
    ActionRow("Timezone", d.zone) { if (enabled) picker = "zone" }
    if (inline && picker == "zone") InlineSchedulePicker(c, "zone") { picker = null }
    if (d.kind == "calendar") {
        Text("On these days", color = Stone)
        for (days in (1..7).toList().chunked(4)) Row(
            horizontalArrangement = Arrangement.spacedBy(7.dp)
        ) {
            for (day in days) {
                val label = DayOfWeek.of(day).getDisplayName(TextStyle.SHORT, locale)
                FilterChip(
                    day in d.weekdays,
                    {
                        c.edit {
                            it.copy(
                                weekdays =
                                    if (day in it.weekdays) it.weekdays - day else it.weekdays + day
                            )
                        }
                    },
                    label = { Text(label) },
                    enabled = enabled,
                    modifier =
                        Modifier.semantics {
                            contentDescription =
                                "Run on " + DayOfWeek.of(day).getDisplayName(TextStyle.FULL, locale)
                        },
                )
            }
        }
        Text(
            "Keeps this wall-clock time in ${d.zone}. A missing daylight-saving time is skipped; a repeated time uses its first match.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    if (d.kind == "interval") {
        OutlinedTextField(
            d.interval,
            { v -> c.edit { it.copy(interval = v.filter(Char::isDigit).take(8)) } },
            label = { Text("Repeat every") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            singleLine = true,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth(),
        )
        for (units in
            listOf(1L to "Seconds", 60L to "Minutes", 3600L to "Hours", 86400L to "Days")
                .chunked(2)) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((unit, label) in units) FilterChip(
                d.unit == unit,
                { c.edit { it.copy(unit = unit) } },
                label = { Text(label) },
                enabled = enabled,
            )
        }
        Text(
            "An elapsed interval from the first instant. It does not stay at the same local wall-clock time across clock changes.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    if (d.ambiguous)
        Text(
            "This local time occurs twice. The first occurrence is retained and will be shown with its exact offset at review.",
            color = Apricot,
        )
    SoftCard {
        Text("Results", style = MaterialTheme.typography.titleMedium)
        if (executor?.role == "companion")
            Text("${executor.name} brings the result to your main chat.")
        else {
            ScheduleRadio(
                d.returnTo == "companion",
                "${companion?.name?:"Your Companion"} brings me the update",
                enabled,
            ) {
                c.edit { it.copy(returnTo = "companion") }
            }
            ScheduleRadio(
                d.returnTo == "executor",
                "Return in ${executor?.name?:"the executor"}’s main chat",
                enabled,
            ) {
                c.edit { it.copy(returnTo = "executor") }
            }
        }
        Text(
            "Saved results remain available when delivery is delayed.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    SoftCard {
        Text("Work thread", style = MaterialTheme.typography.titleMedium)
        ScheduleRadio(d.contextPolicy == "fresh", "Start fresh each occurrence", enabled) {
            c.edit { it.copy(contextPolicy = "fresh") }
        }
        ScheduleRadio(d.contextPolicy == "continue", "Continue this schedule’s thread", enabled) {
            c.edit { it.copy(contextPolicy = "continue") }
        }
        Text(
            if (d.contextPolicy == "fresh")
                "Each occurrence has its own context. The executor keeps its normal scoped identity and learning."
            else
                "Later occurrences can use this work thread’s earlier results. Saving a new definition starts a new continued thread; other chats are not copied.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    TextButton(onClick = { advanced = !advanced }) {
        Text(if (advanced) "Hide model & limits" else "Model & limits")
    }
    if (advanced) {
        Text("Task intelligence", style = MaterialTheme.typography.titleMedium)
        ScheduleRadio(d.modelMode == "default", "Use executor default", enabled) {
            c.edit { it.copy(modelMode = "default") }
        }
        ScheduleRadio(d.modelMode == "pin", "Pin a configured model", enabled) {
            c.edit { it.copy(modelMode = "pin") }
        }
        if (c.policy?.automatic == true || d.modelMode == "automatic")
            ScheduleRadio(
                d.modelMode == "automatic",
                "Choose within executor automatic policy",
                enabled,
            ) {
                c.edit { it.copy(modelMode = "automatic", routeRevision = c.policy?.revision ?: 0) }
            }
        if (d.modelMode == "default")
            Text(
                "${executor?.model?:"Loading default…"} · ${executor?.thinking?:""}. Activation freezes this reviewed choice; a later default change requires review.",
                color = Stone,
            )
        else {
            OutlinedTextField(
                modelQuery,
                { modelQuery = it },
                label = { Text("Find a configured model") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            val available =
                c.models.filter {
                    it.taskCompatible &&
                        it.thinking.isNotEmpty() &&
                        (d.modelMode != "automatic" || it.id in c.policy?.allowed.orEmpty()) &&
                        (modelQuery.isBlank() || (it.name + it.id).contains(modelQuery, true))
                }
            for (model in available) SoftCard {
                ScheduleRadio(d.model == model.id, model.name, enabled) {
                    c.edit {
                        it.copy(
                            model = model.id,
                            thinking =
                                if (it.thinking in model.thinking) it.thinking
                                else model.thinking.first(),
                            routeRevision = c.policy?.revision ?: 0,
                        )
                    }
                }
                Text(model.id, color = Stone, style = MaterialTheme.typography.bodySmall)
                val levels =
                    if (d.modelMode == "automatic")
                        model.thinking.filter { it in c.policy?.allowed?.get(model.id).orEmpty() }
                    else model.thinking
                if (d.model == model.id)
                    for (group in levels.chunked(3)) Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        for (level in group) FilterChip(
                            d.thinking == level,
                            {
                                c.edit {
                                    it.copy(
                                        thinking = level,
                                        routeRevision = c.policy?.revision ?: 0,
                                    )
                                }
                            },
                            label = { Text(level) },
                            enabled = enabled,
                        )
                    }
            }
            if (available.isEmpty())
                Text(
                    "No configured model matches this selection. Refresh the catalog or use the executor default.",
                    color = Apricot,
                )
            if (d.modelMode == "automatic" && d.routeRevision != c.policy?.revision) {
                Text(
                    "Automatic policy changed. Compare its currently allowed models before using the new revision.",
                    color = Apricot,
                )
                TextButton(
                    onClick = { c.edit { it.copy(routeRevision = c.policy?.revision ?: 0) } }
                ) {
                    Text("Use current automatic policy revision")
                }
            }
        }
        OutlinedTextField(
            d.seconds,
            { v -> c.edit { it.copy(seconds = v.filter(Char::isDigit).take(4)) } },
            label = { Text("Maximum seconds per run") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            enabled = enabled,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            d.tools,
            { v -> c.edit { it.copy(tools = v.filter(Char::isDigit).take(2)) } },
            label = { Text("Maximum tool calls per run") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            enabled = enabled,
            modifier = Modifier.fillMaxWidth(),
        )
        c.policy?.let {
            Text(
                "Executor policy ${it.revision} caps each run at ${it.seconds}s, ${it.tools} tools, ${it.outputTokens} output tokens and ${it.providerCalls} provider calls. The review shows the actual narrower limits.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        TextButton(onClick = c::loadCatalog, enabled = !c.catalogLoading) {
            Text("Refresh model catalog")
        }
        Text("If the server was offline", style = MaterialTheme.typography.titleMedium)
        ScheduleRadio(d.catchUp == "coalesce", "Combine missed work into one occurrence", enabled) {
            c.edit { it.copy(catchUp = "coalesce") }
        }
        ScheduleRadio(d.catchUp == "skip", "Skip overdue work", enabled) {
            c.edit { it.copy(catchUp = "skip") }
        }
        if (d.catchUp == "skip")
            OutlinedTextField(
                d.grace,
                { v -> c.edit { it.copy(grace = v.filter(Char::isDigit).take(3)) } },
                label = { Text("Normal polling grace, seconds") },
                singleLine = true,
                enabled = enabled,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                modifier = Modifier.fillMaxWidth(),
            )
    }
    if (c.conflict) {
        SoftCard {
            Text(
                "Saved revision changed",
                color = Apricot,
                style = MaterialTheme.typography.titleMedium,
            )
            Text("Your local draft is kept. Current saved definition:", color = Stone)
            c.saved?.let {
                SchedulePlan(
                    it.fields,
                    c.agents.find { a -> a.id == it.fields.executorId }?.name ?: "Executor",
                    companion?.name ?: "Companion",
                )
            }
            TextButton(onClick = c::keepEdits, enabled = enabled) {
                Text("Keep my edits against this revision")
            }
            TextButton(onClick = c::useSaved, enabled = enabled) { Text("Use saved schedule") }
        }
    }
    if (c.saved?.status in listOf("active", "paused", "needs_review", "completed"))
        Text(
            "Saving these changes makes a new inactive definition and cancels unstarted old occurrences. Already running work continues unless separately stopped.",
            color = Apricot,
        )
    d.problem()?.let { Text(it, color = Apricot) }
    Text(
        "Review saves an inactive draft. Nothing starts until you activate its reviewed plan.",
        color = Stone,
    )
    Primary(
        "Review schedule",
        enabled &&
            !c.catalogLoading &&
            !c.conflict &&
            d.problem() == null &&
            executor?.status == "active",
    ) {
        if (c.changed) c.save(true) else c.prepare()
    }
    TextButton(
        onClick = { c.save() },
        enabled =
            enabled &&
                !c.conflict &&
                d.problem() == null &&
                executor != null &&
                executor.status != "archived",
    ) {
        Text("Save inactive draft")
    }
    if (!inline)
        when (picker) {
            "executor" ->
                AlertDialog(
                    onDismissRequest = { picker = null },
                    title = { Text("Who should do this work?") },
                    text = {
                        Column(
                            Modifier.heightIn(max = 440.dp).verticalScroll(rememberScrollState()),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            for (agent in c.agents.filter { it.status != "archived" }) SoftCard(
                                onClick = {
                                    c.edit {
                                        it.copy(
                                            executorId = agent.id,
                                            modelMode = "default",
                                            model = "",
                                            thinking = agent.thinking,
                                            routeRevision = 0,
                                        )
                                    }
                                    picker = null
                                }
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Avatar(agent.look, 40.dp)
                                    Column {
                                        Text(
                                            agent.name,
                                            style = MaterialTheme.typography.titleMedium,
                                        )
                                        Text(
                                            "${if(agent.role=="minion")"Minion"else"Main Companion"} · ${agent.status}",
                                            color = Stone,
                                        )
                                    }
                                }
                            }
                        }
                    },
                    confirmButton = { TextButton(onClick = { picker = null }) { Text("Done") } },
                )
            "date" -> {
                val initial =
                    remember(d.source, d.date) {
                        try {
                            LocalDate.parse(d.date)
                        } catch (_: Exception) {
                            LocalDate.now()
                        }
                    }
                val state =
                    rememberDatePickerState(
                        initialSelectedDateMillis =
                            initial.atStartOfDay().toInstant(ZoneOffset.UTC).toEpochMilli()
                    )
                DatePickerDialog(
                    onDismissRequest = { picker = null },
                    confirmButton = {
                        TextButton(
                            onClick = {
                                state.selectedDateMillis?.let { value ->
                                    val date =
                                        Instant.ofEpochMilli(value)
                                            .atZone(ZoneOffset.UTC)
                                            .toLocalDate()
                                            .toString()
                                    c.edit { it.copy(date = date) }
                                }
                                picker = null
                            },
                            enabled = state.selectedDateMillis != null,
                        ) {
                            Text("Use date")
                        }
                    },
                    dismissButton = { TextButton(onClick = { picker = null }) { Text("Cancel") } },
                ) {
                    DatePicker(state = state)
                }
            }
            "time" -> {
                val initial =
                    remember(d.source, d.time) {
                        try {
                            LocalTime.parse(d.time)
                        } catch (_: Exception) {
                            LocalTime.now()
                        }
                    }
                val state =
                    rememberTimePickerState(
                        initialHour = initial.hour,
                        initialMinute = initial.minute,
                        is24Hour = local24Hour(LocalPlatformContext.current),
                    )
                AlertDialog(
                    onDismissRequest = { picker = null },
                    title = { Text("Local time") },
                    text = { TimeInput(state = state) },
                    confirmButton = {
                        TextButton(
                            onClick = {
                                val value =
                                    String.format(
                                        Locale.ROOT,
                                        "%02d:%02d",
                                        state.hour,
                                        state.minute,
                                    )
                                c.edit { it.copy(time = value) }
                                picker = null
                            }
                        ) {
                            Text("Use time")
                        }
                    },
                    dismissButton = { TextButton(onClick = { picker = null }) { Text("Cancel") } },
                )
            }
            "zone" -> {
                val available = remember { ZoneId.getAvailableZoneIds().sorted() }
                AlertDialog(
                    onDismissRequest = { picker = null },
                    title = { Text("Timezone") },
                    text = {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            OutlinedTextField(
                                zoneQuery,
                                { zoneQuery = it },
                                label = { Text("Find a timezone") },
                                singleLine = true,
                            )
                            Column(
                                Modifier.heightIn(max = 360.dp)
                                    .verticalScroll(rememberScrollState())
                            ) {
                                for (zone in
                                    available
                                        .filter {
                                            zoneQuery.isBlank() || it.contains(zoneQuery, true)
                                        }
                                        .take(60)) TextButton(
                                    onClick = {
                                        c.edit { it.copy(zone = zone) }
                                        picker = null
                                    }
                                ) {
                                    Text(zone)
                                }
                            }
                        }
                    },
                    confirmButton = { TextButton(onClick = { picker = null }) { Text("Done") } },
                )
            }
        }
}

@Composable
private fun ScheduleRadio(selected: Boolean, label: String, enabled: Boolean, click: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        RadioButton(
            selected,
            click,
            enabled = enabled,
            modifier = Modifier.semantics { contentDescription = label },
        )
        Text(label, Modifier.weight(1f))
    }
}
