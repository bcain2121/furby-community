package app.furby.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.distinctUntilChanged

@Composable
internal fun SearchScreen(vm: FurbyViewModel) {
    val controller = vm.search
    val browser = controller.browser
    val s = vm.state
    val keyboard = LocalSoftwareKeyboardController.current
    var choosing by remember { mutableStateOf(false) }
    val origin = s.agents.find { it.id == browser.origin }
    val online = s.connected && s.connection == "Connected"
    val list = key(browser.pageKey) { rememberLazyListState(browser.index, browser.scroll) }
    LaunchedEffect(list, browser.pageKey) {
        snapshotFlow { list.firstVisibleItemIndex to list.firstVisibleItemScrollOffset }
            .distinctUntilChanged()
            .collect { controller.scroll(it.first, it.second) }
    }
    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        BackTitle("Search Furby", vm::back)
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = browser.query,
                onValueChange = controller::query,
                label = { Text("Search saved work") },
                singleLine = true,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(28.dp),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions =
                    KeyboardActions(
                        onSearch = {
                            keyboard?.hide()
                            controller.load()
                        }
                    ),
            )
            TextButton(
                onClick = {
                    keyboard?.hide()
                    controller.load()
                },
                enabled = online && browser.query.isNotBlank() && !controller.loading,
            ) {
                Text("Search")
            }
        }
        if (s.agents.any { it.role == "minion" } || browser.origin != null) {
            Spacer(Modifier.height(10.dp))
            Box {
                OutlinedButton(
                    onClick = { choosing = true },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                ) {
                    origin?.let {
                        Avatar(it.look, 28.dp)
                        Spacer(Modifier.width(10.dp))
                    }
                    Text(
                        if (browser.origin == null) "All identities"
                        else origin?.name ?: "Selected identity",
                        Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text("⌄")
                }
                DropdownMenu(expanded = choosing, onDismissRequest = { choosing = false }) {
                    DropdownMenuItem(
                        text = { Text("All identities") },
                        onClick = {
                            choosing = false
                            controller.origin(null)
                        },
                    )
                    for (agent in s.agents) DropdownMenuItem(
                        text = {
                            Text(agent.name + if (agent.status == "archived") " · archived" else "")
                        },
                        onClick = {
                            choosing = false
                            controller.origin(agent.id)
                        },
                    )
                }
            }
        }
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for (type in listOf("messages", "threads", "files")) FilterChip(
                selected = browser.type == type,
                onClick = { controller.type(type) },
                label = { Text(type.replaceFirstChar { it.uppercase() }) },
                colors =
                    FilterChipDefaults.filterChipColors(
                        containerColor = Graphite,
                        labelColor = Ivory,
                        selectedContainerColor = Apricot,
                        selectedLabelColor = Charcoal,
                    ),
            )
        }
        Text(
            "Searching here doesn’t give Minions access to other chats.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        if (controller.loading) LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 8.dp))
        if (!online)
            Text(
                "Search needs a connection. Your query is kept; there is no offline search index.",
                color = Stone,
                modifier = Modifier.padding(vertical = 12.dp),
            )
        controller.error?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.padding(vertical = 12.dp),
            )
            OutlinedButton(onClick = { controller.load() }, enabled = online) {
                Text("Retry search")
            }
        }
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            state = list,
            contentPadding = PaddingValues(vertical = 20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (browser.before != null)
                item {
                    TextButton(onClick = controller::latest, enabled = !controller.loading) {
                        Text("Newest results")
                    }
                }
            if (browser.query.isBlank())
                item {
                    Column(
                        Modifier.fillMaxWidth().padding(top = 38.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.Bottom,
                        ) {
                            for (agent in
                                (if (origin != null) listOf(origin) else s.agents.take(3))) Avatar(
                                agent.look,
                                70.dp,
                            )
                        }
                        Spacer(Modifier.height(20.dp))
                        Text(
                            "Find something you worked on",
                            style = MaterialTheme.typography.titleLarge,
                        )
                        Text(
                            "Saved messages, thread titles and briefs, or filenames.",
                            color = Stone,
                            modifier = Modifier.padding(top = 10.dp),
                        )
                    }
                }
            else if (browser.loaded && browser.results.isEmpty() && !controller.loading && online)
                item {
                    Text("No matches in this scope", style = MaterialTheme.typography.titleMedium)
                    Text("Try another phrase, identity or result type.", color = Stone)
                }
            if (online)
                items(browser.results, key = { it.kind + ":" + it.id }) { hit ->
                    Surface(
                        shape = MaterialTheme.shapes.large,
                        color = Graphite,
                        modifier =
                            Modifier.fillMaxWidth().clickable {
                                keyboard?.hide()
                                vm.openSearchHit(hit)
                            },
                    ) {
                        Column(
                            Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                s.agents
                                    .find { it.id == hit.agentId }
                                    ?.let {
                                        Avatar(it.look, 30.dp)
                                        Spacer(Modifier.width(9.dp))
                                    }
                                Text(
                                    hit.agentName +
                                        if (hit.taskId != null) " · work thread"
                                        else " · main chat",
                                    color = Stone,
                                    style = MaterialTheme.typography.labelMedium,
                                )
                            }
                            val title =
                                if (hit.kind == "message")
                                    when (hit.role) {
                                        "user" -> "Your message"
                                        "guidance" -> "Your guidance"
                                        "assignment" -> "Task assignment"
                                        "coordination" -> "Work update"
                                        "assistant" -> hit.agentName + "’s reply"
                                        else -> hit.title
                                    }
                                else hit.title
                            Text(
                                title,
                                style = MaterialTheme.typography.titleMedium,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (hit.kind != "file")
                                Text(hit.snippet, maxLines = 5, overflow = TextOverflow.Ellipsis)
                            if (hit.availability == "unavailable")
                                Text("Saved version unavailable", color = Stone)
                            Text(
                                when (hit.kind) {
                                    "message" -> "Open message"
                                    "thread" -> "Open thread"
                                    else -> "Open file"
                                },
                                color = Apricot,
                                style = MaterialTheme.typography.labelLarge,
                            )
                        }
                    }
                }
            if (browser.next != null && online)
                item {
                    OutlinedButton(
                        onClick = controller::earlier,
                        enabled = !controller.loading,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Earlier results")
                    }
                }
        }
    }
}
