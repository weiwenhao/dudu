package app.dudu.android.data

import org.json.JSONObject

data class IssueModelSelection(val provider: String, val model: String, val reasoningEffort: String? = null) {
    fun json() = json("provider" to provider, "model" to model).apply {
        reasoningEffort?.let { put("reasoningEffort", it) }
    }

    companion object {
        fun parse(value: JSONObject) = IssueModelSelection(value.getString("provider"), value.getString("model"),
            value.nullableString("reasoningEffort"))
    }
}

data class IssueModelChoice(val id: String, val provider: String, val model: String, val name: String,
    val efforts: List<Pair<String, String>>, val defaultEffort: String?) {
    val selection get() = IssueModelSelection(provider, model, defaultEffort)
    fun matches(selection: IssueModelSelection?) = selection != null && provider == selection.provider && model == selection.model
}

data class IssueModelOptions(val models: List<IssueModelChoice>, val selection: IssueModelSelection?) {
    companion object {
        fun parse(value: JSONObject) = IssueModelOptions(
            value.getJSONArray("models").objects().map { item ->
                IssueModelChoice(item.getString("id"), item.getString("provider"), item.getString("model"), item.getString("name"),
                    item.rows("efforts").map { it.getString("id") to it.getString("name") }, item.nullableString("defaultEffort"))
            },
            value.optJSONObject("selection")?.let(IssueModelSelection::parse),
        )
    }
}
