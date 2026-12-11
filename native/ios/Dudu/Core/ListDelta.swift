import Foundation

/// What changed in a list since the version this phone holds (`board.delta`, `sessions.delta`; host/native-list-delta.mjs): the rows that are new or different, each with the row it comes after in the
/// new list (nil for the first), the ids that are gone, and how many rows the list has now. A computer that has the version the phone says answers this instead of the whole list; one that has not
/// (too old, or from before the plugin started) answers the whole list, as it always did (2026-12-10).
struct ListDelta<Row: Decodable & Identifiable & Sendable>: Decodable, Sendable where Row.ID: Decodable & Sendable {
    struct Upsert: Decodable, Sendable {
        var after: Row.ID?
        var row: Row
    }

    /// The version the delta is relative to: the one the phone sent.
    var base: String?
    var upserts: [Upsert]
    var removed: [Row.ID]
    var count: Int
}

extension ListDelta {
    /// The rows with this delta applied, in the order of the new list; nil when the result is not a list of `count` rows, which means that what the phone holds is not what the delta is relative to,
    /// and is the cue to read the whole list.
    func applied(to rows: [Row], replacing: ((Row, Row) -> Row)? = nil) -> [Row]? {
        let gone = Set(removed)
        let replaced = Set(upserts.map(\.row.id))
        let held = Set(rows.map(\.id))
        guard gone.count == removed.count, replaced.count == upserts.count,
              held.count == rows.count, gone.isSubset(of: held), gone.isDisjoint(with: replaced) else { return nil }
        let previous = replacing == nil ? [:] : Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        var result = rows.filter { !gone.contains($0.id) && !replaced.contains($0.id) }
        for upsert in upserts {
            var index = 0
            if let after = upsert.after {
                guard let position = result.firstIndex(where: { $0.id == after }) else { return nil }
                index = position + 1
            }
            let row = previous[upsert.row.id].flatMap { replacing?($0, upsert.row) } ?? upsert.row
            result.insert(row, at: index)
        }
        return result.count == count ? result : nil
    }
}
