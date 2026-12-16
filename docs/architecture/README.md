# NoteFable Architecture

从这里了解功能入口、数据流和发布流程。首次运行可直接看[本地上手指南](../setup.md#简体中文)。

先读入门版：[项目全景图](../project-map.md)，用大白话讲整体结构、签名、发布和收费。

文档原则：

1. **先记录真实实现，再写建议目标。**
2. **数据怎么流比用了什么技术更重要。**
3. 架构图使用 Mermaid，跟代码一起版本管理。
4. 数据库结构以实际 Neon + Prisma schema 为准。
5. 部署状态以 Vercel / Neon 实际资源和当前部署记录为准。

## 5 分钟恢复上下文

按这个顺序看：

1. 本文件 — 系统有哪些组件
2. [chat-flow.md](chat-flow.md) — 用户发一句话之后到底发生什么；也包含项目的共通指示与参考页面、跨 Chats / Pages 搜索（关键词 + 页面语义检索）、回答的复制 / 保存为笔记 / Markdown 导出与会话链接、画成图、系统分享接收、桌面端聊天与页面分屏
3. [image-flow.md](image-flow.md) — 图片上传、AI 生成图片、图片保存
4. [provider-requests.md](provider-requests.md) — 四家模型的上游请求结构、工具循环与压缩续传
5. [database.md](database.md) — Neon 里有哪些表、关系是什么
6. [deployment.md](deployment.md) — GitHub、Vercel、Neon 如何组合；Google / 邮箱登录配置
7. [notes-flow.md](notes-flow.md) — 站内页面、区块编辑、自动保存与冲突恢复、Trash 与编辑历史、Markdown 导出 / 导入、反向链接、页面里的 AI 助手（选中文字提问与对话恢复）
   - [whiteboard.md](whiteboard.md) — 白板：Excalidraw 开发版快照、自己的工具栏、保存与图片、PDF 导入、PNG / SVG / PDF 导出、公开只读链接、App 里的手势与文件保存、画成图、思维导图模式与学习模板、草图变图片与 AI 图片举报
   - [slides.md](slides.md) — 幻灯片：数据形状、编辑器（版式、主题、富文本与公式、自由摆放）、图片（上传、聊天里的图片、AI 生成）、放映与演讲者视图、PDF / PNG / PPTX 导出、公开放映链接、App 里的放映与文件保存、AI 生成幻灯片
8. [android.md](android.md) — Android 开发环境、APK 交付、App 内登录、手机网页排版
9. [android-native.md](android-native.md) — Kotlin / Compose 客户端、模型列表与网页界面对齐
10. [ios.md](ios.md) — iOS PR 检查、App Store Connect / TestFlight 自动打包上传与云端签名
    - [ios-native.md](ios-native.md) — Swift / SwiftUI 客户端的结构、与 Android 的对应、现状与上线前还缺的部分
11. [i18n.md](i18n.md) — 17 种界面语言（含阿拉伯语 RTL）、自动检测、语言 Cookie、账号同步与原生多语言生成
12. [billing.md](billing.md) — 月额 Pro（Stripe、Google Play 与 App Store 订阅、30 天免费试用）、各档位用量上限和定价依据

## 一张图先记住整个项目

```mermaid
flowchart LR
    Browser["Browser"]
    Native["Android / iOS Apps"]
    App["Next.js on Vercel"]
    Chat["Chat API"]
    Images["Image API"]
    Sessions["Session APIs"]
    Pages["Page APIs"]
    Saved["SavedAnswerPage · 回答关联笔记"]
    Search["Search API"]
    Billing["Billing & Account APIs"]
    Neon["Neon PostgreSQL"]
    Blob["Private Vercel Blob"]
    OpenAI["OpenAI APIs"]
    DeepSeek["DeepSeek API"]
    Anthropic["Anthropic Messages API"]
    Gemini["Google Gemini Interactions API"]
    External["Stripe / Google Play / App Store / Apple 登录 / Resend"]

    Browser --> App
    Native --> App
    App --> Chat
    App --> Images
    App --> Sessions
    App --> Pages
    Sessions --> Saved
    Pages --> Saved
    Saved --> Neon
    App --> Search
    App --> Billing
    Chat --> Neon
    Chat -->|Auto 选模型与思考深度| Decisions["Google Gemini Decision 2"]
    Pages -->|资料排序与草稿核查| Decisions
    Images -->|图片模型选择| Decisions
    Chat --> OpenAI
    Chat --> DeepSeek
    Chat --> Anthropic
    Chat --> Gemini
    Chat --> Blob
    Images --> OpenAI
    Images --> Gemini
    Images --> Neon
    Images --> Blob
    Sessions --> Neon
    Pages --> Neon
    Search --> Neon
    Billing --> Neon
    Billing --> External
```

## 最重要的源文件

| 文件 | 作用 |
| --- | --- |
| `src/app/[locale]/page.tsx`、`src/components/thread-landing.tsx`、`src/app/[locale]/landing.css` | `/` 产品介绍主页（"一根线"滚动叙事）；旧的根路径会话与页面链接保留查询参数转到 `/app` |
| `src/app/[locale]/app/page.tsx` | `/app` 聊天与工作区（Workspace）、输入框、附件、发送、图片生成模式 |
| `src/app/[locale]/note-embed/page.tsx`、`src/components/note-embed.tsx`、`src/lib/native-bridge.ts` | Android / iOS 内嵌编辑器页面（笔记 / 白板 / 幻灯片）与 JS 桥接约定 |
| `src/lib/hosts.ts`、`src/proxy.ts`、`src/lib/i18n/routing.ts` | 介绍页（`notefable.com`）与工作区（`app.notefable.com`）分域：按主机分流、旧链接转发、共享提示 Cookie（[deployment.md](deployment.md)） |
| `src/lib/i18n/locale.ts`、`src/app/api/i18n/route.ts` | 17 种语言注册表、RTL 方向、回退规则与按需词典接口（[i18n.md](i18n.md)） |
| `src/app/api/chat/route.ts`、`prepare.ts`、`stream.ts`、`providers.ts`、`tool-runner.ts`、`persistence.ts`、`wire.ts` | 普通聊天入口与共享 `buildInstructions()`（`route.ts`），以及拆出的前处理、流式控制、四家模型分派、工具执行、持久化与 SSE 编解码模块 |
| `src/components/assistant-markdown.tsx`、`src/components/assistant-markdown-body.tsx`、`src/lib/assistant-markdown-loader.ts`、`src/lib/plain-answer.ts` | 回答的 Markdown：首屏里的薄壳、按需加载的渲染器（`react-markdown` + GFM、代码块、公式入口）、加载器（何时取、会话列表等它的时长、超时 / 失败 / 离线时改用去掉记号的可读文字，[chat-flow.md](chat-flow.md#输入框与滚动pagetsx)） |
| `src/lib/chat-branches.ts`、`src/lib/chat-branch-store.ts` | 消息树（`parentId` / `active` / `selectedAt`）、编辑、重新生成、切换版本与分支 |
| `src/app/api/images/route.ts` | 图片生成 / 图片编辑主流程 |
| `src/app/privacy/page.tsx`、`src/app/terms/page.tsx`、`src/app/legal-notice/page.tsx`、`src/app/delete-account/page.tsx` | 公开的隐私权政策、服务条款、特定商取引法に基づく表記（日文）与账号删除说明页 |
| `src/app/api/sessions/*` | 会话列表、历史消息、会话图标、拖动重排、停止生成（`stop`）、版本切换（`versions`）、分支（`branch`）、导出（`export`）与整理成笔记（`page`） |
| `src/app/api/pages/*` | 工作区页面 CRUD、版本检查、分组（`groups`）、拖动重排、子页面/收藏/页面设置/复制/图标、侧栏改名（`[pageId]/title`）、公开分享（`[pageId]/share`）、封面与附件（`covers`、`files`）、幻灯片用的聊天图片（`chat-images`）、工作区 AI 生图（`images`）、画成图（`diagram`）、AI 生成幻灯片（`slides/outline`、`slides/deck`）、反向链接（`[pageId]/backlinks`）、回答保存（网页 `answerSource`、原生 `from-answer`，统一去重）、回收站（`trash`）、编辑历史（`revisions`）、Markdown 导出（`export`）与导入（`import`）；页面 AI 面板的对话恢复走 `GET /api/sessions?noteId=` |
| `src/lib/note-io.ts`、`src/lib/note-import-limits.ts` | 笔记的 Markdown 导出格式、标题提取与导入上限（`note-import-limits.ts` 仅含纯常量与扩展名检查，供前端无副作用复用并由 `note-io.ts` 统一再导出，[notes-flow.md](notes-flow.md#markdown-导出与导入)） |
| `src/lib/session-messages.ts` | 读取一个会话当前显示的消息（附件、附加页面、提案）的函数，`GET /api/sessions/:id/messages` 使用 |
| `src/components/split-note-pane.tsx`、`src/lib/split-view.ts` | 桌面端聊天右侧的页面面板，以及分屏开关、所开页面和比例的本机保存（[chat-flow.md](chat-flow.md#聊天与页面分屏)） |
| `src/app/base.css`、`src/app/globals.css`、`src/app/motion.css` | 路由级全局样式拆分：`base.css`（含唯一 `@import "tailwindcss"`、颜色变量、基础元素规则，以及从 `globals.css` / `motion.css` 按原序原样复制的介绍页、法律页、Not Found 与错误页所需规则）由根布局与 `global-error.tsx` 加载；工作区样式 `globals.css`（首行 `@reference "./base.css";` 以保持 Tailwind / LightningCSS 降级处理）与 `motion.css` 仅由 `/app`、`/note-embed` 和 `/s/[token]` 布局按序加载，工作区原有级联顺序不变。修改已被复制到 `base.css` 的规则时须在两处同步更新（`src/app/css-route-split.test.ts` 会校验字节一致与相对顺序，漏改会直接失败）；介绍页、法律页或错误页新用到的类名须把对应规则按原序复制到 `base.css`。`base.css` 用 `@source not` 把测试与评测文件（`*.test.*`、`*.eval.*`）排除在 Tailwind 的类名扫描之外，测试里的字符串不会生成实际未用的工具类或主题变量。`src/` 下我们自己的每个样式表（工作区的 `base.css`、`globals.css`、`motion.css`、工作区组件引入的 `src/components/**/*.css`，以及介绍页的 `src/app/[locale]/landing.css`）里，每个按下/悬停/聚焦时的 `transform`（含 `scale` / `translate` / `rotate`）和含 `transform` 的过渡，都必须在同一文件中位于其后的「减少动态效果」（`prefers-reduced-motion: reduce`）块里以 `!important` 取消（只保留百分比居中用的 `translate` 或 RTL 镜像用的 `scaleX(-1)` 也算取消）；第三方库自身 CSS 里库没有自行关闭的装饰性动效（BlockNote 的块边距/字号/列表符号/嵌套竖线过渡与拖动时的落点线在 `globals.css`，Excalidraw 的按下缩放、过渡、脉动与对话框缩放入场在 `whiteboard.css`）也在我们的样式表里取消，表示进度或状态的加载动画保留。`src/app/motion-reduced.test.ts` 校验以上全部（并校验这些库的类名仍存在于库的 CSS 中），`src/` 下新增的样式表须在该测试里登记为工作区或非工作区样式表 |
| `src/lib/theme.ts`、`src/lib/theme-init.ts`、`src/components/theme-settings.tsx`、`src/app/globals.css`（及复制到 `src/app/base.css`）的 `:root[data-theme="dark"]` | 外观（跟随系统 / 浅色 / 深色）：本机偏好、首次绘制前写 `data-theme` 的内联脚本、设置里的“外观”一行和深色色板（访客从侧栏底部设置齿轮进入） |
| `src/lib/page-ai/*`、`src/app/api/proposals/*` | [统一编辑流程](chat-flow.md#在一次回答里检查和修正)涵盖各页面适配器、精确读取、视觉预览、临时草稿、提交检查、应用和撤销 |
| `src/lib/note-tree.ts`、`src/lib/note-tree-server.ts`、`src/lib/note-trash.ts`、`src/lib/note-revisions.ts` | 子页面树与元数据、Trash 保留期与惰性清理、编辑历史快照与裁剪 |
| `src/components/note-trash-dialog.tsx`、`src/components/note-history-dialog.tsx`、`src/components/page-assistant.tsx`、`src/components/page-assistant-panel.tsx`、`src/lib/page-assistant-events.ts`、`src/lib/page-assistant-cache.ts`、`src/lib/page-assistant-target.ts`、`src/components/page-proposal.tsx` | Trash 对话框、编辑历史/恢复对话框（`/app` 与 `/note-embed` 按需懒加载）、页面里的 AI 面板（首屏只有按钮与开关的壳，面板本体第一次打开或预加载时按需加载；会话的内存缓存与先读、只发给服务端确认过的会话，见 [notes-flow.md](notes-flow.md)）与通用提案卡片 |
| `src/lib/chunk-retry.ts`（由根布局 `src/app/layout.tsx` 内联进每个页面的 `<head>`） | 按需下载的分块（`/_next/static/chunks/` 下的 `<script>` 与 `<link rel="stylesheet">`）失败时的自动重试：在 `window` 捕获阶段截下 `error`，不让打包运行时（它按 `src` / `href` 属性字符串记住每个分块的结果，失败后同一页面内不再请求）知道；按 0.5 / 1.5 / 4 / 8 秒在原位置换上属性相同的新元素（离线时不计次数，等 `online`）；在线时的第一次失败后，用 `fetch` 对同一个属性字符串（含 `?dpl=`）发一次 `HEAD`（`cache: "no-store"`），回 404 / 410（新部署后旧页面要的分块已不存在）就不再等重试、立刻按下面的最终失败处理，其他结果（2xx、5xx、403、429、请求本身失败等）照常重试；成功后运行时照常继续（样式表向原元素补发一次 `load`）；最后一次也失败才向原元素发一次 `error`，各处既有的失败状态出现，需重新加载页面，该 URL 本页不再重试。脚本在通知运行时之前设置失败标记，以便被错误页替换的输入栏也能暂存文字。全部成功时什么也不做。React 把 CSS 和首屏的 async 分块排在 `<head>` 最前面，这段内联脚本要等前面的 CSS 下载完才运行，在那之前失败的首屏分块不在范围内 |
| `src/lib/lazy-ui.tsx`、`src/lib/lazy-dialogs.ts`、`src/components/ai-creation-dialogs.ts`、`src/components/page-dialogs.ts`、`src/components/composer-page-dialogs.ts`、`src/components/find-bars.tsx`、`src/components/project-views.ts`、`src/components/lazy-project-views.tsx` | 弹窗与占位画面的共用按需加载器（已预加载同步提交、150ms 延迟状态、单条 Back 历史与 SSR 安全；离线时 `chunk-retry.ts` 等待 `online`，加载中状态这时改为显示“Check your connection and try again.”（关闭照常可用），联网后变回加载中并自动打开本体，不需重新加载；下载的短暂失败由 `chunk-retry.ts` 自动重试，最终失败时只给「重新加载页面」和关闭——打包运行时会记住失败的分块，同一页面内无法重取，所以不放不起作用的「重试」；预加载在离线、省流量或 2G 时不启动，避免还没用到就把失败记住；`portal: true` 让本体自己挂到 `body` 的弹窗把加载中 / 失败状态也挂到 `body`；`captureFocus: true`（仅搜索）在未加载时打开即让原输入框失焦、加载中 / 失败状态聚焦弹窗本身而非“关闭”，免得快捷键后接着输入的字落进草稿或用空格 / 回车把它关掉，关闭后焦点回到原处），聚合 AI 生成系 4 个弹窗本体并独立按需加载版本历史与 `CanvasPagePlaceholder`；`kind: "frame"` 让调用方在自己的框（页面 AI 面板 / 底部弹窗）里画加载中与失败（`LazyFrameFallback`，文案与弹窗相同），历史与焦点由调用方负责。`/app` 工作区另按需加载：设置（含退出用的 `next-auth/react` `signOut`）、登录弹窗（含 `signIn`；按钮与 Apple 登录失败的交接留在首屏的 `sign-in-button.tsx`）、搜索面板本体（快捷键与外壳留在首屏的 `search-launcher.tsx`）、图片查看器、聊天行“…”菜单（`chat-actions.tsx`）、页面管理弹窗组 `page-dialogs.ts`（分享、Trash、移动、确认、导入目标）、输入栏弹窗组 `composer-page-dialogs.ts`（附加页面、整理成笔记）、页面内查找与聊天内查找的查找栏本体 `find-bars.tsx`（框、Esc、Back 留在首屏的 `page-find-bar.tsx` / `chat-find-bar.tsx`）、项目主页与项目总览 `project-views.ts`（含项目知识库；首屏的 `lazy-project-views.tsx` 在未加载时画同样的标题与加载中、失败时在画面里给「重新加载页面」，不放“关闭”）、新建 / 编辑项目弹窗 `project-editor-dialog.tsx`（`LazyProjectEditorDialog`）与回答选区的 Ask NoteFable 按钮 `quote-selection-button.tsx`（首屏只留 `quote-selection.tsx` 的 `selectionchange` 监听；失败时什么都不显示、选区不动）；每个分块各自的意图预加载入口与空闲顺序见 [notes-flow.md](notes-flow.md) ⑤。AI 提案卡片本体也按需加载，但不用这个加载器：入口 `page-proposal.tsx` 立刻显示与本体同一标题栏的占位卡片（`proposal-card-parts.tsx`），提前下载的时机在 `proposal-card-preload.ts`；`/note-embed` 的画布提案预览经 `proposal-embed-preview-loader.tsx`（`kind: "frame"`）按需加载，内容与部件并行取（`proposal-content-prefetch.ts`），见 [chat-flow.md](chat-flow.md#编辑案与确认) |
| `src/components/note-editor.tsx` | 客户端区块编辑器及允许的区块类型 |
| `src/lib/page-kinds.ts`、`src/lib/canvas-document.ts` | 页面类型（笔记 / 白板 / 幻灯片）与各类型能用的功能表、白板 / 幻灯片本体（`NoteCanvas`）的校验和检索文字提取（[notes-flow.md](notes-flow.md#页面类型笔记--白板--幻灯片)） |
| `src/lib/whiteboard/`、`src/components/whiteboard/` | 白板：Excalidraw 场景的保存形、编辑器与工具栏、PDF 导入与导出、公开只读视图、画成图的 Mermaid 转换、思维导图引擎与编辑模式、学习模板、草图变图片（[whiteboard.md](whiteboard.md)） |
| `src/lib/slides/`、`src/components/slides/`、`src/components/public-slides-view.tsx` | 幻灯片的数据形状与纯函数、编辑器、放映、导出、公开放映页和 AI 生成幻灯片（向导另在 `src/components/slides-wizard.tsx`、`src/lib/slides-wizard-*.ts`，[slides.md](slides.md)） |
| `src/lib/note-save-queue.ts` | 自动保存队列、重试和冲突状态 |
| `src/lib/custom-instructions.ts`、`src/app/api/custom-instructions/route.ts`、`src/components/settings-dialog.tsx`、`src/lib/settings-navigation.ts` | 设置界面（已登录：通用 / 个性化 / 方案 / 账号 / 帮助；访客：通用 / 帮助；手机两级导航且入口列表不重复列“账号”行），整合个人资料（`profile-settings.tsx`）、语言、外观（`theme-settings.tsx`）、AI 角色图标（`app-icon-settings.tsx`）、自定义指令、方案（`plan-settings.tsx`）、退出/删号与网站/法律链接 |
| `src/lib/characters.ts`、`src/lib/app-icon.ts` | 7 个预设 AI 角色与本机图标配置 |
| `src/lib/chat-project-context.ts`、`src/lib/chat-project-api.ts`、`src/app/api/chat-projects/*`、`src/components/chat-project-settings.tsx` | 聊天与工作区统一的项目的元数据、排序、共通指示、上传文件、优先参考页面与项目内页面：读取、截断、写入系统指令，及设置界面 |
| `src/app/api/search/route.ts`、`src/lib/search.ts`、`src/lib/search-fold.ts`、`src/lib/note-embeddings.ts`、`src/components/search-dialog.tsx`、`src/components/search-launcher.tsx`、`src/lib/search-shortcut.ts`、`src/lib/search-reveal.ts` | 跨 Chats / Pages 搜索（表记折叠的关键词、附件文本、项目和页面类型过滤，页面另用 OpenAI 嵌入做语义检索）、搜索面板、跳到命中的消息、块或元素 |
| `src/components/answer-actions.tsx`、`src/lib/answer-export.ts`、`src/lib/answer-export-server.ts`、`src/lib/clipboard.ts`、`src/app/api/reports/route.ts`、`src/lib/answer-report.ts` | 回答操作行与菜单（Regenerate / Branch / Copy / Save to page / Download conversation / Report answer）及 `/c/<会话>?message=` 会话链接 |
| `src/app/api/attachments/[attachmentId]/image/route.ts` | 保存图片的受控读取入口 |
| `src/lib/auth.ts`、`src/app/api/account/*`、`src/lib/account-deletion.ts`、`src/lib/deleted-accounts.ts` | 匿名设备 Cookie 与账号识别、个人资料与头像接口、账号删除与旧登录 Cookie 作废 |
| `src/lib/google-auth.ts`、`src/app/api/auth/[...nextauth]/route.ts` | Auth.js（JWT 会话）的 Google 登录；未配置环境变量时停用 |
| `src/lib/email-login.ts`、`src/app/api/auth/email/*`、`src/components/sign-in-button.tsx`、`src/components/sign-in-dialog.tsx` | 邮箱验证码登录（发码、校验、签发同样的会话 Cookie）、“登录”按钮（首屏）和按需加载的登录弹窗（Google / 邮箱）；配置见 [deployment.md](deployment.md) |
| `src/lib/native-google-login.ts`、`src/app/api/native-auth/*` | Android / iOS 原生 App 内的 Google 登录：校验端侧 ID 令牌后签发同样的会话 Cookie（见 [android.md](android.md)、[ios-native.md](ios-native.md)） |
| `src/lib/native-apple-login.ts`、`src/app/api/native-auth/apple`、`src/app/api/auth/apple/` | iOS 原生与按配置开放的网页 Apple 登录；账户按 `appleSub` 单独识别（见 [ios-native.md](ios-native.md)） |
| `src/lib/usage-plans.ts`、`src/lib/usage-limits.ts`、`src/lib/billing.ts`、`src/lib/google-play-billing.ts`、`src/lib/apple-app-store.ts`、`src/lib/subscription-state.ts`、`src/app/api/billing/*` | 各档位用量上限计数、Stripe 网页订阅、Google Play 订阅与 RTDN 同步、App Store 订阅（[billing.md](billing.md)） |
| `src/lib/models.ts`、`src/lib/model-registry.ts`、`src/app/api/models/route.ts` | 内置模型能力、推理档位与 `NOTEFABLE_MODELS` 服务端模型注册表 |
| `src/lib/auto-model.ts`、`src/lib/gemini-decisions.ts`、`src/lib/rank-context.ts`、`src/lib/page-ai/content-review.ts` | Auto 的模型和推理档位选择、资料重排与草稿检查 |
| `src/lib/claude-image.ts` | Claude 模型图片副本压缩与尺寸控制，原图保留 |
| `src/lib/files.ts` | 文件校验、PDF/文本抽取、图片预处理 |
| `src/lib/chat-upload-ticket.ts`、`src/lib/chat-uploads.ts`、`src/app/api/uploads/*` | 聊天附件私有 Blob 直传凭证、归属验证、大小检查、临时文件读取与清理 |
| `src/lib/storage.ts` | Vercel Blob 图片存储（本地开发可回退到文件系统） |
| `src/lib/stored-files.ts` | 文件仓库的登记（`StoredFile`）：按套餐的存储上限、引用的认领、未引用文件的清理与盘点（[database.md](database.md#storedfile)） |
| `src/lib/prisma.ts` | Prisma + PostgreSQL adapter、schema 选择 |
| `src/lib/anthropic-messages.ts`、`src/lib/gemini-interactions.ts`、`src/lib/deepseek-responses.ts` | Anthropic Messages API、Google Gemini Interactions API 与 DeepSeek Responses 兼容处理 |
| `prisma/schema.prisma` | 数据模型 |
| `prisma/migrations/` | 数据库变更历史 |

## 图片存储

当前生产实现：

```text
Vercel Function
  -> Private Vercel Blob
  -> PostgreSQL 保存 blob pathname / storage key
```

本地开发在未配置 `BLOB_READ_WRITE_TOKEN` 时回退到 `NOTEFABLE_STORAGE_DIR`，但 Vercel 环境缺少 Blob token 会直接报错，不会把临时文件系统当成持久存储。

## 文档更新时间

本轮于 **2026-12-15 UTC** 对照集成分支核对三端操作、登录与账务、模型请求、存储、搜索和部署流程。运行验证使用隔离的 PostgreSQL、模拟模型回复与测试设备。线上数据库连接与 Neon 资源的历史核验日期仍分别为 2026-09-16 和 2026-09-05。实际发布以部署记录和商店后台为准。
