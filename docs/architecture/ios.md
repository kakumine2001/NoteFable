# iOS 应用发布与 CI

> 目录：`mobile/ios/`（原生 Swift / SwiftUI）。本文记录 GitHub Actions 的 PR 检查、App Store Connect / TestFlight 自动打包上传流程、云端签名边界、App Store 商店信息的写入，以及注册 Apple Developer 账号后的启用清单。

与 Android 端（[android.md](android.md)）一致，iOS 客户端的应用 ID（Bundle ID）为 `com.kakumine.notefable`。日常本地编译、模拟器运行、交互测试和界面截图直接在 `dev-01` 上通过 `x86Sim` 完成；正式打包、Apple Cloud Signing 签名与上传 App Store Connect（进入 TestFlight）以及合并前的官方 macOS 检查仍由 GitHub Actions 的 macOS runner 负责。

## 本地开发与模拟器验证（dev-01 / x86Sim）

`dev-01` 已配置完整的 Linux 本地 iOS 构建与模拟器环境（无需 Mac，无需保持 Apple 账号登录）：

- **已装组件**：`~/.local/bin/x86sim`（无 root 模式）、Swift 6.4.3、Swift Build、XcodeGen、iOS 27.3 SDK、iOS 27.2（`24B8117`）模拟器镜像（已生成 AOT 预翻译缓存）以及默认设备 `notefable-dev`（iPhone 17 Pro）。
- **常用命令**：
  - 本地编译模拟器包：`x86sim dev build mobile/ios`（自动运行 `xcodegen generate` 并用 Swift Build 构建 `NoteFable.app` 含分享扩展）。
  - 启动 / 停止模拟器：`x86sim start notefable-dev` / `x86sim stop notefable-dev`，等待桌面就绪：`x86sim --phone notefable-dev wait home`。
  - 安装并启动：`x86sim --phone notefable-dev install <NoteFable.app>`，`x86sim --phone notefable-dev launch com.kakumine.notefable`。
  - 界面检查与交互：`x86sim --phone notefable-dev snapshot`（读取无障碍元素树）、`tap @eN`（点击元素）、`io screenshot <out.png>`（截取高清图）。
- **与 CI 的分工**：日常 iOS 改动和 UI 视觉验收一律在 `dev-01` 本地完成，**不再为常规改动给 PR 打 `ios-screenshots-quick` / `ios-screenshots` 标签**；PR 检查只跑官方 macOS 构建与 Core 单测，正式归档签名和 TestFlight 发布继续走 GitHub Actions macOS。CI 截图工作流保留给跨系统版本（iOS 18 / 26 / 27）大回归或 App Store 商店截图。

## PR 检查

