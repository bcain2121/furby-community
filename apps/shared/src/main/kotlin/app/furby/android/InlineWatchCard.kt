@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
internal fun InlineWatchCard(
    session: InlineWatchSession,
    card: RuleDraftCard,
    presentation: String,
    name: (String) -> String,
    generation: Int = 0,
    connected: Boolean = true,
) {
    val c = session.watch
    val commands = session.commands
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
                else -> {}
            }
        }
    }
    LaunchedEffect(c.page, c.notice) {
        if (c.page == "detail" && c.notice?.startsWith("Activation accepted") == true)
            session.expanded = false
    }
    val record =
        listOfNotNull(c.saved, commands.updated[card.ruleId])
            .filter { it.id == card.ruleId && it.revision >= card.revision }
            .maxByOrNull { it.revision }
    val shown =
        if (record != null)
            card.copy(
                title = record.title,
                status = record.status,
                revision = record.revision,
                executorId = record.executorId,
            )
        else card
    val active = session.expanded && session.presentation == presentation
    val ready =
        !c.busy &&
            !c.loading &&
            !c.blocked &&
            c.pending == null &&
            !commands.busy &&
            !commands.blocked &&
            commands.pending == null
    SoftCard {
        Text(shown.title, style = MaterialTheme.typography.titleMedium)
        Text(
            "Source check · " + name(shown.executorId),
            style = MaterialTheme.typography.bodySmall,
            color = Stone,
        )
        Text(
            when (shown.status) {
                "draft" -> "Ready for review · not active"
                "needs_review" -> "Needs review"
                else -> shown.status.replaceFirstChar { it.uppercase() }
            },
            color = if (shown.status == "active") Sage else Stone,
        )
        if (c.busy || c.loading || commands.busy)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.error?.let { Text(it, color = WarmError) }
        commands.error?.let { Text(it, color = WarmError) }
        if (c.pending != null)
            TextButton(
                onClick = {
                    session.presentation = presentation
                    session.expanded = true
                    c.recover()
                },
                enabled = !c.busy && !c.blocked && connected,
            ) {
                Text("Recover check action")
            }
        if (commands.pending != null)
            TextButton(
                onClick = commands::recover,
                enabled = !commands.busy && !commands.blocked && connected,
            ) {
                Text("Recover check decision")
            }
        val reviewed = commands.review?.takeIf { it.watch.id == card.ruleId }
        when {
            reviewed != null -> {
                if (shown.revision != reviewed.watch.revision) {
                    Text("This check changed. Review its current version here.", color = Apricot)
                    TextButton(
                        onClick = { commands.prepare(shown) },
                        enabled = ready && connected,
                    ) {
                        Text("Refresh review")
                    }
                }
                InlineCheckReviewContent(
                    reviewed,
                    ready && connected && shown.revision == reviewed.watch.revision,
                    { commands.approve(card.ruleId, reviewed.id) },
                    commands::dismissReview,
                    { commands.prepare(shown) },
                )
            }
            active && c.confirmation != null ->
                InlineRuleConfirmation(
                    c.confirmation!!,
                    ready && connected,
                    c::confirm,
                    c::dismissConfirmation,
                )
            active && c.page == "editor" -> {
                WatchEditorContent(c, ready, inline = true)
                TextButton(onClick = { session.expanded = false }, enabled = !c.busy) {
                    Text("Keep editing later")
                }
            }
            active && c.page == "review" && c.review != null -> {
                val review = c.review!!
                if (c.saved?.revision != review.watch.revision) {
                    Text("This check changed. Review its current version here.", color = Apricot)
                    TextButton(
                        onClick = { session.open(presentation, card.ruleId, "review") },
                        enabled = ready && connected,
                    ) {
                        Text("Refresh review")
                    }
                }
                InlineCheckReviewContent(
                    review,
                    ready && connected && c.saved?.revision == review.watch.revision,
                    { c.activateExact(review.id) },
                    {
                        c.back()
                        session.expanded = false
                    },
                    c::prepare,
                )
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
                        when (shown.status) {
                            "active" ->
                                TextButton(
                                    onClick = { commands.control(shown, "pause") },
                                    enabled = ready && connected && commands.enabled,
                                ) {
                                    Text("Pause")
                                }
                            "paused" ->
                                TextButton(
                                    onClick = { commands.control(shown, "resume") },
                                    enabled = ready && connected && commands.enabled,
                                ) {
                                    Text("Resume")
                                }
                            "draft",
                            "needs_review",
                            "gap" ->
                                Button(
                                    onClick = { commands.prepare(shown) },
                                    enabled = ready && connected && commands.enabled,
                                ) {
                                    Text("Review & start")
                                }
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
                if (active && c.saved != null) {
                    val saved = c.saved!!
                    WatchPlan(saved.fields, c)
                    saved.reason?.let { Text(it, color = Stone) }
                    Text(
                        "Saved observations · " + saved.observed,
                        style = MaterialTheme.typography.bodySmall,
                        color = Stone,
                    )
                    WatchSourceHistory(c)
                    if (shown.status != "archived")
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(onClick = { c.ask("stop") }, enabled = ready && connected) {
                                Text("Stop current analysis")
                            }
                            TextButton(
                                onClick = { c.ask("revoke") },
                                enabled = ready && connected,
                            ) {
                                Text("Revoke access")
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
