package app.furby.android

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

/** Fit the rail, a useful list and a readable detail. Large text needs more room. */
internal data class WorkspaceLayout(val wide: Boolean, val listWidth: Float)

internal fun workspaceLayout(width: Float, fontScale: Float): WorkspaceLayout {
    val textScale = fontScale.coerceIn(1f, 2f)
    val listWidth = (if (width < 1000f) 240f else 280f) * textScale
    return WorkspaceLayout(width >= 80f + 16f + listWidth + 400f * textScale, listWidth)
}

@Composable
internal fun selectedWorkspaceItem(chosen: Boolean): Modifier =
    Modifier.semantics { selected = chosen }
        .then(
            if (chosen) Modifier.border(1.dp, Apricot.copy(alpha = .65f), RoundedCornerShape(20.dp))
            else Modifier
        )

internal fun supportingSection(state: FurbyState): String? {
    val routes =
        when (state.rootTab) {
            "Minions" ->
                setOf(
                    "workspace",
                    "task",
                    "task-model",
                    "run",
                    "coordination",
                    "artifact",
                    "create",
                    "profile",
                    "appearance",
                    "instructions",
                    "models",
                    "memory",
                    "environment",
                    "access",
                    "peers",
                    "lifecycle",
                )
            "Activity" ->
                setOf(
                    "workspace",
                    "task",
                    "task-model",
                    "run",
                    "coordination",
                    "schedules",
                    "watches",
                    "gmail-drafts",
                    "artifact",
                    "browser",
                )
            "Files" -> setOf("workspace", "artifact")
            else -> emptySet()
        }
    return state.rootTab.takeIf { state.screen in routes }
}

/**
 * Move the same compositions between panes. Resize must not dispose a recorder, viewer or draft.
 */
@Composable
internal fun AdaptiveWorkspaceFrame(
    layout: WorkspaceLayout,
    railVisible: Boolean,
    listVisible: Boolean,
    showingList: Boolean,
    rail: @Composable () -> Unit,
    list: @Composable () -> Unit,
    detail: @Composable () -> Unit,
    empty: @Composable () -> Unit,
) {
    val currentList by rememberUpdatedState(list)
    val currentDetail by rememberUpdatedState(detail)
    val savedPanes = rememberSaveableStateHolder()
    val movingList = remember {
        movableContentOf { savedPanes.SaveableStateProvider("list") { currentList() } }
    }
    val movingDetail = remember {
        movableContentOf { savedPanes.SaveableStateProvider("detail") { currentDetail() } }
    }
    if (layout.wide) {
        Row(Modifier.fillMaxSize()) {
            Box(Modifier.width(80.dp).fillMaxHeight()) { if (railVisible) rail() }
            if (listVisible) {
                Box(Modifier.width(layout.listWidth.dp).fillMaxHeight()) { movingList() }
                Spacer(Modifier.width(16.dp))
            }
            Box(Modifier.weight(1f).fillMaxHeight(), contentAlignment = Alignment.TopCenter) {
                if (showingList) empty() else movingDetail()
            }
        }
    } else
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
            if (showingList) movingList() else movingDetail()
        }
}

@Composable
internal fun RootRail(selected: String, select: (String) -> Unit, approvalNeeded: Boolean = false) {
    val haptics = LocalAppHaptics.current
    Column(
        Modifier.fillMaxHeight()
            .selectableGroup()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 8.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        for (tab in listOf("Chat", "Activity", "Minions", "Files")) {
            val chosen = selected == tab
            Column(
                Modifier.fillMaxWidth()
                    .background(
                        if (chosen) Apricot else Color.Transparent,
                        RoundedCornerShape(16.dp),
                    )
                    .selectable(
                        chosen,
                        role = Role.Tab,
                        onClick = {
                            if (!chosen) haptics.tick()
                            select(tab)
                        },
                    )
                    .semantics {
                        if (tab == "Activity" && approvalNeeded)
                            stateDescription = "Approval needed"
                    }
                    .heightIn(min = 64.dp)
                    .padding(horizontal = 2.dp, vertical = 10.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box {
                    Glyph(tab, if (chosen) Charcoal else Stone, dimension = 22.dp)
                    if (tab == "Activity" && approvalNeeded)
                        Box(
                            Modifier.align(Alignment.TopEnd)
                                .size(6.dp)
                                .background(
                                    if (chosen) Charcoal else Apricot,
                                    RoundedCornerShape(3.dp),
                                )
                        )
                }
                Spacer(Modifier.height(4.dp))
                Text(
                    tab,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (chosen) Charcoal else Stone,
                )
            }
        }
    }
}

@Composable
internal fun WorkspaceList(vm: FurbyViewModel, compact: Boolean = false) {
    val state = vm.state
    val holder = rememberSaveableStateHolder()
    Column(Modifier.widthIn(max = 840.dp).fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                state.rootTab,
                Modifier.weight(1f),
                style = MaterialTheme.typography.titleLarge,
                maxLines = 1,
            )
            if (state.rootTab == "Minions" && state.agents.any { it.role == "minion" })
                TextButton(onClick = { vm.openScreen("create") }) { Text("+ Add") }
            if ("search-v1" in state.features)
                IconButton(
                    onClick = { vm.openSearch(null) },
                    modifier = Modifier.semantics { contentDescription = "Search Furby" },
                ) {
                    Glyph("Search", Apricot)
                }
            state.companion?.let { main ->
                Box(
                    Modifier.size(44.dp)
                        .clickable(
                            role = Role.Button,
                            onClickLabel = "Open ${main.name}’s profile",
                        ) {
                            vm.openProfile(main.id)
                        }
                        .semantics { contentDescription = "Open ${main.name}’s profile" },
                    contentAlignment = Alignment.Center,
                ) {
                    Avatar(main.look, 40.dp)
                }
            }
        }
        Box(Modifier.weight(1f)) {
            holder.SaveableStateProvider(state.rootTab) {
                when (state.rootTab) {
                    "Minions" -> MinionsScreen(vm, compact)
                    "Activity" -> ActivityScreen(vm, null)
                    "Files" -> FilesScreen(vm, null)
                }
            }
        }
    }
}

@Composable
internal fun UnselectedWorkspace(section: String) {
    Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
        val noun =
            when (section) {
                "Minions" -> "a Minion"
                "Files" -> "a file"
                else -> "a work thread or result"
            }
        Column(Modifier.widthIn(max = 360.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Choose $noun", style = MaterialTheme.typography.headlineSmall)
            Text("Open it from the list to see its saved work here.", color = Stone)
        }
    }
}
