package app.furby.android

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.time.*
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import org.json.JSONObject

@Composable
internal fun IntegrationsScreen(vm: FurbyViewModel) {
    val c = vm.integrations
    val context = LocalPlatformContext.current
    val lifecycle = LocalLifecycleOwner.current
    val open: (String) -> Unit = { url ->
        val uri = PlatformUri.parse(url)
        if (
            (uri.scheme == "https" ||
                uri.scheme == "http" && uri.host in listOf("localhost", "127.0.0.1", "[::1]")) &&
                uri.userInfo == null
        )
            try {
                context.openUrl(uri.toString())
            } catch (_: Exception) {}
    }
    LaunchedEffect(c.authUrl) { c.authUrl?.let(open) }
    DisposableEffect(lifecycle, c) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) c.resumed()
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose { lifecycle.lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(c.tab) { if (c.tab == "MCP") vm.connections.enter() }
    IntegrationContent(
        c,
        back = vm::back,
        connections = {
            if (c.usesPlatform) vm.openComposioProjectSetup() else vm.openScreen("connections")
        },
        gmail = { vm.openScreen("gmail") },
        watches = { vm.openWatches(null) },
        open = open,
        mcp = {
            ConnectionPanel(
                vm.connections,
                vm.state.companion,
                { c.tab("Extensions") },
                open,
                inline = true,
                hideManagedComposio = true,
            )
        },
    )
}

@Composable
private fun IntegrationTabs(c: IntegrationController) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((tab, label) in
            listOf(
                "Extensions" to "Extensions",
                "MCP" to "MCP",
                "Browse apps" to "Composio",
            )) FilterChip(
            selected = c.tab == tab,
            onClick = { c.tab(tab) },
            label = { Text(label) },
            enabled = !c.busy,
            colors =
                FilterChipDefaults.filterChipColors(
                    selectedContainerColor = Apricot,
                    selectedLabelColor = Charcoal,
                ),
        )
    }
}

@Composable
private fun IntegrationFeedback(c: IntegrationController) {
    c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    if (c.busy)
        LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
    if (c.pending != null && !c.busy)
        SoftCard {
            Text("This request needs its receipt checked.", color = Stone)
            TextButton(onClick = c::retry) { Text("Check request") }
        }
}

