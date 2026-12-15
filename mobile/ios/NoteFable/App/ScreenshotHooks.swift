import Foundation
#if DEBUG
import Observation
#endif

/// 截图 / UI 自动化场景枚举（Debug 与 Release 均编译，Release 下不会激活）。
enum ScreenshotScene: String, CaseIterable, Sendable {
    case chatEmpty = "chat-empty"
    case chat
    case chatImageGenerating = "chat-image-generating"
    case chatImage = "chat-image"
    case chatImageViewer = "chat-image-viewer"
    /// 联网搜索出典（收起态）：操作行行尾显示最多 3 个不同站点重叠圆标 + 本地化出典 + 条数 + 尖括号。
    case chatSources = "chat-sources"
    /// 联网搜索出典（展开态）：原生 `.nfSheet` 列出全部去重后的标题、站点主机名与图标。
    case chatSourcesSheet = "chat-sources-sheet"
    case chatStreaming = "chat-streaming"
    case chatVoice = "chat-voice"
    case chatComposer = "chat-composer"
    case chatRejected = "chat-rejected"
    case chatProjectDraft = "chat-project-draft"
    case chatProjectSent = "chat-project-sent"
    /// 长按「＋」弹出的最近相册照片快速选择条。
    case chatQuickPhotos = "chat-quick-photos"
    case chatKeyboard = "chat-keyboard"
    /// 京都聊天里点标签栏的搜索：聊天内查找栏代替输入栏和标签栏，检索词的命中涂色，现在那处是第二处。
    case chatFind = "chat-find"
    /// 320pt 宽的窗口（iPad 的窄多任务窗口）里的聊天内查找：长回答里有五千多处，计数是最长的 "4999/5000"。
    /// 量到的检索框、输入框和计数的宽另写一行 `NF_FIXTURE_METRIC`（输入框至少 56，计数完整）。
    case chatFindNarrow = "chat-find-narrow"
    case chatStreamed = "chat-streamed"
    /// 很长的最后回答停在底部时重新生成（iOS 27 上消息区整个空白的回归检查，见 ChatListRepair）。
    case chatRegenerate = "chat-regenerate"
    case drawer
    /// 未登录访客态抽屉（验证底部两行“+ 新聊天”与“登录 + 设置”在各语言下不被挤窄截断）。
    case drawerGuest = "drawer-guest"
    /// 宽屏（iPad）下手动收起常驻侧栏后的全宽聊天页（验证顶栏行首菜单按钮重新出现）。
    case sidebarCollapsed = "sidebar-collapsed"
    case projectsOverview = "projects-overview"
    /// 还没有项目的总览：只有标题旁一个“新建项目”，没有搜索框和第二个新建按钮。
    case projectsOverviewEmpty = "projects-overview-empty"
    /// 项目列表刷新失败：已有列表照常显示，上面一条“读不到项目”和重试。
    case projectsOverviewFailed = "projects-overview-failed"
    case projectHub = "project-hub"
    case projectKnowledge = "project-knowledge"
    case workspace
    case workspaceDrawer = "workspace-drawer"
    case workspaceScrolled = "workspace-scrolled"
    case editor
    /// 京都行程的笔记，正文里有光标：原生编辑栏（加粗、斜体生效）贴着底部安全区（替身页不弹键盘）。
    case editorEditBar = "editor-editbar"
    /// 同一个笔记，编辑栏的“＋”打开：块面板（插入 / 转换两栏，带图标的网格）。
    case editorInsert = "editor-insert"
    /// 同一个面板切到“转换”一栏：光标所在块现在的类型（Text）标出来。
    case editorTurnInto = "editor-turninto"
    case editorScrolled = "editor-scrolled"
    case editorLocked = "editor-locked"
    case editorWhiteboard = "editor-whiteboard"
    case editorSlides = "editor-slides"
    case search
    case modelSheet = "model-sheet"
    case settings
    case onboarding = "onboarding"
    case settingsPlan = "settings-plan"
    case signIn = "sign-in"
    // #195 Phase 2a：内容从浮动栏下面滚过、玻璃菜单 / 选择器、提示条的位置。
    /// 长回答往上滚一段：消息在顶栏和输入栏下面，「滚到底部」按钮出现。
    case chatScrolled = "chat-scrolled"
    /// 京都聊天的换图标选择器打开。
    case emojiPicker = "emoji-picker"
    /// 检索结果往上滚一段：结果在浮动的检索栏下面。
    case searchScrolled = "search-scrolled"
    /// 设置的「通用」页往上滚一段：内容在浮动的设置顶栏下面。
    case settingsPage = "settings-page"
    /// 京都聊天上显示一条提示条（量出来的输入栏上方位置）。
    case toast
    // 应用商店截图（-NFFixtureStory store，只在 CI 的 ios-store-screenshots 任务拍，顺序和 Google Play 商店截图一样）。
    case storeAnswer = "store-answer"
    case storeTable = "store-table"
    case storeWorkspace = "store-workspace"
    case storeMindmap = "store-mindmap"
    case storeSlides = "store-slides"
    case storeModels = "store-models"
    case storePlan = "store-plan"
}

