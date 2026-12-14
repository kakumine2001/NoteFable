#if DEBUG
import XCTest
@testable import NoteFableCore

final class FixtureFindStageTests: XCTestCase {
    @MainActor
    func testOrderedStagesShortCircuitAtFirstFailure() async {
        for failure in [1, 5000, 4999, 0] {
            var visited: [Int] = []
            let result = await FixtureFindStage.run(until: .distantFuture) { target in
                await Task.yield()
                visited.append(target)
                return target != failure
            }
            XCTAssertEqual(result, failure == 0)
            XCTAssertEqual(visited, failure == 1 ? [1] : failure == 5000 ? [1, 5000] : [1, 5000, 4999])
        }
    }

    @MainActor
    func testExpiredSceneAndCancellationDoNotTriggerMoreActions() async {
        let expired = await FixtureFindStage.run(until: .distantPast) { _ in
            XCTFail("Expired scene performed a step")
            return true
        }
        XCTAssertFalse(expired)

        let cancelled = Task { @MainActor in
            await FixtureFindStage.run(until: .distantFuture) { target in
                XCTAssertEqual(target, 1)
                withUnsafeCurrentTask { $0?.cancel() }
                return true
            }
        }
        let result = await cancelled.value
        XCTAssertFalse(result)
    }

    func testAllSixSamplesMustBeVisibleAndStationaryForThisStep() {
        var stage = FixtureFindStage(target: 4999, previousTick: 7)
        XCTAssertEqual(stage.tick, 8)
        XCTAssertEqual(stage.position, "4999/5000")
        let frame = CGRect(x: 72, y: 130, width: 38, height: 18)
        XCTAssertFalse(stage.observe(frame: nil, elapsed: 0))
        XCTAssertNil(stage.firstVisible)
        for _ in 1...5 { XCTAssertFalse(stage.observe(frame: frame, elapsed: 0.1)) }
        XCTAssertFalse(stage.observe(frame: nil, elapsed: 0.4))
        XCTAssertEqual(stage.stable, 0)
        // 相邻两处在同一行，横向位置也必须连续稳定。
        for _ in 1...5 { XCTAssertFalse(stage.observe(frame: frame.offsetBy(dx: 47, dy: 0), elapsed: 0.5)) }
        XCTAssertFalse(stage.observe(frame: frame, elapsed: 0.8))
        XCTAssertEqual(stage.stable, 1)
        // 缓慢滚动的累计位移超过半点，也要从头算。
        XCTAssertFalse(stage.observe(frame: frame.offsetBy(dx: 0, dy: 0.3), elapsed: 0.85))
        XCTAssertFalse(stage.observe(frame: frame.offsetBy(dx: 0, dy: 0.6), elapsed: 0.9))
        XCTAssertEqual(stage.stable, 1)
        for _ in 1...5 { XCTAssertFalse(stage.observe(frame: frame, elapsed: 1)) }
        XCTAssertTrue(stage.observe(frame: frame, elapsed: 1.3))
        XCTAssertEqual(stage.stable, 6)
        XCTAssertEqual(stage.firstVisible, 0.1)
    }
}
#endif
