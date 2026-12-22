package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Composable
internal fun NotificationPolicyContent(c: NotificationPolicyController, history: () -> Unit) {
    if (!c.supported) {
        Text("Quiet hours and grouped alerts need the matching gateway update.", color = Stone)
        return
    }
    Text("Make room for quiet", style = MaterialTheme.typography.titleLarge)
    Text(
        "These preferences change alerts, not your saved work. Review requests and failures are separate from routine updates.",
        color = Stone,
    )
    c.error?.let { Text(it, color = Apricot) }
    c.notice?.let { Text(it, color = Sage) }
    if (c.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (c.pending != null)
        SoftCard {
            Text("Settings need their receipt")
            Text("Recover the exact saved change before editing another one.", color = Stone)
            Primary("Recover alert change", !c.busy && !c.blocked, c::recover)
        }
    val fields = c.editor
    if (fields == null) {
        Text("Loading saved alert preferences…", color = Stone)
        TextButton(onClick = c::enter) { Text("Refresh preferences") }
        return
    }
    val editable = !c.busy && c.pending == null && !c.blocked
    val preview = c.preview
    if (preview != null) {
        SoftCard {
            Text("Review alert preferences", style = MaterialTheme.typography.titleMedium)
            PreferenceSummary(fields)
            val zone = ZoneId.of(fields.timeZone)
            val formatter = DateTimeFormatter.ofPattern("EEE d MMM, HH:mm z").withZone(zone)
            Text(
                if (preview.getBoolean("quietNow")) "This is currently inside your quiet hours."
                else "This is currently outside your quiet hours.",
                color = Stone,
            )
            Text("For a new update prepared now:", color = Stone)
            for (pair in
                listOf(
                    "nextRoutineAt" to "Routine alert eligible",
                    "nextNeedsInputAt" to "Review / failure alert eligible",
                )) {
                val date = preview.optionalText(pair.first)
                Text(
                    pair.second +
                        " · " +
                        (date?.let { formatter.format(Instant.parse(it)) } ?: "Alerts off"),
                    color = Stone,
                )
            }
            val pending = preview.getJSONObject("pending")
            Text(
                "Saved pending updates · ${pending.getInt("routine")} routine, ${pending.getInt("needsInput")} needing input",
                color = Stone,
            )
            Text(
                "Muted updates stay in Activity. Re-enabling does not replay the muted interval.",
                color = Stone,
            )
            Primary("Save these preferences", editable && !c.conflict, c::save)
            TextButton(onClick = c::returnToEdit, enabled = !c.busy) { Text("Back to editing") }
        }
    } else {
        SoftCard {
            Text("Routine updates", style = MaterialTheme.typography.titleMedium)
            for (pair in
                listOf(
                    "immediate" to "As they’re ready",
                    "digest" to "Combine into a digest",
                    "off" to "Keep in Activity without an alert",
                )) Row {
                RadioButton(
                    fields.routine == pair.first,
                    { c.edit { it.copy(routine = pair.first) } },
                    enabled = editable,
                )
                TextButton(
                    onClick = { c.edit { it.copy(routine = pair.first) } },
                    enabled = editable,
                ) {
                    Text(pair.second)
                }
            }
            if (fields.routine == "digest")
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (minutes in listOf(15, 30, 60, 180)) FilterChip(
                        fields.digestMinutes == minutes,
                        { c.edit { it.copy(digestMinutes = minutes) } },
                        label = { Text("$minutes min") },
                        enabled = editable,
                        modifier = Modifier.weight(1f),
                    )
                }
            PolicySwitch("Review requests & failures", fields.needsInput, editable) { value ->
                c.edit { it.copy(needsInput = value) }
            }
        }
        SoftCard {
            PolicySwitch("Quiet hours", fields.quietEnabled, editable) { value ->
                c.edit { it.copy(quietEnabled = value) }
            }
            if (fields.quietEnabled) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        fields.quietStart,
                        { v -> c.edit { it.copy(quietStart = v.take(5)) } },
                        label = { Text("Start · 24h") },
                        enabled = editable,
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedTextField(
                        fields.quietEnd,
                        { v -> c.edit { it.copy(quietEnd = v.take(5)) } },
                        label = { Text("End · 24h") },
                        enabled = editable,
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                }
                OutlinedTextField(
                    fields.timeZone,
                    { v -> c.edit { it.copy(timeZone = v.take(100)) } },
                    label = { Text("Time zone") },
                    enabled = editable,
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                TextButton(
                    onClick = { c.edit { it.copy(timeZone = ZoneId.systemDefault().id) } },
                    enabled = editable,
                ) {
                    Text("Use this device’s time zone")
                }
                PolicySwitch(
                    "Allow review requests & failures during quiet hours",
                    fields.needsInputDuringQuiet,
                    editable && fields.needsInput,
                ) { value ->
                    c.edit { it.copy(needsInputDuringQuiet = value) }
                }
            }
        }
        SoftCard {
            Text("Whose update?", style = MaterialTheme.typography.titleMedium)
            Text(
                "Minion updates come through your Companion by default. Each saved update keeps its actual source.",
                color = Stone,
            )
            for (pair in
                listOf(
                    "companion" to "Through my Companion",
                    "source" to "Use the source identity",
                )) Row {
                RadioButton(
                    fields.attribution == pair.first,
                    { c.edit { it.copy(attribution = pair.first) } },
                    enabled = editable,
                )
                TextButton(
                    onClick = { c.edit { it.copy(attribution = pair.first) } },
                    enabled = editable,
                ) {
                    Text(pair.second)
                }
            }
            PolicySwitch("Show identity names in alerts", fields.showNames, editable) { value ->
                c.edit { it.copy(showNames = value) }
            }
            PolicySwitch("Show message previews in alerts", fields.showPreviews, editable) { value ->
                c.edit { it.copy(showPreviews = value) }
            }
            Text(
                if (fields.showPreviews)
                    "Alerts show a readable preview of saved replies, questions and review items. Secrets and tokens are scrubbed."
                else "Alerts stay generic without showing message or draft text.",
                color = Stone,
            )
        }
        if (c.conflict) {
            Text("Saved preferences changed. Your local version is retained.", color = Apricot)
            c.saved?.let {
                SoftCard {
                    Text("Currently saved")
                    PreferenceSummary(it.fields)
                }
            }
            TextButton(onClick = c::keepEdits, enabled = editable) {
                Text("Keep my edits on the saved version")
            }
        }
        Primary("Review preferences", editable && !c.conflict, c::review)
        TextButton(onClick = c::useSaved, enabled = !c.busy && (c.pending == null || c.blocked)) {
            Text(
                if (c.blocked) "Discard unreadable local change and use saved settings"
                else "Use saved preferences"
            )
        }
    }
    TextButton(onClick = history) { Text("Alert history & saved updates") }
}

