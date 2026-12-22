package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private fun deviceDate(value: String?): String =
    if (value == null) "No contact recorded"
    else
        try {
            DateTimeFormatter.ofPattern("MMM d, yyyy · h:mm a z")
                .withZone(ZoneId.systemDefault())
                .format(Instant.parse(value))
        } catch (_: Exception) {
            "Timestamp unavailable"
        }

private fun expiresDate(value: Long) = deviceDate(Instant.ofEpochMilli(value).toString())

@Composable
internal fun DeviceScreen(vm: FurbyViewModel) {
    if ("devices-v2" !in vm.state.features) {
        ScrollPage {
            BackTitle("Device access", vm::back)
            Text("Update the server to inspect and revoke device access in the app.", color = Stone)
        }
        return
    }
    DeviceContent(vm.devices, vm::back)
}

@Composable
internal fun DeviceContent(c: DeviceController, back: () -> Unit) {
    val selected = c.selected
    val enrollment = c.enrollment
    LaunchedEffect(enrollment.window?.id, enrollment.window?.expiresAt, enrollment.window?.open) {
        val window = enrollment.window
        if (window?.open == true && window.expiresAt != null) {
            kotlinx.coroutines.delay((window.expiresAt - window.serverTime).coerceAtLeast(1))
            enrollment.refresh()
        }
    }
    LaunchedEffect(enrollment.enabled) { if (enrollment.enabled) enrollment.refresh() }
    ScrollPage {
        BackTitle(if (c.review) "Review device revocation" else "Device access", back)
        if (selected == null && !c.inspecting) {
            Text("One pairing. Your whole Furby.", style = MaterialTheme.typography.headlineSmall)
            Text(
                "These credentials belong to your owner installation and cover your Companion and all Minions. Their tool permissions are managed in each identity’s profile.",
                color = Stone,
            )
        }
        enrollment.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        enrollment.notice?.let { Text(it, color = Sage) }
        if (enrollment.busy || enrollment.loading)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot)
        enrollment.pending?.let {
            SoftCard {
                Text(
                    "Enrollment action needs a receipt",
                    style = MaterialTheme.typography.titleMedium,
                )
                Text(
                    "Retry checks the exact saved request. It cannot extend a window or approve a different device.",
                    color = Stone,
                )
                Primary(
                    "Check saved enrollment action",
                    !enrollment.busy && !enrollment.blocked,
                    enrollment::retry,
                )
            }
        }
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Sage) }
        if (c.busy || c.loading || c.inspecting)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.pending?.let { saved ->
            SoftCard {
                Text("Revocation needs a receipt", style = MaterialTheme.typography.titleMedium)
                Text(saved.name)
                Text(
                    "Credential: ${saved.id}",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    "The result is not confirmed. Reconnecting does not resend it. Retry checks this exact credential and revokes it only if it still has access.",
                    color = Stone,
                )
                Primary("Retry saved revocation", !c.busy && !c.blocked, c::retry)
            }
        }
        if (selected != null) {
            DeviceSummary(selected, selected.id == c.currentDeviceId)
            if (c.review) {
                Text("Not revoked yet", color = Apricot)
                Text(
                    if (selected.id == c.currentDeviceId)
                        "Revoking this phone signs you out and clears this installation’s private drafts and cached files on this device. Pair again with owner approval to reconnect."
                    else
                        "This exact credential loses access to chats, files, live updates and session renewal. A later pairing uses a new credential.",
                    color = Stone,
                )
                Text(
                    "Your Companion, Minions, saved history and running work stay on the server.",
                    color = Stone,
                )
                Primary(
                    if (selected.id == c.currentDeviceId) "Revoke this phone and sign out"
                    else "Confirm revoke access",
                    !c.busy && !c.inspecting && c.pending == null && !c.blocked,
                    c::confirm,
                )
                TextButton(onClick = { c.back() }, enabled = !c.busy) { Text("Keep access") }
            } else {
                if (
                    selected.status == "pending" &&
                        selected.pairingChallenge != null &&
                        enrollment.enabled
                )
                    SoftCard {
                        Text(
                            "Match this code on the other device",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Text(
                            selected.pairingChallenge,
                            style = MaterialTheme.typography.headlineMedium,
                            color = Apricot,
                        )
                        Text(
                            "Request expires ${expiresDate(selected.expiresAt)}. Approve only the device you are pairing.",
                            color = Stone,
                        )
                        Primary(
                            "Approve this device",
                            !c.busy &&
                                !enrollment.busy &&
                                enrollment.pending == null &&
                                !enrollment.blocked,
                        ) {
                            enrollment.approve(selected)
                        }
                    }
                if (selected.canRevoke)
                    Primary(
                        if (selected.status == "pending") "Dismiss this pairing request"
                        else "Review revocation",
                        !enrollment.busy &&
                            !c.busy &&
                            !c.inspecting &&
                            c.pending == null &&
                            !c.blocked,
                        c::prepare,
                    )
                TextButton(
                    onClick = { c.inspect(selected.id) },
                    enabled = !c.busy && !c.inspecting,
                ) {
                    Text("Refresh this credential")
                }
            }
        } else if (!c.inspecting) {
            if (enrollment.enabled)
                SoftCard {
                    Text("Pair another device", style = MaterialTheme.typography.titleMedium)
                    val window = enrollment.window
                    Text(
                        if (window?.open == true)
                            "Pairing window closes ${window.expiresAt?.let(::expiresDate)?:"soon"}."
                        else "Pairing is closed. Existing devices stay connected.",
                        color = Stone,
                    )
                    Text(
                        "Open a five-minute window, request pairing on your other device, then open its pending request here and match its code.",
                        color = Stone,
                    )
                    val canAct =
                        !c.busy &&
                            !enrollment.busy &&
                            enrollment.pending == null &&
                            !enrollment.blocked &&
                            window != null
                    if (window?.open == true)
                        Primary("Close pairing window", canAct, enrollment::close)
                    else Primary("Open pairing for five minutes", canAct, enrollment::open)
                    TextButton(
                        onClick = {
                            c.refresh()
                            enrollment.refresh()
                        },
                        enabled = !enrollment.busy,
                    ) {
                        Text("Refresh requests and window")
                    }
                }
            else
                SoftCard {
                    Text("Pair another device", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Update your server for in-app pairing controls. The existing server’s local console can approve requests.",
                        color = Stone,
                    )
                }
            c.current?.let { self ->
                Text("This phone", style = MaterialTheme.typography.titleMedium)
                DeviceListRow(self, true) { c.inspect(self.id) }
            }
            Text("Other credentials", style = MaterialTheme.typography.titleMedium)
            val others = c.devices.filter { it.id != c.currentDeviceId }
            for (device in others) DeviceListRow(device, false) { c.inspect(device.id) }
            if (others.isEmpty() && !c.loading && c.observedAt != null)
                Text("No other credentials on this page.", color = Stone)
            if (c.nextBefore != null)
                TextButton(onClick = { c.refresh(true) }, enabled = !c.loading && !c.busy) {
                    Text("Load older credentials")
                }
            c.observedAt?.let {
                Text(
                    "Checked ${deviceDate(it)}",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Text(
                "Last server contact records authenticated phone requests at most once a minute. It does not show current reachability or when someone used the phone.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            TextButton(onClick = { c.refresh() }, enabled = !c.loading && !c.busy) {
                Text("Refresh device access")
            }
        }
    }
}

@Composable
private fun DeviceListRow(d: DeviceAccess, self: Boolean, open: () -> Unit) {
    ActionRow(
        d.name,
        when (d.status) {
            "active" -> "Active"
            "pending" -> "Awaiting owner approval"
            "expired" -> "Expired"
            else -> "Revoked"
        } + (if (self) " · this phone" else "") + " · ${d.id.take(8)}",
        open,
    )
}

@Composable
private fun DeviceSummary(d: DeviceAccess, self: Boolean) {
    SoftCard {
        Text(d.name, style = MaterialTheme.typography.titleLarge)
        Text(
            d.status.replaceFirstChar { it.uppercase() } + (if (self) " · this phone" else ""),
            color = if (d.status == "active") Sage else Stone,
        )
        Text("Credential: ${d.id}", color = Stone, style = MaterialTheme.typography.bodySmall)
        Text("Created ${deviceDate(d.createdAt)}", color = Stone)
        d.approvedAt?.let { Text("Approved ${deviceDate(it)}", color = Stone) }
        Text("Last server contact: ${deviceDate(d.lastSeenAt)}", color = Stone)
        Text("Access expiry: ${expiresDate(d.expiresAt)}", color = Stone)
        d.revokedAt?.let { Text("Revoked ${deviceDate(it)}", color = Stone) }
    }
}
