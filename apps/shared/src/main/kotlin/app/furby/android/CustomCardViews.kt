@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package app.furby.android

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

internal sealed class CustomCardBlock {
    data class Markdown(val text: String, val tone: String = "default") : CustomCardBlock()
    data class Metrics(val items: List<MetricItem>) : CustomCardBlock() {
        data class MetricItem(val label: String, val value: String, val detail: String?)
    }
    data class Media(val artifact: ArtifactRecord?, val artifactVersionId: String, val caption: String?) :
        CustomCardBlock()
    data class InputField(
        val id: String,
        val label: String,
        val placeholder: String,
        val defaultValue: String,
        val multiline: Boolean,
        val required: Boolean,
    ) : CustomCardBlock()
    data class ToggleField(
        val id: String,
        val label: String,
        val description: String?,
        val defaultValue: Boolean,
    ) : CustomCardBlock()
    data class SelectField(
        val id: String,
        val label: String,
        val multiple: Boolean,
        val options: List<Pair<String, String>>,
        val defaultValues: List<String>,
    ) : CustomCardBlock()
}

internal data class CustomCardAction(
    val id: String,
    val label: String,
    val style: String,
)

internal data class CustomCardResponse(
    val actionId: String,
    val actionLabel: String,
    val summary: String,
    val values: JSONObject,
    val admissionText: String?,
)

internal data class CustomCard(
    val id: String,
    val threadId: String,
    val agentId: String,
    val runId: String,
    val title: String,
    val subtitle: String?,
    val badge: String,
    val blocks: List<CustomCardBlock>,
    val actions: List<CustomCardAction>,
    val status: String,
    val response: CustomCardResponse?,
    val canCancelTask: Boolean,
    val createdAt: String,
) {
    val interactive: Boolean
        get() =
            actions.isNotEmpty() ||
                blocks.any {
                    it is CustomCardBlock.InputField ||
                        it is CustomCardBlock.ToggleField ||
                        it is CustomCardBlock.SelectField
                }

    companion object {
        fun from(j: JSONObject): CustomCard {
            val rawBlocks = j.getJSONArray("blocks")
            val blocks = mutableListOf<CustomCardBlock>()
            for (i in 0 until rawBlocks.length()) {
                val b = rawBlocks.getJSONObject(i)
                when (b.optString("type").ifBlank { b.optString("kind") }) {
                    "markdown" ->
                        blocks.add(
                            CustomCardBlock.Markdown(
                                b.getString("text"),
                                b.optString("tone", "default"),
                            )
                        )
                    "metrics" -> {
                        val arr = b.getJSONArray("items")
                        val items =
                            (0 until arr.length()).map { idx ->
                                val m = arr.getJSONObject(idx)
                                CustomCardBlock.Metrics.MetricItem(
                                    m.getString("label"),
                                    m.getString("value"),
                                    (m.optionalText("detail") ?: m.optionalText("hint"))?.takeIf { it.isNotBlank() },
                                )
                            }
                        blocks.add(CustomCardBlock.Metrics(items))
                    }
                    "media" -> {
                        val artObj = b.optJSONObject("artifact")
                        blocks.add(
                            CustomCardBlock.Media(
                                artObj?.let(ArtifactRecord::from),
                                b.getString("artifactVersionId"),
                                b.optionalText("caption")?.takeIf { it.isNotBlank() },
                            )
                        )
                    }
                    "input" ->
                        blocks.add(
                            CustomCardBlock.InputField(
                                b.getString("id"),
                                b.getString("label"),
                                b.optString("placeholder", ""),
                                b.optString("defaultValue", ""),
                                b.optBoolean("multiline", false),
                                b.optBoolean("required", false),
                            )
                        )
                    "toggle" ->
                        blocks.add(
                            CustomCardBlock.ToggleField(
                                b.getString("id"),
                                b.getString("label"),
                                b.optionalText("description")?.takeIf { it.isNotBlank() },
                                b.optBoolean("defaultValue", false),
                            )
                        )
                    "select" -> {
                        val optsArr = b.getJSONArray("options")
                        val opts =
                            (0 until optsArr.length()).map { idx ->
                                val o = optsArr.getJSONObject(idx)
                                o.getString("id") to o.getString("label")
                            }
                        val multiple = b.optBoolean("multiple", false)
                        val defaults = mutableListOf<String>()
                        val rawDef = b.opt("defaultValue")
                        if (rawDef is JSONArray) {
                            for (k in 0 until rawDef.length()) defaults.add(rawDef.getString(k))
                        } else if (rawDef is String && rawDef.isNotBlank()) {
                            defaults.add(rawDef)
                        }
                        blocks.add(
                            CustomCardBlock.SelectField(
                                b.getString("id"),
                                b.getString("label"),
                                multiple,
                                opts,
                                defaults,
                            )
                        )
                    }
                }
            }
            val actionsArr = j.optJSONArray("actions") ?: JSONArray()
            val actions =
                (0 until actionsArr.length()).map { idx ->
                    val a = actionsArr.getJSONObject(idx)
                    CustomCardAction(
                        a.getString("id"),
                        a.getString("label"),
                        a.optString("style", "primary"),
                    )
                }
            val respObj = j.optJSONObject("response")
            val response =
                respObj?.let { r ->
                    CustomCardResponse(
                        r.optString("actionId"),
                        r.optString("actionLabel"),
                        r.optString("summary", r.optString("actionLabel", "Submitted")),
                        r.optJSONObject("values") ?: JSONObject(),
                        r.optionalText("admissionText"),
                    )
                }
            return CustomCard(
                id = j.getString("id"),
                threadId = j.getString("threadId"),
                agentId = j.getString("agentId"),
                runId = j.getString("runId"),
                title = j.getString("title"),
                subtitle = j.optionalText("subtitle")?.takeIf { it.isNotBlank() },
                badge = j.optString("badge", "Card").ifBlank { "Card" },
                blocks = blocks,
                actions = actions,
                status = j.optString("status", "pending"),
                response = response,
                canCancelTask = j.optBoolean("canCancelTask", false),
                createdAt = j.optString("createdAt", ""),
            )
        }
    }
}

