#if DEBUG
import Foundation

/// Debug 截图：量主线程卡了多久。后台线程每 50ms 往主线程投一个空任务，记下它等了多久才被执行；
/// 等了 1 秒以上的马上写一行 `NF_FIXTURE_STALL`（主线程一直卡着时，后台线程每 5 秒报一次“还卡着”），
/// 每个场景结束时把最长的一次、超过 0.25 秒的次数和合计写进 `NF_FIXTURE_TIMING`（`FixtureLaunch`）。
/// 时间都从场景开始算（秒）。只在 -NFFixtures 截图进程里启动。
final class FixtureStallMonitor: @unchecked Sendable {
    static let shared = FixtureStallMonitor()

    private struct Stats {
        var scene = "launch"
        var start = Date()
        var maxLatency: Double = 0
        var maxAt: Double = 0
        var stalls = 0
        var stalledTotal: Double = 0
        var stageMaxLatency: Double = 0
        var stageStalls = 0
        var stageStalledTotal: Double = 0
        var pendingSince: Date?
    }

    private let lock = NSLock()
    private var stats = Stats()
    private var started = false

    private init() {}

    func start() {
        let first: Bool = lock.withLock {
            defer { started = true }
            return !started
        }
        guard first else { return }
        let thread = Thread { [self] in loop() }
        thread.name = "NFFixtureStallMonitor"
        thread.qualityOfService = .userInitiated
        thread.start()
    }

    /// 新的场景开始：从零记。
    func begin(scene: String) {
        lock.withLock {
            let pending = stats.pendingSince
            stats = Stats(scene: scene, start: Date())
            stats.pendingSince = pending
        }
    }

    /// 从场景开始到现在多少秒。
    func elapsed() -> Double {
        lock.withLock { Date().timeIntervalSince(stats.start) }
    }

    /// 场景内的一步开始（例如 chat-find-narrow 的 1 / 5000 / 4999 逐次定位）：只重置本步统计，不影响整场统计。
    func beginStage() {
        lock.withLock {
            stats.stageMaxLatency = 0
            stats.stageStalls = 0
            stats.stageStalledTotal = 0
        }
    }

    /// 当前这一步里的主线程停顿统计。
    func stageStats() -> (maxLatency: Double, stalls: Int, stalledTotal: Double) {
        lock.withLock { (stats.stageMaxLatency, stats.stageStalls, stats.stageStalledTotal) }
    }

    /// `stall.max=0.12@3.4 stall.n=2 stall.sum=0.61`：最长一次等了多久（在场景的第几秒）、超过 0.25 秒的次数与合计。
    func summary() -> String {
        lock.withLock {
            String(format: "stall.max=%.2f@%.1f stall.n=%ld stall.sum=%.2f", stats.maxLatency, stats.maxAt, stats.stalls, stats.stalledTotal)
        }
    }

    private func loop() {
        while true {
            let posted = Date()
            lock.withLock { stats.pendingSince = posted }
            DispatchQueue.main.async { [self] in ran(posted: posted) }
            var nextReport = 2.0
            while true {
                Thread.sleep(forTimeInterval: 0.05)
                let snapshot: (pending: Date?, scene: String, start: Date) = lock.withLock {
                    (stats.pendingSince, stats.scene, stats.start)
                }
                guard let since = snapshot.pending else { break }
                let waited = Date().timeIntervalSince(since)
                if waited >= nextReport {
                    nextReport += 5
                    let at = since.timeIntervalSince(snapshot.start)
                    FixtureLaunch.writeStderr(String(
                        format: "NF_FIXTURE_STALL scene=%@ at=%.1f ongoing=%.1f\n", snapshot.scene, at, waited
                    ))
                }
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    private func ran(posted: Date) {
        let latency = Date().timeIntervalSince(posted)
        let report: (scene: String, at: Double)? = lock.withLock {
            stats.pendingSince = nil
            let at = posted.timeIntervalSince(stats.start)
            if latency > stats.maxLatency {
                stats.maxLatency = latency
                stats.maxAt = at
            }
            if latency > stats.stageMaxLatency {
                stats.stageMaxLatency = latency
            }
            if latency >= 0.25 {
                stats.stalls += 1
                stats.stalledTotal += latency
                stats.stageStalls += 1
                stats.stageStalledTotal += latency
            }
            return latency >= 1 ? (stats.scene, at) : nil
        }
        if let report {
            FixtureLaunch.writeStderr(String(format: "NF_FIXTURE_STALL scene=%@ at=%.1f dur=%.2f\n", report.scene, report.at, latency))
        }
    }
}
#endif
