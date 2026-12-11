package app.dudu.android.data

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

/** Keeps the exact server rows used as the base for version checks and cursor updates. */
internal class CachedNativeList(private val field: String) {
    private val mutex = Mutex()
    @Volatile private var held: JSONObject? = null

    fun restore(value: JSONObject?) {
        held = value?.takeIf { it.optJSONArray(field) != null }
    }

    fun cursor(): String? = held?.nullableString("syncCursor")?.takeIf { it.isNotBlank() && it.length <= 128 }

    suspend fun read(fetch: suspend (String?) -> JSONObject): JSONObject =
        resolve(fetch = fetch) { it }

    suspend fun <T> resolve(
        update: JSONObject? = null,
        key: String = "version",
        fetch: suspend (String?) -> JSONObject,
        prepare: suspend (JSONObject) -> T,
    ): T = mutex.withLock {
        val known = held?.nullableString(key)
        val value = update?.let { materialize(it, key) }
            ?: materialize(fetch(known), key) ?: materialize(fetch(null), key)
            ?: throw ApiFailure("PROTOCOL_ERROR")
        val prepared = prepare(value)
        held = value
        prepared
    }

    suspend fun apply(update: JSONObject): JSONObject? = mutex.withLock {
        materialize(update)?.also { held = it }
    }

    private fun materialize(value: JSONObject, key: String = "version"): JSONObject? {
        val previous = held
        val known = previous?.nullableString(key)
        val version = value.nullableString(key)
        if (known != null && version == known) return previous
        if (value.optBoolean("unchanged") || value.optBoolean("reset")) return null
        if (key == "syncCursor" && value.has("patches")) {
            if (known == null || version == null || value.nullableString("syncBase") != known) return null
            val patches = value.optJSONArray("patches") ?: return null
            if (patches.length() == 0) return null
            var rows = previous.optJSONArray(field) ?: return null
            for (index in 0 until patches.length()) {
                val delta = patches.optJSONObject(index) ?: return null
                rows = applyDelta(rows, delta) ?: return null
            }
            return value.copyJson().apply {
                remove("syncBase")
                remove("patches")
                put(field, rows)
            }
        }
        if (!value.has("delta")) return value.takeIf { it.optJSONArray(field) != null }
        val rows = previous?.optJSONArray(field) ?: return null
        val delta = value.optJSONObject("delta") ?: return null
        if (known == null || version == null || delta.nullableString("base") != known) return null
        val merged = applyDelta(rows, delta) ?: return null
        return value.copyJson().apply {
            remove("delta")
            put(field, merged)
        }
    }

    private fun applyDelta(rows: JSONArray, delta: JSONObject): JSONArray? {
        fun key(id: Any?): String? = when (id) {
            is String -> id.takeIf(String::isNotEmpty)
            is Int, is Long -> id.toString()
            else -> null
        }
        val removed = delta.optJSONArray("removed") ?: return null
        val gone = mutableSetOf<String>()
        for (index in 0 until removed.length()) {
            if (!gone.add(key(removed.opt(index)) ?: return null)) return null
        }
        val upserts = delta.optJSONArray("upserts") ?: return null
        val inserts = mutableListOf<Pair<String?, JSONObject>>()
        val replaced = mutableSetOf<String>()
        for (index in 0 until upserts.length()) {
            val entry = upserts.optJSONObject(index) ?: return null
            val row = entry.optJSONObject("row") ?: return null
            val id = key(row.opt("id")) ?: return null
            val after = if (entry.has("after") && entry.isNull("after")) null else key(entry.opt("after")) ?: return null
            if (!replaced.add(id) || id in gone) return null
            inserts.add(after to row)
        }
        val result = mutableListOf<JSONObject>()
        val ids = mutableSetOf<String>()
        val previous = mutableMapOf<String, JSONObject>()
        for (index in 0 until rows.length()) {
            val row = rows.optJSONObject(index) ?: return null
            val id = key(row.opt("id")) ?: return null
            if (!ids.add(id)) return null
            if (field == "conversations" && id in replaced) previous[id] = row
            if (id !in gone && id !in replaced) result.add(row)
        }
        if (!ids.containsAll(gone)) return null
        for ((after, row) in inserts) {
            val position = if (after == null) 0 else result.indexOfFirst { key(it.opt("id")) == after } + 1
            if (after != null && position == 0) return null
            val held = previous[key(row.opt("id"))]
            val entries = held?.optJSONArray("messageEntries")
            result.add(position, if (entries != null && row.has("messageRead") && !row.has("messageEntries")
                && row.nullableString("sessionId") == held.nullableString("sessionId")) {
                row.copyJson().put("messageEntries", entries)
            } else row)
        }
        return JSONArray(result).takeIf { result.size == delta.optInt("count", -1) }
    }
}
