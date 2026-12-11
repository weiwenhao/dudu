import XCTest
@testable import Dudu

final class ListDeltaTests: XCTestCase {
    private struct Row: Decodable, Identifiable, Sendable, Equatable {
        var id: String
        var n: Int
    }

    private func delta(_ json: String) throws -> ListDelta<Row> {
        try JSONDecoder().decode(ListDelta<Row>.self, from: Data(json.utf8))
    }

    /// What the computer sends instead of a list that changed (2026-12-10): the rows that are new or different with the row each comes after, and the ids that are gone.
    func testADeltaMakesTheNewListOfTheRowsThePhoneHoldsAndIsRefusedWhenItDoesNotFit() throws {
        let held = [Row(id: "a", n: 1), Row(id: "b", n: 1), Row(id: "c", n: 1)]

        // b changed and goes first, c is gone, d is new and comes after a.
        let fits = try delta(#"{"base":"v1","upserts":[{"after":null,"row":{"id":"b","n":2}},{"after":"a","row":{"id":"d","n":1}}],"removed":["c"],"count":3}"#)
        XCTAssertEqual(fits.base, "v1")
        XCTAssertEqual(fits.applied(to: held), [Row(id: "b", n: 2), Row(id: "a", n: 1), Row(id: "d", n: 1)])

        // Nothing changed.
        XCTAssertEqual(try delta(#"{"base":"v1","upserts":[],"removed":[],"count":3}"#).applied(to: held), held)

        // The rows the phone holds are not the ones the delta is made of: the count is not what the computer says, or a row comes after one that is not there. Both are the cue to read the whole list.
        XCTAssertNil(try delta(#"{"base":"v1","upserts":[],"removed":["c"],"count":3}"#).applied(to: held))
        XCTAssertNil(try delta(#"{"base":"v1","upserts":[{"after":"zzz","row":{"id":"d","n":1}}],"removed":[],"count":4}"#).applied(to: held))
    }
}
