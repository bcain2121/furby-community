package app.furby.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

@Composable
internal fun CharacterChooser(
    look: Look,
    catalog: CharacterCatalog,
    produceEnabled: Boolean,
    onChange: (Look) -> Unit,
) {
    val haptics = LocalAppHaptics.current
    var tab by rememberSaveable { mutableStateOf("Shape") }
    var group by rememberSaveable { mutableStateOf(catalog.shape(look.shape)?.group ?: "fruit") }
    var previewAnimId by rememberSaveable { mutableStateOf(ProduceTaskAnimation.Idle.id) }
    val previewAnimation = ProduceTaskAnimation.entries.firstOrNull { it.id == previewAnimId } ?: ProduceTaskAnimation.Idle
    val shape = catalog.shape(look.shape)
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Avatar(
                look,
                88.dp,
                working = previewAnimation != ProduceTaskAnimation.Idle,
                animation = previewAnimation,
                forceMotion = previewAnimation != ProduceTaskAnimation.Idle,
            )
            Spacer(Modifier.width(16.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    shape?.label ?: "Classic character",
                    style = MaterialTheme.typography.titleMedium,
                )
                Text(
                    if (previewAnimation != ProduceTaskAnimation.Idle)
                        "Previewing: " + previewAnimation.label
                    else "Make a little character your own.",
                    style = MaterialTheme.typography.bodySmall,
                    color = if (previewAnimation != ProduceTaskAnimation.Idle) Sage else Stone,
                )
            }
        }
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (value in
                if (produceEnabled) listOf("Shape", "Color", "Face", "Glasses", "Actions")
                else listOf("Shape", "Color", "Face", "Actions")) FilterChip(
                tab == value,
                {
                    haptics.tick()
                    tab = value
                    if (value == "Actions" && previewAnimation == ProduceTaskAnimation.Idle) {
                        previewAnimId = ProduceTaskAnimation.SearchingWeb.id
                    }
                },
                label = { Text(value) },
            )
        }
        when (tab) {
            "Shape" -> {
                if (produceEnabled)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for ((key, label) in
                            listOf(
                                "fruit" to "Fruits · 18",
                                "vegetable" to "Vegetables · 18",
                            )) FilterChip(group == key, { group = key }, label = { Text(label) })
                    }
                val options =
                    if (produceEnabled)
                        catalog.shapes
                            .filter { it.group == group }
                            .map { CharacterChoice(it.id, it.label) }
                    else
                        listOf(
                            CharacterChoice("pebble", "Pebble"),
                            CharacterChoice("bean", "Bean"),
                            CharacterChoice("cloud", "Cloud"),
                        )
                CharacterChoiceGrid(options, look.shape, { look.copy(shape = it) }, onChange)
            }
            "Color" -> {
                val options =
                    if (produceEnabled) catalog.colors
                    else
                        catalog.colors.filter {
                            it.hex in listOf("#F4A66A", "#B5CBB7", "#C6B7DC", "#9DBFDB")
                        }
                Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                    for (row in options.chunked(if (produceEnabled) 8 else 4)) Row {
                        for (option in row) {
                            val selected = look.color.equals(option.hex, true)
                            Box(
                                Modifier.size(48.dp)
                                    .selectable(
                                        selected = selected,
                                        onClick = {
                                            haptics.tick()
                                            onChange(look.copy(color = option.hex))
                                        },
                                        role = Role.RadioButton,
                                    )
                                    .semantics { contentDescription = option.name + " color" },
                                contentAlignment = Alignment.Center,
                            ) {
                                Box(
                                    Modifier.size(34.dp)
                                        .background(Color(parseArgb(option.hex)), CircleShape)
                                        .then(
                                            if (selected) Modifier.border(2.dp, Ivory, CircleShape)
                                            else Modifier
                                        ),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (selected)
                                        Text(
                                            "✓",
                                            color =
                                                if (
                                                    contrast(
                                                        Color(parseArgb(option.hex)),
                                                        DarkPalette.background,
                                                    ) >=
                                                        contrast(
                                                            Color(parseArgb(option.hex)),
                                                            DarkPalette.text,
                                                        )
                                                )
                                                    DarkPalette.background
                                                else DarkPalette.text,
                                        )
                                }
                            }
                        }
                    }
                }
                Text(
                    catalog.colors.firstOrNull { it.hex.equals(look.color, true) }?.name
                        ?: "Saved color",
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
            }
            "Face" ->
                CharacterChoiceGrid(
                    if (produceEnabled) catalog.faces else catalog.faces.take(2),
                    look.face,
                    { look.copy(face = it) },
                    onChange,
                )
            "Glasses" ->
                CharacterChoiceGrid(
                    catalog.glasses,
                    look.glasses,
                    { look.copy(glasses = it) },
                    onChange,
                )
            "Actions" ->
                ProduceActionPreviewGrid(
                    look = look,
                    selected = previewAnimation,
                    onSelect = { anim ->
                        haptics.tick()
                        previewAnimId = anim.id
                    },
                )
        }
    }
}

