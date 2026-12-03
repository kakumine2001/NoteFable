# 原生 iOS 界面（Swift / SwiftUI）

> 目录：`mobile/ios/`。Bundle ID `com.kakumine.notefable`，最低 iOS 17，iPhone 与 iPad 使用同一构建。PR 检查、TestFlight 自动上传和签名见 [ios.md](ios.md)；目录约定和本机命令见 [mobile/ios/README.md](../../mobile/ios/README.md)。

## 定位

iOS 客户端是 Android 客户端（[android-native.md](android-native.md)）的对照移植，两端是同一套行为（界面外壳按下面第二条走 iOS 原生）：

- 只通过服务器 API 工作（REST + SSE，默认主机 `https://app.notefable.com`），不改后端。模型列表来自 `GET /api/models`，读不到时用和 Android 共用的 `models.json`。
- 界面按三端分界（[android-native.md](android-native.md#三端一致与原生分界)）：功能范围、入口、17 种语言的文案和术语、数据与编辑器能力、品牌色和角色形象与网页 / Android 相同；材质、导航容器、手势、动效、弹层呈现按 iOS 原生。外壳按 #195 换成了 iOS 26 的 Liquid Glass（共用部件见下面“结构”里的“玻璃外壳”）：浮动栏、30pt 连续圆角玻璃输入卡（卡内保持与网页一致的 `+` / 模型胶囊 / 发送键布局）、28pt 连续圆角玻璃对话框（17/650 标题、14pt 圆角输入框、38pt 胶囊按钮）和自适应原生选择器按 iOS 原生材质与触感打磨；阅读正文与列表核心内容（聊天消息 Markdown、公式、页面内容、色板）仍取网页和 Android 的测量值（1pt = 1 CSS px）。浅色、深色两套颜色分别取自网页的 `:root` 和 `:root[data-theme="dark"]`；玻璃只当底，不改品牌色。
  - **三条渲染路径**（`NFChromePath`，界面和截图 READY 行的 `glass=` 用同一个判断）：iOS 26+ 原生 Liquid Glass（`.glassEffect(_:in:)` / `GlassEffectContainer`；浮动栏用 `.safeAreaBar(edge:)`，栏底就是系统的滚动边缘效果）；iOS 17–18 系统毛玻璃（控件 `.regularMaterial` / `.ultraThinMaterial`，栏底 `Material.bar` 加细线，浮动栏用 `.safeAreaInset(edge:)`）；“降低透明度”或调试开关 `nfForceSolidChrome` 时实色（栏底是页面的底色，控件是 `Sm.surface` 加描边，iOS 26+ 用 `Glass.identity` 关掉玻璃）。切换路径只换值、不换视图结构，输入框的内容和焦点、开着的选择器都不丢。
  - **导航与弹层**：底部 3 标签 `TabView`（聊天 / 工作区 / 搜索；iOS 26 用 `role: .search`、iOS 27 用 `role: .prominent` 保持独立的圆形玻璃按钮；编辑页和幻灯片放映中收起，附带 iOS 26 降低透明度下的 `UITabBarController` 显隐修复）；自适应侧栏（`AdaptiveSidebarShell` + `Core/App/AdaptiveLayout.swift`：窗口可用宽度 `>= 640pt` 且窗口总高 `>= 560pt` 且未在幻灯片放映时，全高贴边侧栏以 `Sm.sidebar` 实色底和 1px 分隔线常驻在详情栏行首，点击侧栏头部按钮可收起/展开，详情各页在常驻侧栏展开时隐藏行首菜单钮、收起后恢复；窄窗口或低矮横屏手机则作为全高推入式抽屉，展开时把主内容推向一侧并让主内容圆角过渡到 `38pt`；玻璃保留在单个控件上；两种布局共享同一组视图节点，旋转、分屏缩放与折展时保留当前选中项、编辑器 WebView 和未保存输入；侧栏目录随原生 Liquid Glass 标签栏自动切换（聊天页展示聊天目录，工作区展示工作区目录，搜索页保留进入前的目录，侧栏内不重复放 `Chat / Workspace` 切换），搜索入口在搜索标签与抽屉顶栏）；模型 / 回收站是系统 `.sheet`（`onDismiss` 衔接后续弹窗）；系统原生 `Menu`（放在 `NFGlassContainer` 外部，避免 iOS 26 触发闪烁）用于纯操作菜单，原生 `.nfPopover`（按窗口宽度在紧凑下适配系统 `.sheet` 或常规下适配 `.popover`）用于带开关/进度/搜索的选择器与 Rich 菜单；跨 `TabView` 的 `@Observable NFOverlayCenter` 仅承接全屏面板与居中 `.nfDialog` 对话框（`28pt` 连续圆角玻璃卡 + `14pt` 玻璃谐调输入框 + Capsule 按钮与圆形勾选框）；不拦截触摸的独立 `UIWindow` 提示条（宽屏常驻侧栏展开时按侧栏宽度让出 `leadingInset` 在详情栏内水平居中）；应用内切换阿拉伯语时同步 UIKit 窗口的 `semanticContentAttribute`（`AdaptiveSidebarShell`、`LucideShape` 保持 `.fixed` 避免双重镜像）。
  - **聊天**：顶栏（高 56）浮在消息上：行首玻璃圆的菜单（宽屏常驻侧栏展开时隐藏）；正中玻璃胶囊，只有这段聊天的图标（表情，没设时是 MessageSquareText）和标题，不能点（换模型只在输入栏的模型按钮），标题放得下时在整条栏的正中；行尾是独立的玻璃圆“新建聊天”与紧邻其外侧（在 `NFGlassContainer` 外部）的系统原生圆形 `Menu`“…”（见下面“和 Android 行为不同的地方”）。空白首页只有菜单（常驻侧栏展开时无按钮）。消息列表铺满整屏、从顶栏和输入栏下面滚过（两条栏经安全区给消息让位），“滚动到底部”是玻璃圆。输入栏是 `30pt` 连续圆角 Liquid Glass 输入卡（卡内依次是错误、引用、Capsule 附上页面胶囊、圆角图片缩略与 Capsule 文件胶囊、“生成图片”标记、输入框，底行左侧为 `+` 按钮和无边框柔和模型胶囊、右侧为圆形发送/停止键，以及状态小字；上限提示在卡片上方），操作与切换附带 `Haptics` 触感反馈；回答操作栏的“…”和输入卡的“＋”是系统原生菜单（`NFIconMenu`；“＋”在卡里只占位，菜单叠在玻璃容器外面）。iOS 26+ 在聊天标签里往上翻旧消息时标签栏收起、回到最新处展开（`ChatChrome.tabBarMinimize = .onScrollUp`，其他标签 `.never`）。真机上出问题时的开关：`ChatChrome.composerUsesSystemBar` 改成 `false`（输入栏改用 `safeAreaInset`，没有滚动边缘效果）、`ChatChrome.tabBarMinimize` 改成 `.never`。
  - **工作区、搜索、设置、抽屉**：都是浮动的玻璃顶栏，内容从下面滚过。工作区首页重做为内容优先 + Liquid Glass 顶栏（#263）：按详情栏可用宽度由 `ViewThatFits` 自适应单行或两行（iPhone、窄分屏及带常驻侧栏约 409pt 的展开态 iPhone Duo 走两行：行 1 行首菜单圆［常驻侧栏展开时隐藏］+ 行尾独立玻璃圆 `+` 与 `…` 原生 `Menu`［放在 `NFGlassContainer` 外部避免 FORUM 826863，空工作区隐藏行尾操作］，行 2 整宽 `NFSegmentedControl` 类型筛选玻璃胶囊［393pt iPhone 下日语四项完整放下不滚动、全胶囊支持按住滑选，更长语种溢出时横向滚动并带行尾渐隐遮罩］；宽屏整行放得下时合成单行 56pt 顶栏）。`+` 在 All 下点按打开全部可建类型菜单，在单类型标签下点按带轻触感直接新建该类型、长按打开全部可建类型菜单并经 `.accessibilityActions` 暴露全部类型；`…` 原生 `Menu` 仅保留“新建项目”与按筛选条件显示的“导入 Markdown / 导入 PowerPoint”（不再重复列出新建笔记 / 白板 / 幻灯片，白板下省略导入段与分隔线）。滚动内容区移除顶部三个工具胶囊与三条快速新建卡片，紧凑“Workspace”标题（保留 `.reorderDropZone("")` 拖出项目投放区）下方紧接实色内容层 AI 输入卡（`WorkspaceAiEntryView`，20pt 连续圆角非玻璃卡，无渐变无外发光无分隔线：24pt 无框角色 + 16pt 1–4 行按类型占位输入 + 底行 All 下中性底原生 `Menu` `Picker` 类型胶囊［带对勾并记住上次选择］/ 单类型下纯说明 + 弱强调选项键［窄时由 `ViewThatFits` 退为仅图标］+ 40pt 圆形发送键［空时灰底禁用］），让“最近编辑”与首个项目进入首屏；空状态保留快速新建卡片与导入入口，仅替换 AI 输入卡；搜索是菜单（常驻侧栏展开时隐藏）+ 玻璃检索框，下一行是同样支持按住滑选的标签玻璃胶囊（`NFSegmentedControl`）和放在 `GlassEffectContainer` 外面的项目 / 类型过滤胶囊（原生 `Menu`），宽窗口下顶栏内容与结果列限宽 760 居中、滚动区铺满详情宽度；设置是关闭 / 返回玻璃圆 + 居中标题（宽且足够高的窗口按 `AdaptiveLayout.supportsDockedSidebar` 切换为 260–280pt 侧栏加详情两栏，入口列表不再重复列“账号”行，官网与法律链接收进“帮助”页，未登录访客只显示“通用”和“帮助”；换画面时顶栏不跟着横移，使用 `24pt` 连续圆角卡片、共用 `NFSegmentedControl` 的按住滑选分段主题开关与浮动 `28pt` Liquid Glass “未保存的更改”操作栏）；侧栏与抽屉使用 `Sm.sidebar` 实色底，内部聊天行采用 `10pt` 圆角选中高亮、不常驻行尾“…”按钮（改为长按系统 `contextMenu`；项目行保留可见“…”按钮并同时支持长按菜单），底部使用 `NFGlassContainer` / `NFGlassIconButton` 搭配高对比墨色胶囊主按钮“＋”（登录后单行排布圆形玻璃头像与“＋”建项，不再放“?”帮助钮；服务端未开登录时单行排布设置齿轮与“＋”；未登录访客且开启登录时与网页端一致分两行：上行全宽“✎ 新聊天”胶囊、下行全宽登录胶囊与 44pt 设置齿轮，避免多语言下登录文案截断）；底部“＋”采用带 `primaryAction` 的系统原生 `Menu`（点一下立即新建聊天，长按或 iPad 右键打开完整新建菜单含统一“用 AI 生成”与“导入 PowerPoint”，读屏标为“新建聊天”并通过 `accessibilityActions` 暴露其余新建项）。
  - **编辑页**：顶栏是两组玻璃加一个玻璃圆，行首只有返回（宽窗口把常驻侧栏收起后前面多一个菜单键），行尾是解锁（锁定时）与页面内查找（`Lucide.search`），最外侧是独立玻璃圆的“…”（系统原生 Liquid Glass `Menu`，放在 `NFGlassContainer` 外面；按功能分为收藏 / 锁定 / 样式子菜单［内嵌字体 `Picker` + Small text / Full width `Toggle`，点选不收起菜单］、放映 / 分享、版本历史 / 复制 / 添加子页面 / 移动、AI 工具［画成图 / 生成幻灯片］、导入与导出［Markdown / PPTX 导入 / 幻灯片导出子菜单］、报告 AI 内容与移到回收站）；中间是页面图标和标题，保存状态在标题下面；窗口窄时组里的按钮变窄，给标题至少留 44。顶栏不浮动：网页编辑器从顶栏下方开始。
  - **页面内查找**：编辑页顶栏的 Find in page（[notes-flow.md](notes-flow.md) 的“页面内查找”）把顶栏换成 `NotePageFindBar`：玻璃检索框（搜索图标 + 输入框 + “3/12”）、上一处 / 下一处的玻璃组、行尾关闭的玻璃圆；打开时输入框获得焦点，键盘的“搜索”键是下一处。状态在 `NotesUiState.find`（换编辑器就关掉），查找由网页做（`NoteEmbedScripts.find` → `notefableEmbed.find`），结果是 `EmbedMessage.find`。
  - **浮层**：操作菜单一律用系统原生 `Menu`（iOS 26+ Liquid Glass）。新菜单和新菜单项用 `DesignSystem/NFMenu.swift` 写成数据（`NFMenuSection` / `NFMenuItem`，交给 `NFMenu` / `NFIconMenu`，见下面“玻璃外壳”），不自己画弹出框和行；回答“…”和输入栏“＋”就是这样写的。页面“…”也是系统原生 `Menu`（字体用内嵌 `Picker`、开关用 `Toggle`，点了不收起菜单）；需要分段控件或搜索的选择器（语言菜单、表情选择器）使用 `.nfPopover`（语言与表情在紧凑宽度下自适应系统 `.sheet`，宽窗口自适应 `.popover`）；居中对话框（`NFDialogLayer`、登录、附加页面、项目设置、报告、分享）统一为 `28pt` 连续圆角 Liquid Glass 卡、Capsule 动作键、圆形 `20×20` 勾选框与 `14pt` 玻璃谐调输入框，先裁内容再上玻璃，自定义阴影只在非原生路径画；开关统一使用系统 `Toggle`。
  - **按窗口排版与多形态适配**：同一应用与构建需同时适配 iPhone、iPad 与 iPhone Duo（以网页 412×915 测量值作为紧凑布局参考，遵循 [Apple iPhone Duo 布局指南](https://developer.apple.com/design/human-interface-guidelines/designing-for-iphone-duo)）。根视图量出整个窗口放进环境（`nfWindowFrame`），所有布局决策（包括 sheet 与 popover）都以当前窗口可用尺寸和安全区为准：放得下时采用侧栏 + 详情双栏，空间有限时退回单栏导航；布局切换时保留当前选中项与未保存输入。`.nfSheet` Fitted 高度的上限（窗口高的 88%，不低于 260）和提示条的位置按它算，“导入到”和“移到”对话框里列表的最高高度也按窗口高算（`nfWindowHeight`）；外壳不读 `UIScreen.main`。聊天消息列、输入卡片与搜索内容列限宽 760（聊天在窗口宽到 1440 起按网页的 `clamp(50rem, 48vw, 55rem)`），工作区首页连边距限宽 960（窗口窄于 640 时左右边距 20，否则 48）；滚动区和栏底仍铺满窗口。凡涉及 iOS 布局或导航改动，须在模拟器或真机上验证标准 iPhone、iPad（竖屏 / 横屏 / 缩放后的多任务窗口）以及 iPhone Duo（双屏、折叠/展开过渡、Split View）上的受影响流程，并在报告中说明未能验证的配置。
- 聊天、侧栏、搜索、页面列表、设置是原生界面；页面编辑器和 Android 一样用 WebView（`WKWebView`）加载 `/note-embed`；桥消息（`EmbedMessage`）与 Android 相同，`openPage`（页面提及被点）走 `NotesViewModel.openNoteFromLink`，`openChat`（笔记下方反向链接里的聊天被点）由 `NoteEditorWebView` 交给 `AppRouter.openChat`（和搜索结果相同：先保存页面、切到聊天标签页，有 `messageId` 就滚到那条发言；bootstrap 声明 `canOpenChat()`）；侧栏和回收站里的改动让开着的笔记重读反向链接（`notefableEmbed.refreshBacklinks()`）：页面改名、换图标、复原在写入成功后（`NotesViewModel.refreshBacklinks`），聊天换图标在写入后（`ChatViewModel.onSessionIconSaved`），聊天改名、删除在写入成功后（`SidebarViewModel.onSessionMutated`，常驻侧栏不关闭也能立刻生效）及窄屏抽屉关上时（`AppRouter.drawerOpen`）。原生 → 网页的调用是 `Core/Notes/NoteEditor.swift` 的 `NoteEmbedScripts`（经 `NoteEditorBridge` ← `NoteEditorController` 执行）：`window.notefableEmbed` 的 `flush(requestId)` / `openHistory()` / `pageUpdated(page)` / `pageSettings(page)` / `appIcon(icon)` / `language(code)` / `theme(value)` / `reveal(id)`，约定见 `src/lib/native-bridge.ts`。页面图标是上传图片时（`Core/Models/Notes.swift` 的 `NoteIcons`），`NFIconTile` / `NoteIconGlyph` 用 `RemoteImage` 带 App 的 Cookie 读 `/api/pages/covers?key=`，和表情一样大、圆角 3；原生的页面图标选择器（编辑页顶栏与侧栏普通行 / Favorites 行，含当前正打开的页面）均支持 Emoji / Upload 两个标签页（`POST /api/pages/covers`，客户端缩图至长边 ≤ 280px，HEIC 自动转 PNG），打开着的页面经 `window.notefableEmbed.pageIcon` 走编辑器自动保存。
- 编辑器里的分栏（`columnList` / `column`，见 [notes-flow.md](notes-flow.md)）由内嵌的网页编辑器处理，App 不读块的结构；手机宽度下栏竖着排，不能拖动调宽。
- 页面类型（笔记 / 白板 / 幻灯片）的行为和 Android 相同，规则见 [android-native.md](android-native.md) 的“页面类型”一条和 [notes-flow.md](notes-flow.md) 的“页面类型”。对应的代码：`Core/Models/Notes.swift` 的 `PageKind`（缺字段、null、不认识或不是字符串的值都按笔记）和 `PageKindTable`（`features` 是网页 `PAGE_KIND_FEATURES` 那张表：`GET /api/pages` 的 `kinds` 一到就换成它，之前用安装包里与 Android 共用的 `page-kinds.json`）、`pageKindLabel`，`OpenNote.kind`（`ready` 带来时以它为准），菜单的开关 `NotePageToggle.visible(for:)`，检索结果的类型名 `SearchHit.kindLabel`；默认图标 `pageKindIcon`（`DesignSystem/Lucide.swift` 的 `Lucide.shapes` / `Lucide.presentation`），经 `NFIconTile` 的 `fallback` 和 `NoteIconGlyph` 的 `kind`。单元测试：`PageKindTests`，`NotesViewModelTests` 和 `SVGPathDataTests` 里的类型 / 图标路径各一条。图标、“…”菜单、分享按钮、检索的类型名这些界面改动只经过语法检查和 CI 编译，没在模拟器或真机上看过。
- 白板（#152）：和笔记同一个 `WKWebView` 打开 `/note-embed?page=<id>`，网页显示白板编辑器，桥照旧。新建入口和分区见下面“分区与新建”一条。
  - **导出的文件**：bootstrap 声明 `canSaveFile()`，网页把白板的 PNG / SVG / PDF、幻灯片的 PDF / PNG / PPTX（多页的 PNG 是 ZIP）按 `fileStart` → `fileChunk` × n（512 KiB 以内的字节的 base64，`index` 从 0 起）→ `fileEnd` 送来，中途放弃发 `fileAbort`。`Core/Notes/ExportFile.swift` 的 `ExportFileAssembler` 拼成临时文件：只收这 5 种类型，最多 64 MiB 且要和声明的大小一致，块必须按顺序，一次一个（新的 `fileStart` 让没收完的作废），出错就删掉写了一半的；文件名去掉路径分隔符、控制字符和改变文字方向的字符，扩展名按类型，连扩展名 120 个字符以内。收齐后 `NotesUiState.exportFile` 交给编辑页的 `.fileExporter`（`ExportedFileDocument`，系统的“存储到文件”；iOS 17 的 `onCancellation` 接住取消）：存好提示 “File saved.”，存失败或文件收不下提示 “Could not save the file.”（`export_file_saved` / `export_file_failed`），取消不提示；结束后删掉临时文件。保存窗口开着时又拼好一个文件：新的不存、提示失败（同一时间只等一个保存位置，和 Android 一样）。网页进程崩溃重新加载时，拼了一半的作废。换了编辑器、换了身份时没收完和没存的都删掉，每次启动后第一次导出时清掉以前留下的。只收打开着的编辑器发来的。
  - **手势**：
    - **侧栏抽屉拉出（`DesignSystem/DrawerSwipeGesture.swift` + `Core/App/DrawerSwipeLogic.swift`）**：紧凑布局（非宽屏常驻侧栏）下在列表类页面（聊天、工作区首页第 0 页 All、搜索）支持从内容区**任意位置**明显横向往内滑（LTR 向右、RTL 向左，`inwardDx >= |dy| * 1.6`）拉出抽屉并跟手，使用 UIKit `DrawerOpenPanGestureRecognizer` 桥接以与 `UIScrollView` 及 SwiftUI 按钮手势正确协同（纵向或向外移动超过 6pt 立即判失败，零延迟交还纵向滚动；经 `NFCompetingGestureTracker` 在 `.possible` 期允许与 SwiftUI 按钮按压手势并行、确认起拖后取消按钮按压态，避免从列表行起手时被 SwiftUI 按钮截杀或在松手时误打开页面）。以下区域始终不触发抽屉拉出：任何横向可滚动的 `UIScrollView`（最近编辑轮播、代码块、表格、公式、溢出时的分段胶囊等，即使已在行首端也不跨容器拉出，避免与轮播回弹及阿拉伯语下 LTR 代码块横向滚动冲突）、底部 `UITabBar`（保留 iOS 26 液态玻璃底栏滑选）、`NFSegmentedControl` 分段胶囊（经 `DrawerSwipeExclusionRegistry` 排除）、工作区首页非首类型页（Notes / Whiteboards / Slides 上向内滑由分页器切回上一类型）、列表长按排序（`ReorderDragSession.isActive`）、可编辑输入框与已选中文本的 `SelectableText`（保护选区手柄拖动）、滑块 / 开关、以及任何弹出层（`.sheet`、`.popover`、`Menu`、`NFOverlayCenter` 面板/对话框）。打开任何页面编辑器（笔记 / 幻灯片 / 白板）、幻灯片放映和全屏/编辑页弹层期间完全禁用抽屉拉出（避免左侧偏里一点的返回手势误拉出侧栏；离开白板用顶栏的“<”，抽屉回到列表再开）；宽屏常驻侧栏（iPad / 展开态 iPhone Duo）不受影响。`drawing` 消息收下不用。
    - **玻璃分段胶囊按住滑动（`DesignSystem/SegmentedControl.swift` + `Core/Support/SegmentedControlLogic.swift`）**：工作区首页页面类型筛选胶囊、搜索标签胶囊和设置“外观”开关共用 `NFSegmentedControl`。不滚动时手指落到胶囊内任意位置无需长按、横向拖动 6pt 即可让滑块镜片连续跟手移动（每跨一项触发一次选择触感），**松手时才提交最终项**（与系统标签栏和 iOS 26 分段控件一致，避免拖动中途反复重绘整屏），原有点按与读屏按钮（`.isSelected`）不变；放不下需要横向滚动时，普通拖动照常横向滚动胶囊，从**当前选中滑块**上起手拖动则进入滑选并在手指贴近左右边缘 28pt 内自动滚动、松手提交并滚入视野；置于纵向 `ScrollView` 内（如设置“外观”）时纵向移动超过 6pt 立即失败交还纵向滚动；同样经 `NFCompetingGestureTracker` 解决 SwiftUI 按钮在 `touchesBegan` 抢占导致自定义手势收不到 `touchesMoved` 的问题。静止态外观不变；拖动中在 iOS 26+ 原生路径经 `.nfSegmentLens` 切换为透明交互式 Liquid Glass 镜片并轻微放大（尊重“减弱动态效果”），iOS 17–18 毛玻璃与实色路径维持原貌。阿拉伯语 RTL 由物理坐标统一处理。
    - **工作区首页左右横滑切页（`DesignSystem/WorkspacePagerGesture.swift` + `Core/Notes/WorkspacePagerLogic.swift` + `Features/Notes/NotesHomeView.swift`）**：工作区首页在存在多种页面类型（`filterKinds` 非空）时呈现真正的跟手水平分页器，页序与顶部筛选胶囊一致（All → Notes → Whiteboards → Slides，RTL 自动镜像）：手指往下一页方向拖（LTR 向左 / RTL 向右）滑入下一类型，往上一页方向拖回上一类型；拖动中相邻页内容实时可见，顶部胶囊滑块经 `externalProgress`（`SegmentedControlLogic.thumbSpan(forProgress:slots:)`）与翻页进度同步移动；松手超过约 1/3 页宽或同向轻扫时以弹簧落位并触发一次选择触感，否则弹回。首页（All）往侧栏方向拖时在紧凑布局下于 6pt 失败交还 `DrawerOpenPanGestureRecognizer` 拉出侧栏，在宽屏常驻侧栏（iPad / 展开态 iPhone Duo）下与末页越界一样呈现轻微弹性回弹。点按或滑选顶部胶囊也会驱动分页器做同款弹性滑动（开启“减弱动态效果”时直接切换无滑动）。仅挂载当前页及左右相邻页（跨多页跳转动画期间临时挂载沿途页、结束后卸载），各类型经 `WorkspaceScrollMemory` + `WorkspaceVerticalScrollBridge` 保留各自纵向滚动位置；各页的 AI 输入卡共享同一份草稿与记住的类型选择，翻页或切换类型时自动收起键盘。与纵向滚动、最近编辑横向轮播、每页独立 `ReorderDragController` 长按排序、顶部 `nfFloatingHeader` 滚动边缘效果和底部 `UITabBar` 互不冲突。
    - **聊天行长按（`Features/Sidebar/ChatSidebarRows.swift` + `ChatSessionPreview.swift` + `Features/Shared/ReorderDragUI.swift`）**：侧栏 / 抽屉里的聊天行长按走系统的做法（和“文件”“备忘录”的列表一样）：按住不动弹出系统 `contextMenu`（iOS 26+ Liquid Glass：置顶 / 取消置顶、改名、移到项目、删除）并在上方显示聊天预览（图标 + 标题，下面是最后几条有文字的提问和回答，由 `Core/Sidebar/ChatPreview.swift` 的 `chatPreviewLines` 选取，回答去掉标题 / 引用 / 代码围栏记号，长的截断；历史读不到时只显示标题）；按住后拖动则菜单收起、行被系统提起，进入拖动排序 / 移进项目。这种行用 `.reorderSystemDrag` 代替 `.reorderHandle`：拖动由系统拖放会话（`onDrag` + `reorderContainer` 里的 `onDrop` 代理）驱动，找目标、插入线、投放区高亮、靠边自动滚动和松手后的请求仍是同一个 `ReorderDragController`。拖的是只在本 App 内有效的私有类型（`com.kakumine.notefable.reorder-row`，在 `Info.plist` 的 `UTExportedTypeDeclarations` 声明，不继承任何公共类型，`.ownProcess`），拖到输入框、网页编辑器或别的 App 上不会放下任何内容。预览是 iOS 系统长按菜单自带的呈现方式（平台原生），Android（长按后不拖就松手打开同一个“更多”菜单）和网页没有预览。App 退到后台时未完成的拖动直接作废。聊天行不常驻行尾“…”按钮，点按行为和图标按钮不变；项目行（在可见“…”菜单之外）与工作区页面行同样支持长按 `contextMenu`（页面行使用 `.reorderSystemDrag` 拖动排序）。XCUITest：`mobile/ios/UITests/ChatRowLongPressUITests.swift`。
    - **全局右滑返回与推入过渡（`Core/App/SwipeBackLogic.swift` + `DesignSystem/SwipeBackGesture.swift` + `Features/Notes/NotesWorkspace.swift` + `Features/Settings/SettingsScreen.swift`）**：统一以 UIKit `SwipeBackPanGestureRecognizer`（纵向或反方向 6pt 立即失败交还滚动、RTL 自动镜像为左滑、通过 `NFCompetingGestureTracker` 避免松手误点行按钮）替代原先仅物理边缘 ~13pt 生效的 `UIScreenEdgePanGestureRecognizer`，全面覆盖需要返回 / 关闭的界面：
      - **笔记与幻灯片编辑页**：工作区里打开页面是系统导航式的“推入”（编辑页从行尾滑进来盖住列表，列表往行首让开 30%、压暗 8%，`NotePagePush` 无过冲弹簧 0.36s）。在**编辑栏自身**行首触发带内（笔记 `56pt`、幻灯片 `28pt`，收在幻灯片舞台 32pt 外边距以内，覆盖顶栏、正文与下半屏，兼容手机壳、单手握持以及 iPad / 展开态 iPhone Duo 常驻侧栏分屏）往里滑即可 1:1 跟手拖回列表，拖过栏宽 35%（未往回甩）或速度超过 500pt/s 提交返回，否则弹回；保存失败或仅关掉网页面板时滑回原位。页面内查找开着时优先关掉查找栏、放映中收紧为行首 `24pt` 退放映、向导 / AI 生成 / 导入或网页有可后退历史时松手触发退一步；底部 `NoteEditBar` 经 `.nfExcludeFromHorizontalSwipe()` 排除、被盖住的工作区筛选胶囊自动暂停滑选注册、已滚离起点的横向代码块/表格自动让路；白板页保持禁用防误触。
      - **设置页**：窄屏下二级页（通用 / 个性化 / 方案 / 账号 / 帮助）支持**整屏任意位置**跟手右滑返回设置首页（首页 30% 视差与 8% 压暗，回位后跳过二次淡入防闪烁），设置首页支持整屏跟手右滑关闭设置（透明面板层露出下方主界面配柔和遮罩）；宽屏双栏（iPad / 展开态 iPhone Duo）支持沿行首 `44pt` 跟手滑出关闭设置。有未保存自定义指令 / 头像上传 / 保存删除中时走平滑阻尼橡皮筋并触发拦截提示（晃动未保存操作栏等）；头像裁剪、系统选择器、外观分段滑块与文本输入框自动避让。
      - **全屏网页向导与登录验证码**：独立全屏的 AI 生成、幻灯片向导、PowerPoint 导入支持行首 `44pt` 右滑退一步或关闭；登录弹窗第 2 步（6 位邮箱验证码）支持整屏右滑退回邮箱输入页。开启“减弱动态效果”时直接切换、不跟手。
    - 测试：`Core` 单元测试（`DrawerSwipeLogicTests`、`SegmentedControlLogicTests`、`WorkspacePagerLogicTests`、`SwipeBackLogicTests`）与 iOS 26 模拟器自动化 XCUITest（`mobile/ios/UITests/WorkspaceGestureUITests.swift`、`SwipeBackUITests.swift`，由 PR `ios-ui-tests` 标签触发，覆盖胶囊滑选/点按、首页横滑切页、All 右滑开抽屉、纵向滚动、最近编辑轮播横滑、共享 AI 草稿、设置二级/首页右滑返回、笔记 32pt 行首下半屏右滑返回不拉侧栏及白板防误退）。真机触感、RTL 与 iPad / iPhone Duo 折展手感仍建议在 TestFlight 真机复核。
  - **检索定位**（笔记和白板都用）：笔记结果的 `blockId` 经 `AppRouter.openNote` → `NotesViewModel.openNote(reveal:)`。要打开别的页面时存进 `OpenNote.reveal`，新编辑器第一次加载时在地址后加 `&reveal=`（`noteEmbedUrl`），网页滚到命中的块、白板移到命中的元素；网页进程崩溃后的重新加载不再带。命中的就是开着的那一篇时不保存、不重新加载，经注册的编辑器桥（`revealInEditor` → `NoteEmbedBridge.reveal` → `NoteEmbedScripts.reveal`）调 `notefableEmbed.reveal(id)` 就地定位；网页还没挂上编辑器时这一下什么也不做。
  - 单元测试：`ExportFileTests`（桥消息、拼文件、文件名、ViewModel），`PageKindTests` 的功能表和边缘手势，`NotesViewModelTests` / `NoteIconTests` 的 `reveal`，`NoteEditorTests` 的 `reveal` 脚本和开着的那一篇就地定位，`AppThemeTests` 的地址和 bootstrap。
  - **待验证（只经过编译检查）**：选了画笔后单指画、两指捏合缩放和移动，手的工具下单指移动画布；从屏幕边缘开始画时不返回列表、不拉出抽屉；导出 PNG / SVG / PDF 时“存储到文件”窗口的默认文件名和扩展名、存好 / 取消 / 失败时的提示；编辑器的工具栏在 Home 指示条和键盘上方、不被遮住；深色外观下的画布、工具栏和导出窗口。
- 分区与新建（#168）和工作区 / 侧栏界面与 Android / 网页对齐（[android-native.md](android-native.md) 的对应条款）：`NotesUiState.kinds` / `sections` / `sectionKind(of:)` / `collapsedSections`（`NotesPrefs.collapsedSections`，UserDefaults 的 `notes.collapsedSections`），`NotesViewModel.createNote(parentId:kind:groupId:)` / `toggleSection`，拖动规则 `noteDropRules`（`ReorderDragController.rules`，拖动开始时取一次）和 `dropTargetAt` 的 `zoneAccepts` / `rowAccepts`；界面同步了深色黑曜石色板、页面类型语义色（蓝 / 琥珀 / 紫）、零星标 AI 图标、重做后的侧栏抽屉（最宽 308pt，顶栏带搜索图标，取消旧版 1pt 分隔线、彩色图标徽章、计数胶囊、左侧指示条和抽屉搜索输入框，详见上方“工作区、搜索、设置、抽屉”及下文 #287 节）以及内容优先工作区首页（非空页顶部 `+`/`…` 与类型筛选胶囊 + AI 输入卡，空状态保留快速新建卡片与导入入口）。单元测试：`WorkspaceSectionsTests`。**待验证**（只经过语法检查和 CI 编译，没在模拟器或真机上看过）：抽屉和首页的浅色 / 深色视觉效果、类型筛选栏交互、新建菜单位置、分区折叠与跨分区拖动。
- **原生编辑栏**（约定见 [notes-flow.md](notes-flow.md) 的“原生编辑栏”）：笔记编辑器的书写格式、插入块、块操作由 App 画的编辑栏负责，网页只管正文。
  - **桥**：bootstrap 声明 `canShowEditBar()`；网页的 `editState` / `editMenus` 解析成 `EmbedMessage.editState` / `.editMenus`（不认识的 `context` 当作 none，不认识的格式、颜色丢掉），存在 `NotesUiState.editBar` / `editMenus`；操作经 `NotesViewModel.editCommand` → `NoteEmbedScripts.edit` → `notefableEmbed.edit`（网页会拒绝的 key、超过 2,000 的链接不发）。只收开着的笔记编辑器的消息（白板、幻灯片没有）。
  - **规则在 Core**（`Core/Notes/NoteEditBarLogic.swift`，有单元测试）：`EditBarLayout.make(state, menus:)` 按 `context` 给出滚动区的几组按钮和行尾固定的一个，以及置灰、高亮，和 notes-flow.md 的表逐项相同；界面（`Features/Notes/NoteEditBar.swift`）只照着画。
  - **外观**：一行横向滚动的图标按钮放在一个玻璃胶囊里（`nfGlassBackground`，放得下时胶囊和内容一样宽，放不下铺满并滚动，行尾 24pt 渐隐）；栏后面有一层从透明到页面底色的渐变（`NoteEditBarBackdrop`，像系统栏的滚动边缘效果），iOS 26 的玻璃下面不再透出正文的字，行尾是不随着滚动的玻璃圆“收起键盘”（选中块时是玻璃胶囊“完成”）；控件高 44、左右 16、间距 8，宽窗口最宽 560 并居中。生效的格式是蓝图标加浅色圆底，做不了的变淡；缩进、撤销 / 重做在从右到左的界面里镜像；AI 入口是角色图标（选中文字 / 块时带“Ask NoteFable”）。
  - **菜单和弹层**：“类型”“颜色”是系统原生 `Menu`（`NFMenu`，当前项打勾，颜色分文字色 / 背景色两段，没有色块），胶囊不放进 `NFGlassContainer`；“＋”是带搜索的 `.nfSheet`（按 `group` 分组，标题、组名、斜杠菜单的检索词都能搜，没有结果显示 No results；每次打开都重新要菜单内容），“链接”是 `nfDialog`（预填现有地址，有链接时多一个 Remove link）。列表和对话框打开时网页失焦、编辑栏收起；关掉时（选了、取消、划走都一样）先把第一响应者还给 WebView，选了的再发操作。菜单内容在编辑栏第一次出现时要一次（`edit({action:"menus"})`），换界面语言后隔 1.2 秒再要一次，换编辑器就清掉。
  - **位置和键盘**：`NoteEditBarHost` 是盖在 WebView 上的一层，贴着 WebView 的底边、留 8pt；键盘出来时系统已把编辑区让到键盘上面，没让的时候用 `KeyboardObserver.shared.inset(below:)` 自己躲开。不给 WebView 的滚动视图加 `contentInset`。显示时把挡住的高度 60（8 + 44 + 8）经 `notefableEmbed.editBar(height)` 告诉网页，隐藏时是 0。点编辑栏不抢第一响应者；“收起键盘”发 `blur` 并调 `webView.endEditing(true)`。
  - **什么时候不显示**：`context` 是 none（打开页面内查找时先让正文失焦，查找框打字时就是 none）、不是笔记、放映中、盖着向导 / AI 生成 / 导入时不显示（网页报来的状态留着）；换编辑器、网页重新 `ready`、网页进程重启时状态回到 none，等网页再报。
  - **笔记页面上去掉系统的表单辅助栏（∧ ∨ ✓）**（`Features/Notes/NoteEditorInputAccessory.swift`）：编辑页决定藏不藏（`NoteEditorScreen` 的 `hidesInputAccessory`）：笔记页面、不在放映、没盖着向导 / AI 生成 / 导入，而且网页没报 `focusedInput` 时藏（键盘上方是编辑栏）；网页说焦点在正文以外的输入框（AI 面板等）时还给系统，白板、幻灯片、离开编辑页（`onDisappear`、停靠）也还回去。一开始就藏，第一次点进正文时系统的那条不会先闪一下；反过来点进 AI 面板的输入框时，系统的辅助栏在网页报到之后才出现。控制器记着要的状态（`setInputAccessoryHidden`），WebView 后建好时 `attachView` 再用。编辑器用 `WKWebView` 的子类 `NoteEditorWKWebView`（`hidesInputAccessory` 为真时 `inputAccessoryView` 返回 nil）；另外在 `scrollView.subviews` 里按类名前缀 `WKContent` 找到内容视图，把它那个类的 `inputAccessoryView` 读取方法换一次：关联对象标着“藏”的实例返回 nil，其它照旧调原实现（标记跟着子类上记的状态同步，键盘开着就 `reloadInputViews` 马上换）。不换 isa、不写死私有类名，找不到就什么也不做。
  - **截图场景** `editor-editbar`：替身编辑页报一个“正文里有光标、加粗和斜体生效”的状态并回答菜单内容，编辑栏贴着底部安全区（不弹键盘）。
  - **待验证（CI 编译、Core 单元测试和模拟器截图（`editor-editbar`，不弹键盘）通过，没在真机上跑过）**：辅助栏是否真的没了、编辑栏是否跟着键盘升降、从编辑栏打开系统菜单时键盘和选区是否保留、“＋”和链接关掉后插入 / 加链接是否落在原来的位置、键盘会不会回来（WebKit 不一定为程序给的焦点重新开始输入，回不来时光标和编辑栏留着、要再点一下正文）、iPad 浮动 / 分离键盘和外接键盘下的位置。
- 幻灯片与笔记一键放映和 Android 相同（[android-native.md](android-native.md) 的对应一条，规则见 [slides.md](slides.md#原生应用android--ios)）：笔记和幻灯片“…”菜单都显示放映（`notePageSupportsPresentation`，复用 `slides_present`），幻灯片另显示四种导出（`NotePageMenu` 的 `onSlides` → `NotesViewModel.sendSlidesCommand`，经 `notefableEmbed.slides(...)`），分享对话框不显示“包含子页面”（`NoteShareDialog.kind`），桥的 `canPresent()` / `canSaveFile()`。放映：`presentation` start 时 `NotesUiState.presenting`，编辑页收起顶栏、隐藏状态栏、`isIdleTimerDisabled`（常亮），`App/OrientationLock.swift`（`AppDelegate` 的 `supportedInterfaceOrientationsFor`）锁横屏；平时只允许竖屏（`Info.plist` 声明了横屏，供放映使用）；笔记放映里点击“另存为幻灯片”后先结束放映再经 `openPage` 刷新列表并打开新建幻灯片。导出：和白板走同一条路（上面白板一节的“导出的文件”：`Core/Notes/ExportFile.swift` 的 `ExportFileAssembler` 拼临时文件，`NotesUiState.exportFile` 交给编辑页的 `.fileExporter`）。单元测试：`SlidesBridgeTests`、`PageKindTests`。**横屏放映、常亮、文件导出都只经过 Linux 容器的 `swift test` 和 CI 编译，没在模拟器或真机上验证。**
- AI 生成幻灯片（#150，规则见 [slides.md](slides.md#ai-生成幻灯片) 和 [android-native.md](android-native.md#ai-生成幻灯片)）：聊天“＋”菜单（`ChatAttachMenu`，“整理成笔记”旁的“生成幻灯片”，同可见/禁用规则）与笔记“…”菜单（仅笔记，“画成图”后的“生成幻灯片”；编辑器内 AI 面板按钮由网页自带）继续打开单幻灯片向导（`SlidesWizardScreen`）。工作区统一 AI 生成（#254 / #263，规则见 [notes-flow.md](notes-flow.md#工作区统一-ai-生成254)）覆盖工作区首页与空状态的精简实色输入卡 `WorkspaceAiEntryView`（All 下类型菜单记住上次选择，单类型下锁定为纯说明，空输入禁用发送键）、抽屉底部“＋”菜单与 `accessibilityActions`、项目行 / 页面行 `NewPageMenuAnchor` 以及笔记 / 白板 / 幻灯片三个分区的 `NotesSectionHeading` 菜单（全部使用 `AppIconView` 零星标），经 `NoteEmbedScripts.bootstrap` 声明的 `canShowAiGenerate()` 与 `Features/Notes/AiGenerateScreen.swift`（`AiGenerateOverlayLauncher` / `AiGenerateScreen`）复用常驻 `NoteEditorPool` 加载 `/note-embed?warm=1`（宽窗口 iPad / iPhone Duo 自动居中弹窗、窄窗口全屏），支持边缘返回调用 `aiGenerate({action:"back"})`、`busy` 保活、`openPage`、`pagesChanged`、`usageLimit`、`storageLimit`。单元测试：`SlidesBridgeTests`、`AppThemeTests`、`WorkspaceSectionsTests`；SwiftUI 界面经语法检查与 CI 编译验证，iPhone / iPad（竖屏、横屏、多任务窗口）/ iPhone Duo（双屏、折展、Split View）交互、液态玻璃视觉与截图待 macOS CI（`ios-screenshots`）及 TestFlight 真机实测。
- AI 的页面提案卡片（#158，网页 `page-proposal.tsx`）不分页面类型：笔记、白板、幻灯片的编辑 / 新建提案是同一张卡片，改动的文字和缩略图由服务端各类型的适配器做好（`src/lib/page-ai/types.ts`），卡片照着画。对应的代码：
  - 解析在 `Core/Chat/Activity.swift`：`pageKind`（缺了或不认识按笔记）、`autoApplied`、`undoable`、`status` 多了 `undone`；新建提案的 `parentId` / `parentTitle` / `changes`；改动的 `op` 是 `ProposalOp`（多了 add / update / move / reorder，不认识的按 update），`target`（`ProposalChangeTarget`：第几张幻灯片、白板的元素）、`beforeImage` / `afterImage`（只收本站的相对地址，别的当没有）。仍然要求 `proposed.blocks` 是数组（服务端总给空数组）。
  - 白板提案里服务端拼的英文说明和新白板的概要在显示时翻译（`Core/Chat/WhiteboardProposalText.swift`，见 [i18n.md](i18n.md#字典编辑器与表情集成)）。
  - 文案在 `Core/Chat/ProposalCopy.swift`：标题（编辑都是“对“…”的修改建议”，新建按类型）、读屏名（笔记 / 页面）、主按钮（应用 / 创建笔记 / 创建白板 / 创建幻灯片）、徽标（自动应用的写“已自动应用 / 已自动创建”，另有“已放弃”“已撤销”）、改动的小标题（笔记的第几块 / 开头，幻灯片第几张，白板元素的文字或个数，别的类型没有对象时只写操作）、子页面的“位于“…”中”。
  - 撤销是 `ProposalStore.undo`（`POST /api/proposals/:id/undo`，`ProposalApi.undo` 读回 `page` 或移进回收站的 `ids`）。卡片显示的状态（`stateOf`，网页 `useProposalState`）：服务端说已放弃 / 已撤销的以服务端为准；服务端说已应用的，只用本机的撤销中、已撤销和撤销失败（还是“已应用”，带原因）；没处理的用本机的。“撤销”键在服务端说能撤销（`undoable`）或刚在这台设备上应用过时出现，撤销中转圈；失败显示服务端原句（系统文翻译）或“无法撤销这项修改。”。撤销编辑提案后和应用后一样刷新页面列表、把恢复后的页面交给开着的编辑器（`pageUpdated`）；撤销新建提案后 `NotesViewModel.onPagesTrashed` 先从列表拿掉移进回收站的页面（含子页面）、关掉开着的那篇，再刷新（`AppEnvironment.onProposalChange`）。应用 / 放弃 / 撤销被拒、而错误响应带着提案的最终状态（`status`）时，卡片换成那个状态，不显示错误（`ProposalException.finalStatus`，和网页、Android 相同）。
  - 界面在 `Features/Chat/Answer/ProposalCard.swift`：按钮行待确认是“应用 / 放弃”，已应用是“打开笔记 / 打开页面” + “撤销”，撤销过的编辑提案还能打开，撤销过的新建提案写“这个页面已移到回收站。”。画布提案（白板 / 幻灯片）在展开后的卡片正文顶部附带“查看预览”（`Lucide.eye`，零星标），点击通过 `AppRouter.openProposalPreview` 以自适应 `.sheet`（`Features/Chat/Answer/ProposalPreviewSheet.swift`，兼容 iPhone / iPad / iPhone Duo 折展与分屏）打开独立 `WKWebView` 加载 `/note-embed?proposal=<id>&lang=…&theme=…`（`NoteFableApi.proposalPreviewUrl`）展示改前/改后可视化预览与变更摘要。缩略图改前、改后并排（最高 176，红 / 绿边框），地址只给提案的主人，只收 `/api/proposals/<id>/image?change=<n>&side=before|after` 这一种写法（`Activity.isProposalImagePath`，Android 同），经 `RemoteImageLoader` 带 App 的 Cookie 读，读到之前按 16:9 留底色。撤销中和网页一样算已处理：徽章还是“已应用”，不显示“应用 / 放弃”，编辑提案的“打开…”还在（新建的页面要进回收站，不给）。
  - 报告 AI 内容：`Core/API/ReportApi.swift` 的 `ReportTarget`（回答 `messageId`、提案 `proposalId`、页面 `pageId`，请求体里只放一个）、`Core/Account/ReportModel.swift`、`Features/Chat/Answer/ReportDialog.swift`（`.reportDialog(_:isPresented:)`；标题和说明回答是 `report_title` / `report_help`，提案和页面是 `report_ai_content` / `report_ai_help`）。卡片标题行最右的旗子报告这个提案；页面“…”菜单在 `NotePageSummary.aiUpdatedAt` 不是 nil 时有“报告 AI 内容”（`notePageReportable`）。编辑器里网页的 AI 面板应用的修改不经原生，所以这一项要等页面列表下次刷新（回到列表、重新打开）才出现。
  - 单元测试：`ActivityTests`（新字段、对象、缩略图地址、旧提案的默认值）、`ProposalCopyTests`、`ProposalStoreTests`（撤销、状态优先级、undo 和报告的请求体）、`AccountModelsTests`（报告提案 / 页面）、`NotesApiTests`（`aiUpdatedAt`）、`NotesViewModelTests` / `AppEnvironmentTests`（移进回收站的页面）。卡片、报告窗口和菜单项只经过语法检查和 CI 编译，没在模拟器或真机上看过。
- 画成图（#153，规则见 [chat-flow.md](chat-flow.md#画成图draw-as-diagram)）：接口和任务在 `Core/API/DiagramApi.swift`（`DiagramApi` 发 `POST /api/pages/diagram`，超时和「整理成笔记」一样 320 秒；422 `diagram_invalid` 的 Mermaid 原文用 `DiagramInvalidError` 带出来；429 `usage_limit` 保留 `usageLimitTier`；`DiagramStore` 按 `DiagramSource.key` 存任务，每个任务一个 UUID 当 `clientRequestId`，重试沿用，`forgetFinished` / `clearJobs` 忘掉；建好后 `created()` 让 `AppEnvironment` 刷新页面列表）。导航在 `AppRouter`：`drawDiagram`（回答“…”菜单，`AnswerActions` 里只给已入库的回答）、`drawDiagramFromNote`（笔记“…”菜单，`NotePageMenuActions.onDrawDiagram`，只给笔记；已有任务直接重开，否则先 `NotesViewModel.flushBeforeServerRead`，存不上提示 `err_save_draft`、不开始，同页防重入）、`retryDiagram`、`closeDiagram`、`openDrawnDiagram`（`NotesViewModel.showCreatedPage` 先放进列表并展开父笔记，再打开白板）。进度窗口 `Features/Shared/DrawDiagramDialog.swift` 挂在 `RootView`（`router.diagramSource`），图标 `Lucide.workflow`，游客撞 429 上限时在窗口内显示 `GuestLimitPrompt`。单元测试 `DiagramTests`（请求的形、错误显示、一个素材一个任务、重试同一个 ID、关窗口忘掉、换身份不留结果、先保存再开始、打开白板）和 `SVGPathDataTests` 的图标路径。窗口和菜单项只经过语法检查和 CI 编译，没在模拟器或真机上看过。

**功能规则不在本文重复**：后台生成、附件、使用上限、回答导出、笔记、搜索跳转、头像等规则以 [android-native.md](android-native.md) 为准，本文只写 iOS 特有的结构和差异。改了三端必须一致的部分（功能范围、入口、文案和术语、数据与编辑器能力、品牌色和角色形象），另一端和网页要在同一个任务里一起改；只改 iOS 的原生部分（材质、导航容器、手势、动效、弹层呈现）时不动 Android 和网页（见 `AGENTS.md`）。

## 现状

代码通过了能做的检查；第一个 TestFlight 构建 2026-11-24 已装到真机（[ios.md](ios.md)），界面还没有逐项验收：

| 部分 | 验证方式 | 状态 |
| --- | --- | --- |
| `Core/`（网络、接口、解析、ViewModel） | Linux 容器里 `swift test`，以及 CI 的 macOS `swift test` | 867 项单元测试（70 个测试文件，大部分移植自 Android 的单元测试） |
| `DesignSystem/`、`Features/`、`App/`（SwiftUI / UIKit） | CI 的模拟器无签名构建，以及 PR 带 `ios-screenshots` 标签时的模拟器截图（`ios-pr.yml`：iOS 26 / iOS 18 / iOS 27：浅色拍全部场景，深色、阿拉伯语 RTL 与“降低透明度”各拍关键场景） | 能编译，截图供人工验收；手势、键盘、WebView 交互需在真机（TestFlight）上验 |

Google 登录：Google Cloud 里给 `com.kakumine.notefable` 登记的 iOS OAuth 客户端是 `NoteFable-iOS`，客户端 ID 写在 `Config/NoteFable.xcconfig` 的 `GOOGLE_IOS_CLIENT_ID` / `GOOGLE_IOS_REVERSED_CLIENT_ID`（不是密钥，会打进安装包；留空时登录窗口只有邮箱验证码）。服务端校验的 audience 仍是 Web 客户端 ID（`serverClientID`）。

上线前还缺：

- **真机验证**。TestFlight 构建已能装到 iPhone；按 [android-native.md](android-native.md) 的各节核对三端必须一致的部分（功能、入口、文案、数据与编辑器能力、品牌色和角色形象），外壳手感待在 iOS 26+ 的 iPhone 上按验收标准实测（Tab 栏按住滑动与折射、顶栏按压高光、抽屉跟手、输入框随键盘不跳；浅色 / 深色 / 降低透明度下可读）。宽屏自适应侧栏在 CI 仅覆盖 iPad 竖屏（浅色 / 深色 / 阿拉伯语 RTL / 降低透明度，含常驻展开与手动收起）；iPad 横屏、多任务窗口缩放、Split View 以及 iPhone Duo 双屏与折展切换尚待真机或本地 Mac 模拟器验证。预计会有一批细节要修。
- **Sign in with Apple**。生产服务端已配置；服务端配置齐全时登录弹窗显示原生 Apple 按钮。服务端绑定一次性授权码和设备 nonce，按 Apple 账号 ID 延续同一账户。Apple 登录入口在 iOS；网页与 Android 继续提供原有登录选项。真机仍需验收。
- **购买**。设置按当前窗口宽度切换单栏或侧栏加详情两栏，选中项和设置草稿跟随同一份状态。方案卡片显示店面月价，可购买、恢复及打开 App Store 订阅管理。购买、续费、退款都由服务端验证并同步，见 [billing.md](billing.md)。TestFlight 与 App Review 的 Apple 签名沙盒购买由服务端直接核验并同步，见 [deployment.md](deployment.md)。
- **通用链接**。`Support/NoteFable.entitlements` 声明了 `applinks:app.notefable.com`，网站已提供 `public/.well-known/apple-app-site-association`（仅匹配 `/c/?*` 分享链接，由 `next.config.ts` 返回 `Content-Type: application/json`），待真机实测验证。
- **第三方 AI 数据共享同意（指南 5.1.2(i)）**。默认未同意（存在设备 `UserDefaults` 的 `notefable.ai_consent.v1`）。首次触发任意 AI 功能（聊天发送 / 重生 / 编辑重发、生图、整理成笔记、画成图、AI 生成、幻灯片向导，以及内嵌 `/note-embed` 网页编辑器里的页面 AI 助手与生图）前弹出 `AiConsentSheet`，明确告知数据将发给 OpenAI、Anthropic 或 DeepSeek 并附隐私政策链接，提供「同意并继续」与「暂不使用」；用户可在「设置 → 通用」随时开关撤回。未同意期间原生请求带 `X-NoteFable-AI-Consent: denied` 头、内嵌 WebView 带 `notefable_ai_consent=denied` Cookie，服务端除硬性拦截第三方 AI 接口（返回 403 `ai_consent_required`）外，还会跳过面向 OpenAI 的语义搜索索引与向量检索（保留本地关键词搜索）。

## 结构

```
mobile/ios/
  project.yml            XcodeGen 工程定义（版本号在这里；.xcodeproj 不进仓库）
  Package.swift          只用来单独编译、测试 Core
  Config/  Support/      xcconfig、Info.plist、entitlements、PrivacyInfo.xcprivacy
  scripts/               core-check.sh（Linux 容器里编译 / 测试 Core）、ci-core-tests.sh（CI 上跑 Core 测试）
  NoteFable/
    App/                 @main 入口
    Core/                不依赖 SwiftUI / UIKit：网络、接口、DTO、解析、ViewModel
    DesignSystem/        Sm 颜色、Lucide 图标、角色形象、玻璃外壳、按钮 / 对话框 / 菜单 / 底部抽屉 / 提示
    Features/            各界面（Root、Chat、Sidebar、Search、Notes、Account、Settings、Shared）
    Resources/           Assets.xcassets、17 种语言的 Localizable.strings
  Tests/NoteFableCoreTests/
```

分层规则：

- **Core 只 import Foundation**（加 `Observation` 和 swift-markdown，以及按 `#if canImport` 条件导入的 `CoreGraphics` / `FoundationNetworking`），所以能在没有 Mac 的机器上用 Linux 的 Swift 编译和测试。SwiftUI、UIKit、WebKit、Photos、GoogleSignIn 只出现在 `DesignSystem/`、`Features/`、`App/`。Core 需要平台能力的地方留接口，由界面层装上：Google 登录（`AppEnvironment.requestGoogleIdToken` ← `GoogleSignInBridge`）、表情字形判断（`emojiGlyphSupported` ← `EmojiGlyphs`）、页面编辑器（`NoteEditorBridge` ← `NoteEditorWebView`）。
- **Core 的源码直接编进 App 模块**（不是单独的包），所以类型都是 internal；`Package.swift` 只是为了测试把同一批文件当成一个库来编译。
- **ViewModel** 是 `@MainActor @Observable final class`，状态是一个值类型（`ChatUiState`、`NotesUiState`…），依赖从初始化参数注入，时间用注入的 sleep / clock，所以测试不真等。
- **依赖装配**在 `Core/App/AppEnvironment.swift`（接口、ViewModel、各种 Store 都在这里创建一次），**导航**在 `Core/App/AppRouter.swift`（抽屉、`selectedTab: AppTab`、设置、登录、打开页面 / 聊天、处理外部链接）。界面只从环境里取这两个对象：

  ```swift
  @Environment(AppEnvironment.self) private var app
  @Environment(AppRouter.self) private var router
  ```

- **浮层与底部弹层**：模型、回收站使用包装在 `.nfSheet` 里的系统 `.sheet`（Fitted 与 Medium/Large detent，iOS 26+ 保留系统 Liquid Glass，iOS 17–18 使用 `.regularMaterial`，降低透明度时使用实色底）；动作菜单使用系统原生 `Menu`（自己带玻璃底的按钮放在 `GlassEffectContainer` 外侧），回答“…”（`AnswerActions`）和输入栏“＋”（`ChatAttachMenu`）用 `NFIconMenu`，页面“…”（`NotePageMenuButton`）同样是系统原生 `Menu`，带搜索栏的选择器（`LanguageMenu`、`EmojiPicker`）使用原生 `.nfPopover`（紧凑宽度下 `LanguageMenu` 与 `EmojiPicker` 自适应系统 `.sheet`，宽窗口及选项条弹窗呈现原生 `.popover`）；居中对话框与全屏面板（设置 / 登录 / 幻灯片向导 / 添加页面 / 项目设置）注册到根视图及各层 `.nfOverlayHost()` 的 `@Observable NFOverlayCenter`（面板 < 对话框）；提示条（`ToastHostModifier`）画在不拦截触摸的独立 `ToastOverlayWindow`（`windowLevel = .normal + 10`，和根视图同一个场景、同样大小）上，浮在系统 `.sheet` 和底部 Tab 栏之上，摆放见下面的 `NFBottomChrome`。
- **玻璃外壳**的共用部件在 `DesignSystem/LiquidGlass.swift` 和 `GlassChrome.swift`，界面层不自己判断系统版本和“降低透明度”：
  - `NFChromePath`（`resolve(reduceTransparency:forceSolid:)`、`primaryInk` / `secondaryInk`）和环境值 `nfChromePath`：三条渲染路径的唯一判断；小块玻璃上的字和图标在原生路径用系统的 primary / secondary，其余用 `Sm.text` / `Sm.muted`。
  - `nfForceSolidChrome`：调试 / CI 强制走实色（`-NFForceSolidChrome YES`）。
  - `nfWindowFrame`：根视图（`.toastHost`）量出的整个窗口的 frame，含容器安全区。
  - `NFChromeMetrics`：iOS 26 工具栏的尺寸（栏高 56、玻璃控件 44、左右 16 / 编辑页 12、间距和容器间距 8、组内按钮宽 40、非原生路径的控件阴影）。
  - `NFGlassStyle` + `.nfGlassBackground(_:in:solidFill:tint:stroke:)`：任意形状的玻璃底（regular / clear / interactive），按路径换成毛玻璃或实色加描边。
  - `.nfPopover(...)`：原生 `.popover` / 自适应 `.sheet` 包装（统一注入方向、Locale、`nfDismiss` 与覆盖宿主）。
  - `NFMenuIcons` / `NFMenuLabel` / `NFMascotMenuLabel`：把 Lucide 矢量图标或角色图标渲染为模板位图用于系统原生 `Menu`。
  - `NFMenu` / `NFIconMenu` + `NFMenuSection` / `NFMenuItem`（`DesignSystem/NFMenu.swift`）：操作菜单的统一写法。菜单写成数据（标题、副标题、Lucide 图标、红字、开关 `isOn`、能不能点 `isEnabled`、点了不收起 `keepsMenuOpen`，可以用 `if` / `for`），外观全部交给系统 `Menu`（iOS 26+ Liquid Glass、iOS 17–18 系统菜单、辅助功能跟系统）。动作在菜单收起后执行，里面可以直接弹对话框或 `.fileExporter`。新加的菜单用它，已有的手写系统 `Menu`（侧栏、顶栏“…”、页面“…”、工作区）加项时照原样写、要大改时再迁过来；系统菜单没法由程序打开，所以没有对应的截图场景。
  - `NFGlassContainer`：iOS 26+ 外面包一层 `GlassEffectContainer`，更早的系统原样放。
  - `.nfFloatingBar(edge:alignment:spacing:systemBar:content:)`：iOS 26+ 用 `safeAreaBar`（`systemBar: false` 时也用 `safeAreaInset`），更早用 `safeAreaInset`。
  - `.nfBarBackdrop(_:solidFill:divider:)`：浮动栏自己那块的底：原生路径透明（交给滚动边缘效果），毛玻璃 `Material.bar`，实色 `solidFill`；后两种伸进安全区，可在内侧加细线。
  - `.nfFloatingHeader(edge:solidFill:divider:spacing:systemBar:content:)`：`nfFloatingBar` + `nfBarBackdrop` + 铺满宽度，浮动栏的默认写法。
  - `.nfGlassCapsule(_:solidFill:stroke:)`：不是按钮的玻璃胶囊（菜单的触发框、分段轨道、检索框）。
  - `.nfChromeShadow(_:radius:x:y:)`：只在非原生路径画的阴影（原生路径只把颜色换成透明）。
  - `NFGlassIconButton`：可交互玻璃圆按钮（原生路径不另加缩放和阴影）。
  - `NFGlassGroup` / `NFGlassBarButton`：相邻几个按钮共用一个可交互玻璃胶囊（iOS 26 工具栏分组）；组里的按钮自己不带玻璃，可设颜色和“开着”的圆底。
  - `.nfTabBarHidden(_:)`：收起 / 显示底部标签栏，含 iOS 26 降低透明度下的显隐修复；`NFTabBarMinimize` + `.nfTabBarMinimize(_:)`：iOS 26+ 的 `tabBarMinimizeBehavior`，更早的系统不做事。
  - `.nfSheet(isPresented:detents:…)`（`NFSheetDetents`：`fitted` / `mediumAndLarge`）：系统 `.sheet`，Fitted 的高度最多到窗口高的 88%（不低于 260）。
  - `NFGlassTabIcons`：把 Lucide 路径画成模板图片给 `TabView` 用。
  - `NFBottomChrome` + `.nfReportsBottomChrome(_:)`：各标签页报告窗口底部被标签栏、浮动底栏和 Home 指示条挡住多少，提示条据此摆放（计算在 Core 的 `toastBottomClearance`，单元测试 `ToastClearanceTests`）。

### 和 Android 的对应

类型、函数、文件名尽量和 Kotlin 端相同，方便对照着改：

| Android（`mobile/android/app/src/main/java/com/kakumine/notefable/`） | iOS（`mobile/ios/NoteFable/`） |
| --- | --- |
| `data/NoteFableApi.kt`、`Dto.kt`、各 `*Api.kt` | `Core/API/`、`Core/Models/` |
| OkHttp + CookieJar | `Core/Networking/`：`URLSessionTransport`、`PersistentCookieJar`（Cookie 存在 Application Support 的 `cookies.json`）、`IdentityGate` |
| `ui/ChatViewModel.kt`、`NotesViewModel.kt`、`SidebarViewModel.kt`… | `Core/Chat/ViewModel/`、`Core/Notes/`、`Core/Sidebar/`、`Core/Search/`、`Core/Account/` |
| `ui/Theme.kt`（`Sm`）、`Lucide.kt`、`Mascot.kt` | `DesignSystem/` |
| `ui/NoteFableRoot.kt`、`MainActivity.kt` | `Features/Root/RootView.swift`、`App/NoteFableApp.swift` |
| `ui/ChatScreen.kt`、`AttachUi.kt`、`TurnActions.kt`… | `Features/Chat/` |
| `ui/AssistantTurn.kt`、`AnswerMarkdown.kt`、`ChatActivity.kt`… | `Features/Chat/Answer/` |
| `ui/NotesUi.kt`、`NoteEditor.kt`、`NotePageMenu.kt` | `Features/Notes/` |
| `ui/SettingsDialog.kt`、`AccountUi.kt`、`SignInDialog.kt`… | `Features/Settings/`、`Features/Account/` |
| `res/values*/strings*.xml` | `Resources/<语言>.lproj/Localizable.strings`（生成） |
| `assets/*.json` | 同一份文件，`project.yml` 直接引用 Android 的 `assets/` |

### iOS 上换了做法的地方

| 功能 | Android | iOS |
| --- | --- | --- |
| Markdown | multiplatform-markdown-renderer | swift-markdown 解析（`Core/Chat/MarkdownDocument.swift` 转成自己的块结构），界面逐块渲染，流式时只重画最后一块 |
| 数学公式 | latex-renderer + KaTeX 字体 | SwiftMath（`MTMathUILabel`）；行内公式渲染成图片按基线嵌进文字。认公式的规则（`MathMarkdown.prepare`）两端相同 |
| 回答里选字引用（“问 NoteFable”） | 自定义选择菜单 | 不可编辑的 `UITextView`，在系统选择菜单最前面加一项 |
| 输入框粘贴图片 | `BasicTextField` 的 `contentReceiver` | `UITextView` 子类重写 `paste` |
| 选文件 / 照片 / 拍照 | 系统选择器 | `PhotosPicker`、`fileImporter`、`UIImagePickerController` |
| 保存生成的图片 | MediaStore | `PHPhotoLibrary`（只申请“添加”权限） |
| 页面编辑器 | `WebView` + `addJavascriptInterface` | `WKWebView` + `WKScriptMessageHandler`；用落盘的默认数据存储（网页的本地草稿和 Android 一样跨 App 重启保留），每次加载前把它的 Cookie 换成 App 的（所有编辑器排成一条链依次换） |
| 外观（跟随系统 / 浅色 / 深色） | `Sm` 按当前色板取值；偏好在 SharedPreferences `app_theme` 的 `theme` | `Sm.*` 和 `Color(light:dark:)` 是 UIKit 动态颜色，跟着所在界面的外观自己换（`DesignSystem/Theme.swift`；UIKit 视图用 `SmUI`）。偏好（`Core/Support/AppTheme.swift` 的 `AppThemeStore`）存在 UserDefaults 的 `app_theme.theme`；`NoteFableWindow` 用 `preferredColorScheme` 并把每个窗口的 `overrideUserInterfaceStyle` 定成浅色 / 深色，“跟随系统”时不指定。画成图片的公式按浅色、深色各画一张 |
| 编辑器的外观 | 地址的 `theme=`、`NoteFableNative.theme()`、`notefableEmbed.theme(value)` | 相同的三处（`NoteEmbedScripts.bootstrap` / `.theme`，`NoteEmbedBridge.pushTheme`）：只传算好的 `light` / `dark`，变了就地推送、`ready` 后再推一次。`WKWebView` 自己不画底（透明），网页画出来之前露出编辑页的底色，深色下不会先白一下 |
| 笔记导出 Markdown | SAF `CreateDocument` | 页面“…”菜单 → 先让网页保存（存不上就不导出）→ `GET /api/pages/:id/export` → 系统的“存储到文件”（`.fileExporter`，UTF-8 的 `.md`，与下载对话共用 `MarkdownExportDocument`）。规则在 `Core/Notes/NoteIO.swift` 和 `NotesViewModel.exportPage` |
| 笔记导入 Markdown | SAF `OpenMultipleDocuments` | `fileImporter`（可多选；`Features/Notes/NoteMarkdownIO.swift`）：带访问权限的地址逐个申请、用完就还，iCloud 里没下载的由 `NSFileCoordinator` 等它下载。发请求前按 20 个 / 每个 1 MiB / 合计 4 MiB / 扩展名查一遍（`noteImportProblem`），读完按实际要发的文字和 JSON 请求体再查一遍（`noteImportPayloadProblem`，`groupId` 也算在内）。没有项目时直接导入（请求体不带 `groupId`）；至少有一个项目时本机检查通过后先显示“Import to”对话框（`NotesViewModel.beginImport` 决定，`NoteImportTargetDialog`，用“移到”窗口同一套 `.nfDialog` / `NFOptionRow`）：第一项 “No project”，后面按项目顺序，点一项就导入到那里（带 `groupId`），“Cancel” 不导入。`POST /api/pages/import` 后合并进列表并打开第一篇 |
| 首页封面与侧栏重命名 | `NotesUi.kt`、`NoteFableRoot.kt`、`ChatRecentNotes.kt` | 同源对照实现：`NoteCovers` + `NoteCoverBanner` 在 `NotesHomeView`（最近编辑横向卡）和 `ChatRecentNotes`（卡片顶部封面条）渲染封面；`NotesDrawerBody` 的页面行与收藏行长按菜单（`.contextMenu`）提供重命名（未锁定时），由 `NotesViewModel.renamePage` 冲洗草稿后调用 `PUT /api/pages/:id/title` 并通过 `notifyPageUpdated` 同步给 `WKWebView` 缓存；`/note-embed` 编辑器同步获得 `/table of contents` 实时目录块 |
| Google 登录 | Credential Manager | GoogleSignIn SDK |
| 系统分享接收 | `MainActivity` 的 `ACTION_SEND` / `ACTION_SEND_MULTIPLE` | 独立扩展 `NoteFableShareExtension`（`ShareExtension/ShareViewController.swift`）把内容写入 App Group（`group.com.kakumine.notefable`）共享目录（`ShareInboxStore`），尝试经 `extensionContext.open` 打开 `notefable://share?id=…`；若系统拒绝直接拉起主 App，则展示已保存勾标后收起，用户回到 NoteFable 时由 `AppRouter.consumePendingShares` 按顺序自动取走全部待处理分享 |
| 返回键 | 系统返回键、预测性返回 | 没有返回键：抽屉、面板、编辑页用边缘滑动或各自的关闭按钮（白板页没有边缘返回，用顶栏的“<”） |

设置里的“图标”和 Android 一样先存在本机（`UserDefaults` 的 `app_icon.icon`，`AppIconStore`），登录时随账号同步（`Core/Support/AppIconSync.swift`，Android `AppIconSync.kt` 的移植；`AppEnvironment.start()` 跟着登录状态读，`Features/Settings/AppIconSettings.swift` 打开时读、选了以后送；图标属于哪个账号和待发送存在 `UserDefaults` 的 `app_icon.owner` / `app_icon.pending`，退出登录 / 删除账号后由 `AppEnvironment.onSignedOut` 调 `forgetAccount`），规则见 [image-flow.md](image-flow.md) 的“设置里的图标”。单元测试 `AppIconSyncTests`。

### 和 Android 行为不同的地方

- **添加文件或照片**：iOS 没有合在一起的系统选择器，点了先出“照片图库 / 拍照 / 选取文件”三项，再打开对应的系统界面。
- **回答里选字**：一段一个文字视图，选区不能跨段；还在流式输出的回答不能选（用普通文字渲染，为了速度）。
- **回答“…”里的“存到笔记”**：系统菜单点了就收起，所以存好后用提示条说一声，再打开菜单时这一项是 ✓ 并多出“打开已保存的笔记”；失败的原因显示在操作行下方（网页和 Android 的菜单保存时不收起，进度和结果显示在菜单里）。“下载对话”同理：读取期间弹“正在下载…”的提示条。
- **输入栏“＋”**：系统原生菜单（网页手机宽度和 Android 是底部抽屉），项目、副标题和可用规则相同。
- **下载会话**：用系统的“存储到文件”（`.fileExporter`）；下载途中 App 被杀不会像 Android 那样恢复。
- **保存生成的图片**：存进相册后只提示“已保存”，不打开图片。没有权限时提示去“设置”里允许。
- **页面里的文件**：下载到临时目录后打开分享面板（存到“文件”或用别的 App 打开），不是直接存进下载目录。
- **撞到上限时的提示**：游客显示登录提示。已登录的免费用户在开放 App Store 购买时可以跳转到设置的方案页。页面编辑器 WebView 里的 AI 面板或工作区 AI 生图撞 429 `usage_limit` 时，bootstrap 声明 `canShowUsageLimit()`，接收 `EmbedMessage.usageLimit(tier, kind, pageId?)` 核对当前编辑器与 `pageId`（过滤切页后晚到的旧页面响应）后写入 `NotesUiState.usageLimit`（与 `storageLimit` 互斥，换编辑器或换身份时清零），`NoteEditorScreen` 在顶栏下方用 `GuestLimitPrompt(usage:)` 呈现：游客显示原生登录入口，已登录免费用户可以跳转到方案页。被拒草稿由网页持久化到 `WKWebsiteDataStore.default()` 的 `localStorage`，登录重建 WebView 后重开原页面自动恢复。
- **存储空间不够**（413 `storage_limit`）：和 Android 一样文字和附件留在输入栏、显示存储提示（`GuestLimitPrompt(storage:)`：用量、“删除不需要的文件”，游客有登录按钮），页面编辑器里的上传被拒时网页经桥发 `storageLimit`（`canShowStorageLimit()`），编辑器顶栏下面显示同一个提示。开放 App Store 购买时，免费用户可以跳转到方案页。设置的方案卡片显示存储用量条（`PlanInfo.storage`）和说明。
- **系统权限说明**（相机、麦克风、存相册）：`Info.plist` 是英文原值，17 种语言的 `InfoPlist.strings` 由生成脚本写出（见下面的[生成的文件](#生成的文件)）。系统弹窗按系统语言（或 iOS“设置”里给 NoteFable 单独选的语言）显示，不跟 App 里的界面语言设置。麦克风只在笔记编辑器选文件时拍视频用到。
- **表情选择器**在深浅色外观下自动适配当前主题：使用自适应胶囊搜索栏、`.ultraThinMaterial` 吸顶分类标题（降低透明度时回退实色）、浮动 Liquid Glass 肤色变体条及动态正文色 `Sm.text`（与 Android 一致跟随系统深浅切换；网页端仍保留浅色 `Theme.LIGHT`）。
- **启动画面的底色**（`LaunchBackground`）跟随系统的深浅，不看 App 里选的外观：选的和系统不一样时，启动瞬间的底色与进入后的界面不同。
- **导出笔记**：存好以后不另外提示；写入失败弹 “Could not export the page.” 的提示（Android 显示在笔记顶栏下面的提示条里）。导出、导入的其他错误和 Android 一样分别显示在编辑页顶栏下面和工作区的错误条里。
- **白板页的边缘手势**：Android 只在网页报来正在用画画的工具（`drawing`）时让开屏幕边缘；iOS 在白板页一直关掉边缘返回和抽屉的边缘拉出（用手的工具时也一样），离开用顶栏的“<”。
- **玻璃分段胶囊按住滑选**：Android 的工作区类型筛选、搜索标签和设置“外观”分段只支持点按切换；iOS 共用 `NFSegmentedControl` 在点按之外额外支持按住拖动滑块跨项切换（iOS 26+ 原生路径拖动中显示交互式玻璃镜片；溢出滚动时从当前选中滑块起手可滑选并边缘自动滚动）。
- **常驻复用 WebView 与就地切页（#176）**：与 Android 对齐，`RootView` 持有单个工作区级 `NoteEditorPool`。和 Android 一样提前准备（`RootView.warmWorkspace`，App 在前台时于启动、回到前台、换身份、列表读到、工作区首页的最近页面变化时各看一次）：先读页面列表（`NotesViewModel.preloadList`），列表读到后在后台建好 `WKWebView` 并加载空白的 `/note-embed?warm=1`（`NoteEditorPool.prewarm`；没有身份 Cookie、截图或固定数据启动时不做，收到内存警告后的 5 分钟内也不做；预热的网页壳还没挂好就点开页面时最多等 3 秒再 `openPage`，预热没加载成（没有网络、服务器错误页）就丢掉这个 `WKWebView`；开着页面时加载失败的，离开时不留作热缓存），工作区首页显示着时把最近改过的 4 篇交给网页先读（`NoteEditorPool.prefetch` → `window.notefableEmbed.prefetch`）；整页加载的地址带 `&kind=<页面类型>`。直接切页与离开后短暂重开都复用同一个 `WKWebView` 并经 `window.notefableEmbed.openPage` 就地切换（命中网页端最多 8 篇的 LRU 缓存；旧版服务端或尚未挂好时回退到 Cookie 同步 + 整页加载）。离开编辑页停留在列表或聊天时调用 `close()` 卸载编辑器 DOM 仅保留轻量缓存，同时通过 `AppEnvironment.warmPageUpdated`、`NotesViewModel.notifyPageUpdated`（侧栏改图标，`PUT /api/pages/:id/icon` 返回的整篇页面，只推这次加载以来在这个 WKWebView 里打开过的页面）、`notifyPageSettings`（没打开着的那篇的收藏 / 显示设置 / 锁定）与 `notifyPagesTrashed` 把聊天提案更新、图标、设置和回收站清理同步进热缓存。`missing` 带 `id`，切页途中只认要打开的那一篇的；旧版服务端回退整页加载（`location.replace`）时记下之前的历史项数（`historyFloor`），边缘返回不会退回上一篇。换身份、退到后台（`scenePhase == .background` 且未打开页面；回到前台再预热）、收到系统内存警告（`didReceiveMemoryWarningNotification` 且未打开页面）、网页进程在停靠期间终止以及根视图销毁时彻底释放 `WKWebView`；停靠超过 30 分钟换一个新的（销毁后马上再预热，网页发了新版本后不一直用旧的壳）。
- **聊天消息列表在 iOS 27 上的修法**（`Features/Chat/ChatListRepair.swift`，只在 iOS 27 起；iOS 26 及更早保持原样，整列一个 `LazyVStack`）：iOS 27 模拟器上消息区会整个空白（顶栏和输入栏照常），出现在内容一下子换掉之后（iPad 上把很长的最后回答重新生成成短的必现：`LazyVStack` 留着旧高度、一行也不排；离开编辑页回来就开新聊天并发送也见过），iOS 26 和 18 没见过。所以：①每换一次对话换一个新的消息列表（`ChatUiState.conversationId`；新聊天拿到会话 ID、再点开着的聊天不算换）；②列表分两段（`Core/Chat/ChatTailSplit.swift`）：历史在 `LazyVStack` 里，最后一个回合和开着对话时在它后面新来、换上来的行在它下面的普通 `VStack` 里，高度当场量。画过的行留在原来那一段，也不按内容重建任何一段，所以阅读位置、没发出去的改写、开着的菜单和对话框、进行中的对话下载都不受影响；没画过、又在最后一个回合之前的行进 `LazyVStack`（切换或改写更早的提问后长对话不会整段当场建出来），但接在普通栈里的行后面的只能也在普通栈。唯一会搬行的情况：普通栈超过 20 行时把最早的几行搬进 `LazyVStack`（最后一个回合不搬），搬过去的行会重建、丢掉它自己的界面状态。代价与边界：普通栈里的行滚出屏幕不算 `onDisappear`（对话下载不会因为滚走而取消）；改写、重新生成或切换更早回合的版本时 `LazyVStack` 里的行会换掉或变少，超过上限时末尾会接上新行，这些情况会不会同样空白没有验证过。回归看截图场景 `chat-regenerate`。
- **聊天顶栏**：标题在正中的玻璃胶囊里（聊天图标 + 标题，只显示；换模型只在输入栏的模型按钮，不在顶栏重复）。行尾的“…”原生 `Menu`（更改聊天图标、置顶 / 取消置顶、改名、移到项目、删除；菜单项和对话框与侧栏共用 `ChatSessionMenuItems` / `ChatActionDialog`；置顶失败因原生菜单点击后立即关闭，通过全局 Toast 提示错误）是 iOS 多出来的入口：网页和 Android 的置顶、改名、移到项目、删除只在侧栏聊天行的菜单里。有标题的聊天改图标也挪进了“…”（网页和 Android 用顶栏标题前的图标按钮），空白首页的标题块仍是图标按钮。还没保存的新聊天没有“…”。
- **侧栏与项目中心（Project Hub）**：浅色采用暖灰 `#F7F6F3`、深色采用纯深黑 `#09090B`。窄屏保持全高推开式抽屉（主界面平滑向右推开带 38pt 圆角），宽屏（iPad / 展开态 iPhone Duo）保持全高常驻侧栏与 1px 细分隔线；顶栏下方不再重复放置 `Chat` / `Workspace` 一级导航（由原生 Liquid Glass 标签栏在 iPhone 底部 / iPad 顶部统一切换模式，侧栏内容自动跟随当前标签展示聊天目录或工作区目录），底部经平滑渐变淡出，右侧为黑白高对比 `✎ 新聊天` 胶囊按钮（带长按原生新建菜单；未登录访客态且开启登录时与网页端一致拆为上行全宽 `✎ 新聊天` 胶囊 + 下行全宽登录胶囊与 44pt 设置齿轮，避免多语言下登录文案截断）。分区标题提升至 14pt/680 高对比度：`Pinned` 同时展示置顶项目与置顶聊天；`Projects ›` 点击进入 `ProjectsOverviewView`，项目行带彩色自定义图标徽章（`ProjectBadge`）、行尾常驻快捷 `✎` 开聊按钮与原生 `Menu` `⋯`，最多展示 4 个未置顶项目并附「查看全部 (N)」，点按直达 `ProjectHubView`（英雄头、共通指示与项目知识库双卡片、`Chats / Pages` 切换、底部复用 `ChatComposer` 并保留 `AiConsent` 拦截，发送即在项目内新建会话进入对话；查看项目内聊天时顶栏提供圆形项目徽章键一键返回项目主页）；`ProjectEditorDialog` 支持名称、简介、语义色与图标编辑，`ProjectKnowledgeSheet` 支持 `.fileImporter` 上传本地文件与勾选工作区页面（附类型与本地化相对时间）；`Chats` 保留会话 Emoji 并将标题提升至 15.5pt 更高对比度，长按 `contextMenu` 与 `.reorderSystemDrag` 保持不变。iOS 界面经 Core 单元测试（`SidebarViewModelTests`）与 PR CI 编译及 `ios-screenshots` 截图检查，真机及 iPad / iPhone Duo 折展手感待 TestFlight 复核。
- **工作区的页面类型筛选**在浮动顶栏里、菜单旁边（网页和 Android 在首页的内容里，跟着列表滚动）。
- **编辑页的保存状态**在标题下面（网页和 Android 是顶栏按钮中间的一个胶囊）。
- **提示条的位置**：Android 用系统的 Toast；iOS 的提示条画在独立窗口里，放在当前标签页量到的底部遮挡上方 8（标签栏、浮动底栏和 Home 指示条，聊天里包括输入栏；`NFBottomChrome`），键盘开着时在键盘上方 12，没有标签栏时离底 16，还没量到时离底 84（`toastBottomClearance`）。

## 生成的文件

这些文件由脚本从 Android / 网页的源头生成，不手改。除 `AppIcon-1024.png` 外都有 vitest 测试，生成物过期时失败；改了 `src/app/icon.svg` 要自己重跑图标脚本。

| 文件 | 来源 | 脚本 |
| --- | --- | --- |
| `Resources/*.lproj/Localizable.strings` | Android 的 `res/values*/strings*.xml` | `npx tsx scripts/gen-ios-strings.ts` |
| `Resources/*.lproj/InfoPlist.strings` | `scripts/ios-strings.ts` 的 `INFO_PLIST_STRINGS` | `npx tsx scripts/gen-ios-strings.ts` |
| `Core/Support/CharactersData.generated.swift` | `src/lib/characters.ts` | `npx tsx scripts/gen-ios-characters.ts` |
| `Tests/NoteFableCoreTests/Fixtures/search-fold-cases.json` | `src/lib/search-fold.ts` 的用例 | `npx tsx scripts/gen-native-search-fold-cases.ts` |
| `Tests/NoteFableCoreTests/Fixtures/whiteboard-proposal-cases.json` | `src/lib/whiteboard/proposal-text.ts` 的结果 | `npx tsx scripts/gen-native-whiteboard-proposal-cases.ts` |
| `Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png` | 角色 Quill | `npx tsx scripts/gen-ios-app-icon.ts` |

新文案的流程：先加到 Android 的 `res/values`（及 zh、ja），跑 Android 的生成脚本，再跑 `gen-ios-strings.ts`。iOS 里用 `L("键", 参数…)`，键就是 Android 的资源名。只有 iOS 才需要的文案（Android 交给系统界面的地方）写在 `scripts/ios-strings.ts` 的 `IOS_ONLY_STRINGS` 里，17 种语言都要写。

## 构建与验证

没有 Mac 时：

- Core：`docker run --rm -v "<仓库>/mobile/ios:/src:ro" -v "<仓库>/mobile/android/app/src/main/assets:/android-assets:ro" -v nf-ios-build:/build swift:6.1 bash /src/scripts/core-check.sh test`（和 Android 共用的 JSON 资源挂在 `/android-assets`；不挂的话读这些资源的测试会跳过）
- 界面层只能查语法：`swiftc -frontend -parse`（命令见 README）。**类型错误只有 CI 能发现**：改到 `mobile/ios/**`（只改 `mobile/ios/app-store/screenshots/**` 的除外）的 PR 会在 `xcode-27` 镜像上跑 `swift test`、`xcodegen generate` 和模拟器无签名构建，失败时 “Compiler errors” 一步列出全部错误。macOS 机器按高倍率计分钟数，尽量攒够改动再推。

有 Mac 时：`brew install xcodegen && cd mobile/ios && xcodegen generate && open NoteFable.xcodeproj`。

界面截图：PR 带 `ios-screenshots` 标签时 CI 在模拟器上以 fixture 模式截图（变体和张数见 [ios.md](ios.md)，场景和启动参数见 [README](../../mobile/ios/README.md)）。玻璃外壳有专门的场景：`chat-scrolled`（消息滚到两条浮动栏下面，出现“滚动到底部”）、`emoji-picker`（改聊天图标，自适应原生选择器）、`chat-composer`（输入卡片里有附上的页面、一张图片和两行草稿）、`chat-keyboard`（引用后输入框聚焦、键盘弹出）、`toast`（输入栏上方的提示条）、`chat-streamed`（新聊天里答完的回答）、`search-scrolled`、`settings-page`（“通用”页打开图标的角色选择、滚到卡片底）、`workspace-scrolled`、`editor-scrolled`（定位到行程的 Day 2）、`editor-locked`（锁定且公开的笔记）、`editor-whiteboard`、`editor-slides`。每个场景的 `NF_FIXTURE_READY` 行带 `glass=`（`NFChromePath`：iOS 26+ 应为 `native`，更早的系统为 `material`，“降低透明度”变体为 `solid`，不符时截图任务失败）、`keyboard=up|down`（`chat-keyboard` 没弹出软键盘时只记警告）和 `increaseContrast=`（`hc` 变体必须是 `true`）。

截图看不出、要在 TestFlight 真机上看的：输入栏走 `safeAreaBar` 时是否跟着键盘升降（包括拖动列表收起键盘；不跟时把 `ChatChrome.composerUsesSystemBar` 改成 `false`）、聊天里标签栏随滚动收起和展开（不对时把 `ChatChrome.tabBarMinimize` 改成 `.never`）、可交互玻璃（顶栏圆钮、按钮组）的按压反馈、回答“…”和输入栏“＋”的系统菜单（“＋”叠在玻璃输入卡上，收起时有没有闪、位置对不对）。App 同时面向 iPhone 和 iPad（`TARGETED_DEVICE_FAMILY` 为 `1,2`）。浮动外壳按当前窗口排版：聊天列、输入卡片与搜索列收到 760、工作区收到 960，弹层和对话框列表按窗口高度封顶；宽且足够高的窗口（`AdaptiveLayout.supportsDockedSidebar`：可用宽 `>= 640pt` 且窗口总高 `>= 560pt`，覆盖 iPad 与展开态 iPhone Duo 竖/横屏）默认常驻侧栏并可手动收起，窄屏或低矮横屏手机保持推入式抽屉。PR 检查的 iPad 截图覆盖浅色 / 深色 / 阿拉伯语 RTL / 降低透明度下的聊天（常驻展开与 `sidebar-collapsed` 收起）、表情选择器（常规宽 `.popover`）、检索、工作区、编辑页与页面菜单（`.popover`）、设置与登录；iPad 横竖屏切换、调整过大小的多任务窗口、分屏和 iPhone Duo 双屏及折叠 / 展开也还待真机或本地 Mac 模拟器逐项验证。

发布：只在需要上传 TestFlight 的 PR 里调高 `project.yml` 的 `CURRENT_PROJECT_VERSION`（[ios.md](ios.md)）。

## PowerPoint（`.pptx`）导入

- 与网页和 Android 对齐：侧栏新建菜单、项目 / 页面菜单、幻灯片分区 `+`、工作区非空首页顶栏“…”菜单（仅 All / Slides 显示）、空状态中紧接 `CreateDeck` 卡片下方的独立导入按钮（`NotesHomeUtilPill`）以及幻灯片编辑页“…”菜单均提供 **导入 PowerPoint**（`L("slides_import_pptx")`）。
- 交互承载复用常驻 `NoteEditorPool`（`Features/Notes/NoteEditorWebView.swift`、`Features/Notes/PptxImportScreen.swift`、`Core/Notes/NoteEditor.swift`、`Core/Notes/NotesViewModel.swift`、`Core/App/AppRouter.swift`）：JS 桥声明 `canShowPptxImport()`，通过 `notefableEmbed.pptxImport({action:"open", groupId?, parentId?})` / `back` 与 `EmbedMessage.pptxImport(open:)` 双向同步，并以全窗口自适应浮层呈现网页导入对话框（`WKWebView` 原生拉起系统 `UIDocumentPickerViewController` 处理 `<input type="file" accept=".pptx,…">`）。导入完成自动发 `pagesChanged` / `openPage`，存储不足转交原生 `storageLimit` 提示。
- 验证状态：已通过 Core 单元测试（`SlidesBridgeTests`）与 `swiftc -frontend -parse` 语法检查；由于本机为 Windows，iPhone、iPad（横竖屏及多任务窗口）和 iPhone Duo（折叠 / 展开 / 分屏）上的界面、导航与系统文件选择尚未在真机或 macOS 模拟器实测，需在 Mac 模拟器或 TestFlight 补充验证。
