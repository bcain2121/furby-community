package app.furby.android

import org.json.JSONObject

data class TaskModelRoute(val model: String, val thinking: String, val policyRevision: Int) {
    fun json() =
        JSONObject()
            .put("model", model)
            .put("thinking", thinking)
            .put("policyRevision", policyRevision)

    companion object {
        fun from(j: JSONObject) =
            TaskModelRoute(
                j.getString("model"),
                j.getString("thinking"),
                j.getInt("policyRevision"),
            )
    }
}

data class TaskModelSelection(
    val taskId: String,
    val executorId: String,
    val revision: Int,
    val mode: String,
    val modelPin: String?,
    val thinkingPin: String?,
    val route: TaskModelRoute?,
) {
    companion object {
        fun from(j: JSONObject) =
            TaskModelSelection(
                j.getString("taskId"),
                j.getString("executorId"),
                j.getInt("revision"),
                j.getString("mode"),
                j.optionalText("modelPin"),
                j.optionalText("thinkingPin"),
                j.optJSONObject("route")?.let(TaskModelRoute::from),
            )
    }
}

data class TaskModelDraft(
    val taskId: String,
    val executorId: String,
    val revision: Int,
    val mode: String,
    val model: String,
    val thinking: String,
    val policyRevision: Int,
) {
    fun json() =
        JSONObject()
            .put("taskId", taskId)
            .put("executorId", executorId)
            .put("revision", revision)
            .put("mode", mode)
            .put("model", model)
            .put("thinking", thinking)
            .put("policyRevision", policyRevision)

    fun fields() =
        JSONObject().put("mode", mode).put("revision", revision).apply {
            when (mode) {
                "pin" -> {
                    put("model", model)
                    put("thinking", thinking)
                }
                "resume" -> put("policyRevision", policyRevision)
            }
        }

    fun problem(
        models: List<ConfiguredModel>,
        policy: ModelPolicy?,
        selection: TaskModelSelection?,
    ): String? =
        when (mode) {
            "default" -> null
            "pin" ->
                if (models.none { it.id == model && it.taskCompatible && thinking in it.thinking })
                    "Choose a configured task model and a supported thinking level."
                else null
            "resume" -> {
                val route = selection?.route
                when {
                    route == null ->
                        "This thread has no saved automatic choice. Use the executor default instead."
                    policy?.automatic != true ||
                        route.thinking !in policy.allowed[route.model].orEmpty() ->
                        "The saved thread choice is no longer allowed. Pin a model or use the executor default."
                    models.none {
                        it.id == route.model && it.taskCompatible && route.thinking in it.thinking
                    } ->
                        "The saved thread model or thinking level is unavailable. Pin another model or use the executor default."
                    else -> null
                }
            }
            else -> "Choose a task model mode."
        }

    companion object {
        fun initial(s: TaskModelSelection, agent: Agent, policy: ModelPolicy) =
            TaskModelDraft(
                s.taskId,
                s.executorId,
                s.revision,
                if (s.mode == "automatic") "resume" else s.mode,
                s.modelPin ?: s.route?.model ?: agent.model,
                s.thinkingPin ?: s.route?.thinking ?: agent.thinking,
                policy.revision,
            )

        fun from(j: JSONObject) =
            TaskModelDraft(
                j.getString("taskId"),
                j.getString("executorId"),
                j.getInt("revision"),
                j.getString("mode"),
                j.getString("model"),
                j.getString("thinking"),
                j.getInt("policyRevision"),
            )
    }
}

data class TaskModelMutation(val draft: TaskModelDraft, val body: String) {
    fun json() = JSONObject().put("draft", draft.json()).put("body", body).toString()

    companion object {
        fun from(raw: String): TaskModelMutation {
            val j = JSONObject(raw)
            val d = TaskModelDraft.from(j.getJSONObject("draft"))
            java.util.UUID.fromString(d.taskId)
            java.util.UUID.fromString(d.executorId)
            require(
                d.mode in listOf("pin", "resume", "default") &&
                    d.revision >= 0 &&
                    d.policyRevision >= 0
            )
            val body = j.getString("body")
            val fields = JSONObject(body)
            val key = fields.getString("requestKey")
            java.util.UUID.fromString(key)
            val expected = d.fields().put("requestKey", key)
            require(
                expected.length() == fields.length() &&
                    expected.keys().asSequence().all {
                        fields.has(it) && fields.get(it).toString() == expected.get(it).toString()
                    }
            )
            return TaskModelMutation(d, body)
        }
    }
}
