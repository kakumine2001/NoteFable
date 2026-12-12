import XCTest
@testable import NoteFableCore

/// 对应 Android 的 `ChatFollowTest`（附件来源的两条属于附件模块，不在这里）。
final class ChatFollowTests: XCTestCase {
    private func action(
        following: Bool,
        distance: Double,
        scrolling: Bool = false,
        programmatic: Bool = false,
        hasItems: Bool = true,
        revealPending: Bool = false,
        holdFollow: Bool = false
    ) -> FollowAction {
        followAction(
            following: following, distanceToBottom: distance, threshold: 5, scrolling: scrolling,
            programmaticScroll: programmatic, hasItems: hasItems, revealPending: revealPending, holdFollow: holdFollow
        )
    }

    func testFindHoldNeverResumesFollowingSoTheRevealIsNotPinnedBack() {
        // 聊天内查找：定位停止跟随后，滚动生效前列表还在底部（键盘、查找栏同时改安全区会先触发一次检查）。
        // 这时不能恢复跟随，否则滚到命中处后下一次检查就会贴底拉回去。
        XCTAssertEqual(action(following: false, distance: 0, holdFollow: true), .none)
        XCTAssertEqual(action(following: false, distance: 1200, holdFollow: true), .none)
        // 用户自己滚回底部、停下：查找开着时也不恢复（生成中的回答不抢位置）。
        XCTAssertEqual(action(following: false, distance: 2, holdFollow: true), .none)
        // 查找时点"滚动到底部"会明确地重新跟随：照常贴底。
        XCTAssertEqual(action(following: true, distance: 40, holdFollow: true), .pin)
        // 关掉查找：停在底部的又恢复跟随。
        XCTAssertEqual(action(following: false, distance: 2), .follow)
    }

    func testRevealedFindMatchIsNotPinnedBackWithoutHold() {
        // 没有 hold 时的旧问题：在底部被恢复跟随，滚到命中处（离底部很远）后贴底。
        XCTAssertEqual(action(following: false, distance: 0), .follow)
        XCTAssertEqual(action(following: true, distance: 1200), .pin)
        // 有 hold：两步都不动。
        XCTAssertEqual(action(following: false, distance: 0, holdFollow: true), .none)
        XCTAssertEqual(action(following: false, distance: 1200, holdFollow: true), .none)
    }

    func testPendingRevealNeitherPinsNorChangesFollowing() {
        // 定位到检索结果时：跟随中、离开底部也不贴底；定位自己的滚动不算用户滚动。
        XCTAssertEqual(action(following: true, distance: 500, revealPending: true), .none)
        XCTAssertEqual(action(following: true, distance: 500, scrolling: true, revealPending: true), .none)
        XCTAssertEqual(action(following: false, distance: 0, revealPending: true), .none)
        XCTAssertEqual(action(following: true, distance: 500), .pin)
    }

    func testDragStartedAtBottomDoesNotResumeFollowingWhileScrolling() {
        // 拖动开始时已经关掉跟随；拖动还在进行、离底部仍在阈值内，不能马上又跟随。
        XCTAssertEqual(action(following: false, distance: 3, scrolling: true), .none)
    }

    func testUserScrollAwayFromBottomStopsFollowing() {
        XCTAssertEqual(action(following: true, distance: 200, scrolling: true), .unfollow)
    }

    func testProgrammaticScrollKeepsFollowing() {
        XCTAssertEqual(action(following: true, distance: 200, scrolling: true, programmatic: true), .none)
    }

    func testScrollSettlingAtBottomResumesFollowing() {
        XCTAssertEqual(action(following: false, distance: 2), .follow)
    }

    func testScrollSettlingAwayFromBottomStaysUnfollowed() {
        XCTAssertEqual(action(following: false, distance: 200), .none)
    }

    func testFollowingAndGrownPastBottomPins() {
        XCTAssertEqual(action(following: true, distance: 40), .pin)
        XCTAssertEqual(action(following: true, distance: 40, hasItems: false), .none)
        XCTAssertEqual(action(following: true, distance: 0), .none)
    }
}
