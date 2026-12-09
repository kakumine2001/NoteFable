import Foundation
import XCTest
@testable import NoteFableCore

final class ImageDiskCacheTests: XCTestCase {
    private var root: URL!
    private var clock = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUp() {
        super.setUp()
        root = FileManager.default.temporaryDirectory.appendingPathComponent("image-disk-cache-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        super.tearDown()
    }

    private func makeCache(maxBytes: Int = 1_000_000, maxEntryBytes: Int = 500_000) -> ImageDiskCache {
        ImageDiskCache(root: root, maxBytes: maxBytes, maxEntryBytes: maxEntryBytes, now: { [unowned self] in self.clock })
    }

    private func bytes(_ count: Int, _ fill: UInt8 = 7) -> Data { Data(repeating: fill, count: count) }

    private let cover = "https://notefable.app/api/pages/covers?key=page-covers%2Fu1%2Fa.png"

    func testStoresAndReadsBackRawBytesAcrossInstances() {
        let cache = makeCache()
        XCTAssertNil(cache.data(for: cover))
        XCTAssertTrue(cache.store(bytes(100), for: cover, maxAge: 60, token: cache.token()))
        XCTAssertEqual(cache.data(for: cover), bytes(100))
        // 冷启动（新的实例）后还在。
        let reopened = makeCache()
        XCTAssertEqual(reopened.data(for: cover), bytes(100))
        XCTAssertGreaterThan(reopened.storedBytes, 100)
        // 别的地址不会拿到它。
        XCTAssertNil(reopened.data(for: cover + "b"))
    }

    func testExpiredEntriesAreNotReturnedAndAreDeleted() {
        let cache = makeCache()
        cache.store(bytes(10), for: cover, maxAge: 60, token: cache.token())
        clock = clock.addingTimeInterval(59)
        XCTAssertNotNil(cache.data(for: cover))
        clock = clock.addingTimeInterval(1)
        XCTAssertNil(cache.data(for: cover))
        XCTAssertEqual(cache.storedBytes, 0)
    }

    func testStartupSweepsExpiredEntriesThatAreNeverReadAgain() throws {
        let cache = makeCache()
        let chatImage = "https://notefable.app/api/attachments/a1/image"
        cache.store(bytes(10), for: chatImage, maxAge: 60, token: cache.token())
        cache.store(bytes(10), for: cover, maxAge: 600, token: cache.token())
        clock = clock.addingTimeInterval(61)
        // 冷启动：过期的那张不用等再读到，后台扫掉；没过期的留着。
        let reopened = makeCache()
        reopened.waitForCleanup()
        let directory = try XCTUnwrap(FileManager.default.contentsOfDirectory(atPath: root.path).first { $0.hasPrefix("v1-") })
        let files = try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent(directory).path)
        XCTAssertEqual(files, [ImageDiskCache.fileName(cover)])
        XCTAssertEqual(reopened.data(for: cover), bytes(10))
    }

