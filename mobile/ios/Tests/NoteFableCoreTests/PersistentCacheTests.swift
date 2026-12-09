import Foundation
import XCTest
@testable import NoteFableCore

/// 测试里可以改的身份（身份闸门的 snapshot）和时钟。
final class CacheTestIdentity: @unchecked Sendable {
    private let lock = NSLock()
    private var current: IdentitySnapshot
    private var clock: Date

    init(_ fingerprint: String? = "fp-a", epoch: Int = 0, now: Date = Date(timeIntervalSince1970: 1_800_000_000)) {
        current = IdentitySnapshot(epoch: epoch, fingerprint: fingerprint)
        clock = now
    }

    var snapshot: IdentitySnapshot {
        get { lock.withLock { current } }
        set { lock.withLock { current = newValue } }
    }

    var now: Date {
        get { lock.withLock { clock } }
        set { lock.withLock { clock = newValue } }
    }

    /// 闸门 reset 后确定了另一个身份（代数加一）。
    func switchTo(_ fingerprint: String?) {
        let epoch = snapshot.epoch
        snapshot = IdentitySnapshot(epoch: epoch + 1, fingerprint: fingerprint)
    }
}

/// 测试用的磁盘缓存（同一个 [root] 上新建一个就是冷启动）。
func makeTestDataCache(
    _ root: URL, _ identity: CacheTestIdentity, limits: [PersistentCache.Kind: PersistentCache.Limit] = PersistentCache.defaultLimits
) -> PersistentCache {
    PersistentCache(root: root, identity: { identity.snapshot }, limits: limits, now: { identity.now })
}

/// 等主线程以外的磁盘读写、跟着它的主线程任务做完（最多 [timeout] 秒）。
@MainActor
func waitForCache(_ timeout: TimeInterval = 5, file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
        if Date() > deadline {
            XCTFail("condition never became true", file: file, line: line)
            return
        }
        try? await Task.sleep(nanoseconds: 2_000_000)
    }
}

/// Android `PersistentCacheTest` 的移植：按身份分区、原子写入、淘汰、坏条目、换身份 / 账号不同时清掉、旧凭证的写入不算。
final class PersistentCacheTests: XCTestCase {
    private var root: URL!

