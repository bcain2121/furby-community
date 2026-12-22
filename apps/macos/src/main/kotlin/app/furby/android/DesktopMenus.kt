package app.furby.android

import androidx.compose.runtime.Composable
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyShortcut
import androidx.compose.ui.window.*
import java.awt.KeyboardFocusManager
import java.awt.event.InputEvent
import java.awt.event.KeyEvent

/** Redispatch directly to the focused Compose component, bypassing menu accelerator lookup. */
private fun editCommand(key: Int, shift: Boolean = false) {
    val manager = KeyboardFocusManager.getCurrentKeyboardFocusManager()
    val target = manager.focusOwner ?: return
    val modifiers = InputEvent.META_DOWN_MASK or if (shift) InputEvent.SHIFT_DOWN_MASK else 0
    manager.redispatchEvent(
        target,
        KeyEvent(
            target,
            KeyEvent.KEY_PRESSED,
            System.currentTimeMillis(),
            modifiers,
            key,
            KeyEvent.CHAR_UNDEFINED,
        ),
    )
    manager.redispatchEvent(
        target,
        KeyEvent(
            target,
            KeyEvent.KEY_RELEASED,
            System.currentTimeMillis(),
            modifiers,
            key,
            KeyEvent.CHAR_UNDEFINED,
        ),
    )
}

@Composable
internal fun FrameWindowScope.FurbyMenuBar(
    vm: FurbyViewModel,
    close: () -> Unit,
    quit: () -> Unit,
    back: () -> Unit,
) {
    val available = vm.state.connected && vm.state.screen !in listOf("setup", "setup-appearance")
    MenuBar {
        Menu("File") {
            Item(
                "Search…",
                enabled = available && "search-v1" in vm.state.features,
                shortcut = KeyShortcut(Key.F, meta = true),
                onClick = { vm.perform(ClientCommand.Search) },
            )
            Item(
                "Settings…",
                enabled = available,
                shortcut = KeyShortcut(Key.Comma, meta = true),
                onClick = { vm.perform(ClientCommand.Settings) },
            )
            Separator()
            Item("Close Window", shortcut = KeyShortcut(Key.W, meta = true), onClick = close)
        }
        Menu("Edit") {
            Item(
                "Undo",
                shortcut = KeyShortcut(Key.Z, meta = true),
                onClick = { editCommand(KeyEvent.VK_Z) },
            )
            Item(
                "Redo",
                shortcut = KeyShortcut(Key.Z, meta = true, shift = true),
                onClick = { editCommand(KeyEvent.VK_Z, true) },
            )
            Separator()
            Item(
                "Cut",
                shortcut = KeyShortcut(Key.X, meta = true),
                onClick = { editCommand(KeyEvent.VK_X) },
            )
            Item(
                "Copy",
                shortcut = KeyShortcut(Key.C, meta = true),
                onClick = { editCommand(KeyEvent.VK_C) },
            )
            Item(
                "Paste",
                shortcut = KeyShortcut(Key.V, meta = true),
                onClick = { editCommand(KeyEvent.VK_V) },
            )
            Item(
                "Select All",
                shortcut = KeyShortcut(Key.A, meta = true),
                onClick = { editCommand(KeyEvent.VK_A) },
            )
        }
        Menu("View") {
            for ((index, command) in
                listOf(
                        ClientCommand.Chat,
                        ClientCommand.Activity,
                        ClientCommand.Minions,
                        ClientCommand.Files,
                    )
                    .withIndex()) {
                Item(
                    command.name,
                    enabled = available,
                    shortcut =
                        KeyShortcut(
                            listOf(Key.One, Key.Two, Key.Three, Key.Four)[index],
                            meta = true,
                        ),
                    onClick = { vm.perform(command) },
                )
            }
            Separator()
            Item(
                "Back",
                enabled = available,
                shortcut = KeyShortcut(Key.LeftBracket, meta = true),
                onClick = back,
            )
        }
        Menu("Window") {
            Item(
                "Minimize",
                shortcut = KeyShortcut(Key.M, meta = true),
                onClick = { window.extendedState = java.awt.Frame.ICONIFIED },
            )
            Item(
                "Bring Furby to Front",
                onClick = {
                    window.extendedState = java.awt.Frame.NORMAL
                    window.toFront()
                    window.requestFocus()
                },
            )
            Separator()
            Item("Quit Furby", onClick = quit)
        }
    }
}
