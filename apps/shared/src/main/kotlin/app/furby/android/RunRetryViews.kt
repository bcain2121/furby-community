package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp

@Composable
internal fun ChatRunFailure(vm: FurbyViewModel, saved: Run) {
    val run = vm.state.runs.find { it.id == saved.id } ?: saved
    RunFailureNotice(
        run,
        recoveryContent = {
            RunRetryControls(
                run,
                vm.runRetries.view(run.id),
                vm.canRetryInCurrentChat(run) && !vm.runRetries.blocked,
                { vm.runRetries.retry(run, vm.state.chatThreadId ?: run.threadId) },
                { vm.runRetries.check(run.id) },
                { vm.showSavedRetry(run) },
            )
        },
    ) {
        vm.openRun(run.id)
    }
}

/**
 * All callbacks require an explicit tap. Rendering a saved failure never admits or repeats work.
 */
@Composable
internal fun RunRetryControls(
    run: Run,
    view: RunRetryView,
    enabled: Boolean,
    retry: () -> Unit,
    check: () -> Unit,
    show: () -> Unit,
) {
    val recovery = run.recovery
    val already = view.retryRunId ?: recovery?.retryRunId
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        when {
            already != null -> {
                Text(
                    "A retry is already saved.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                TextButton(onClick = show, enabled = !view.busy) { Text("Show retry") }
            }
            view.pending -> {
                Text(
                    if (view.busy) "Checking this retry…"
                    else
                        view.error
                            ?: "Your retry is saved on this device. Check whether Furby started it.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                if (recovery?.state == "blocked" && recovery.reason.isNotBlank())
                    Text(recovery.reason, color = Stone, style = MaterialTheme.typography.bodySmall)
                if (view.unaccepted && run.retryEligible)
                    TextButton(onClick = retry, enabled = enabled && !view.busy) {
                        Text("Try again")
                    }
                else
                    TextButton(onClick = check, enabled = enabled && !view.busy) {
                        Text("Check retry")
                    }
            }
            run.retryEligible -> {
                if (recovery?.reason?.isNotBlank() == true)
                    Text(recovery.reason, color = Stone, style = MaterialTheme.typography.bodySmall)
                view.error?.let {
                    Text(it, color = Stone, style = MaterialTheme.typography.bodySmall)
                }
                TextButton(onClick = retry, enabled = enabled) { Text("Try again") }
            }
            recovery != null && run.status in listOf("failed", "interrupted") -> {
                Text(recovery.reason, color = Stone, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}