@Composable
internal fun CustomCardContent(
    card: CustomCard,
    authorName: String?,
    enabled: Boolean,
    artifacts: ArtifactController? = null,
    openArtifact: (String) -> Unit = {},
    submit: (actionId: String, values: JSONObject) -> Unit,
    cancelTask: () -> Unit = {},
) {
    val awaiting = card.status == "pending" && card.interactive
    val textValues =
        remember(card.id, card.status) {
            mutableStateMapOf<String, String>().apply {
                for (b in card.blocks) {
                    if (b is CustomCardBlock.InputField) {
                        val saved = card.response?.values?.optString(b.id)
                        put(b.id, saved ?: b.defaultValue)
                    }
                }
            }
        }
    val toggleValues =
        remember(card.id, card.status) {
            mutableStateMapOf<String, Boolean>().apply {
                for (b in card.blocks) {
                    if (b is CustomCardBlock.ToggleField) {
                        val saved =
                            if (card.response?.values?.has(b.id) == true)
                                card.response.values.optBoolean(b.id, b.defaultValue)
                            else b.defaultValue
                        put(b.id, saved)
                    }
                }
            }
        }
    val selectValues =
        remember(card.id, card.status) {
            mutableStateMapOf<String, List<String>>().apply {
                for (b in card.blocks) {
                    if (b is CustomCardBlock.SelectField) {
                        val savedRaw = card.response?.values?.opt(b.id)
                        val initial =
                            when (savedRaw) {
                                is JSONArray ->
                                    (0 until savedRaw.length()).map { savedRaw.getString(it) }
                                is String -> listOf(savedRaw)
                                else -> b.defaultValues
                            }
                        put(b.id, initial)
                    }
                }
            }
        }
    var validationError by remember(card.id) { mutableStateOf<String?>(null) }

    val receipt =
        when (card.status) {
            "submitted" -> card.response?.summary ?: "Submitted"
            "cancelled" -> "Card cancelled"
            else -> null
        }

    FurbyCardShell(
        badge = card.badge,
        title = card.title,
        subtitle = card.subtitle,
        author = authorName?.let { "Prepared by $it" },
        statusPill = if (awaiting) "Interactive" else null,
        awaitingInput = awaiting,
        compactReceipt = receipt,
        receiptPositive = card.status == "submitted",
        cardKey = "custom:" + card.id,
    ) {
        val editable = enabled && card.status == "pending"
        for (block in card.blocks) {
            when (block) {
                is CustomCardBlock.Markdown -> {
                    if (block.tone == "default") {
                        MessageBody(block.text)
                    } else {
                        val tint =
                            when (block.tone) {
                                "success" -> Sage
                                "warning" -> Apricot
                                else -> Ivory
                            }
                        Box(
                            Modifier.fillMaxWidth()
                                .background(tint.copy(alpha = 0.1f), RoundedCornerShape(12.dp))
                                .border(1.dp, tint.copy(alpha = 0.25f), RoundedCornerShape(12.dp))
                                .padding(10.dp)
                        ) {
                            MessageBody(block.text)
                        }
                    }
                }
                is CustomCardBlock.Metrics -> {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (row in block.items.chunked(2)) {
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                for (item in row) {
                                    Column(
                                        Modifier.weight(1f)
                                            .background(Charcoal, RoundedCornerShape(14.dp))
                                            .padding(horizontal = 12.dp, vertical = 10.dp),
                                        verticalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        Text(
                                            item.label,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = Stone,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            item.value,
                                            style = MaterialTheme.typography.titleMedium,
                                            fontWeight = FontWeight.Bold,
                                            color = Ivory,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        item.detail?.let {
                                            Text(
                                                it,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = Sage,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                }
                                if (row.size == 1 && block.items.size > 1) {
                                    Spacer(Modifier.weight(1f))
                                }
                            }
                        }
                    }
                }
                is CustomCardBlock.Media -> {
                    if (block.artifact != null) {
                        InlineMediaCard(
                            block.artifact,
                            authorName ?: "Companion",
                            artifacts,
                            openArtifact,
                            caption = block.caption,
                        )
                    } else {
                        TextButton(onClick = { openArtifact(block.artifactVersionId) }) {
                            Text(block.caption ?: "Open media attachment →", color = Apricot)
                        }
                    }
                }
                is CustomCardBlock.InputField -> {
                    val value = textValues[block.id].orEmpty()
                    OutlinedTextField(
                        value = value,
                        onValueChange = {
                            textValues[block.id] = it
                            validationError = null
                        },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = editable,
                        label = {
                            Text(if (block.required) "${block.label} *" else block.label)
                        },
                        placeholder =
                            if (block.placeholder.isNotBlank()) {
                                { Text(block.placeholder) }
                            } else null,
                        singleLine = !block.multiline,
                        minLines = if (block.multiline) 3 else 1,
                        maxLines = if (block.multiline) 8 else 1,
                        shape = RoundedCornerShape(14.dp),
                    )
                }
                is CustomCardBlock.ToggleField -> {
                    val checked = toggleValues[block.id] ?: block.defaultValue
                    Row(
                        Modifier.fillMaxWidth()
                            .background(Charcoal, RoundedCornerShape(14.dp))
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(block.label, style = MaterialTheme.typography.bodyMedium)
                            block.description?.let {
                                Text(it, style = MaterialTheme.typography.bodySmall, color = Stone)
                            }
                        }
                        Switch(
                            checked = checked,
                            onCheckedChange = {
                                toggleValues[block.id] = it
                                validationError = null
                            },
                            enabled = editable,
                        )
                    }
                }
                is CustomCardBlock.SelectField -> {
                    val chosen = selectValues[block.id].orEmpty()
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            block.label,
                            style = MaterialTheme.typography.labelMedium,
                            color = Stone,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            for ((optId, optLabel) in block.options) {
                                val isSelected = optId in chosen
                                FilterChip(
                                    selected = isSelected,
                                    onClick = {
                                        if (!editable) return@FilterChip
                                        validationError = null
                                        selectValues[block.id] =
                                            if (block.multiple) {
                                                if (isSelected) chosen - optId else chosen + optId
                                            } else {
                                                listOf(optId)
                                            }
                                    },
                                    enabled = editable || isSelected,
                                    label = { Text(optLabel) },
                                )
                            }
                        }
                    }
                }
            }
        }

        validationError?.let {
            Text(it, color = WarmError, style = MaterialTheme.typography.bodySmall)
        }

        val effectiveActions =
            if (card.actions.isNotEmpty()) card.actions
            else if (card.interactive) listOf(CustomCardAction("submit", "Submit", "primary"))
            else emptyList()

        if (card.status == "pending" && effectiveActions.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (action in effectiveActions) {
                    val runAction = {
                        var missing: String? = null
                        if (action.style == "primary") {
                            for (b in card.blocks) {
                                if (
                                    b is CustomCardBlock.InputField &&
                                        b.required &&
                                        textValues[b.id].orEmpty().trim().isEmpty()
                                ) {
                                    missing = "${b.label} is required."
                                    break
                                }
                            }
                        }
                        if (missing != null) {
                            validationError = missing
                        } else {
                            validationError = null
                            val payload = JSONObject()
                            for ((k, v) in textValues) payload.put(k, v)
                            for ((k, v) in toggleValues) payload.put(k, v)
                            for ((k, v) in selectValues) {
                                val block =
                                    card.blocks.filterIsInstance<CustomCardBlock.SelectField>()
                                        .firstOrNull { it.id == k }
                                if (block?.multiple == true) {
                                    payload.put(k, JSONArray().apply { v.forEach { put(it) } })
                                } else {
                                    payload.put(k, v.firstOrNull() ?: "")
                                }
                            }
                            submit(action.id, payload)
                        }
                    }
                    when (action.style) {
                        "primary" ->
                            Button(
                                onClick = runAction,
                                enabled = editable,
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text(action.label)
                            }
                        "danger" ->
                            OutlinedButton(
                                onClick = runAction,
                                enabled = editable,
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text(action.label, color = if (editable) WarmError else Stone)
                            }
                        else ->
                            OutlinedButton(
                                onClick = runAction,
                                enabled = editable,
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text(action.label)
                            }
                    }
                }
                if (card.canCancelTask) {
                    TextButton(onClick = cancelTask, enabled = editable) {
                        Text("Cancel task")
                    }
                }
            }
        }
    }
}
