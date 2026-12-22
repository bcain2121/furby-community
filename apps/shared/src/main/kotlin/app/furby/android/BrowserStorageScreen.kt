package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.time.Instant
import kotlinx.coroutines.delay

private fun browserBytes(value: Long) =
    when {
        value >= 1024L * 1024 * 1024 -> "%.1f GB".format(value.toDouble() / (1024 * 1024 * 1024))
        value >= 1024L * 1024 -> "%.1f MB".format(value.toDouble() / (1024 * 1024))
        value >= 1024 -> "%.1f KB".format(value.toDouble() / 1024)
        else -> "$value bytes"
    }

@Composable
internal fun BrowserStorageScreen(vm: FurbyViewModel) {
    if ("browser-storage-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Browser storage", vm::back)
            Text("Update the Furby server to use browser storage controls.", color = Stone)
        }
        return
    }
    BrowserStorageContent(vm.browserStorage, vm::back)
}

@Composable
internal fun BrowserStorageContent(c: BrowserStorageController, back: () -> Unit) {
    var tick by remember(c.review?.id) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(c.review?.id) {
        while (c.review != null) {
            tick = System.currentTimeMillis()
            delay(1000)
        }
    }
    ScrollPage {
        BackTitle("Browser storage", back)
        if (c.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Stone) }
        val receipt = c.receipt
        val review = c.review
        if (receipt != null) {
            SoftCard {
                Text("Cleanup ${receipt.status}", style = MaterialTheme.typography.titleMedium)
                Text("${receipt.files} files · ${browserBytes(receipt.bytes)}", color = Stone)
                Text(
                    "Receipt ${receipt.id}",
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
            }
            if (receipt.reason == "shutdown-unconfirmed")
                Text(
                    "Camoufox did not confirm it closed. No browser files were cleared. Reopen the browser or inspect the server, then review again.",
                    color = Stone,
                )
            else if (receipt.status in listOf("failed", "interrupted"))
                Text(
                    "Some browser files may have changed before interruption. Refresh storage to inspect current usage.",
                    color = Stone,
                )
            if (receipt.terminal) Primary("Done", !c.busy && !c.unresolved, c::done)
        }
        if (c.unresolved) {
            Text(
                "This device is checking one saved cleanup request. Reopening this screen does not clear data again.",
                color = Stone,
            )
            Primary("Check saved result", !c.busy && !c.blocked, c::recover)
            if (c.retryAllowed)
                TextButton(onClick = c::retryExact, enabled = !c.busy && !c.blocked) {
                    Text("Retry exact reviewed cleanup")
                }
        } else if (review != null && receipt == null) {
            val remaining = (review.expiresAt.toEpochMilli() - tick).coerceAtLeast(0) / 1000
            BrowserStorageReviewContent(
                review,
                remaining,
                c.busy,
                c.canConfirm,
                c::confirm,
                c::cancelReview,
            )
        } else if (receipt == null) {
            c.info?.let { info ->
                BrowserStorageCard(
                    "Website profile",
                    info.profile,
                    "Cookies and website sign-ins for the Companion’s separate browser.",
                )
                BrowserStorageCard(
                    "Temporary cache",
                    info.cache,
                    "Disposable cached browser files, reported separately from sign-ins.",
                )
                BrowserStorageCard(
                    "Python browser runtime",
                    info.runtime,
                    "Installed dependency; clearing browser data keeps it.",
                )
                info.engine?.let {
                    BrowserStorageCard(
                        "Camoufox engine",
                        it,
                        "Installed browser dependency; kept when data is cleared.",
                    )
                }
                    ?: Text(
                        "Camoufox engine location is unavailable. Browser data controls never remove the engine.",
                        color = Stone,
                    )
                Text(
                    if (info.running) "Camoufox is open. Cleanup will close it first."
                    else "Camoufox is closed.",
                    color = Stone,
                )
            }
            TextButton(onClick = c::refresh, enabled = !c.busy && !c.blocked) {
                Text("Refresh storage")
            }
            Primary("Review clearing cache", c.canReview) { c.prepare("cache") }
            TextButton(onClick = { c.prepare("profile") }, enabled = c.canReview) {
                Text("Review clearing profile and sign-ins")
            }
            Text(
                "Engine repair or reinstall is a separate server setup step; it does not require deleting the website profile.",
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        }
    }
}

@Composable
internal fun BrowserStorageReviewContent(
    review: BrowserStorageReview,
    remaining: Long,
    busy: Boolean,
    canConfirm: Boolean,
    confirm: () -> Unit,
    cancel: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(
            if (review.kind == "profile") "Clear browser profile?" else "Clear browser cache?",
            style = MaterialTheme.typography.titleLarge,
        )
        Text(
            if (review.kind == "profile")
                "Closes Camoufox and removes its cookies, saved website sign-ins and browser data. You will need to sign in to those websites again."
            else
                "Closes Camoufox and removes temporary browser caches. Saved website sign-ins remain.",
            color = Stone,
        )
        Text(
            "About ${browserBytes(review.bytes)} at review. File sizes can change before cleanup.",
            color = Stone,
        )
        Text(
            "Furby keys, pairing, conversations and installed browser dependencies are retained.",
            color = Stone,
        )
        Text(
            if (remaining > 0) "Review expires in ${remaining}s"
            else "Review expired. Go back and review current storage.",
            color = Apricot,
        )
        Primary(
            if (review.kind == "profile") "Clear profile and website sign-ins"
            else "Clear temporary cache",
            remaining > 0 && canConfirm,
            confirm,
        )
        TextButton(onClick = cancel, enabled = !busy) { Text("Keep browser data") }
    }
}

@Composable
private fun BrowserStorageCard(title: String, value: BrowserStorageUsage, detail: String) {
    SoftCard {
        Text(title, style = MaterialTheme.typography.titleMedium)
        Text(
            if (value.present) "${browserBytes(value.bytes)} · ${value.files} files"
            else "Not present"
        )
        Text(detail, color = Stone)
    }
}