- 工作流：[`.github/workflows/ios-pr.yml`](../../.github/workflows/ios-pr.yml)
- 面向 `main` 的 PR 改动 `mobile/ios/**`、Android 共享 assets、iOS 构建或发布工作流、版本、截图配置、TestFlight 脚本与测试、`scripts/ci/mobile_checks.py` 时运行。只改 PR 标题、正文、商店截图或普通 Markdown 文档时跳过。`mobile/ios/testflight/**` 是发版输入，始终检查。
- Linux 先测试版本号、截图配置和 TestFlight 脚本，并校验本次版本号。共用的合并来源脚本交给 Web 检查，商店信息单测交给商店检查，不重复执行。
- **复用同一 PR 的成功结果**。后续推送只改构建号、发版说明等不影响 iOS 的内容时，Linux 任务根据合并后的 iOS 文件、共享资源、检查脚本和截图请求核对上一次推送。仅在同仓同 PR、前一次运行成功、Core 单测与模拟器构建都通过、所需截图产物仍有效时复用，并在任务摘要中链接原图所在的运行。首次检查、手动重跑、商店截图、显式 UI 测试、截图配置变更或证据不全时按正常流程执行。合并时继续核验版本和发布条件。
- 需要重新构建时，只有校验通过且仓库存在 `mobile/ios/project.yml` 时，才启动两台并行的 `xcode-27` 镜像（macOS + Xcode 27）：`core-tests` 运行 Core 的单元测试（`mobile/ios/scripts/ci-core-tests.sh`：`swift test` 加一个时限，测试挂住时打印卡住的调用栈并提前结束，不把任务时限耗完），`ios` 用 XcodeGen 生成工程并做模拟器无签名构建。PR 检查不接触任何发布凭据。
- **本机与 CI 分工**：日常编译、Core 单测与 SwiftUI 模拟器视觉验证均可在 `dev-01` 上通过 `x86Sim` 本地闭环；合并前尽量成批推送 iOS 改动以节省 GitHub Actions macOS runner 分钟数。
- **启动预热与面板计时（#310）**：只有 Debug 包在统一日志里记 `NoteEmbedWarmup` 类别（见 [ios-native.md](ios-native.md) 的“启动预热、身份与面板就绪”）；TestFlight 是 Release 包，不记。本地可直接用 `dev-01` 的 `x86Sim` 模拟器或截图任务产物 `NoteFable-sim.tgz` 测量。
- **模拟器截图（两档，默认不跑；日常改动改走本地 `x86Sim`，仅跨版本回归时按需触发）**：两档触发条件都由 `version` 任务在每次运行时向 GitHub 现查，后加标签或改完 PR 描述后推一次提交或重跑本检查即可生效；任一档激活时，`ios` 任务都会把 Debug `NoteFable.app` 打包上传为 `NoteFable-sim.tgz`。
  - **轻量预览截图（`ios-screenshots-quick`，推荐用于小幅 / 局部 UI 改动）**：在 PR 描述加入 `## iOS Screenshots` 段落（由 `scripts/release/ios-screenshot-config.py` 解析校验，可写 `scenes:`、`variants:`、`devices:`，以空格或逗号分隔；省略项或仅打 `ios-screenshots-quick` 标签时默认 `scenes: chat drawer workspace`、`variants: light dark`、`devices: iphone ipad`）。只在单台 `macos-15`（iOS 26）上先在后台预启动首个目标设备（与编译并行），再顺序截取指定设备与变体的指定场景（`ci-screenshots.sh` 的总览页 `index.html` 仅列出本次请求或拍到的场景），产物上传为 `ios-screenshots-quick`（保留 14 天；截取在任务 25 分钟时限前 150 秒停下〔`NF_CAPTURE_DEADLINE`〕，没拍完的报错，已拍的照常上传；各场景的分段耗时、主线程卡顿和卡住时的 `sample` 调用栈见 [ios-native.md](ios-native.md) 的界面截图一节）；请求所有者审批合并前先下载 PNG 并在聊天中直接展示给所有者。
  - **全量回归截图（`ios-screenshots`，用于大幅 UI / 导航 / 材质改动）**：PR 带 `ios-screenshots` 标签时跑（同时带两标签时跳过轻量任务、以全量为准）。手机端三个矩阵任务分别在 `xcode-27`（iOS 27）与 `macos-15`（iOS 26、iOS 18）上与构建同时启动：先屏蔽生产域名，再在后台用 `mobile/ios/scripts/ci-screenshots.sh --boot-only` 预启动模拟器（托管机器上冷启动要 2～6 分钟，和构建重叠掉），轮询到 `ios` 任务成功后下载安装包并运行 `mobile/ios/scripts/ci-screenshots.sh`（`ios` 任务失败则截图任务直接失败），在屏蔽生产域名的隔离环境下以 Debug fixture 模式（`-NFFixtures YES`、按账号形态同进程批量切换场景，不接触线上接口与真实 Cookie/偏好）截取 PNG：默认变体 `light dark ja ar rt`，`light` 拍全部 31 个场景，`dark` 拍 19 个，`ja`（系统日语）拍 2 个（`drawer` / `drawer-guest`），`ar`（系统阿拉伯语）拍 12 个，`rt`（降低透明度）拍 14 个，每个手机系统共 78 张（各变体拍哪些在脚本的 `variant_scenes` 里，挑外观有差别的：内容从浮动玻璃栏下面滚过、玻璃选择器、提示条等）；`ar-app`（系统英文 + 应用内阿拉伯语，靠 App 自己的窗口同步镜像，4 个）和 `hc`（增强对比度，3 个）只在 `NF_VARIANTS` 点名时拍，`NF_ALL_SCENES=1` 让每种变体都拍全部场景。每个场景的 READY 行要报对外壳走的路径（`glass=`：iOS 26+ 为 `native`、更早的系统为 `material`、`rt` 为 `solid`），`hc` 还要报 `increaseContrast=true`，不符时任务失败；`chat-keyboard` 没报 `keyboard=up`（模拟器没弹出软键盘）只记警告。脚本生成总览页 `index.html`，分别上传为 `ios-screenshots-ios27`、`ios-screenshots-ios26` 与 `ios-screenshots-ios18`（保留 14 天）。同一构建也在 iPad 模拟器上按 `light dark ar rt` 截取常驻侧栏展开、手动收起（`sidebar-collapsed`）与主要页面的截图（`ios-screenshots-ipad`）。