    override func setUp() {
        super.setUp()
        root = FileManager.default.temporaryDirectory.appendingPathComponent("persistent-cache-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        super.tearDown()
    }

    private let sessions = [SessionSummary(id: "s1", title: "First"), SessionSummary(id: "s2", title: "Second")]

    private func namespaces() -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []).filter { $0.hasPrefix("v1-") }
    }

    private func entryFile(_ kind: PersistentCache.Kind, _ key: String) throws -> URL {
        let namespace = try XCTUnwrap(namespaces().first)
        return root.appendingPathComponent(namespace).appendingPathComponent(kind.rawValue).appendingPathComponent(PersistentCache.fileName(key))
    }

    func testStoresAndReadsBackAcrossColdLaunchesForTheSameIdentity() {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), sessions)

        // 冷启动：存盘的 Cookie 还是同一组（指纹一样）就接着用。
        let reopened = makeTestDataCache(root, CacheTestIdentity())
        XCTAssertEqual(reopened.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), sessions)
        // 别的键、别的类不会拿到它。
        XCTAssertNil(reopened.read(.lists, PersistentCache.projectsKey, as: [SessionSummary].self))
        XCTAssertNil(reopened.read(.messages, PersistentCache.sessionsKey, as: [SessionSummary].self))
    }

    func testLaterWritesReplaceEarlierOnesInCallOrder() {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        for index in 0..<20 {
            cache.store(.lists, PersistentCache.sessionsKey, [SessionSummary(id: "s\(index)", title: "v\(index)")], token: cache.token())
        }
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self)?.map(\.title), ["v19"])
    }

    func testColdLaunchWithAnotherIdentityWipesWithoutReading() {
        let cache = makeTestDataCache(root, CacheTestIdentity("fp-a"))
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()

        // 存盘的 Cookie 换了（指纹不同）：不读，整个移走。
        let other = CacheTestIdentity("fp-b")
        let reopened = makeTestDataCache(root, other)
        XCTAssertNil(reopened.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        reopened.waitForWrites()
        // 之后哪怕又变回原来的身份，旧的也已经没了。
        other.snapshot = IdentitySnapshot(epoch: 0, fingerprint: "fp-a")
        XCTAssertNil(reopened.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        XCTAssertNil(makeTestDataCache(root, CacheTestIdentity("fp-a")).read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
    }

    func testColdLaunchBeforeTheIdentitySettlesWipesWithoutReading() {
        let cache = makeTestDataCache(root, CacheTestIdentity("fp-a"))
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()

        let unsettled = CacheTestIdentity(nil)
        let reopened = makeTestDataCache(root, unsettled)
        XCTAssertNil(reopened.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        // 没确定身份时也不写。
        reopened.store(.lists, PersistentCache.sessionsKey, sessions, token: reopened.token())
        reopened.waitForWrites()
        unsettled.snapshot = IdentitySnapshot(epoch: 0, fingerprint: "fp-a")
        XCTAssertNil(reopened.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
    }

    func testRemoveAllOnSignOutOrSwitchDropsEverythingAndRejectsEarlierTokens() {
        let identity = CacheTestIdentity("fp-a")
        let cache = makeTestDataCache(root, identity)
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.store(.messages, "s1", [chatDto("u1", "USER", "hi")], token: cache.token())
        cache.waitForWrites()
        let stale = cache.token()

        // 登录 / 退出 / 删号：先 removeAll，闸门换了身份。
        cache.removeAll()
        identity.switchTo("fp-b")
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        XCTAssertNil(cache.read(.messages, "s1", as: [MessageDto].self))

        // 换身份前发出的请求回来了：不写。
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: stale)
        cache.waitForWrites()
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        // 旧目录在后台删掉，只剩新身份的命名空间。
        XCTAssertLessThanOrEqual(namespaces().count, 1)
        XCTAssertFalse(((try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []).contains { $0.hasPrefix("trash-") })

        // 新身份照常存取。
        cache.store(.lists, PersistentCache.sessionsKey, [sessions[1]], token: cache.token())
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), [sessions[1]])
    }

    func testInFlightWritesAreRejectedWhenTheGateResetsOrSettlesOnAnotherIdentity() {
        let identity = CacheTestIdentity("fp-a")
        let cache = makeTestDataCache(root, identity)

        // 闸门 reset（代数变了），哪怕最后确定的还是同一个指纹。
        let beforeReset = cache.token()
        identity.snapshot = IdentitySnapshot(epoch: 1, fingerprint: "fp-a")
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: beforeReset)
        cache.waitForWrites()
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))

        // 拿凭证时确定的是别的指纹。
        let other = cache.token()
        identity.snapshot = IdentitySnapshot(epoch: 1, fingerprint: "fp-b")
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: other)
        cache.waitForWrites()
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
    }

    func testATokenTakenBeforeTheIdentitySettledWritesForTheIdentityThatSettles() {
        let identity = CacheTestIdentity(nil)
        let cache = makeTestDataCache(root, identity)
        let token = cache.token()
        identity.snapshot = IdentitySnapshot(epoch: 0, fingerprint: "fp-a")
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: token)
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), sessions)
    }

    func testCorruptedOrMismatchedEntriesAreDeletedAndReadAsMissing() throws {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        cache.store(.messages, "s1", [chatDto("u1", "USER", "hi")], token: cache.token())
        cache.waitForWrites()
        let file = try entryFile(.messages, "s1")

        try Data("{not json".utf8).write(to: file)
        XCTAssertNil(cache.read(.messages, "s1", as: [MessageDto].self))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))

        // 文件对、内容是别的键的（不该出现）：也不给。
        cache.store(.messages, "s2", [chatDto("u2", "USER", "other")], token: cache.token())
        cache.waitForWrites()
        try FileManager.default.copyItem(at: try entryFile(.messages, "s2"), to: file)
        XCTAssertNil(cache.read(.messages, "s1", as: [MessageDto].self))
        // 存回去以后照常。
        cache.store(.messages, "s1", [chatDto("u1", "USER", "hi")], token: cache.token())
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.messages, "s1", as: [MessageDto].self)?.map(\.content), ["hi"])
    }

    func testLeastRecentlyUsedEntriesAreEvictedByCountAndBytes() {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity, limits: [
            .lists: PersistentCache.Limit(maxEntries: 8, maxBytes: 4_000_000),
            .messages: PersistentCache.Limit(maxEntries: 2, maxBytes: 4_000),
        ])
        func put(_ id: String, _ text: String = "x") {
            identity.now = identity.now.addingTimeInterval(10)
            cache.store(.messages, id, [chatDto("m-\(id)", "USER", text)], token: cache.token())
            cache.waitForWrites()
        }
        put("a")
        put("b")
        // 读一次 a：a 变成最近用过的，再存 c 时淘汰 b。
        identity.now = identity.now.addingTimeInterval(10)
        XCTAssertNotNil(cache.read(.messages, "a", as: [MessageDto].self))
        put("c")
        XCTAssertNotNil(cache.read(.messages, "a", as: [MessageDto].self))
        XCTAssertNil(cache.read(.messages, "b", as: [MessageDto].self))
        XCTAssertNotNil(cache.read(.messages, "c", as: [MessageDto].self))

        // 总字节超了：最旧的让位给刚存的大条目。
        put("big", String(repeating: "y", count: 3_000))
        XCTAssertNotNil(cache.read(.messages, "big", as: [MessageDto].self))
        let left = ["a", "c"].filter { cache.read(.messages, $0, as: [MessageDto].self) != nil }
        XCTAssertLessThanOrEqual(left.count, 1)

        // 单个条目超过上限：不存。
        put("huge", String(repeating: "z", count: 5_000))
        XCTAssertNil(cache.read(.messages, "huge", as: [MessageDto].self))
        // 别的类不受影响。
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), sessions)
    }

    func testEvictAndRetainDropChatsTheServerNoLongerHas() {
        let cache = makeTestDataCache(root, CacheTestIdentity())
        for id in ["s1", "s2", "s3"] {
            cache.store(.messages, id, [chatDto("u-\(id)", "USER", id)], token: cache.token())
        }
        cache.waitForWrites()

        // 404：删掉这一份。
        cache.evict(.messages, "s1")
        cache.waitForWrites()
        XCTAssertNil(cache.read(.messages, "s1", as: [MessageDto].self))

        // 列表里只剩 s3：别处删掉的 s2 也不留。
        cache.retain(.messages, keep: ["s3"], token: cache.token())
        cache.waitForWrites()
        XCTAssertNil(cache.read(.messages, "s2", as: [MessageDto].self))
        XCTAssertEqual(cache.read(.messages, "s3", as: [MessageDto].self)?.map(\.content), ["s3"])
    }

    @MainActor
    func testAnAccountMismatchFromApiAccountWipesAndNotifies() async {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        var wipes = 0
        let remove = cache.addWipeListener { wipes += 1 }
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()

        // 第一次确认：记下账号，不清。
        let signedIn = PersistentCache.accountTag("user:me@example.com")
        let first = await cache.verifyAccount(signedIn, token: cache.token())
        XCTAssertFalse(first)
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), sessions)
        let again = await cache.verifyAccount(signedIn, token: cache.token())
        XCTAssertFalse(again)

        // 冷启动后还是那个账号，存的照常用。
        XCTAssertEqual(makeTestDataCache(root, CacheTestIdentity()).read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), sessions)

        // 登录过期 / 账号在别处删了：/api/account 返回 user: null。
        let wiped = await cache.verifyAccount(PersistentCache.accountTag(nil), token: cache.token())
        XCTAssertTrue(wiped)
        XCTAssertEqual(wipes, 1)
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        XCTAssertNil(makeTestDataCache(root, CacheTestIdentity()).read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))

        remove()
        let token = cache.token()
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: token)
        cache.waitForWrites()
        _ = await cache.verifyAccount(PersistentCache.accountTag(nil), token: token)
        _ = await cache.verifyAccount(signedIn, token: cache.token())
        XCTAssertEqual(wipes, 1)
    }

    @MainActor
    func testAnAccountAnswerFromBeforeAnIdentityChangeIsIgnored() async {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        _ = await cache.verifyAccount(PersistentCache.accountTag("user:a"), token: cache.token())
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()
        let stale = cache.token()
        identity.snapshot = IdentitySnapshot(epoch: 1, fingerprint: "fp-a")
        let wiped = await cache.verifyAccount(PersistentCache.accountTag("user:b"), token: stale)
        XCTAssertFalse(wiped)
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self), sessions)
    }

    @MainActor
    func testASignedInCacheNotConfirmedForAYearIsNotServed() async {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()
        _ = await cache.verifyAccount(PersistentCache.accountTag("user:a"), token: cache.token())
        identity.now = identity.now.addingTimeInterval(PersistentCache.signedInMaxAge + 60)
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
        XCTAssertNil(makeTestDataCache(root, identity).read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
    }

    func testTheNoteEditorScopeChangesWheneverTheCacheIsWiped() async {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        let first = cache.webScopeNow()
        XCTAssertTrue(first.hasPrefix("fp-a:"))
        // 冷启动：同一个身份接着用同一个分区（网页存的页面不会被清）。
        XCTAssertEqual(makeTestDataCache(root, CacheTestIdentity()).webScopeNow(), first)
        let fromBackground = await cache.webScope()
        XCTAssertEqual(fromBackground, first)

        cache.removeAll()
        let afterSwitch = cache.webScopeNow()
        XCTAssertNotEqual(afterSwitch, first)

        identity.snapshot = IdentitySnapshot(epoch: 1, fingerprint: nil)
        XCTAssertEqual(cache.webScopeNow(), "")
        identity.snapshot = IdentitySnapshot(epoch: 1, fingerprint: "fp-a")

        _ = await cache.verifyAccount(PersistentCache.accountTag("user:a"), token: cache.token())
        let confirmed = cache.webScopeNow()
        XCTAssertEqual(confirmed, afterSwitch)
        _ = await cache.verifyAccount(PersistentCache.accountTag(nil), token: cache.token())
        XCTAssertNotEqual(cache.webScopeNow(), confirmed)
        XCTAssertEqual(PersistentCache.disabled().webScopeNow(), "")
    }

    func testADisabledCacheNeverStores() {
        let cache = PersistentCache.disabled()
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        cache.waitForWrites()
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
    }

    func testAccountTagsAndFileNamesNeverHoldTheRawIdentity() {
        XCTAssertEqual(PersistentCache.accountTag(nil), "guest")
        let tag = PersistentCache.accountTag("user:me@example.com")
        XCTAssertTrue(tag.hasPrefix("user:"))
        XCTAssertFalse(tag.contains("example"))
        XCTAssertEqual(tag, PersistentCache.accountTag("user:me@example.com"))
        XCTAssertNotEqual(tag, PersistentCache.accountTag("user:you@example.com"))
        XCTAssertEqual(PersistentCache.fileName("cm3abc_DEF-1"), "cm3abc_DEF-1.json")
        let hashed = PersistentCache.fileName("../escape")
        XCTAssertTrue(hashed.hasPrefix("h-"))
        XCTAssertFalse(hashed.contains("/"))
    }

    func testStoredMessagesRoundTripTheFieldsTheChatShows() {
        let cache = makeTestDataCache(root, CacheTestIdentity())
        let list = [
            chatDto("u1", "USER", "Question", pages: [ChatProjectNote(id: "n1", title: "Plan", icon: "📘")]),
            chatDto(
                "a1", "ASSISTANT", "Answer", thinkingMs: 1200,
                activity: #"[{"type":"thought","text":"Plan"},{"type":"web","action":"search","query":"cats"}]"#,
                versions: MessageVersions(index: 1, total: 2, prevId: "a0", nextId: nil)
            ),
        ]
        cache.store(.messages, "s1", list, token: cache.token())
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.messages, "s1", as: [MessageDto].self), list)
    }
}
