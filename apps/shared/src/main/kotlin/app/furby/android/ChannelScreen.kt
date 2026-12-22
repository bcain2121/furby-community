package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import java.time.Instant
import kotlinx.coroutines.delay

@Composable
internal fun ChannelScreen(vm: FurbyViewModel) {
    ChannelContent(
        vm.channels,
        vm.state.agents.associate { it.id to it.name },
        vm::back,
        vm::openRun,
        vm.state.agents.filter { it.role == "minion" }.map { it.id to it.name },
    )
}

private fun channelPartLabel(status: String) =
    when (status) {
        "sent" -> "Telegram accepted this part"
        "uncertain" -> "Delivery not confirmed"
        "blocked" -> "Telegram rejected this part"
        "acknowledged" -> "You confirmed receiving this part"
        "dismissed" -> "Remaining delivery dismissed"
        "sending" -> "Sending this part"
        else -> "Waiting to send"
    }

@Composable
internal fun ChannelContent(
    c: ChannelController,
    names: Map<String, String>,
    back: () -> Unit,
    openRun: (String) -> Unit,
    minions: List<Pair<String, String>> = emptyList(),
) {
    key(c.view, c.selected?.id) {
        ScrollPage {
            BackTitle(
                when (c.view) {
                    "review" -> "Review delivery control"
                    "receipt" -> "Delivery control receipt"
                    "part" -> "Telegram delivery"
                    else -> "Channels"
                },
                back,
            )
            c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (c.loading || c.busy || c.paging || c.observing)
                LinearProgressIndicator(
                    Modifier.fillMaxWidth(),
                    color = Apricot,
                    trackColor = Graphite,
                )
            when (c.view) {
                "review" ->
                    c.review?.let { r ->
                        var remaining by remember(r.id) { mutableLongStateOf(0) }
                        var risk by remember(r.id) { mutableStateOf(false) }
                        val bodyText = remember(r.id, r.html) { readableHtml(r.html) }
                        LaunchedEffect(r.id) {
                            do {
                                remaining =
                                    ((Instant.parse(r.expiresAt).toEpochMilli() -
                                            System.currentTimeMillis()) / 1000)
                                        .coerceAtLeast(0)
                                if (remaining > 0) delay(1000)
                            } while (remaining > 0)
                        }
                        Text(
                            when (r.action) {
                                "retry-part" -> "Retry this saved message part"
                                "confirm-received" -> "Confirm you received this part"
                                else -> "Dismiss the remaining response"
                            },
                            style = MaterialTheme.typography.titleLarge,
                        )
                        Text("Part ${r.part+1} · ${channelPartLabel(r.status)}", color = Stone)
                        Text(
                            "${r.remaining} response parts remain unsent or unconfirmed.",
                            color = Stone,
                        )
                        SoftCard { SelectionContainer { Text(bodyText) } }
                        Text(
                            when (r.action) {
                                "retry-part" ->
                                    "Furby will retry this exact saved part, then continue any waiting parts. It will not run the agent again. A retry queued on the server is not proof Telegram received it."
                                "confirm-received" ->
                                    "Only confirm after checking Telegram yourself. This records your confirmation, not a Telegram receipt, and lets the waiting parts continue."
                                else ->
                                    "Furby will dismiss ${r.remaining} unsent or unconfirmed parts. Already accepted parts and the agent’s saved result stay intact."
                            },
                            color = Stone,
                        )
                        if (r.duplicateRisk) {
                            Text(
                                "Telegram may already have received this part. Retrying can send a duplicate.",
                                color = Apricot,
                            )
                            Row {
                                Checkbox(
                                    checked = risk,
                                    onCheckedChange = { risk = it },
                                    enabled = !c.busy,
                                )
                                Text(
                                    "I accept that this part may be sent twice.",
                                    Modifier.weight(1f),
                                )
                            }
                        }
                        Text(
                            if (remaining > 0) "Review expires in ${remaining}s"
                            else "This review expired. Return and review the saved delivery again.",
                            color = Stone,
                        )
                        Primary(
                            when (r.action) {
                                "retry-part" -> "Confirm delivery retry"
                                "confirm-received" -> "I received it · continue remaining parts"
                                else -> "Dismiss remaining delivery"
                            },
                            remaining > 0 && c.canConfirm && (!r.duplicateRisk || risk),
                        ) {
                            c.confirm(risk)
                        }
                        TextButton(onClick = c::cancelReview, enabled = !c.busy) {
                            Text("Keep delivery unchanged")
                        }
                    }
                "receipt" -> {
                    val r = c.receipt
                    Text(
                        if (r == null) "Checking saved acceptance"
                        else
                            when (r.outcome) {
                                "retry-queued" -> "Delivery retry queued"
                                "owner-confirmed" -> "Your confirmation is saved"
                                else -> "Remaining delivery dismissed"
                            },
                        style = MaterialTheme.typography.titleLarge,
                    )
                    Text(
                        "This controls only the saved Telegram delivery. Your agent’s work is not repeated.",
                        color = Stone,
                    )
                    if (r != null) {
                        Text(
                            "${r.affected} part${if(r.affected==1)""else"s"} affected",
                            color = Stone,
                        )
                        if (r.outcome == "retry-queued")
                            Text(
                                "Inspect delivery history for the Telegram result. Queued does not mean sent.",
                                color = Stone,
                            )
                        Text(
                            "Receipt: ${r.id}",
                            style = MaterialTheme.typography.bodySmall,
                            color = Stone,
                        )
                        Primary("Done", !c.busy, c::done)
                    } else {
                        Primary(
                            "Check saved receipt",
                            !c.observing && !c.busy && !c.blocked,
                            c::observe,
                        )
                        if (c.retryAllowed)
                            TextButton(
                                onClick = c::retryExact,
                                enabled = !c.busy && c.controlsSupported,
                            ) {
                                Text("Retry the exact unaccepted control")
                            }
                        Text(
                            "Reopening this page never sends a delivery control automatically.",
                            color = Stone,
                        )
                    }
                }
                "part" ->
                    c.selected?.let { p ->
                        Text(
                            channelPartLabel(p.status),
                            style = MaterialTheme.typography.titleLarge,
                        )
                        Text("Part ${p.part+1} · ${p.attempts} send attempts", color = Stone)
                        Text("Updated ${p.updatedAt}", color = Stone)
                        if (p.status == "acknowledged")
                            Text(
                                "This is your confirmation. It is not an API receipt from Telegram.",
                                color = Stone,
                            )
                        if (p.status == "uncertain")
                            Text(
                                "The server did not get a definitive result. This part may already be in Telegram; later parts are held.",
                                color = Stone,
                            )
                        if (p.status == "blocked")
                            Text(
                                "Telegram definitively rejected this part. Inspect the configured transport before retrying.",
                                color = Stone,
                            )
                        p.runId?.let { id ->
                            ActionRow(
                                "Open saved work",
                                "Inspect its original result and context",
                            ) {
                                openRun(id)
                            }
                        }
                        if (c.kind != null) {
                            ActionRow(
                                "Saved delivery control",
                                "Inspect before starting another change",
                                c::openPending,
                            )
                        } else if (p.needsReview && c.controlsSupported) {
                            Primary(
                                "Review retry",
                                c.info?.canSend == true && !c.busy && !c.blocked,
                            ) {
                                c.prepare("retry-part")
                            }
                            if (p.status == "uncertain")
                                TextButton(
                                    onClick = { c.prepare("confirm-received") },
                                    enabled = !c.busy && !c.blocked,
                                ) {
                                    Text("I received this part in Telegram")
                                }
                            TextButton(
                                onClick = { c.prepare("dismiss-response") },
                                enabled = !c.busy && !c.blocked,
                            ) {
                                Text("Review dismissing remaining delivery")
                            }
                        }
                        TextButton(
                            onClick = {
                                c.refreshParts()
                                c.refresh()
                            },
                            enabled = !c.paging && !c.loading,
                        ) {
                            Text("Refresh delivery status")
                        }
                    }
                else -> {
                    Text(
                        "One Companion across channels",
                        style = MaterialTheme.typography.titleLarge,
                    )
                    Text(
                        "Your Companion and Minions keep their own conversations. Changing channels does not repeat work or share sibling memory.",
                        color = Stone,
                    )
                    c.info?.let { i ->
                        SoftCard {
                            Text("Default: " + (names[i.defaultAgentId] ?: "Main Companion"))
                            Text("Android uses this device’s paired installation.", color = Stone)
                            Text(
                                when {
                                    !i.configured && i.bindingId != null ->
                                        "Telegram binding saved · transport is off"
                                    !i.configured -> "Telegram is not configured on this server"
                                    i.polling -> "Telegram is polling"
                                    else -> "Telegram: " + i.state.replace('-', ' ')
                                },
                                color = Stone,
                            )
                            i.botId?.let { Text("Public bot ID: $it", color = Stone) }
                            Text(
                                "${i.pendingInputs} pending inputs · ${i.pendingDeliveries} waiting delivery parts",
                                color = Stone,
                            )
                            if (i.uncertain + i.blocked > 0)
                                Text(
                                    "${i.uncertain} uncertain · ${i.blocked} rejected parts",
                                    color = Apricot,
                                )
                        }
                        if (!i.configured)
                            Text(
                                "Telegram is off for this server. Enabling or changing a bot binding requires supported server setup; there is no automatic import of the Linux bot.",
                                color = Stone,
                            )
                        Text(
                            "Unquoted Telegram text goes to your Companion. Explicit Minion commands and replies to saved messages keep their target.",
                            color = Stone,
                        )
                        SelectionContainer {
                            Text(
                                "/thread ${i.defaultThreadId} your message",
                                style = MaterialTheme.typography.bodySmall,
                                color = Apricot,
                            )
                        }
                        minions.forEach { (id, name) ->
                            SelectionContainer {
                                Text(
                                    "$name · /minion $id your message",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Apricot,
                                )
                            }
                        }
                    }
                        ?: Text(
                            if (c.supported) "No current channel status loaded."
                            else
                                "This server does not advertise shared channel inspection. Saved control recovery can still be inspected here.",
                            color = Stone,
                        )
                    if (c.kind == "review-create") {
                        Text(
                            "A saved review request needs recovery. No delivery change is approved.",
                            color = Stone,
                        )
                        Primary(
                            "Recover exact review",
                            !c.busy && !c.blocked && c.controlsSupported,
                            c::recoverReview,
                        )
                        TextButton(onClick = c::cancelReview, enabled = !c.busy) {
                            Text("Keep delivery unchanged")
                        }
                    } else if (c.kind != null)
                        ActionRow(
                            "Saved delivery control",
                            "Inspect its review or acceptance receipt",
                            c::openPending,
                        )
                    TextButton(onClick = c::refresh, enabled = c.supported && !c.loading) {
                        Text("Refresh channel status")
                    }
                    Row {
                        TextButton(onClick = { c.showSection("deliveries") }) { Text("Deliveries") }
                        TextButton(onClick = { c.showSection("inputs") }) {
                            Text("Telegram inputs")
                        }
                    }
                    if (c.section == "deliveries") {
                        Text("Saved delivery parts", style = MaterialTheme.typography.titleMedium)
                        if (c.parts.isEmpty() && !c.paging)
                            Text(
                                "No delivery parts loaded. Agent results stay in their original conversations.",
                                color = Stone,
                            )
                        c.parts.forEach { p ->
                            ActionRow(
                                "Part ${p.part+1} · " + channelPartLabel(p.status),
                                "${p.attempts} attempts · ${p.updatedAt}",
                            ) {
                                c.select(p)
                            }
                        }
                        TextButton(
                            onClick = { c.refreshParts() },
                            enabled = c.supported && !c.paging,
                        ) {
                            Text("Latest delivery page")
                        }
                        if (c.nextParts != null)
                            TextButton(onClick = { c.refreshParts(true) }, enabled = !c.paging) {
                                Text("Older delivery page")
                            }
                    } else {
                        Text("Private intake history", style = MaterialTheme.typography.titleMedium)
                        Text(
                            "Known secret patterns and current saved keys are redacted. Sign-in callbacks never enter this history.",
                            color = Stone,
                        )
                        if (c.inputs.isEmpty() && !c.paging)
                            Text("No Telegram inputs loaded.", color = Stone)
                        c.inputs.forEach { input ->
                            SoftCard {
                                Text(
                                    (input.agentId?.let { names[it] ?: "Identity " + it.take(8) }
                                        ?: "No agent admitted") + " · " + input.status
                                )
                                Text(
                                    input.at,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Stone,
                                )
                                SelectionContainer { Text(input.text) }
                                input.runId?.let { id ->
                                    TextButton(onClick = { openRun(id) }) {
                                        Text("Open saved work")
                                    }
                                }
                            }
                        }
                        TextButton(
                            onClick = { c.refreshInputs() },
                            enabled = c.supported && !c.paging,
                        ) {
                            Text("Latest input page")
                        }
                        if (c.nextInputs != null)
                            TextButton(onClick = { c.refreshInputs(true) }, enabled = !c.paging) {
                                Text("Older input page")
                            }
                    }
                }
            }
        }
    }
}