- **模拟器 UI 测试（`ios-ui-tests`）**：默认不跑，只有 PR 带 `ios-ui-tests` 标签时才跑（由 `version` 任务现查，避免每次推送消耗 macOS 分钟数）。带标签时，`ios` 任务在 `xcode-27` 上追加 `xcodebuild build-for-testing` 编译 `NoteFableUITests` 目标（`mobile/ios/UITests/`），连同 `NoteFable.app`、`NoteFableUITests-Runner.app` 与 `.xctestrun` ad-hoc 签名并打包上传为 `NoteFable-uitests.tgz`；`ios-ui-tests` 任务在 `macos-15`（iOS 26 模拟器）上与构建并行启动，先在 `/etc/hosts` 屏蔽生产域名并用 `ci-screenshots.sh --boot-only` 预启动模拟器，等构建完成后下载并运行 `mobile/ios/scripts/ci-ui-tests.sh`（`xcodebuild test-without-building`，离线 fixture 模式 `-NFFixtures YES`，无密钥），结果 `.xcresult` 与日志上传为 `ios-ui-test-results`（保留 14 天）。

## App Store 商店截图

和上面的模拟器截图分开，只有 PR 带 `ios-store-screenshots` 标签时才跑（标签同样现查；`ios` 任务在任一截图标签下打包模拟器 App）。矩阵任务 `ios-store-screenshots` 在 `macos-15` 的 iOS 26 模拟器上拍 iPhone 17 Pro（1206 × 2622）和 iPad Pro 13 英寸（M5，2064 × 2752），浅色。用 iOS 26 是因为 iOS 27 模拟器的截图常缺灵动岛、左上角多一块黑块。和模拟器截图任务不同，它等 `ios` 任务成功后才启动：两个标签都带时，占着 macOS 机器干等的任务太多，构建可能一直排不上。

- **原生界面**：和平时一样的离线 fixture 模式，换成商店故事 `-NFFixtureStory store`（`Core/App/FixtureStoreData.swift`：对话内容取自 Google Play 截图，侧栏和工作区是学习用的项目和页面，账号 “Alex”）。场景 `store-answer` / `store-table` / `store-workspace` / `store-mindmap` / `store-slides` / `store-models` / `store-plan`。
- **思维导图和幻灯片用真实的网页编辑器**：`mobile/ios/scripts/ci-store-server.sh` 在同一台机器上起本 PR 代码的 `next build` + `next start`（临时的 Homebrew PostgreSQL，随机的 `COOKIE_SECRET`，不用任何仓库密钥，生产域名照样屏蔽；依赖用 `npx -y npm@11.6.2 ci` 装，runner 自带的 npm 11.19 会认为本仓库的 lockfile 缺 `@emnapi/*`），把 `mobile/ios/app-store/seed/` 的两页经 `POST /api/pages` 建好（走产品自己的校验），改成固定 ID `fx-store-board` / `fx-store-deck`。App 用 `-NFEditorServer http://localhost:3000 -NFEditorCookie <设备 Cookie>` 打开它；只给 CI 里这份模拟器 App 加 ATS 的本地网络例外。种子改动用 `node node_modules/tsx/dist/cli.mjs scripts/gen-ios-store-seed.ts` 重新生成（不调用 AI），`src/lib/ios-store-seed.test.ts` 检查本体、题名和 ID。网页场景等到画布画出来才报就绪，思维导图再缩小一档。
- **网页空白的处理**：刚启动的模拟器偶尔让第一个 WebView 整个进程都是空白，所以正式拍之前先拍一次思维导图丢掉（`NF_WARMUP_SCENES`）；合成时检查网页区域不是一片纯色，空白或超时就整轮重拍一次。
- **合成**：`mobile/ios/scripts/ci-store-compose.sh` 用无头 Chrome 把原图装进 `mobile/ios/app-store/frame.html`（标题和顺序与 `mobile/android/play-store/screenshots/` 相同，字体 Inter，SIL OFL，固定版本下载并校验），`sips` 转成不带透明通道的 JPEG，尺寸不对就失败。
- **产物**（保留 14 天）：`ios-store-screenshots-iphone` / `-ipad` 里是 `screenshots/<设备>/NN-名称.jpg`；原始截图、模拟器日志和网页服务日志在 `ios-store-captures-<设备>`。看过没问题后把成品解压到 `mobile/ios/app-store/` 并提交（得到 `screenshots/<设备>/`；上传 App Store Connect 是另外的步骤）。