@Composable
private fun PolicySwitch(
    label: String,
    value: Boolean,
    enabled: Boolean,
    change: (Boolean) -> Unit,
) {
    Row(Modifier.fillMaxWidth()) {
        Text(label, Modifier.weight(1f))
        Switch(value, change, enabled = enabled)
    }
}

@Composable
private fun PreferenceSummary(fields: NotificationFields) {
    Text(
        "Routine · " +
            when (fields.routine) {
                "digest" -> "Digest every ${fields.digestMinutes} minutes"
                "off" -> "Activity only"
                else -> "As ready"
            }
    )
    Text("Review / failure alerts · " + if (fields.needsInput) "On" else "Off")
    Text(
        "Quiet hours · " +
            if (fields.quietEnabled) "${fields.quietStart}–${fields.quietEnd} · ${fields.timeZone}"
            else "Off"
    )
    if (fields.quietEnabled)
        Text(
            "Review / failure bypass · " +
                if (fields.needsInput && fields.needsInputDuringQuiet) "Allowed" else "Off"
        )
    Text(
        if (fields.attribution == "companion") "Attribution · Companion"
        else "Attribution · source identity (Companion for mixed groups)"
    )
    Text(if (fields.showNames) "Identity names visible in alerts" else "Generic Furby alerts")
    Text(if (fields.showPreviews) "Message previews visible in alerts" else "Generic alert text only")
}