/// 截图场景 chat-find-narrow 要量的查找栏部件（`ScreenshotHooks.noteFindBar`）。
enum FindBarPart: String, CaseIterable, Sendable {
    case bar, field, input, count
}

/// 聊天内查找现在那处此刻是否在可视区里（滚动方块背后的 UIView 按 UIKit 量的位置，`ScreenshotHooks.chatFindTargetCheck`），
/// 以及量到的位置（写进 `NF_FIXTURE_METRIC`）。
struct ChatFindTargetCheck: Sendable {
    let visible: Bool
    let detail: String
    /// 实际挂在窗口里的命中标记所属的定位轮次，不从截图驱动器回填。
    var tick: Int? = nil
    /// 命中在可视区内的位置。标记换了、还没排好、在屏幕外时不给。
    var frame: CGRect? = nil
}

#if DEBUG
@MainActor
@Observable
private final class ScreenshotDriver {
    var scene: ScreenshotScene?
    var sceneTick = 0
    var dismissTick = 0
}
#endif

/// 界面层可调用的只读钩子：在 Release 构建里全部折叠为常量 false / nil，避免界面文件直接引用 `#if DEBUG` 类型。
@MainActor
enum ScreenshotHooks {
    #if DEBUG
    private static let driver = ScreenshotDriver()
    private static var configured = false
    private static var configuredQuery: String?
    private static var configuredSolidChrome = false
    private static var configuredEditorServer: URL?
    private static var configuredEditorCookie: String?
    private static var consumedScenes: Set<ScreenshotScene> = []
    private static var readyScenes: Set<ScreenshotScene> = []
    private static var chatFindVisible = 0
    private(set) static var displayedFindPosition: String?
    private static var findBarWidths: [FindBarPart: Double] = [:]
    private static var chatFindProbe: (@MainActor () -> ChatFindTargetCheck)?
    private static var chatFindReveal: String?
    private static var costs: [String: (count: Int, total: Double, max: Double)] = [:]

    static var isActive: Bool { configured }
    static var scene: ScreenshotScene? { configured ? driver.scene : nil }
    static var sceneTick: Int { driver.sceneTick }
    static var dismissTick: Int { driver.dismissTick }
    static var forceSolidChrome: Bool { configured && configuredSolidChrome }
    static var searchQuery: String? { configured ? configuredQuery : nil }
    /// 应用商店截图：编辑器从这个本机网页服务打开（-NFEditorServer），带上它的匿名设备 Cookie（-NFEditorCookie）。
    static var editorServer: URL? { configured ? configuredEditorServer : nil }
    static var editorCookie: String? { configured ? configuredEditorCookie : nil }

    static func configure(
        scene: ScreenshotScene,
        searchQuery: String?,
        forceSolidChrome: Bool,
        editorServer: URL? = nil,
        editorCookie: String? = nil
    ) {
        configured = true
        driver.scene = scene
        driver.sceneTick += 1
        configuredQuery = searchQuery
        configuredSolidChrome = forceSolidChrome
        configuredEditorServer = editorServer
        configuredEditorCookie = editorCookie
        consumedScenes.removeAll()
        readyScenes.removeAll()
        findBarWidths.removeAll()
        displayedFindPosition = nil
        chatFindProbe = nil
        chatFindVisible = 0
        chatFindReveal = nil
        costs.removeAll()
    }

    static func setScene(_ next: ScreenshotScene) {
        configured = true
        driver.scene = next
        consumedScenes.removeAll()
        readyScenes.removeAll()
        findBarWidths.removeAll()
        displayedFindPosition = nil
        chatFindProbe = nil
        chatFindVisible = 0
        chatFindReveal = nil
        costs.removeAll()
        driver.sceneTick += 1
    }

    static func dismissOverlays() {
        driver.dismissTick += 1
    }

    static func consume(_ target: ScreenshotScene) -> Bool {
        guard configured, driver.scene == target, !consumedScenes.contains(target) else { return false }
        consumedScenes.insert(target)
        return true
    }

