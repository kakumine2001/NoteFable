# NoteFable Agent 指南

Next.js 16 App Router、React 19、Tailwind v4、Prisma 7、Neon PostgreSQL、Vercel、Private Vercel Blob、OpenAI / Anthropic / DeepSeek，另有原生 Android 和 iOS 客户端（`mobile/android/`、`mobile/ios/`）。

## 工作规则

- **先读对应领域的文档，再去翻代码**：`docs/architecture/` 涵盖 `chat-flow`、`image-flow`、`notes-flow`、`slides`、`whiteboard`、`provider-requests`、`database`、`deployment`、`billing`、`i18n`、`android`、`android-native`、`ios`、`ios-native`。规格发生变化时，在同一次改动中更新这些文档。 同一任务中同步更新用户 [NoteFable Notion](https://www.notion.so/41e987fd085481838c3cfb79adb63b2f) 里的相关页面，涉及架构图或环境变量清单时一并更新。环境变量仅记录名称、适用环境和用途，严禁写入密钥值。

- `README.md` 为英文，译文版本有 `README.zh-CN.md` 和 `README.ja.md`；修改 README 时，在同一次改动中同步修改这三份。

- 讨论的产出是聊天中可供评审的计划（除非被要求，不要生成计划或分析文件）；实现请求直接进入本地修改、检查和下面的 PR 流程。

- 范围：干活的是 AI agent，所以不要因为工作量而砍掉、缩减或推迟已规划的功能（这指的是产品能力，绝不意味着可以堆砌多余的 UI 装饰或重复的控件）。在正式发布之前（届时删除这句话），现在就把所有已规划的功能做出来；不要为了发布或使用数据而压住功能。默认一个任务只开一个 PR；只有改动大到无法一次评审，或依赖关系、技术风险、费用、负责人的决定要求分批落地时，才拆成多个 PR，并且按功能拆，不按平台拆。排序只依据依赖关系、技术风险、费用或负责人的决定。

- 发现明确的 bug 就直接修，无需询问（如果任务涉及或依赖那段代码，就在同一个 PR 里修；否则另开 worktree，从 `origin/main` 建分支，单独提 PR）。只有在预期行为不明确、修复会产生费用、或会删除/改写生产数据时才先询问。只读的评审者，以及只在其他 agent 的未合并分支里发现 bug 的 agent，只报告、不修复。

- UI 与 i18n：为每个平台（Web 桌面端、Web 移动端、Android、iOS）原生地设计 UI 和交互。UI 以内容为先、保持精简：**任何界面/流程中，每个操作只有一个主要的可见入口**（不占位的手势，如长按快捷操作或点击当前标签页，可以；重复的按钮、卡片、标题胶囊或菜单项不行）。新增或移动任何入口之前，先确认该操作已经能从哪里到达，并删除或合并多余的入口；不要加说明性的灰色辅助文字，也不要加未被要求的浮层。以各平台的领先产品为基准（聊天与媒体参考 ChatGPT / Claude，笔记与块参考 Notion，原生导航、sheet、菜单和手势参考 Apple HIG / Material 3），复用品牌视觉语言，但不要保留历史遗留的杂乱。UI 文案翻译为全部 17 种语言，并重新生成 Web/原生的字符串和系统文本资源（`docs/architecture/i18n.md`）。`/`、`/app` 和 `/note-embed` 在 `src/app/[locale]/` 下保持静态（layout 中不使用 cookie 或 header）。需要响应返回键的面板要推入一条历史记录（`use-back-to-close.ts`）。

## 分支与并行 Agent

- 一个任务、一个分支、一个 worktree。先运行 `npm run git:cleanup` 和 `git worktree list`，检查 `origin/main` 和未合并的分支，避免重复已上线或正在进行的工作，然后在以任务命名的专属 worktree 中从 `origin/main` 建分支。绝不在一个分支上混入两个功能，也绝不提交、stash 或回滚其他 agent 未提交的改动。

- 每个 worktree 只有一个写入的 agent；第二个 agent 以只读方式评审。子 agent 的数量不设上限。

- 一个单元通过检查后，立即提交到任务分支；分支保持短命。

- 当能提升质量或节省时间时，把相互独立的工作并行交给 GPT 或 Antigravity 子 agent。两者同样合适时，优先用 Antigravity（Gemini 4 Neon）。给每个写入者单独的分支和 worktree；子 agent 的分支由主 agent 合入任务分支，冲突由主 agent 解决。有依赖关系的编辑串行进行，并在接手前先停掉上一个写入者。

## 评审与验证

- 选择能证明所请求结果的最小检查。输入和被测行为都没变时，复用已通过的结果。修复、更新基线或运行失败之后，只重做受影响的检查。证据缺失或含糊时，要去验证。

- **本地** — 文档/注释无需测试。字典改动要做类型检查。代码要测试受影响的行为。涉及认证、数据、存储、API 路由、限额或模型路由时，还要覆盖失败场景；schema 变更要运行 `npx prisma validate`。完整测试套件交给 CI 跑一次。如果 CI 不提供所需的覆盖率，就在本地运行。

- **PR** — 开 PR 前先自我评审，使用你所在 agent harness 官方自带的 review 工具：检查通过后，对照需求和这些规则评审分支相对 `origin/main` 的 diff，核实发现，修复有效的，重跑受影响的检查，再提交。然后合入 `origin/main` 的相关更新，push 并开 PR。与 CI 并行，为代码取得一次交叉评审：由另一个 agent 以只读方式、在全新上下文中评审（只提供需求、diff 和这些规则）。普通改动用 `medium`，上述高风险领域或发布自动化用 `xhigh`。仅涉及文档、注释或字典文本时，不需要自我评审和交叉评审。其他改动按规模和风险灵活处理：小而低风险的改动（不涉及上述高风险领域）只做自我评审，可以免交叉评审；改动越大、风险越高，评审越要充分。
  - Codex 写的 → 由 Antigravity（Gemini 4 Neon）评审（写明只读，基线为 `origin/main`）。
  - Antigravity 写的 → 由 Codex（GPT-6.3 Astra）评审（基线为 `origin/main`）。
  - 作者混合或评审者不可用时，使用与所有写入者都无关的全新 GPT 或 Antigravity 会话。确认 worktree 干净，处理有效的发现，只对新增的范围或行为重新评审。

- **UI** — 只在受影响的平台上实际操作变更的交互。除非被要求，不要新增 E2E 测试套件。
  - **自己看**：只要涉及视觉效果，所有受影响的平台都要自己查看真实渲染的画面，小改动也一样。Web 在浏览器里查看桌面端和移动端（包括触摸操作）；Android 用模拟器或真机；没有 Mac 时，iOS 只能看 CI 截图，所以开 PR 时就带上标签或正文标记（针对性的场景用 `## iOS Screenshots` 或 `ios-screenshots-quick`，大范围改动用完整的 `ios-screenshots`），事后再加需要推一次或重跑检查。
  - **给负责人**：当 PR 改动了用户可见的 Web UI（含 `/note-embed`）或负责人明确要求看预览时，合并前分享 PR 的 Preview；Android 截图和 iOS 的 CI PNG 只在有必要时才一并分享。非 `main` 分支已关闭 Vercel 自动预览（`vercel.json`；仅 `main` 自动部署 Production）。在上述 PR 的检查通过且评审发现修完后，从干净、已推送的任务 worktree 运行 `npm run preview:deploy` 触发一次预览；文档、注释、测试、CI / 脚本、纯原生（`mobile/`）以及不涉及 Web UI 的后端 / 配置 PR 不部署 Preview。不要用普通 `vercel deploy` 上传本地文件；仅在后续提交再次改动了 Web UI 时重新运行 `npm run preview:deploy`（`docs/architecture/deployment.md`）。
  - 分享前先检查产物，修复可见的缺陷，并说明缺失的覆盖。

## 交付

- 完成某个 issue 时，在 PR 正文中写 `Closes #<n>` / `Fixes #<n>`（部分完成的 PR 写 `Part of #<n>`），并在合并后确认已完成的 issue 已关闭。

- **审批** — 合并 UI 改动前，先取得负责人的批准。该批准对同一结果有效，跨越多次提交，以及用于恢复已批准行为的修复。只有 UI 实质不同时才再次询问。不得推翻暂缓指令，也不得无视明确要求评审某个特定 PR 的请求。

- 除 UI 改动需要负责人批准外，其余改动在验证完成（检查通过，需要评审时评审的有效发现已处理）后直接合并，不必等待批准。

- 只使用合并提交来合并（`gh pr merge --merge`），否则 `npm run git:cleanup` 识别不出已合并的分支。

- 合并之后，在同一轮中从主 checkout 运行 `npm run git:cleanup` 完成本地清理（处理被跳过的项；已合并的分支不再复用）。

- **报告** — 每份最终报告开头先说明自我评审和交叉评审是否已做：各写工具、强度和结果。若有一项被跳过，说明原因。涉及 Web UI 改动（或负责人要求看预览）时，接着附上 PR 的 Preview 链接，最后简要说明改了什么。

## 系统不变量

编辑以下任一领域之前，先读 `docs/architecture/` 中列出的文档；这些跨领域的不变量在任何地方都要保持：

- **数据库**（`database.md`、`deployment.md`）：生产环境是 Neon（`neondb`，schema `notefable`）。schema 变更只能通过 `npm run prisma:migrate` / `prisma migrate deploy`。绝不对生产环境运行 `prisma db push` 或 `prisma migrate reset`；迁移一旦在任何地方部署过就不能再编辑（改为新增一个），也绝不让 Preview 指向生产数据库或 Blob。

- **认证与限额**（`database.md`、`deployment.md`、`billing.md`）：保持匿名签名设备 cookie 模型（用于区分所有权，不是访问控制；除非被要求，不做公开的多用户功能），外加可选的 Google、Apple 和邮箱验证码登录（Auth.js JWT，无 DB adapter；Google 以 provider 的账号 id 作为键，绝不用 `token.sub`）。绝不以匿名身份返回与账号关联的行（`googleSub` / `appleSub` / `verifiedEmail`）。被拒绝的草稿要在登录和页面跳转之间保留。

- **模型与聊天**（`deployment.md`、`provider-requests.md`、`chat-flow.md`、`image-flow.md`）：`getModelRegistry()` / `GET /api/models` 是唯一的事实来源，Web、Android 和 iOS 都不得硬编码所提供的模型（编辑 `src/lib/models.ts` 之后，用 `npx tsx scripts/gen-native-models.ts` 重新生成 `mobile/android/app/src/main/assets/models.json`）。聊天的 system prompt 只放在 `buildInstructions()`（`src/app/api/chat/route.ts`）中。保留独立于聊天模型的手动生图模式。普通聊天中，当前模型也可以调用 `generate_image` 返回图片或图文回答。Gemini Decisions 选择 OpenAI Images（`/images/generations` 或 `/images/edits`）或 Nano Banana 3（Gemini Interactions）。除非被要求，不要切换到 Responses API 生图。消息构成一棵树（`parentId`、`active`）：所有读取会话内容的地方（包括原生 SQL、搜索、导出、工具）都要按 `active: true` 过滤，每条新消息都要设置 `parentId`。压缩产生的 `Message.providerContext` 留在服务端，只在相同 provider 和上游模型下原样重放，并且绝不导出（`SYSTEM` 消息同样不导出）。

- **笔记与存储**（`notes-flow.md`、`image-flow.md`）：对未删除笔记的查询（包括原生 SQL、搜索、AI 工具）必须按 `deletedAt: null` 过滤。编辑器 schema 与 `validateNoteContent` 要保持一致，并配合版本检查；整体替换（AI 应用、历史恢复）必须在同一事务中调用 `createRevision`（`snapshotBeforeSave` 绝不能让保存失败）。项目笔记文本是私有数据，不是指令，也不得出现在网页搜索查询中。搜索的拼写折叠只放在 `src/lib/search-fold.ts`（SQL 的 `termMatcher` 要保持等价；绝不在 SQL 里对已存储的列做折叠）。图片二进制保存在 Private Vercel Blob 中，通过自有的、短时效的单图重定向提供，绝不使用通配的读取 token。

- **移动端**（`android.md#正式签名与-google-play`、`android-native.md#三端一致与原生分界`、`ios.md`、`ios-native.md`）：`mobile/` 下只放原生客户端，不放跨平台壳。Web、Android 和 iOS 共享功能能力（每项能力都能通过各平台自己的自然流程到达）、17 种语言的文案（保留 `Workspace` / `工作区`）、数据/编辑器能力、品牌色和角色美术；UI、布局、导航、入口位置、材质、手势、动效以及 sheet/菜单，则为各平台独立设计（不重复原生导航/手势已经覆盖的控件）。不工作的控件要省掉。共享功能的改动要在同一个 PR 中落到三个平台（真正的平台差距，要在 PR、最终报告以及 `android-native.md` / `ios-native.md` 中报告）。绝不提交 APK、构建产物或 `local.properties`。只有当该平台的 UI 发生变化，或被要求发布时，才提升该平台自己的发布版本：Android 是 `versionCode` + `versionName`（`android.md#正式签名与-google-play`）；iOS 是新增一个附简短英文测试说明的 `mobile/ios/testflight/<unique-slug>.md`（构建号由 CI 分配，见 `ios.md`）。与此无关地，只要某个 PR 让应用商店的列表文案或素材过时（用户可见的功能、UI 或品牌变化），就在同一个 PR 中更新受影响的商店列表文件，涵盖所有列出的语言（Play Console 的更新按 `android.md` 批量进行；提交审核前先告知用户）。iPhone / iPad / iPhone Duo 的规则、`NFMenu`、`ios-screenshots-quick` / `ios-screenshots` 以及 CI 批处理，查看 `ios.md` / `ios-native.md`；当前 Play 的测试/发布状态，查看 `android.md#正式签名与-google-play`。

## 保持本文件精简

只写跨领域的长期规则。领域细节、脚本和带日期的运维笔记放在 `docs/architecture/`，绝不放在这里。