## 自动打包与上传 App Store Connect（TestFlight）

- 工作流：[`.github/workflows/ios-release.yml`](../../.github/workflows/ios-release.yml)
- 版本脚本：[`scripts/release/ios-version.sh`](../../scripts/release/ios-version.sh)

### 触发与版本规则

- **何时发布**。iOS 界面改动或明确发版时，在 PR 新增一份 `mobile/ios/testflight/<unique-slug>.md`，用简短英文直接写 What to Test。例如 `mobile/ios/testflight/chat-sources.md`。内部发版可写 `default` 使用通用说明。文件名只用小写字母、数字和分隔单词的短横线。说明随代码审核，合并后不可修改、删除或重命名。文档 PR 和普通内部改动不添加此文件。
- **自动编号**。归档构建号等于 `project.yml` 里的整数基数 `CURRENT_PROJECT_VERSION` 加目标提交中发版说明的数量。并行 PR 各自只写一份不同名的说明，按合并顺序编号。PR 上的数字是预估值。用 `bash scripts/release/ios-version.sh --effective-build HEAD` 查看当前提交的实际编号。归档时覆盖 App 和扩展的构建号，并核对两者。项目文件保持原值。
- **兼容和校验**。旧式单独调高基数仍会发版，不能同时添加说明。拒绝无效数字、回退、重名、重复定义和溢出。改 `MARKETING_VERSION` 时有效构建号也必须增加。首次引入项目跳过发布。
- **合并与重放**。仅发布已验证合入 `main` 的 PR。自动推送比较合并提交与第一父提交，手动 `workflow_dispatch` 可指定主线第一父链上的 40 位合并 SHA。发布任务按 `ios-appstore-testflight` 串行执行，出队后核对最新主线有效构建号，已被更高编号取代的任务跳过。手动重放保留原提交和编号。

### 无 Mac 云端签名与安全边界

