@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
internal fun InlineScheduleCard(
    session: InlineScheduleSession,
    card: RuleDraftCard,
    presentation: String,
    name: (String) -> String,
    generation: Int = 0,
    connected: Boolean = true,
) {
    val c = session.controller
    LaunchedEffect(presentation) { if (session.expanded) session.presentation = presentation }
    LaunchedEffect(generation) {
        if (session.expanded) {
            if (c.selectedId == card.ruleId) c.resume() else c.open(card.ruleId)
        } else if (c.pending != null || c.editor != null) {
            session.presentation = presentation
            session.expanded = true
            c.resume()
        }
    }
    LaunchedEffect(card.revision) {
        if (
            session.expanded &&
                c.selectedId == card.ruleId &&
                c.saved?.revision?.let { it < card.revision } == true
        )
            c.updated(card.ruleId)
    }
    LaunchedEffect(session.intent, c.saved?.id, c.loading, c.busy, c.error) {
        if (
            session.intent != null &&
                c.saved?.id == card.ruleId &&
                !c.loading &&
                !c.busy &&
                c.error == null
        ) {
            val intent = session.intent
            session.intent = null
            when (intent) {
                "edit" -> c.editSaved()
                "review" -> c.prepare()
                "pause" -> {
                    c.ask("pause")
                    c.confirm()
                }
                else -> {}
            }
        }
    }
    LaunchedEffect(c.page, c.notice) {
        if (c.page == "detail" && c.notice?.startsWith("Activation accepted") == true)
            session.expanded = false
    }
    val record = c.saved?.takeIf { it.revision >= card.revision }
    val shown =
        if (record != null)
            card.copy(
                title = record.fields.title,
                status = record.status,
                revision = record.revision,
                executorId = record.fields.executorId,
            )
        else card
    val active = session.expanded && session.presentation == presentation
    val ready = !c.busy && !c.loading && c.pending == null && !c.blocked
    SoftCard {
        Text(shown.title, style = MaterialTheme.typography.titleMedium)
        Text(
            "Scheduled work · " + name(shown.executorId),
            style = MaterialTheme.typography.bodySmall,
            color = Stone,
        )
        Text(
            if (shown.status == "draft") "Ready for review · not active"
            else scheduleStatus(shown.status),
            color = if (shown.status == "active") Sage else Stone,
        )
        if (c.busy || c.loading)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.error?.let { Text(it, color = WarmError) }
        if (c.pending != null)
            TextButton(
                onClick = {
                    session.presentation = presentation
                    session.expanded = true
                    c.recover()
                },
                enabled = !c.busy && !c.blocked && connected,
            ) {
                Text("Recover schedule action")
            }
        when {
            active && c.confirmation != null ->
                InlineRuleConfirmation(
                    c.confirmation!!,
                    ready && connected,
                    c::confirm,
                    c::dismissConfirmation,
                )
            active && c.page == "editor" -> {
                ScheduleEditorContent(c, inline = true)
                TextButton(onClick = { session.expanded = false }, enabled = !c.busy) {
                    Text("Keep editing later")
                }
            }
            active && c.page == "review" ->
                ScheduleReviewContent(c, inline = true) {
                    c.back()
                    session.expanded = false
                }
            else -> {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (shown.status != "archived") {
                        TextButton(
                            onClick = { session.open(presentation, card.ruleId, "edit") },
                            enabled = ready,
                        ) {
                            Text("Edit")
                        }
                        if (shown.status == "active")
                            TextButton(
                                onClick = { session.open(presentation, card.ruleId, "pause") },
                                enabled = ready && connected,
                            ) {
                                Text("Pause")
                            }
                        else
                            Button(
                                onClick = { session.open(presentation, card.ruleId, "review") },
                                enabled = ready && connected,
                            ) {
                                Text(
                                    if (shown.status == "paused") "Review & resume"
                                    else "Review & start"
                                )
                            }
                    }
                    TextButton(
                        onClick = {
                            if (active) session.expanded = false
                            else session.open(presentation, card.ruleId, "details")
                        },
                        enabled = !c.busy,
                    ) {
                        Text(if (active) "Hide details" else "Details")
                    }
                }
                if (active && record != null) {
                    SchedulePlan(
                        record.fields,
                        name(record.fields.executorId),
                        c.agents.firstOrNull { it.role == "companion" }?.name ?: "Companion",
                    )
                    if (shown.status != "archived")
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(
                                onClick = { c.ask("run-now") },
                                enabled = ready && connected,
                            ) {
                                Text("Run once now")
                            }
                            TextButton(onClick = { c.ask("stop") }, enabled = ready && connected) {
                                Text("Stop current work")
                            }
                            TextButton(
                                onClick = { c.ask("archive") },
                                enabled = ready && connected,
                            ) {
                                Text("Archive")
                            }
                        }
                }
            }
        }
    }
}