    static func markReady(_ target: ScreenshotScene) {
        guard configured else { return }
        readyScenes.insert(target)
    }

    static func isReady(_ target: ScreenshotScene) -> Bool {
        configured && readyScenes.contains(target)
    }

    /// 聊天内查找：最近一次定位（`ChatFindModel.revealTick`）滚完、画面稳定后，现在那处按 UIKit 量的确实在可视区里。
    static var chatFindVisibleTick: Int { configured ? chatFindVisible : 0 }

    static func noteChatFindVisible(tick: Int) {
        guard configured else { return }
        chatFindVisible = tick
    }

    /// 消息列表登记“现在那处此刻在不在可视区里”的量法：截图场景每次轮询现量，不只靠定位结束时的一次记录。
    static func installChatFindProbe(_ probe: @escaping @MainActor () -> ChatFindTargetCheck) {
        guard configured else { return }
        chatFindProbe = probe
    }

    static func chatFindTargetCheck() -> ChatFindTargetCheck? {
        guard configured else { return nil }
        return chatFindProbe?()
    }

    /// 最近一次定位（`revealFind`）怎么结束的：看了几次、最后连续几次在可视区里、为什么停（写进 `NF_FIXTURE_METRIC`）。
    static var chatFindRevealSummary: String? { configured ? chatFindReveal : nil }

    static func noteChatFindReveal(_ summary: String) {
        guard configured else { return }
        chatFindReveal = summary
    }

    /// 截图场景 chat-find-narrow 把整个界面放进这么宽的窗口（居中）；别的场景和平常是 nil（不限宽）。
    static var windowWidthOverride: Double? { scene == .chatFindNarrow ? 320 : nil }

    /// 查找栏的计数已经随视图更新。只读模型的 position 会早于这次排版。
    static func noteFindPosition(_ position: String?) {
        guard configured else { return }
        displayedFindPosition = position
    }

    /// 查找栏量到的宽（chat-find-narrow 在 READY 前写进日志）。
    static func noteFindBar(_ part: FindBarPart, width: Double) {
        guard configured else { return }
        findBarWidths[part] = width
    }

    static func findBarWidth(_ part: FindBarPart) -> Double? { configured ? findBarWidths[part] : nil }

    /// 截图场景里量一段界面上的活（例如代码块一段的查找涂色）花了多久：按 `key` 记次数、合计、最长（写进 `NF_FIXTURE_TIMING`）。
    static func measure<T>(_ key: String, _ work: () -> T) -> T {
        guard configured else { return work() }
        let start = Date()
        let result = work()
        let seconds = Date().timeIntervalSince(start)
        let old = costs[key] ?? (0, 0, 0)
        costs[key] = (old.count + 1, old.total + seconds, max(old.max, seconds))
        return result
    }

    /// `code.paint:n=3,sum=12ms,max=5ms;…`（这个场景里量到的，没有是 "none"）。
    static var costSummary: String {
        guard configured, !costs.isEmpty else { return "none" }
        return costs.keys.sorted().map { key in
            let cost = costs[key]!
            return String(format: "%@:n=%ld,sum=%.0fms,max=%.0fms", key, cost.count, cost.total * 1000, cost.max * 1000)
        }.joined(separator: ";")
    }
    #else
    static var isActive: Bool { false }
    static var scene: ScreenshotScene? { nil }
    static var sceneTick: Int { 0 }
    static var dismissTick: Int { 0 }
    static var forceSolidChrome: Bool { false }
    static var searchQuery: String? { nil }
    static var editorServer: URL? { nil }
    static var editorCookie: String? { nil }
    static func consume(_ target: ScreenshotScene) -> Bool { false }
    static func markReady(_ target: ScreenshotScene) {}
    static func isReady(_ target: ScreenshotScene) -> Bool { false }
    static var chatFindVisibleTick: Int { 0 }
    static func noteChatFindVisible(tick: Int) {}
    static func installChatFindProbe(_ probe: @escaping @MainActor () -> ChatFindTargetCheck) {}
    static func chatFindTargetCheck() -> ChatFindTargetCheck? { nil }
    static var chatFindRevealSummary: String? { nil }
    static func noteChatFindReveal(_ summary: String) {}
    static var windowWidthOverride: Double? { nil }
    static func noteFindBar(_ part: FindBarPart, width: Double) {}
    static func findBarWidth(_ part: FindBarPart) -> Double? { nil }
    static func measure<T>(_ key: String, _ work: () -> T) -> T { work() }
    static var costSummary: String { "none" }
    #endif
}
