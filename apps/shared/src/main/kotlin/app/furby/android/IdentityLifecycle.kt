package app.furby.android

import org.json.JSONObject

data class AgentLifecycle(val agent: Agent, val queued: Int, val running: Int, val stopping: Int) {
    companion object {
        fun from(value: JSONObject): AgentLifecycle {
            val counts = value.getJSONObject("counts")
            return AgentLifecycle(
                Agent.from(value.getJSONObject("agent")),
                counts.getInt("queued"),
                counts.getInt("running"),
                counts.getInt("stopping"),
            )
        }
    }
}
