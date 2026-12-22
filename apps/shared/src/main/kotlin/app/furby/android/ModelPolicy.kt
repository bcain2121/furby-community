package app.furby.android

import org.json.JSONArray
import org.json.JSONObject

data class ConfiguredModel(
    val id: String,
    val name: String,
    val provider: String,
    val thinking: List<String>,
    val taskCompatible: Boolean,
) {
    companion object {
        fun from(j: JSONObject) =
            ConfiguredModel(
                j.getString("id"),
                j.getString("name"),
                j.getString("provider"),
                j.optJSONArray("thinkingLevels")
                    ?.let { a -> (0 until a.length()).map { a.getString(it) } }
                    .orEmpty(),
                j.optBoolean("taskCompatible", false),
            )
    }
}

data class ModelPolicy(
    val agentId: String,
    val revision: Int,
    val automatic: Boolean,
    val allowed: Map<String, List<String>>,
    val seconds: Int,
    val tools: Int,
    val outputTokens: Int,
    val providerCalls: Int,
    val contextBytes: Int,
) {
    companion object {
        fun from(j: JSONObject) =
            ModelPolicy(
                j.getString("agentId"),
                j.getInt("revision"),
                j.getBoolean("automatic"),
                j.getJSONArray("allowed")
                    .items {
                        it.getString("model") to
                            it.getJSONArray("thinking").let { a ->
                                (0 until a.length()).map { a.getString(it) }
                            }
                    }
                    .toMap(),
                j.getInt("maxSeconds"),
                j.getInt("maxToolCalls"),
                j.getInt("maxOutputTokens"),
                j.getInt("maxProviderCalls"),
                j.getInt("maxContextBytes"),
            )
    }
}

data class ModelDraft(
    val kind: String,
    val agentId: String,
    val revision: Int,
    val model: String = "",
    val thinking: String = "off",
    val automatic: Boolean = false,
    val allowed: Map<String, List<String>> = emptyMap(),
    val seconds: String = "900",
    val tools: String = "24",
    val outputTokens: String = "8192",
    val providerCalls: String = "25",
    val contextBytes: String = "524288",
) {
    fun fields(): JSONObject =
        if (kind == "default") JSONObject().put("model", model).put("thinking", thinking)
        else
            JSONObject()
                .put("automatic", automatic)
                .put(
                    "allowed",
                    JSONArray().apply {
                        allowed.forEach { (id, levels) ->
                            put(JSONObject().put("model", id).put("thinking", JSONArray(levels)))
                        }
                    },
                )
                .put("maxSeconds", seconds.toInt())
                .put("maxToolCalls", tools.toInt())
                .put("maxOutputTokens", outputTokens.toInt())
                .put("maxProviderCalls", providerCalls.toInt())
                .put("maxContextBytes", contextBytes.toInt())

    fun json(): JSONObject =
        JSONObject()
            .put("kind", kind)
            .put("agentId", agentId)
            .put("revision", revision)
            .put("model", model)
            .put("thinking", thinking)
            .put("automatic", automatic)
            .put("allowed", JSONObject(allowed))
            .put("seconds", seconds)
            .put("tools", tools)
            .put("outputTokens", outputTokens)
            .put("providerCalls", providerCalls)
            .put("contextBytes", contextBytes)

    fun problem(models: List<ConfiguredModel>): String? {
        if (kind == "default")
            return if (models.none { it.id == model && thinking in it.thinking })
                "Choose an available model and supported thinking level."
            else null
        val bounds =
            listOf(
                Triple(seconds, 30..7200, "Seconds"),
                Triple(tools, 1..200, "Tool calls"),
                Triple(providerCalls, 1..200, "Provider calls"),
            )
        bounds.forEach { (text, range, label) ->
            if (text.toIntOrNull() !in range)
                return "$label must be a whole number from ${range.first} to ${range.last}."
        }
        if (allowed.size > 16) return "Choose up to 16 models."
        if (automatic && allowed.isEmpty()) return "Allow at least one model and thinking level."
        if (
            automatic &&
                allowed.any { (id, levels) ->
                    levels.isEmpty() ||
                        models.none {
                            it.id == id &&
                                it.taskCompatible &&
                                levels.all { level -> level in it.thinking }
                        }
                }
        )
            return "An allowed model or thinking level is unavailable. Review your choices."
        return null
    }

    companion object {
        fun default(agent: Agent) =
            ModelDraft("default", agent.id, agent.revision, agent.model, agent.thinking)

        fun policy(p: ModelPolicy) =
            ModelDraft(
                "policy",
                p.agentId,
                p.revision,
                automatic = p.automatic,
                allowed = p.allowed,
                seconds = p.seconds.toString(),
                tools = p.tools.toString(),
                outputTokens = p.outputTokens.toString(),
                providerCalls = p.providerCalls.toString(),
                contextBytes = p.contextBytes.toString(),
            )

        fun from(j: JSONObject): ModelDraft {
            val choices = j.getJSONObject("allowed")
            return ModelDraft(
                j.getString("kind"),
                j.getString("agentId"),
                j.getInt("revision"),
                j.getString("model"),
                j.getString("thinking"),
                j.getBoolean("automatic"),
                choices.keys().asSequence().associateWith { id ->
                    choices.getJSONArray(id).let { a ->
                        (0 until a.length()).map { a.getString(it) }
                    }
                },
                j.getString("seconds"),
                j.getString("tools"),
                j.getString("outputTokens"),
                j.getString("providerCalls"),
                j.getString("contextBytes"),
            )
        }
    }
}

data class ModelMutation(val draft: ModelDraft, val body: String) {
    val path
        get() =
            "/v1/agents/${draft.agentId}/model-" +
                if (draft.kind == "default") "default" else "policy"

    fun json() = JSONObject().put("draft", draft.json()).put("body", body).toString()

    companion object {
        fun from(raw: String): ModelMutation {
            val j = JSONObject(raw)
            val draft = ModelDraft.from(j.getJSONObject("draft"))
            require(draft.kind in listOf("default", "policy"))
            require(draft.agentId.matches(Regex("[a-f0-9-]{36}")))
            val body = j.getString("body")
            val fields = JSONObject(body)
            java.util.UUID.fromString(fields.getString("requestKey"))
            require(fields.getInt("revision") == draft.revision)
            return ModelMutation(draft, body)
        }
    }
}

data class RunModelBudget(
    val mode: String,
    val revision: Int,
    val requestedThinking: String,
    val effectiveThinking: String?,
    val seconds: Int,
    val tools: Int,
    val outputLimit: Int,
    val callsLimit: Int,
    val contextBytes: Int,
    val outputUsed: Int,
    val callsUsed: Int,
    val reserved: Int,
    val uncertain: Int,
) {
    companion object {
        fun from(j: JSONObject) =
            RunModelBudget(
                j.getString("mode"),
                j.getInt("policyRevision"),
                j.getString("requestedThinking"),
                j.optionalText("effectiveThinking"),
                j.getInt("maxSeconds"),
                j.getInt("maxToolCalls"),
                j.getInt("maxOutputTokens"),
                j.getInt("maxProviderCalls"),
                j.getInt("maxContextBytes"),
                j.getInt("outputTokens"),
                j.getInt("providerCalls"),
                j.getInt("reservedTokens"),
                j.getInt("uncertainCalls"),
            )
    }
}