@Composable
private fun IntegrationDirectory(
    c: IntegrationController,
    back: () -> Unit,
    connections: () -> Unit,
) {
    var about by remember { mutableStateOf(false) }
    val catalog = c.catalog
    val rows =
        if (c.usesPlatform && c.catalogChecked) c.liveCatalog
        else
            remember(catalog, c.query, c.category) {
                catalog?.filter(c.query, c.category).orEmpty()
            }
    Column(
        Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        BackTitle("Integrations", back)
        IntegrationTabs(c)
        Text("What would you like to connect?", style = MaterialTheme.typography.headlineSmall)
        Text(c.composioSource, color = Stone, style = MaterialTheme.typography.labelMedium)
        OutlinedTextField(
            c.query,
            c::query,
            Modifier.fillMaxWidth(),
            placeholder = { Text("Search apps") },
            singleLine = true,
            shape = RoundedCornerShape(18.dp),
            trailingIcon = {
                if (c.query.isNotEmpty()) TextButton(onClick = { c.query("") }) { Text("Clear") }
            },
        )
        LazyRow(horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            items(
                listOf("All") +
                    (if (c.usesPlatform) c.liveCategories else catalog?.categories.orEmpty())
            ) { category ->
                FilterChip(
                    c.category == category,
                    { c.category(category) },
                    label = { Text(category) },
                    colors =
                        FilterChipDefaults.filterChipColors(
                            selectedContainerColor = Apricot,
                            selectedLabelColor = Charcoal,
                        ),
                )
            }
        }
        if (c.usesPlatform)
            Row(horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                FilterChip(
                    !c.connectedOnly,
                    { c.connected(false) },
                    label = { Text("All apps") },
                    colors =
                        FilterChipDefaults.filterChipColors(
                            selectedContainerColor = Apricot,
                            selectedLabelColor = Charcoal,
                        ),
                )
                FilterChip(
                    c.connectedOnly,
                    { c.connected(true) },
                    label = { Text("Connected") },
                    colors =
                        FilterChipDefaults.filterChipColors(
                            selectedContainerColor = Apricot,
                            selectedLabelColor = Charcoal,
                        ),
                )
            }
        IntegrationFeedback(c)
        LazyVerticalGrid(
            columns = GridCells.Adaptive(150.dp),
            modifier = Modifier.weight(1f),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            contentPadding = PaddingValues(bottom = 16.dp),
        ) {
            if (!c.composioAvailable)
                item(span = { GridItemSpan(maxLineSpan) }) {
                    SoftCard {
                        Text(
                            if (c.usesPlatform)
                                "Add your Composio Platform project key as COMPOSIO_API_KEY, then connect apps here."
                            else "Sign in once to start connecting apps.",
                            color = Stone,
                        )
                        TextButton(onClick = connections) {
                            Text(
                                if (c.usesPlatform) "Set up project key"
                                else "Set up app connections"
                            )
                        }
                    }
                }
            item(span = { GridItemSpan(maxLineSpan) }) {
                Text(
                    if (c.query.isBlank() && c.category == "All") "Explore apps"
                    else "${rows.size} ${if(rows.size==1)"app"else"apps"}",
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            if (catalog == null)
                item(span = { GridItemSpan(maxLineSpan) }) { Text("Loading apps…", color = Stone) }
            else if (rows.isEmpty())
                item(span = { GridItemSpan(maxLineSpan) }) {
                    EmptyPanel("No matching apps", "Try another name or choose All.")
                }
            items(rows, key = { it.slug }) { app ->
                Surface(
                    color = Graphite,
                    shape = RoundedCornerShape(20.dp),
                    onClick = { if (!c.composioAvailable) connections() else c.openApp(app) },
                    enabled = !c.busy && c.pending == null,
                ) {
                    Column(
                        Modifier.padding(16.dp).heightIn(min = 130.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        IntegrationLogo(app.slug, app.name, api = c.currentApi())
                        Text(
                            app.name,
                            style = MaterialTheme.typography.titleSmall,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            app.category,
                            style = MaterialTheme.typography.labelSmall,
                            color = Stone,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            if (c.catalogLoading)
                item(span = { GridItemSpan(maxLineSpan) }) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            if (c.catalogNext != null)
                item(span = { GridItemSpan(maxLineSpan) }) {
                    TextButton(onClick = { c.loadCatalog(true) }, enabled = !c.catalogLoading) {
                        Text("More apps")
                    }
                }
            item(span = { GridItemSpan(maxLineSpan) }) {
                TextButton(onClick = { about = true }) {
                    Text("About this directory", color = Stone)
                }
            }
        }
    }
    if (about)
        AlertDialog(
            onDismissRequest = { about = false },
            title = { Text("App directory") },
            text = {
                Text(
                    "App names and logos come from Composio’s public directory. Categories are adapted from Rakazo’s open-source directory. Updated ${catalog?.updatedAt.orEmpty()}.\n\nWith a configured Platform project, Furby searches the current provider catalog and loads more results on request. Without it, this is a bundled discovery preview. Account sign-in and exact action review happen separately.\n\nService logos belong to their respective owners. Rakazo category metadata: Copyright 2026 Rakazo contributors, Apache License 2.0. License included with this app."
                )
            },
            confirmButton = { TextButton(onClick = { about = false }) { Text("Done") } },
        )
}

private fun integrationTime(value: String): String =
    try {
        OffsetDateTime.parse(value)
            .atZoneSameInstant(ZoneId.systemDefault())
            .format(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT))
    } catch (_: Exception) {
        try {
            LocalDate.parse(value).format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM))
        } catch (_: Exception) {
            value
        }
    }

@Composable
private fun IntegrationBadge(text: String, positive: Boolean = false) {
    Surface(
        color = (if (positive) Sage else Stone).copy(alpha = 0.12f),
        shape = RoundedCornerShape(20.dp),
    ) {
        Text(
            text,
            Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
            style = MaterialTheme.typography.labelSmall,
            color = if (positive) Sage else Stone,
            maxLines = 1,
        )
    }
}

@Composable
private fun IntegrationTile(
    name: String,
    description: String,
    source: String,
    badge: String? = null,
    positive: Boolean = false,
    click: () -> Unit,
) {
    Surface(
        color = Graphite,
        shape = RoundedCornerShape(18.dp),
        modifier = Modifier.fillMaxWidth().clickable(onClick = click),
    ) {
        Row(
            Modifier.padding(14.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Box(
                Modifier.size(40.dp).background(Apricot.copy(alpha = 0.13f), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    name.take(1).uppercase(),
                    color = Apricot,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                Text(
                    name,
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (description.isNotBlank())
                    Text(
                        description,
                        style = MaterialTheme.typography.bodySmall,
                        color = Stone,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(source, style = MaterialTheme.typography.labelSmall, color = Stone)
                    badge?.let { IntegrationBadge(it, positive) }
                }
            }
            Text("›", color = Stone, style = MaterialTheme.typography.titleMedium)
        }
    }
}

@Composable
internal fun IntegrationContent(
    c: IntegrationController,
    back: () -> Unit,
    connections: () -> Unit,
    gmail: () -> Unit,
    watches: () -> Unit,
    open: (String) -> Unit,
    mcp: (@Composable () -> Unit)? = null,
) {
    if (c.tab == "Browse apps" && c.app == null) {
        IntegrationDirectory(c, back, connections)
        return
    }
    var savedSearch by rememberSaveable { mutableStateOf("") }
    fun matches(vararg values: String) =
        savedSearch.isBlank() || values.any { it.contains(savedSearch.trim(), ignoreCase = true) }
    ScrollPage {
        BackTitle("Integrations", back)
        IntegrationTabs(c)
        IntegrationFeedback(c)
        c.review?.let { review ->
            SoftCard {
                Text(
                    if (review.getString("action") == "connect")
                        "Connect ${c.app?.optString("name")}"
                    else "Disconnect this account?",
                    style = MaterialTheme.typography.titleMedium,
                )
                review.optionalText("accountId")?.let { Text(it, color = Stone) }
                Text("This removes the connection for this account.", color = Stone)
                Row {
                    TextButton(onClick = c::approve, enabled = !c.busy && c.pending == null) {
                        Text("Continue")
                    }
                    TextButton(onClick = c::cancelReview) { Text("Cancel") }
                }
            }
        }
        when (c.tab) {
            "MCP" -> {
                Text("Pi MCP servers", style = MaterialTheme.typography.titleLarge)
                Text(
                    "Your explicitly connected Pi servers. Composio apps are managed separately.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                if (mcp != null) mcp()
                else TextButton(onClick = connections) { Text("Manage Pi MCP servers") }
            }
            "Browse apps" -> {
                if (c.app != null) {
                    IntegrationAppContent(c, open)
                }
            }
            "Extensions" -> {
                OutlinedTextField(
                    savedSearch,
                    {
                        savedSearch = it.take(200)
                        c.pluginQuery(it)
                    },
                    Modifier.fillMaxWidth(),
                    label = { Text("Search your integrations") },
                    singleLine = true,
                    shape = RoundedCornerShape(18.dp),
                )
                if (matches("Gmail", "email", c.gmail?.accounts?.joinToString().orEmpty()))
                    IntegrationTile(
                        "Gmail",
                        c.gmail?.accounts?.joinToString()?.ifBlank { "No account connected" }
                            ?: "Checking accounts…",
                        "Built-in extension · Gmail CLI",
                        if (c.gmail?.accounts?.isNotEmpty() == true) "Configured" else "Set up",
                        c.gmail?.accounts?.isNotEmpty() == true,
                        gmail,
                    )
                if (matches("Gmail", "email", "monitoring"))
                    SoftCard {
                        Text(
                            if (c.watchEnabled) "Gmail monitoring is available"
                            else "Gmail monitoring is off on this server",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        TextButton(onClick = watches) { Text("Open email checks") }
                    }
                Text("Custom extensions", style = MaterialTheme.typography.titleLarge)
                Text(
                    "Ask your Companion to build an extension, test it, make changes and reload it here. Your main conversation continues.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
                for (item in
                    c.extensions.filter {
                        matches(it.getString("name"), it.optString("description"))
                    }) SoftCard {
                    Text(item.getString("name"), style = MaterialTheme.typography.titleMedium)
                    Text(
                        item.optString("description"),
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    IntegrationBadge(
                        item.getString("status").replaceFirstChar { it.titlecase() } +
                            " · revision " +
                            item.getInt("revision"),
                        item.getString("status") == "enabled",
                    )
                    val tools = item.getJSONArray("tools").items { it.getString("name") }
                    if (tools.isNotEmpty())
                        Text(
                            tools.joinToString(" · "),
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    item.optionalText("lastError")?.let {
                        Text(
                            it,
                            color = MaterialTheme.colorScheme.error,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    Row {
                        TextButton(
                            onClick = { c.extensionAction(item.getString("id"), "reload") },
                            enabled = !c.busy,
                        ) {
                            Text("Reload")
                        }
                        if (item.getString("status") == "enabled")
                            TextButton(
                                onClick = { c.extensionAction(item.getString("id"), "disable") },
                                enabled = !c.busy,
                            ) {
                                Text("Disable")
                            }
                        if (item.optionalText("previousHash") != null)
                            TextButton(
                                onClick = { c.extensionAction(item.getString("id"), "rollback") },
                                enabled = !c.busy,
                            ) {
                                Text("Previous version")
                            }
                    }
                }
                TextButton(onClick = c::loadExtensions, enabled = !c.busy) {
                    Text("Refresh extensions")
                }

                val detail = c.plugin
                if (detail != null) {
                    TextButton(onClick = { c.back() }) { Text("All plugins") }
                    val item = detail.getJSONObject("item")
                    Text(item.getString("name"), style = MaterialTheme.typography.titleLarge)
                    Text(item.getString("description"), color = Stone)
                    Text(
                        item.getString("source") + " · " + item.getString("status"),
                        color = Apricot,
                    )
                    detail.optionalText("content")?.let { MessageBody(it) }
                } else {
                    Text(
                        "Installed skills & dependencies",
                        style = MaterialTheme.typography.titleLarge,
                    )
                    Text(
                        "Your actual server inventory. Installed Pi extensions are listed; Furby loads its approved app extensions.",
                        style = MaterialTheme.typography.bodySmall,
                        color = Stone,
                    )
                    Row {
                        TextButton(onClick = { c.loadPlugins() }) { Text("Search") }
                        TextButton(onClick = { c.kind("") }) { Text("All") }
                        TextButton(onClick = { c.kind("extension") }) { Text("Pi extensions") }
                        TextButton(onClick = { c.kind("skill") }) { Text("Skills") }
                    }
                    Text("${c.total} items", color = Stone)
                    for (item in c.plugins) IntegrationTile(
                        item.getString("name"),
                        item.getString("description"),
                        item.getString("source"),
                    ) {
                        c.pluginDetail(item.getString("id"))
                    }
                    if (c.nextOffset != null)
                        TextButton(onClick = { c.loadPlugins(true) }) { Text("Load more plugins") }
                }
            }
        }
    }
}

@Composable
internal fun ColumnScope.IntegrationAppContent(
    c: IntegrationController,
    open: (String) -> Unit,
    inline: Boolean = false,
) {
    if (!inline) TextButton(onClick = { c.back() }) { Text("All apps") }
    IntegrationLogo(c.app!!.getString("slug"), c.app!!.getString("name"), true, api = c.currentApi())
    Text(c.app!!.getString("name"), style = MaterialTheme.typography.titleLarge)
    Text(c.composioSource, color = Stone, style = MaterialTheme.typography.labelMedium)
    Text(
        c.app!!.optString("description"),
        style = MaterialTheme.typography.bodySmall,
        color = Stone,
        maxLines = 3,
        overflow = TextOverflow.Ellipsis,
    )
    c.authUrl?.let { url ->
        Primary("Continue sign-in", !c.busy) { open(url) }
        Text("Finish signing in, then return to Furby.", color = Stone)
    }
    if (c.accounts.none { it.optString("id") == "no-auth" })
        Primary(
            if (c.accounts.any { it.optString("status").equals("active", true) })
                "Connect another account"
            else "Connect ${c.app!!.getString("name")}",
            !c.busy && c.pending == null && c.appReady,
            c::connect,
        )
    TextButton(onClick = c::accountRefresh, enabled = !c.busy && c.pending == null) {
        Text(if (c.appReady) "Refresh accounts" else "Retry app lookup")
    }
    if (c.accounts.isEmpty() && !c.busy)
        Text(
            if (c.accountsChecked) "No connected accounts."
            else "Account status has not been checked.",
            color = Stone,
        )
    c.accountsCheckedAt?.let {
        Text(
            (if (c.accountsCached) "Last known accounts · " else "Accounts checked · ") +
                integrationTime(it),
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    for (account in c.accounts) SoftCard {
        Text(
            account.optString("alias").ifBlank { account.getString("id") },
            style = MaterialTheme.typography.titleSmall,
        )
        IntegrationBadge(
            account.getString("status").replaceFirstChar { it.titlecase() },
            account.getString("status").equals("active", true),
        )
        if (
            c.app!!.getString("slug") == "googlecalendar" &&
                account.getString("status").equals("active", true)
        )
            Row {
                TextButton(
                    onClick = { c.read("calendars", account) },
                    enabled = !c.busy && c.pending == null,
                ) {
                    Text("List calendars")
                }
                TextButton(
                    onClick = { c.read("events", account) },
                    enabled = !c.busy && c.pending == null,
                ) {
                    Text("Upcoming events")
                }
            }
        if (account.getString("status").equals("active", true)) {
            Text("Who can use this account?", style = MaterialTheme.typography.titleSmall)
            Text(
                "Your Companion always has access.",
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
            if (c.usesPlatform)
                Text(
                    "Shared Minions can use this account’s read and write actions. Outgoing messages keep the chat drafting and approval workflow.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
            for (minion in c.minions) Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(minion.getString("name"), Modifier.weight(1f))
                Switch(
                    c.shared(account, minion),
                    { c.share(account, minion, it) },
                    enabled = !c.busy && c.pending == null,
                )
            }
            if (c.minions.isEmpty())
                Text(
                    "Create a Minion to share access with it.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
        }
        TextButton(onClick = { c.disconnect(account) }, enabled = !c.busy && c.pending == null) {
            Text("Disconnect account")
        }
    }
    c.preview?.let { preview ->
        Text(
            if (c.previewAction?.optString("action") == "events") "Upcoming · next 7 days"
            else "Calendars",
            style = MaterialTheme.typography.titleLarge,
        )
        val rows = preview.getJSONArray("items").items { it }
        if (rows.isEmpty()) Text("No results in this page.", color = Stone)
        for (row in rows) SoftCard {
            Text(row.getString("title"), style = MaterialTheme.typography.titleMedium)
            if (c.previewAction?.optString("action") == "events") {
                Text(
                    integrationTime(row.optString("start")),
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
                Text(
                    "Until " + integrationTime(row.optString("end")),
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
            } else {
                Text(
                    if (row.optBoolean("primary")) "Primary · " + row.optString("timeZone")
                    else row.optString("timeZone"),
                    color = Stone,
                )
                TextButton(
                    onClick = {
                        val account =
                            c.accounts.find { it.getString("id") == preview.getString("accountId") }
                        if (account != null) c.read("events", account, row.getString("id"))
                    },
                    enabled = !c.busy && c.pending == null,
                ) {
                    Text("View upcoming events")
                }
            }
        }
        if (preview.optionalText("nextPageToken") != null) {
            Text("More results are available.", color = Stone)
            TextButton(onClick = c::nextPage, enabled = !c.busy && c.pending == null) {
                Text("Next page")
            }
        }
        Text("Read only. Calendar events are not changed.", color = Stone)
    }
    Text(
        "You can also ask your Companion to connect apps or share accounts with Minions.",
        style = MaterialTheme.typography.bodySmall,
        color = Stone,
    )
}