@Composable
private fun ColumnScope.ProduceActionPreviewGrid(
    look: Look,
    selected: ProduceTaskAnimation,
    onSelect: (ProduceTaskAnimation) -> Unit,
) {
    LazyVerticalGrid(
        GridCells.Adaptive(104.dp),
        Modifier.weight(1f).fillMaxWidth().testTag("character-action-previews"),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        contentPadding = PaddingValues(bottom = 4.dp),
    ) {
        items(ProduceTaskAnimation.taskEntries, key = { it.id }) { anim ->
            val chosen = anim == selected
            Column(
                Modifier.fillMaxWidth()
                    .heightIn(min = 92.dp)
                    .clipChoice(chosen)
                    .selectable(
                        selected = chosen,
                        onClick = { onSelect(anim) },
                        role = Role.RadioButton,
                    )
                    .semantics { contentDescription = anim.label }
                    .padding(horizontal = 6.dp, vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Avatar(
                    look,
                    44.dp,
                    working = true,
                    animation = anim,
                    forceMotion = chosen,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    anim.label,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (chosen) Ivory else Stone,
                    textAlign = TextAlign.Center,
                    maxLines = 2,
                )
            }
        }
    }
}

@Composable
private fun ColumnScope.CharacterChoiceGrid(
    options: List<CharacterChoice>,
    selected: String,
    preview: (String) -> Look,
    change: (Look) -> Unit,
) {
    val haptics = LocalAppHaptics.current
    LazyVerticalGrid(
        GridCells.Adaptive(76.dp),
        Modifier.weight(1f).fillMaxWidth().testTag("character-options"),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        contentPadding = PaddingValues(bottom = 4.dp),
    ) {
        items(options, key = { it.id }) { choice ->
            val chosen = choice.id == selected
            Column(
                Modifier.fillMaxWidth()
                    .heightIn(min = 84.dp)
                    .clipChoice(chosen)
                    .selectable(
                        selected = chosen,
                        onClick = {
                            haptics.tick()
                            change(preview(choice.id))
                        },
                        role = Role.RadioButton,
                    )
                    .semantics { contentDescription = choice.label }
                    .padding(horizontal = 4.dp, vertical = 6.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Avatar(preview(choice.id), 42.dp)
                Spacer(Modifier.height(4.dp))
                Text(
                    choice.label,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (chosen) Ivory else Stone,
                    textAlign = TextAlign.Center,
                    maxLines = 2,
                )
            }
        }
    }
}

@Composable
private fun Modifier.clipChoice(selected: Boolean): Modifier =
    clip(RoundedCornerShape(14.dp))
        .background(
            if (selected) Apricot.copy(alpha = .14f) else Graphite,
            RoundedCornerShape(14.dp),
        )
        .border(
            if (selected) 2.dp else 1.dp,
            if (selected) Apricot else Stone.copy(alpha = .18f),
            RoundedCornerShape(14.dp),
        )