- **Runner 与 SDK**：使用 GitHub 的 `xcode-27` 镜像（默认 Xcode 27 / iOS 27 SDK）。App Store Connect 从 2027 年 4 月起要求用 iOS 27 SDK 构建（ITMS-90725），旧的 `macos-26` 只带 Xcode 26。
- **凭据前置检查**：在跑测试和安装工具前先校验 `appstore-publish` 的必需 Secrets 是否齐全且格式正确，缺失时直接列出缺项并快速失败。
- **构建与云端签名**：
  1. 发布前核对同仓同 PR 最新尝试成功的 Core 单测步骤、实际合并内容及 Xcode、Swift 和 SwiftPM 解析出的依赖锁。只有全部匹配才跳过重复单测。手动重跑、跨仓、查询失败或输入变化时运行原 `ci-core-tests.sh`。只读取检查记录，不下载 PR 构建物，照常运行 `xcodegen generate` 并独立归档。
  2. 写入临时 `Config/Local.xcconfig`（注入 `DEVELOPMENT_TEAM` 与可选的 Google iOS 客户端配置，退出即删），以 `CODE_SIGNING_ALLOWED=NO` 执行 `xcodebuild archive` 生成 `.xcarchive`，核对包内 `CFBundleVersion` / `CFBundleShortVersionString` 与计划版本一致。
  3. 从构建配置读取 `CODE_SIGN_ENTITLEMENTS`（若配置了 entitlements 文件但缺失则直接失败），用 ad-hoc `codesign --force --sign "-" --entitlements ...` 补写权限声明，防止 `CODE_SIGNING_ALLOWED=NO` 导致 Associated Domains（`applinks:app.notefable.com`）在导出阶段丢失。
  4. 通过 `xcodebuild -exportArchive`（`method: app-store-connect`、`signingStyle: automatic`、`destination: export`、`manageAppVersionAndBuildNumber: false`）配合 `-allowProvisioningUpdates` 和 App Store Connect API Key（`.p8`）由 Apple 云端自动签名导出 `.ipa`，无需本地 `.p12` 证书或手动维护描述文件。
  5. 通过 `API_PRIVATE_KEYS_DIR` 指向 `$RUNNER_TEMP` 下的临时目录，用 `xcrun altool --upload-app` 将 `.ipa` 上传到 App Store Connect（进入 TestFlight）。
  6. 上传完成后，`distribute_external` 任务在 `ubuntu-latest` 上运行（不消耗 macOS 分钟数）：通过 `scripts/release/ios-testflight-notes.py` 优先使用本次新增的发版说明，旧式发版提取合并 PR 描述中的 `## TestFlight`（或 `## What to Test`）段落作为「测试内容」，若 PR 未填写面向用户的说明（例如仅后端优化）则回退到通用 Beta 测试文案；文本里先去掉 App Store Connect 可能不收的字符：非 BMP 的 emoji、`<` `>`、零宽连接符和变体选择符，以及 Unicode “其他符号”（So）类字符（`©` `®` `™` `°` 保留；`⌘` `⇧` `⌥` `⌃` `℃` `▸` 等有含义的换成文字，如 `Cmd+`、`°C`、`/`）。实际确认被拒的只有 `✓`（build 20 因它 409 `INVALID_TEXT`、没能分发），其余是按类别推断的；所以 `ios-testflight-distribute.py` 写入测试说明时如果仍收到 409 `INVALID_TEXT`，会先去掉报错里列出的字符重试一次，再不行就改用通用文案，构建照样分发；随后通过 `scripts/release/ios-testflight-distribute.py` 复用同一套 App Store Connect API 凭据，等待构建处理完成（`VALID`）、写入 `en-US` 测试说明、将构建加入 `External` 外部测试组并在需要时提交 Beta 审核。
- **安全边界**：发布 Secrets 仅存于限制 `main` 分支的 GitHub Environment `appstore-publish`，不放仓库级 Secrets（Apple 凭据与 API 密钥存放位置见 Notion `API Keys` 数据库的 `Apple Developer & App Store Connect Keys`，仅记位置、绝不入库）；临时 `Config/Local.xcconfig` 写入 `mobile/ios/Config/` 并在归档步骤结束时由 `trap` 删除，`.p8`、`ExportOptions.plist`、`.xcarchive` 与 `.ipa` 均落在 `$RUNNER_TEMP`（`umask 077`）并通过 `trap` 清理；不把持密任务的输出写入共享 Actions cache。

## App Store 商店信息写入

