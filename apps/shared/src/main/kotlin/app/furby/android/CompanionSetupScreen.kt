package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
fun CompanionSetupScreen(
    setup: CompanionSetupController,
    changeLook: () -> Unit,
    disconnect: () -> Unit,
) {
    Column(
        Modifier.fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("Make your Companion yours", style = MaterialTheme.typography.headlineSmall)
        Text("One Companion, named by you. You can change its name and look later.", color = Stone)
        Avatar(setup.look, 88.dp)
        OutlinedTextField(
            value = setup.name,
            onValueChange = setup::editName,
            label = { Text("Companion name") },
            singleLine = true,
            enabled = setup.editable,
            supportingText = { Text("${setup.name.length}/80") },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedButton(onClick = changeLook, enabled = setup.editable) { Text("Change look") }
        Text(
            "Your Companion keeps your conversations and memory together. Add Minions later if you want help with separate work.",
            style = MaterialTheme.typography.bodySmall,
            color = Stone,
        )
        if (setup.busy) LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot)
        setup.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (setup.conflict && setup.record != null) {
            SoftCard {
                Text(
                    "Your Companion changed elsewhere",
                    style = MaterialTheme.typography.titleSmall,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Avatar(setup.record!!.agent.look, 40.dp)
                    Column {
                        Text(setup.record!!.agent.name)
                        Text(
                            "Currently saved",
                            color = Stone,
                            style = MaterialTheme.typography.labelSmall,
                        )
                    }
                }
                Text("Your setup choices are kept. Review them before saving.", color = Stone)
                TextButton(onClick = { setup.reviewLatest() }, enabled = setup.editable) {
                    Text("Keep my choices on this profile")
                }
                TextButton(
                    onClick = { setup.reviewLatest(useSavedChoices = true) },
                    enabled = setup.editable,
                ) {
                    Text("Use saved name and look")
                }
            }
        }
        if (setup.pending != null)
            Text(
                "The last save needs confirmation. Retry checks the same request.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        Button(
            onClick = setup::continueSetup,
            enabled = !setup.busy && (setup.pending != null || setup.canContinue),
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        ) {
            Text(if (setup.pending != null) "Retry saved setup" else "Continue")
        }
        if (setup.error != null)
            TextButton(onClick = setup::refresh, enabled = !setup.busy) {
                Text("Check saved setup")
            }
        TextButton(onClick = disconnect, enabled = !setup.busy) { Text("Disconnect this phone") }
    }
}
