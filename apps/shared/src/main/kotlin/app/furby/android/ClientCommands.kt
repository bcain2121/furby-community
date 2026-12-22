package app.furby.android

import androidx.compose.ui.input.key.Key

internal enum class ClientCommand {
    Search,
    Settings,
    Chat,
    Activity,
    Minions,
    Files,
    Back,
}

internal fun clientShortcut(
    key: Key,
    primary: Boolean,
    shift: Boolean = false,
    alt: Boolean = false,
): ClientCommand? {
    if (!primary || shift || alt) return null
    return when (key) {
        Key.F -> ClientCommand.Search
        Key.Comma -> ClientCommand.Settings
        Key.One -> ClientCommand.Chat
        Key.Two -> ClientCommand.Activity
        Key.Three -> ClientCommand.Minions
        Key.Four -> ClientCommand.Files
        Key.LeftBracket -> ClientCommand.Back
        else -> null
    }
}

internal fun FurbyViewModel.perform(command: ClientCommand) {
    if (!state.connected || state.screen in listOf("setup", "setup-appearance")) return
    when (command) {
        ClientCommand.Search ->
            if ("search-v1" in state.features)
                openSearch(
                    when {
                        state.screen in
                            listOf(
                                "profile",
                                "appearance",
                                "instructions",
                                "models",
                                "memory",
                                "environment",
                                "access",
                                "peers",
                                "lifecycle",
                            ) -> state.profile?.id
                        state.minionId != null || state.rootTab == "Chat" || state.taskId != null ->
                            state.recipient?.id
                        else -> null
                    }
                )
        ClientCommand.Settings -> openProfile()
        ClientCommand.Chat -> selectRoot("Chat")
        ClientCommand.Activity -> selectRoot("Activity")
        ClientCommand.Minions -> selectRoot("Minions")
        ClientCommand.Files -> selectRoot("Files")
        ClientCommand.Back -> back()
    }
}