- 工作流：[`.github/workflows/ios-store-listing.yml`](../../.github/workflows/ios-store-listing.yml)（iOS App Store listing），脚本 [`scripts/release/ios-store-listing.py`](../../scripts/release/ios-store-listing.py)（只用 Python 标准库，JWT、API 请求和密钥处理复用 `ios-testflight-distribute.py`）。内容来源是 [docs/app-store/listing.md](../app-store/listing.md)，名称和描述取自 [docs/play-store/listing.md](../play-store/listing.md)；提交审核用的信息取自 [docs/app-store/review-info.md](../app-store/review-info.md)，由同目录的 [`ios-store-review.py`](../../scripts/release/ios-store-review.py) 处理（由上面的脚本调用）。
- 只能手动运行（Actions → Run workflow，限 `main`），`appstore-publish` 的同一套 API 密钥只给运行脚本的那一步。默认 **dry run**：只读 App Store Connect，按语言和字段打印现值与新值、截图计划（同时写进 job summary）；勾选 `apply` 才写入。先跑 dry run，看过再 apply。重复运行只改有差异的字段，一个语言被拒（例如名称已被占用）不影响其他语言，最后任务标红。服务器出错（5xx）时写请求可能已经生效，所以不重发（限流 429 照常重发），直接记为失败，再运行一次按现状补齐。
- 写入范围：名称、副标题、隐私政策网址、描述、关键词、推广文本、技术支持与营销网址、主次类别、en-US 截图，以及下一条的提交审核信息。不提交审核，不碰价格、销售范围、内容版权声明、App 隐私和构建，不创建订阅组或内购商品（脚本只放行列出的写入接口，新增的几项还限定了能带的字段）。
- **提交审核信息**：
  - 年龄分级问卷的 26 个答案（`kidsAgeBand` 和各种分级覆盖项不写）。
  - App 审核备注：写 `notes`，不写联系人和演示账号名密码；App 不需要账号，所以在没有填演示账号时把“需要演示账号”设为否（Apple 默认是）。还没有审核信息记录时尝试只带备注创建。联系人没填全时 Apple 可能拒绝写入（改已有记录实测会拒绝）：返回 409 且错误都指向联系人字段时只警告，所有者在 App Store Connect 填好联系人后再运行一次；联系人已填全时的 409 和其他错误记为失败。
  - 版权。
  - 已经存在的订阅组与 `com.kakumine.notefable.pro.monthly` 的各语言显示名和描述（订阅元数据 v2 接口）。只改 `PREPARE_FOR_SUBMISSION` 的版本。没有草稿时和最新的、没被替换的版本比较：一个版本都没有，或文字不同且所有版本都审完了（已批准、被拒、被替换）时建一个草稿元数据版本（要所有者自己送审）；还有版本在审核流程里时只警告。找不到订阅组或商品时跳过。
  - TestFlight 的 Beta 版 App 描述（en-US），只在字段为空或这条本地化还不存在时写入（已经填过的保留，日志只说明保留、不打印内容，不计入改动或缺项），不写反馈邮箱。
  - 某一项读不到时跳过这一项（订阅组和商品的文字分开算），其他照常；`apply` 时任务标红。
  - 这几项的某个写入被拒（包括 403）只记为这一项失败，其他继续；401（密钥无效）才中止。商店文案和截图的写入遇到 401 / 403 仍然立即中止。
- **只读检查**：每次运行（中途停下的也一样）最后列出提交审核还缺什么（年龄分级、审核信息、内容版权声明、版权、版本号与 `project.yml` 的 `MARKETING_VERSION` 是否一致、是否选了构建、价格与销售范围、订阅组和商品的状态、当前版本的本地化、价格、销售范围与审核截图、TestFlight 测试信息）。订阅商品的状态只有待提交、等待审核、审核中、等待构建一起批准、已批准算齐（下架等其他状态记为缺项）。查不了的项标 `[unknown]`，结尾的汇总里和缺项分开计数。App 隐私、DSA 交易者身份、协议和税务接口读不到，要在网页上看。
- **公开日志**：仓库和 Actions 日志是公开的。联系人姓名、电话、邮箱、演示账号和反馈邮箱只显示“set / not set”；审核备注、版权、Beta 描述的现值不打印（只打印仓库里的新值）；这些记录的接口出错时只打印状态码和错误代码，不打印 Apple 的说明文字（没收到 Apple 回应时只打印是网络错误还是脚本自己拒绝写入）。
- 需要 App Store Connect 里正好有一个可编辑的 iOS 版本和 App 信息（准备提交、被拒等状态）；没有就停下，不会新建。
- **截图**：`mobile/ios/app-store/screenshots/` 下的 `iphone/`、`ipad/`（en-US）及 `<locale>/{iphone,ipad}/`（其余 16 种本地化语言，`es/` 由 `es-MX` 和 `es-ES` 共用；PNG / JPEG、不带透明通道），按文件名排序；文件夹不存在就跳过。本地化大标题截图由 `scripts/release/gen-localized-store-screenshots.py` 根据 `scripts/release/store-screenshot-captions.json` 生成。用 App Asset Library 接口（旧的 `appScreenshotSets` 已弃用），按像素大小对照 Apple 的参考数据（`appAssetLibraryRefData`）归到 App Store 版本用的摆放分组。某个分组的图片或顺序变了才替换：新图全部上传并处理成功后，删掉该分组原来的摆放、按顺序重建；其他分组和资源库里的图片不动。有 en-US 截图、本地却没有对应文件的分组（例如不再提供的尺寸）只警告，不删除。替换时该组每张图都重新上传，参照名带随机后缀（有开发者报告资源库里参照名不能重复）。删掉旧摆放后若中途失败，该分组会暂时空着或不全，再运行一次即可补齐。
- 本机检查文档（不联网、不需要密钥）：`python3 scripts/release/ios-store-listing.py --check`。改到商店文档、商店图片、商店脚本、`src/lib/usage-plans.ts`、`mobile/ios/project.yml` 或测试引用的工作流等输入的 PR 由 [`store-listing-pr.yml`](../../.github/workflows/store-listing-pr.yml) 在 `ubuntu-latest` 上运行这项检查和脚本的单元测试。

