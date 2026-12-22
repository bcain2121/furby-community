package app.furby.android

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.*
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties

private val menuBorder: Color
    @Composable get() = Stone.copy(alpha = .3f)
internal val defaultQuickReactions = listOf("👍", "❤️", "😂", "🎉")

/** Keep a context menu beside its message and inside even a small phone window. */
internal class ReactionMenuPosition(private val point: Offset?, private val margin: Int = 8) :
    PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset {
        val x =
            point?.let { anchorBounds.left + it.x.toInt() }
                ?: anchorBounds.right - popupContentSize.width
        val below =
            point?.let { anchorBounds.top + it.y.toInt() + margin } ?: anchorBounds.bottom + margin
        val y =
            if (below + popupContentSize.height + margin <= windowSize.height) below
            else anchorBounds.top - popupContentSize.height - margin
        return IntOffset(
            x.coerceIn(
                margin,
                (windowSize.width - popupContentSize.width - margin).coerceAtLeast(margin),
            ),
            y.coerceIn(
                margin,
                (windowSize.height - popupContentSize.height - margin).coerceAtLeast(margin),
            ),
        )
    }
}

/** One message surface owns its corner badges and its on-demand context menu. */
@Suppress("DEPRECATION")
@Composable
internal fun MessageReactionTarget(
    message: Message,
    enabled: Boolean,
    react: (String?) -> Unit,
    modifier: Modifier = Modifier,
    recent: List<String> = defaultQuickReactions,
    catalog: List<EmojiEntry> = emptyList(),
    bubble: Boolean = true,
    onReply: (() -> Unit)? = null,
    onDelete: (() -> Unit)? = null,
    content: @Composable (openPicker: () -> Unit) -> Unit,
) {
    var picking by remember(message.id) { mutableStateOf(false) }
    var point by remember(message.id) { mutableStateOf<Offset?>(null) }
    val clipboard = LocalClipboardManager.current
    val haptics = LocalAppHaptics.current
    val menuEnabled = enabled || onReply != null || onDelete != null
    val ownerEmoji = message.reactions.firstOrNull { it.actor == "owner" }?.emoji
    val openPicker: () -> Unit =
        remember(message.id, menuEnabled, haptics) {
            {
                if (menuEnabled) {
                    haptics.heavy()
                    point = null
                    picking = true
                }
            }
        }
    val gesture: (Offset) -> Unit =
        remember(message.id, menuEnabled, haptics) {
            { where ->
                if (menuEnabled) {
                    haptics.heavy()
                    point = where
                    picking = true
                }
            }
        }
    val bubbleColor = if (message.role in listOf("user", "guidance")) OwnerBubble else Graphite
    val hasReactions = message.reactions.isNotEmpty()
    val margin = with(LocalDensity.current) { 8.dp.roundToPx() }
    Box(
        modifier.padding(
            top = if (hasReactions) 10.dp else 0.dp,
            end = if (hasReactions) 6.dp else 0.dp,
        )
    ) {
        Box(
            Modifier.messageReactionInput(menuEnabled, gesture)
                .semantics {
                    val actions = buildList {
                        if (enabled)
                            add(
                                CustomAccessibilityAction("React to message") {
                                    openPicker()
                                    true
                                }
                            )
                        if (onReply != null)
                            add(
                                CustomAccessibilityAction("Reply to message") {
                                    onReply()
                                    true
                                }
                            )
                        if (onDelete != null)
                            add(
                                CustomAccessibilityAction("Delete message") {
                                    onDelete()
                                    true
                                }
                            )
                    }
                    if (actions.isNotEmpty()) customActions = actions
                }
                .then(
                    if (bubble)
                        Modifier.background(
                                bubbleColor,
                                RoundedCornerShape(18.dp),
                            )
                            .padding(horizontal = 12.dp, vertical = 10.dp)
                    else Modifier
                )
        ) {
            CompositionLocalProvider(
                LocalMessageBackground provides if (bubble) bubbleColor else null
            ) {
                content(openPicker)
            }
        }
        if (hasReactions)
            Row(
                Modifier.align(Alignment.TopEnd).offset(x = 6.dp, y = (-10).dp),
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                for ((emoji, reactions) in message.reactions.groupBy { it.emoji }) {
                    val ours = reactions.any { it.actor == "owner" }
                    Surface(
                        modifier = Modifier.cardEntrance(message.id + ":reaction:" + emoji),
                        shape = CircleShape,
                        color = Graphite,
                        border = BorderStroke(1.dp, menuBorder),
                    ) {
                        Row(
                            Modifier.clickable(enabled = enabled) {
                                    if (ours) {
                                        haptics.tick()
                                        react(null)
                                    } else {
                                        openPicker()
                                    }
                                }
                                .heightIn(min = 28.dp)
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                                .semantics {
                                    contentDescription =
                                        (if (ours) "Your reaction: " else "Agent reaction: ") +
                                            emoji
                                    stateDescription =
                                        if (ours) "Selected; activate to remove"
                                        else "Activate to choose a reaction"
                                },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Text(
                                emoji,
                                fontSize = 16.sp,
                                lineHeight = 20.sp,
                                fontFamily = FontFamily.Default,
                            )
                            if (reactions.size > 1)
                                Text(reactions.size.toString(), fontSize = 10.sp, color = Stone)
                        }
                    }
                }
            }
        if (picking && menuEnabled)
            Popup(
                popupPositionProvider =
                    remember(point, margin) { ReactionMenuPosition(point, margin) },
                onDismissRequest = { picking = false },
                properties = PopupProperties(focusable = true),
            ) {
                ReactionPicker(
                    dismiss = { picking = false },
                    react =
                        if (enabled) {
                            { emoji ->
                                if (emoji == ownerEmoji) haptics.tick() else haptics.confirm()
                                react(if (emoji == ownerEmoji) null else emoji)
                                picking = false
                            }
                        } else null,
                    replyMessage =
                        onReply?.let { reply ->
                            {
                                haptics.confirm()
                                picking = false
                                reply()
                            }
                        },
                    copyMessage =
                        if (message.text.isNotBlank()) {
                            {
                                clipboard.setText(formatMessage(message.text))
                                picking = false
                            }
                        } else null,
                    copyRequestId =
                        message.runId?.let { id ->
                            {
                                clipboard.setText(AnnotatedString(id))
                                picking = false
                            }
                        },
                    deleteMessage =
                        onDelete?.let { delete ->
                            {
                                haptics.heavy()
                                picking = false
                                delete()
                            }
                        },
                    recent = recent,
                    catalog = catalog,
                    selected = ownerEmoji,
                )
            }
    }
}