    func testStartsAFreshNamespaceWhenItCannotTellWhichOneIsCurrent() throws {
        let cache = makeCache()
        cache.store(bytes(10), for: cover, maxAge: 60, token: cache.token())
        // 换身份时旧的命名空间没能移走：留下了两个。
        let leftover = root.appendingPathComponent("v1-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: leftover, withIntermediateDirectories: true)
        let reopened = makeCache()
        reopened.waitForCleanup()
        XCTAssertNil(reopened.data(for: cover))
        let namespaces = try FileManager.default.contentsOfDirectory(atPath: root.path).filter { $0.hasPrefix("v1-") }
        XCTAssertEqual(namespaces.count, 1)
        XCTAssertNotEqual(namespaces.first, leftover.lastPathComponent)
    }

    func testRemoveAllWipesEverythingAndRejectsWritesStartedBeforeTheIdentityChange() throws {
        let cache = makeCache()
        let before = cache.token()
        cache.store(bytes(10), for: cover, maxAge: 60, token: before)
        cache.removeAll()
        cache.waitForCleanup()
        XCTAssertNil(cache.data(for: cover))
        XCTAssertEqual(cache.storedBytes, 0)
        // 换身份前发出、换身份后才回来的图片不存（不会出现在下一个身份那里）。
        XCTAssertFalse(cache.store(bytes(10), for: cover, maxAge: 60, token: before))
        XCTAssertNil(cache.data(for: cover))
        XCTAssertNotEqual(cache.token(), before)
        XCTAssertTrue(cache.store(bytes(20), for: cover, maxAge: 60, token: cache.token()))
        XCTAssertEqual(cache.data(for: cover), bytes(20))
        // 旧身份的文件已经从磁盘上删掉：只剩一个分区目录（还有临时目录）。
        let children = try FileManager.default.contentsOfDirectory(atPath: root.path).filter { $0 != "tmp" }
        XCTAssertEqual(children.count, 1)
        XCTAssertTrue(children[0].hasPrefix("v1-"))
        // 下次启动也读不到旧身份的。
        cache.removeAll()
        cache.waitForCleanup()
        XCTAssertNil(makeCache().data(for: cover))
    }

    func testEvictsTheLeastRecentlyUsedEntriesOverTheSizeLimit() {
        let cache = makeCache(maxBytes: 1000, maxEntryBytes: 400)
        let token = cache.token()
        for index in 0..<3 {
            clock = clock.addingTimeInterval(1)
            XCTAssertTrue(cache.store(bytes(300), for: "k\(index)", maxAge: 600, token: token))
        }
        // 用一下 k0：它变成最近用过的。
        clock = clock.addingTimeInterval(1)
        XCTAssertNotNil(cache.data(for: "k0"))
        clock = clock.addingTimeInterval(1)
        XCTAssertTrue(cache.store(bytes(300), for: "k3", maxAge: 600, token: token))
        XCTAssertLessThanOrEqual(cache.storedBytes, 1000)
        XCTAssertNil(cache.data(for: "k1"), "the least recently used entry goes first")
        XCTAssertNotNil(cache.data(for: "k0"))
        XCTAssertNotNil(cache.data(for: "k3"))
        // 单个太大的不存。
        XCTAssertFalse(cache.store(bytes(401), for: "huge", maxAge: 600, token: token))
        XCTAssertNil(cache.data(for: "huge"))
    }

    func testTheSizeLimitHoldsAfterARestartToo() {
        let first = makeCache(maxBytes: 10_000, maxEntryBytes: 5_000)
        for index in 0..<5 { first.store(bytes(1_500), for: "k\(index)", maxAge: 600, token: first.token()) }
        let smaller = makeCache(maxBytes: 4_000, maxEntryBytes: 2_000)
        XCTAssertLessThanOrEqual(smaller.storedBytes, 4_000)
    }

    func testOverwritesAnEntryAndIgnoresCorruptOrForeignFiles() throws {
        let cache = makeCache()
        let token = cache.token()
        cache.store(bytes(10, 1), for: cover, maxAge: 60, token: token)
        cache.store(bytes(12, 2), for: cover, maxAge: 60, token: token)
        XCTAssertEqual(cache.data(for: cover), bytes(12, 2))
        // 文件被截断：当没有，并删掉。
        let directory = try XCTUnwrap(FileManager.default.contentsOfDirectory(atPath: root.path).first { $0.hasPrefix("v1-") })
        let file = root.appendingPathComponent(directory).appendingPathComponent(ImageDiskCache.fileName(cover))
        try Data("NFIC".utf8).write(to: file)
        XCTAssertNil(cache.data(for: cover))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        // 文件头里的键不一样（散列撞上）：不当成这一张。
        try ImageDiskCache.encode(bytes(5), key: "other", expiresAt: clock.addingTimeInterval(60)).write(to: file)
        XCTAssertNil(cache.data(for: cover))
        cache.remove(cover)
        XCTAssertNil(cache.data(for: cover))
    }

    func testFileNamesAreStableAndDoNotLeakTheAddress() {
        XCTAssertEqual(ImageDiskCache.fileName(cover), ImageDiskCache.fileName(cover))
        XCTAssertNotEqual(ImageDiskCache.fileName(cover), ImageDiskCache.fileName(cover + "x"))
        XCTAssertTrue(ImageDiskCache.fileName(cover).range(of: "^[0-9a-f]{32}\\.img$", options: .regularExpression) != nil)
    }

    func testAsyncHelpersReadAndWriteOffTheCallingThread() async {
        let cache = makeCache()
        let token = cache.token()
        cache.storeInBackground(bytes(8), for: cover, maxAge: 60, token: token)
        for _ in 0..<200 {
            if await cache.loadData(for: cover) != nil { break }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        let loaded = await cache.loadData(for: cover)
        XCTAssertEqual(loaded, bytes(8))
    }
}

final class ImageDiskCachePolicyTests: XCTestCase {
    private let base = "https://notefable.app"

    func testKeepsOnlyImagesWhoseAddressPinsTheContent() {
        XCTAssertEqual(ImageDiskCachePolicy.maxAge(for: base + "/api/pages/covers?key=page-covers%2Fu1%2Fa.png"), ImageDiskCachePolicy.immutableMaxAge)
        XCTAssertEqual(ImageDiskCachePolicy.maxAge(for: base + "/api/pages/files?key=note-files%2Fu1%2F0f8fad5b-d9cb-469f-a165-70867728950e.png&name=a.png"), ImageDiskCachePolicy.immutableMaxAge)
        XCTAssertEqual(ImageDiskCachePolicy.maxAge(for: base + "/api/account/avatar?v=abc123"), ImageDiskCachePolicy.immutableMaxAge)
        XCTAssertEqual(ImageDiskCachePolicy.maxAge(for: base + "/api/attachments/att_1-x/image"), ImageDiskCachePolicy.chatImageMaxAge)
        XCTAssertEqual(ImageDiskCachePolicy.maxAge(for: base + "/api/proposals/prop1/image?change=3&side=before"), ImageDiskCachePolicy.chatImageMaxAge)
        XCTAssertLessThan(ImageDiskCachePolicy.chatImageMaxAge, ImageDiskCachePolicy.immutableMaxAge)
    }

    func testDoesNotKeepAddressesThatCanChangeOrAreNotAppImages() {
        for url in [
            base + "/api/account/avatar",
            base + "/api/account/avatar?v=",
            base + "/api/pages/covers",
            base + "/api/pages/covers?key=a&key=b",
            base + "/api/attachments/a/image?x=1",
            base + "/api/attachments/a/b/image",
            base + "/api/proposals/p/image?change=1&side=middle",
            base + "/api/proposals/p/image?change=x&side=after",
            base + "/api/proposals/p/image?side=after",
            base + "/api/sessions/s1/messages",
            base + "/api/pages/covers?key=a#frag",
            "data:image/png;base64,AAAA",
            "not a url",
        ] {
            XCTAssertNil(ImageDiskCachePolicy.maxAge(for: url), url)
        }
    }
}
