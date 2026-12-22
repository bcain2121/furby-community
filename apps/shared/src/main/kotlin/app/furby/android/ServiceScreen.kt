package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.delay

private fun serviceDate(value: String) =
    try {
        DateTimeFormatter.ofPattern("MMM d · h:mm:ss a z")
            .withZone(ZoneId.systemDefault())
            .format(Instant.parse(value))
    } catch (_: Exception) {
        "Time unavailable"
    }

@Composable
internal fun ServiceScreen(vm: FurbyViewModel) {
    if (vm.state.connected && "service-admin-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Server status", vm::back)
            Text(
                "This server does not support in-app administration. Update its backend to use these controls.",
                color = Stone,
            )
        }
        return
    }
    ServiceContent(
        vm.service,
        vm::back,
        if ("providers-v1" in vm.state.features) {
            { vm.openScreen("providers") }
        } else null,
        if ("browser-storage-v1" in vm.state.features) {
            { vm.openScreen("browser-storage") }
        } else null,
    )
}

@Composable
internal fun ServiceContent(
    c: ServiceController,
    back: () -> Unit,
    providers: (() -> Unit)? = null,
    browserStorage: (() -> Unit)? = null,
) {
    val info = c.info
    val review = c.review
    val receipt = c.command
    ScrollPage {
        BackTitle(
            when (c.view) {
                "review" -> "Review server restart"
                "restart" -> "Restart receipt"
                else -> "Server status"
            },
            back,
        )
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Stone) }
        if (c.loading || c.busy || c.observing)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        when (c.view) {
            "review" ->
                if (review != null) {
                    var remaining by remember(review.id) { mutableLongStateOf(0) }
                    LaunchedEffect(review.id) {
                        do {
                            remaining =
                                ((Instant.parse(review.expiresAt).toEpochMilli() -
                                        System.currentTimeMillis()) / 1000)
                                    .coerceAtLeast(0)
                            if (remaining > 0) delay(1000)
                        } while (remaining > 0)
                    }
                    Text("Restart server", style = MaterialTheme.typography.titleLarge)
                    ServiceBuildCard(review.backend)
                    Text(
                        "At review: ${review.work.running} running · ${review.work.queued} queued · ${review.work.stopping} stopping",
                        color = Stone,
                    )
                    Text(
                        "Active work will be interrupted; its saved history and partial answers remain. Accepted queued work can start after reconnection. Counts may change before you confirm.",
                        color = Stone,
                    )
                    Text(
                        "Your pairing, Companion, Minions, files and saved settings are retained. Sign-ins and downloads can disconnect. An action already sent to an outside service cannot be undone by restarting.",
                        color = Stone,
                    )
                    Text(
                        "The same installed backend starts again and reads its saved configuration. This does not install a code update.",
                        color = Stone,
                    )
                    Text(
                        if (remaining > 0) "Review expires in ${remaining}s"
                        else "This review expired. Go back and review the current server.",
                        color = Apricot,
                    )
                    Primary("Confirm server restart", remaining > 0 && c.canConfirm, c::confirm)
                    TextButton(onClick = c::cancelReview, enabled = !c.busy) {
                        Text("Keep server running")
                    }
                }
            "restart" -> {
                Text(
                    when (receipt?.status) {
                        "completed" -> "Server restarted"
                        "failed" -> "Restart failed"
                        "interrupted" -> "Restart interrupted"
                        "draining" -> "Finishing shutdown"
                        "awaiting-restart" -> "Waiting for replacement"
                        else -> "Checking restart acceptance"
                    },
                    style = MaterialTheme.typography.titleLarge,
                )
                Text(
                    "This phone checks the saved receipt when it reconnects. It never sends another restart automatically.",
                    color = Stone,
                )
                receipt?.let { r ->
                    SoftCard {
                        Text("Status: ${r.status.replace('-',' ')}")
                        Text("Updated ${serviceDate(r.updatedAt)}", color = Stone)
                        Text("Previous service: ${r.oldInstanceId.take(8)}", color = Stone)
                        r.newInstanceId?.let {
                            Text("Replacement service: ${it.take(8)}", color = Sage)
                        }
                        r.reason?.let {
                            Text(
                                when (it) {
                                    "manager-unavailable" ->
                                        "The launcher was unavailable before shutdown."
                                    "initiator-revoked" ->
                                        "The initiating device lost access before shutdown."
                                    "shutdown-failed" ->
                                        "Shutdown did not finish through the controlled launcher."
                                    else ->
                                        "The server started without proof of this controlled restart."
                                },
                                color = Stone,
                            )
                        }
                        Text(
                            "Receipt: ${r.id}",
                            style = MaterialTheme.typography.bodySmall,
                            color = Stone,
                        )
                    }
                }
                if (receipt?.terminal == true) Primary("Done", !c.busy, c::done)
                else {
                    Primary(
                        "Check saved receipt",
                        !c.busy && !c.observing && !c.blocked,
                        c::observe,
                    )
                    if (c.retryAllowed)
                        TextButton(onClick = c::retryExact, enabled = !c.busy && !c.blocked) {
                            Text("Retry the exact unaccepted request")
                        }
                    Text(
                        "If the server remains unavailable, use the server startup guide. An app cannot start a stopped server.",
                        color = Stone,
                    )
                }
            }
            else -> {
                Text("One server for your whole Furby", style = MaterialTheme.typography.titleLarge)
                Text("These controls apply to your Companion and every Minion.", color = Stone)
                if (info != null) {
                    SoftCard {
                        Text("Observed ${serviceDate(info.observedAt)}")
                        Text("Started ${serviceDate(info.startedAt)}", color = Stone)
                        Text(
                            "${info.work.running} running · ${info.work.queued} queued · ${info.work.stopping} stopping"
                        )
                        Text(
                            "${info.schedules} active schedules · ${info.watches} active checks",
                            color = Stone,
                        )
                        Text(
                            "Source intake: ${if(info.intake)"enabled"else"disabled"}",
                            color = Stone,
                        )
                        Text(
                            "Server alert destination: ${if(info.notifications)"configured"else"not configured"}",
                            color = Stone,
                        )
                        Text(
                            "Phone notification permission and its background connection are managed separately.",
                            style = MaterialTheme.typography.bodySmall,
                            color = Stone,
                        )
                    }
                    if (info.backend != null) ServiceBuildCard(info.backend)
                    else Text("This source launch has no verified package stamp.", color = Stone)
                } else if (!c.loading)
                    Text(
                        "No server status loaded. Saved requests stay on this device while the server is unavailable.",
                        color = Stone,
                    )
                TextButton(onClick = c::refresh, enabled = !c.loading && !c.busy) {
                    Text("Refresh server status")
                }
                SoftCard {
                    Text("Storage checks", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Read-only SQLite integrity and record-reference checks. They do not test model accounts, outside services or available disk space.",
                        color = Stone,
                    )
                    c.doctor?.let { d ->
                        Text(
                            "Checked ${serviceDate(d.observedAt)}${if(d.cached)" · recent cached result"else""}",
                            color = Stone,
                        )
                        d.checks.forEach { (id, passed) ->
                            Text(
                                (if (id == "sqlite-quick-check") "Database integrity"
                                else "Record references") +
                                    ": " +
                                    if (passed) "passed" else "needs operator attention",
                                color = if (passed) Sage else MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                    TextButton(
                        onClick = c::checkStorage,
                        enabled = info != null && !c.busy && !c.blocked,
                    ) {
                        Text("Run storage checks")
                    }
                }
                if (providers != null)
                    ActionRow(
                        "Provider configuration",
                        "Reload one provider’s local configuration in Provider setup",
                        providers,
                    )
                if (browserStorage != null)
                    ActionRow(
                        "Browser storage",
                        "Profile, temporary cache and installed dependencies",
                        browserStorage,
                    )
                if (c.kind != null) {
                    if (c.kind == "review-create")
                        SoftCard {
                            Text("Restart review needs recovery")
                            Text(
                                "No restart is approved. Recover this exact review request or keep the server running.",
                                color = Stone,
                            )
                            Primary("Recover review", !c.busy && !c.blocked, c::recoverReview)
                            TextButton(onClick = c::cancelReview, enabled = !c.busy) {
                                Text("Keep server running")
                            }
                        }
                    else
                        ActionRow(
                            "Saved restart ${if(c.kind=="review-ready")"review"else"receipt"}",
                            "Inspect before starting another restart",
                            c::openPending,
                        )
                } else {
                    Primary("Review server restart", c.canReview, c::prepareReview)
                    info
                        ?.takeUnless { it.restartSupported }
                        ?.let {
                            Text(
                                when (it.restartReason) {
                                    "manager-disconnected" ->
                                        "The server’s launcher disconnected. Check startup on the server host."
                                    "fixture" -> "Restart is unavailable in the offline fixture."
                                    else ->
                                        "Controlled restart requires the supervised package launcher. This source or older launcher cannot restart itself from the app."
                                },
                                color = Stone,
                            )
                        }
                }
            }
        }
    }
}

@Composable
private fun ServiceBuildCard(b: ServiceBuild) {
    SoftCard {
        Text("Installed backend", style = MaterialTheme.typography.titleMedium)
        Text("Commit ${b.commit.take(12)}", color = Stone)
        Text("Package ${b.releaseId}", style = MaterialTheme.typography.bodySmall, color = Stone)
        Text(
            "Reader generation ${b.generation}",
            style = MaterialTheme.typography.bodySmall,
            color = Stone,
        )
    }
}