## 注册 Apple Developer 账号后的启用清单

以下步骤已经做完（2026-11-24 首个 TestFlight 构建已装到真机），留作换账号或重建环境时的参考（平时合入不升版本号的 PR 不会触发发布）：

1. 注册付费 **Apple Developer Program**，记下 10 位 **Team ID**。
2. 在 Apple Developer / App Store Connect 中：
   - 登记 App Group：`group.com.kakumine.notefable`（主 App 与分享扩展共享待接收内容）。
   - 登记 App ID / Bundle ID：`com.kakumine.notefable`，并开启 **Associated Domains**（匹配 `Support/NoteFable.entitlements` 中的 `applinks:app.notefable.com`）与 **App Groups**（勾选 `group.com.kakumine.notefable`）。
   - 登记分享扩展的 App ID / Bundle ID：`com.kakumine.notefable.ShareExtension`，并开启 **App Groups**（勾选 `group.com.kakumine.notefable`，匹配 `ShareExtension/Support/ShareExtension.entitlements`）。
   - 在 App Store Connect 新建对应的 iOS App 记录。
   - 在 **Users and Access → Integrations → App Store Connect API** 生成 API Key，**权限必须选 `Admin`**（Apple Cloud Signing 需要云端分发证书权限，`App Manager` 会报 `Cloud signing permission error`，且 Key 创建后不能修改权限），下载一次性的 `.p8` 私钥，记下 **Key ID** 和 **Issuer ID**。
3. 在 GitHub 仓库创建仅允许 `main` 分支部署的 Environment `appstore-publish`，配置 Secrets：
   - `APPLE_TEAM_ID`：10 位大写字母数字 Team ID
   - `APPSTORE_API_KEY_ID`：API Key ID
   - `APPSTORE_API_ISSUER_ID`：Issuer ID（UUID）
   - `APPSTORE_API_KEY_P8_B64`：`.p8` 私钥文件的 Base64 编码内容
   - 可选（需成对设置）：`GOOGLE_IOS_CLIENT_ID`、`GOOGLE_IOS_REVERSED_CLIENT_ID`，只在要覆盖 `Config/NoteFable.xcconfig` 里已提交的 iOS Google 客户端时才配
4. 在 App Store Connect 的 **TestFlight** 中：
   - **内部测试（Internal Testing）**：新建一个内部测试组并开启自动分发（Automatic Distribution），把自己加入内部测试人员，并在 iPhone 的 TestFlight App 中接受邀请（未配置内部测试组并分配构建时，即使上传处理完成也不会在 iPhone 上显示可安装）。
   - **外部测试（External Testing）与测试信息**：新建名为 `External` 的外部测试组，并在 **测试信息（Test Information）** 中填好 Beta 应用说明、反馈邮箱、联系人和登录要求（NoteFable 无需登录，取消勾选「需要登录」），否则首次提交 Beta 审核会被 Apple 拒绝。
5. 需要发 TestFlight 时，在合入 `main` 的 PR 中新增一份 `mobile/ios/testflight/<unique-slug>.md` 即可自动打包并上传；TestFlight 内部测试无需苹果审核，处理完成后即可直接在 iPhone 安装。
