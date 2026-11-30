package app.dudu.android.data

import org.json.JSONObject

fun JSONObject.subagentRunning(): Boolean =
    nullableString("activity")?.let { it == "running" }
        ?: (optString("state") == "working" && optJSONObject("session")?.optBoolean("backgroundOnly") != true)

fun JSONObject.subagentCompleted(): Boolean =
    nullableString("activity")?.let { it == "completed" } ?: (optString("state") == "completed")

fun JSONObject.subagentElapsed(now: Long): Long? {
    val timing = optJSONObject("timing") ?: return null
    val settled = timing.optDouble("settledMs", Double.NaN)
    if (!settled.isFinite() || settled < 0) return null
    val active = timing.optJSONObject("active") ?: return settled.toLong()
    val since = active.optDouble("since", Double.NaN)
    val through = active.optDouble("through", Double.NaN)
    if (!since.isFinite() || !through.isFinite()) return settled.toLong()
    val end = if (subagentRunning()) now.toDouble() else through
    return (settled + (end - since).coerceAtLeast(0.0)).toLong()
}

fun JSONObject.sharedTaskBlocked(): Boolean = optString("status") == "pending" && !optBoolean("ready", true)