@Composable
internal fun ReactionPicker(
    dismiss: () -> Unit,
    react: ((String) -> Unit)?,
    replyMessage: (() -> Unit)? = null,
    copyMessage: (() -> Unit)? = null,
    copyRequestId: (() -> Unit)? = null,
    deleteMessage: (() -> Unit)? = null,
    recent: List<String> = defaultQuickReactions,
    catalog: List<EmojiEntry> = emptyList(),
    selected: String? = null,
) {
    var expanded by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var hover by remember { mutableStateOf("") }
    val quick = remember(recent) { (recent + defaultQuickReactions).distinct().take(4) }
    val filtered = remember(catalog, query) { searchEmojis(catalog, query) }
    val hasActions =
        replyMessage != null || copyMessage != null || copyRequestId != null || deleteMessage != null
    Surface(
        Modifier.width(if (expanded) 304.dp else 224.dp).semantics {
            contentDescription = "Message reaction menu"
        },
        shape = RoundedCornerShape(16.dp),
        color = Graphite,
        border = BorderStroke(1.dp, menuBorder),
        shadowElevation = 8.dp,
    ) {
        Column {
            if (!expanded) {
                if (react != null) {
                    Row(Modifier.padding(10.dp), horizontalArrangement = Arrangement.spacedBy(1.dp)) {
                        for (emoji in quick) EmojiCell(emoji, emoji, selected == emoji, react) {
                            hover = it
                        }
                        Box(
                            Modifier.size(40.dp)
                                .clickable { expanded = true }
                                .semantics { contentDescription = "Choose another emoji" },
                            contentAlignment = Alignment.Center,
                        ) {
                            MoreEmojiIcon()
                        }
                    }
                    if (hasActions) HorizontalDivider(color = menuBorder)
                }
                if (replyMessage != null) MenuAction("Reply", "↩", replyMessage)
                if (copyMessage != null) MenuAction("Copy", "⧉", copyMessage)
                if (copyRequestId != null) MenuAction("Copy request ID", "#", copyRequestId)
                if (deleteMessage != null) {
                    if (replyMessage != null || copyMessage != null || copyRequestId != null)
                        HorizontalDivider(color = menuBorder)
                    MenuAction("Delete…", "⌫", deleteMessage, destructive = true)
                }
                if (hasActions) Spacer(Modifier.height(5.dp))
            } else if (react != null) {
                Row(
                    Modifier.padding(start = 12.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("⌕", color = Stone, fontSize = 22.sp)
                    BasicTextField(
                        query,
                        { query = it.take(80) },
                        Modifier.weight(1f).padding(horizontal = 8.dp, vertical = 12.dp).semantics {
                            contentDescription = "Search emoji"
                        },
                        singleLine = true,
                        textStyle = TextStyle(color = Ivory, fontSize = 14.sp),
                        cursorBrush = SolidColor(Apricot),
                        decorationBox = { field ->
                            Box {
                                if (query.isEmpty())
                                    Text("Search emoji", fontSize = 14.sp, color = Stone)
                                field()
                            }
                        },
                    )
                    Box(
                        Modifier.size(36.dp).clickable(onClick = dismiss).semantics {
                            contentDescription = "Close emoji picker"
                        },
                        contentAlignment = Alignment.Center,
                    ) {
                        Text("×", fontSize = 20.sp, color = Stone)
                    }
                }
                HorizontalDivider(color = menuBorder)
                if (catalog.isEmpty())
                    Text(
                        "Loading emojis…",
                        Modifier.padding(16.dp),
                        color = Stone,
                        fontSize = 13.sp,
                    )
                else if (filtered.isEmpty())
                    Text(
                        "No matching emojis",
                        Modifier.padding(16.dp),
                        color = Stone,
                        fontSize = 13.sp,
                    )
                else
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(7),
                        modifier =
                            Modifier.height(280.dp).fillMaxWidth().padding(horizontal = 8.dp),
                        contentPadding = PaddingValues(bottom = 8.dp),
                    ) {
                        for ((group, entries) in filtered.groupBy { it.group }) {
                            item(key = "group:$group", span = { GridItemSpan(maxLineSpan) }) {
                                Text(
                                    if (query.isBlank()) group else group,
                                    Modifier.padding(start = 4.dp, top = 12.dp, bottom = 6.dp),
                                    fontSize = 12.sp,
                                    color = Stone,
                                )
                            }
                            items(entries, key = { it.emoji }) { e ->
                                EmojiCell(e.emoji, e.name, selected == e.emoji, react) {
                                    hover = it
                                }
                            }
                        }
                    }
                HorizontalDivider(color = menuBorder)
                Text(
                    hover.ifBlank { "Choose a reaction" },
                    Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    fontSize = 12.sp,
                    color = Stone,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun EmojiCell(
    emoji: String,
    name: String,
    selected: Boolean,
    choose: (String) -> Unit,
    hover: (String) -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val over by interaction.collectIsHoveredAsState()
    LaunchedEffect(over) { if (over) hover(name) }
    Box(
        Modifier.size(40.dp)
            .background(
                if (selected || over) Stone.copy(alpha = .14f) else Color.Transparent,
                CircleShape,
            )
            .hoverable(interaction)
            .clickable { choose(emoji) }
            .semantics {
                contentDescription = name
                stateDescription = if (selected) "Selected; choose again to remove" else "React"
            },
        contentAlignment = Alignment.Center,
    ) {
        Text(emoji, fontSize = 23.sp, lineHeight = 28.sp, fontFamily = FontFamily.Default)
    }
}

@Composable
private fun MenuAction(
    label: String,
    glyph: String,
    action: () -> Unit,
    destructive: Boolean = false,
) {
    val labelColor = if (destructive) MaterialTheme.colorScheme.error else Ivory
    val glyphColor = if (destructive) MaterialTheme.colorScheme.error else Stone
    Row(
        Modifier.fillMaxWidth()
            .clickable(onClick = action)
            .heightIn(min = 36.dp)
            .padding(horizontal = 14.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(glyph, fontSize = 16.sp, color = glyphColor)
        Text(label, fontSize = 13.sp, color = labelColor)
    }
}

@Composable
private fun MoreEmojiIcon() {
    val color = Stone
    Canvas(Modifier.size(23.dp)) {
        val u = size.width / 24
        val stroke = 1.5f * u
        drawCircle(color, 8 * u, Offset(10 * u, 11 * u), style = Stroke(stroke))
        drawCircle(color, 1 * u, Offset(7 * u, 9 * u))
        drawCircle(color, 1 * u, Offset(13 * u, 9 * u))
        drawArc(
            color,
            10f,
            160f,
            false,
            Offset(6 * u, 9 * u),
            androidx.compose.ui.geometry.Size(8 * u, 7 * u),
            style = Stroke(stroke),
        )
        drawLine(color, Offset(18 * u, 15 * u), Offset(18 * u, 23 * u), stroke)
        drawLine(color, Offset(14 * u, 19 * u), Offset(22 * u, 19 * u), stroke)
    }
}
