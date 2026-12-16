# Android 应用

> 目录：`mobile/android/`（Kotlin / Compose）。客户端结构、与网页界面对齐的规则和路线图见 [android-native.md](android-native.md)。本文是开发环境、安装包交付、正式签名与 Google Play、App 内 Google 登录，以及手机浏览器里的网页排版约定。

原来的 Capacitor 外壳（全屏 WebView 打开线上网站）已经删除，`mobile/android/` 现在是原生客户端（曾在 `mobile/native/`）。`mobile/` 下只放原生客户端：`android/` 和 `ios/`（原生 iOS，Swift / SwiftUI，见 [ios-native.md](ios-native.md) 和 [mobile/ios/README.md](../../mobile/ios/README.md)）；不再使用 Capacitor 等跨平台方案。原生客户端的应用 ID 是 `com.kakumine.notefable`；release 包用 Google Play 的上传密钥签名（见下面“正式签名与 Google Play”）。

## 开发环境

- JDK 21（Gradle 和 Android 工具链用）。
- Android SDK：`platform-tools`、`platforms;android-36`、`build-tools;36.0.0`。可以用 Android Studio 的 SDK Manager 装，也可以只装命令行工具后用 `sdkmanager`（或 Google 的 Android CLI：`android sdk install ...`）。
- 可选：Android Studio（图形界面、Compose 预览、模拟器管理）；Google 的 [Android CLI](https://developer.android.com/tools/agents/android-cli)（`android` 命令，给 AI 和脚本用）。首次启动 Android Studio 时在向导里选 Custom，把 SDK 指到已有的目录，避免再下载一份。
- Windows 上 `android emulator` 命令被 Google 禁用，模拟器在 Android Studio 的 Device Manager 里建；`android studio ...` 一组命令需要 Android Studio 正在运行。
- `mobile/android/local.properties`（不提交）里写 `sdk.dir`，Windows 上用正斜杠，例如 `sdk.dir=A:/Android/Sdk`。写成反斜杠会被当作转义字符，构建报"文件名、目录名或卷标语法不正确"。
- 构建命令和产物位置见 [android-native.md](android-native.md#构建与测试)。
- 在设备上量“启动到编辑器预热好”和打开面板 / 提案预览的时间：装 debug 包后 `adb logcat -s NoteEmbedWarmup`（每行带进程启动以来的毫秒数，说明见 [android-native.md](android-native.md) 的“启动预热、身份与面板就绪”）。在没有 KVM 的 `dev-01` 上，也可用软件模拟检查界面及功能。先安装 Android Emulator 和 x86_64 系统镜像、创建 AVD，再用 `ANDROID_I_WANT_MY_TCG=yes emulator -avd <AVD_NAME> -no-window -no-audio -no-boot-anim -accel off -gpu swiftshader_indirect -no-snapshot` 启动。用 `adb shell getprop sys.boot_completed` 确认开机完成，再通过 `adb reverse` 把本机隔离后端提供给调试包。旧镜像自带的 WebView 可能无法执行当前编辑器，需另用近期镜像核对。软件模拟的响应时间不能代表真机性能。

## 安装包交付

所有交给用户的包只用一种签名：Play 的应用签名密钥。所以 Google Cloud 里只需要一个 Android OAuth 客户端（`NoteFable-Android`），本机签名的包（debug 和本机 release）不能用 Google 登录，开发时用邮箱验证码登录，要测 Google 登录就装 Play 签名的包。

**暂停：用户说恢复之前，不要下载 Play 签名的通用 APK，也不要往 Drive 上传任何 APK（暂时不执行“Drive 规则”）；也不要把它当作下一步提出来。** 用户解除暂停后，删掉这一段。

测试人员通过 Play 的测试轨道（内部测试 / alpha / 开放测试）安装，使用 Play 签名并支持 Google 登录。Drive 交付恢复后，从 Play Console 的 App bundle explorer 下载该版本的 Play 签名通用 APK，再按下方规则上传。侧载的 APK 不支持 Play 购买。

Drive 规则：

- 每次向用户交付 APK，都要上传到现有的 Google Drive [NoteFable 文件夹](https://drive.google.com/drive/folders/1z2T9eDI83TVK1eD3zUW0ctBMbmhuXv6r)，并提供该文件的 Drive 链接；只给本地路径不算交付完成。文件夹只保留一个最新 APK：先上传新包并核对，再把旧包移入回收站。
- 交付的是 Play 签名的通用 APK（R8 压缩后约 2.5 MB）。Drive 连接器单个文件上限 10 MB；不交付本机构建的 APK（签名不同，Google 登录失败）。
- 文件名 `NoteFable-v<版本>.apk`，版本取自 `mobile/android/app/build.gradle.kts` 的 `versionName`；仅供测试的包在文件名里注明 `dev`。保留文件夹的共享设置。
- 上传前装到手机上跑过一遍（至少能打开、能登录），随后读取 Drive 文件元数据，确认文件名、大小和所属文件夹与本地交付物相符，再报告上传完成。
- 以前侧载的本机签名包（debug 签名或上传密钥签名）和 Play 签名不同，不能直接覆盖安装，要先卸载一次。

## 正式签名与 Google Play

- **上传密钥**：PKCS12 密钥库放在本机用户目录（不进仓库，路径和密码写在 `~/.gradle/gradle.properties` 的 `notefable.upload.storeFile` / `storePassword` / `keyAlias` / `keyPassword`），所有 worktree 共用。`app/build.gradle.kts` 有这些属性时用它签 release 包；缺任何一个时 `bundleRelease` / `assembleRelease` 直接失败，只有加 `-Pnotefable.release.debugSigning=true` 才用 debug 签名（只能自己侧载）。上传密钥只用来把 AAB 交给 Play，它签的包不交付给用户。密钥库和密码要另外备份；丢了可以在 Play Console 申请重置上传密钥，但要等 Google 处理。
- **构建**：`./gradlew bundleRelease` → `app/build/outputs/bundle/release/app-release.aab`（上传 Play）；`assembleRelease` → 本机签名的 APK，只用于本机检查（没有 Google 登录），不交付。每次上传 Play 前 `versionCode` 加 1。
- **PR 检查**。面向 main 的 Android 或发布配置改动由 Android CI 校验 versionCode 并运行单元测试。只改文档、Play 商店 PNG 素材或 PR 标题和描述时不跑 Android 构建。商店素材由商店检查校验，共用的合并来源校验脚本由 Web PR 检查统一测试。检查任务不读取签名密钥、Play 凭据或构建安装包。
- **何时发测试版**：凡是涉及 Android 端 UI 改动（或明确需要发版）并合入 `main` 的 PR，都在同一次 PR 中提高 `mobile/android/app/build.gradle.kts` 的 `versionCode`、更新 `versionName`，并在 PR 描述标明会发布到内部测试、alpha 和开放测试（beta），合并后即自动构建发布以尽早反映改动；仅涉及非 UI / 内部实现的改动且不需要发版时保持 `versionCode` 不变。选用 Play 中尚未使用且高于上一个已发布版本的 versionCode。
- **复用单测**。自动发布时通过只读的 Actions 记录确认同仓同 PR 最新尝试的单测已通过，且合并内容、JDK、Android 平台和构建工具版本与发布环境一致才复用。缺少记录、输入或工具链不同、跨仓或手动重跑时重新运行单测。签名构建和商店上传保持独立，发布任务不使用 PR 二进制产物。
- **自动发布**：`main` 收到推送后，发布工作流先核实该提交确实是合入 `main` 的已合并 PR（`scripts/release/verify-merged-pr.sh`，非 PR 直接推送直接跳过，接口异常则失败），再比较合并提交与它的第一父提交。若发布合并提交因包含 `[skip ci]` 等标记未自动触发，可在 `main` 上通过手动触发（`workflow_dispatch`，可选填 `main` 第一父提交线上的 40 位合并提交 SHA）按同一套已合并 PR、版本号与防覆盖校验补发。versionCode 未变就跳过；版本号降低、格式无效、上调 versionCode 却未更改 versionName，或 PR 改了 versionCode 但 main 已经被别的 PR 升到同一个值时失败。最后这种情况：如果 PR 最后一次推送时 main 已经是那个值，PR 检查就会报错；main 是在那之后才升上去的，PR 检查不会重跑，只有合并后的发布会失败，这时另开 PR 再往上调。仓库只允许 merge commit 合并（squash 和 rebase 已在仓库设置里关掉），不是 merge commit 时工作流直接失败。PR 改了目标分支后，推一次或关掉再打开 PR，Android 检查才会重跑。versionCode 上调时，对这个合并提交跑测试、签名构建一个 AAB，在同一次 Play 编辑里同时发布到内部测试（internal）、alpha 封闭测试和开放测试（beta）轨道。修改其他分支、直接推送、打标签和关闭未合并的 PR 都不会触发发布。发布任务串行执行，排队期间如果 main 已有更高的 versionCode，就跳过旧任务。Play Console 显示审核和可用状态。R8 的 mapping 已打包在 AAB 里，Play 自动取出来还原崩溃堆栈，不要另外上传（重复上传会被 Play 拒收）。
- **凭据**：GitHub Environment play-publish 的部署规则只允许 main 分支，ALPHA_KEYSTORE_B64、ALPHA_KEYSTORE_PASSWORD、ALPHA_KEY_ALIAS、ALPHA_KEY_PASSWORD 和 ALPHA_PLAY_SERVICE_ACCOUNT_JSON 是这个 Environment 的 Secrets；仓库级没有 Android 签名或 Play 发布的 Secrets。发布和商店资料用服务账号 `play-release`（`ALPHA_PLAY_SERVICE_ACCOUNT_JSON` 是它的 JSON 密钥），在 Play Console 里只给此应用这几项权限：查看应用信息、发布到测试轨道（覆盖内部测试、封闭测试和开放测试）、管理测试人员、管理商店展示；没有发布正式版的权限。订阅结算用另一个服务账号 `play-billing`（见 [billing.md](billing.md#配置google-play)）。服务账号密钥的存放位置（仅记位置，不入库）：Notion `API Keys` 数据库的 `ALPHA_PLAY_SERVICE_ACCOUNT_JSON`（发布与商店资料）和 `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`（Play 订阅结算）。Console 里封闭测试轨道显示为「クローズド テスト - Alpha」。应用已不是草稿应用（内部测试和 Alpha 都完全发布过），所以工作流直接以 completed 状态上传。如果 internal、alpha 或 beta 已收到 AAB 但工作流报错，先核对 Console 的版本再重试，Play 不接受重复的 versionCode。可选版本说明取 mobile/android/play-store/release-notes.txt（en-US），只在这次发布的 PR 改了它时才上传，没改就不带说明。
- **正式版权限与开放测试**：Google Play 正式版发布权限已获批（2026-12-09 确认）。开放测试（`beta`）轨道已在 Play Console 完成初始设置（全部 178 个国家/地区、测试人数不限、反馈邮箱同 `LEGAL_CONTACT_EMAIL`），后续提高 `versionCode` 的 PR 合入 `main` 时由自动发布工作流一并发布到开放测试并送审；正式版（production）待准备就绪后另行发布。

- **Play 应用签名**：Play 用自己保管的应用签名密钥（Google 生成，私钥不给开发者）重新签名后分发。Google Cloud 的 Android OAuth 客户端一个只能填一个 SHA-1，所以只登记这一把：`NoteFable-Android`（包名 `com.kakumine.notefable`，SHA-1 取自 Play Console → 应用完整性 → アプリ署名鍵）。Google Cloud 里另有网页用的 `NoteFable-Web` 和 iPhone 用的 `NoteFable-iOS`，没有别的 Android 客户端；以前登记 debug 签名和上传密钥的客户端已删除。不用“鍵を変更”把应用签名密钥换成上传密钥：一把密钥兼任上传和签发，泄露后无法重置上传密钥。OAuth 同意屏幕已经是“正式版 / 外部”，任何 Google 账号都能登录。
- **商店资料**：文字和 Console 表单答案在 [docs/play-store/](../play-store/listing.md)，图片在 `mobile/android/play-store/`；用工作流写到 Google Play，见下面“Google Play 商店资料写入”。
- Play 政策要求的两个应用内功能：设置里的“删除账号”（`DELETE /api/account`，网页 `/delete-account` 说明删除方法）和每条回答“…”菜单里的“报告回答”（`POST /api/reports`，发到开发者邮箱）。见 [chat-flow.md](chat-flow.md) 和 [database.md](database.md)。

## Google Play 商店资料写入

- 工作流：[`.github/workflows/play-store-listing.yml`](../../.github/workflows/play-store-listing.yml)（Google Play store listing），脚本 [`scripts/release/play-store-listing.py`](../../scripts/release/play-store-listing.py)（只用 Python 标准库和 openssl）。只能手动运行（Actions → Run workflow，限 `main`），`play-publish` 里的 `ALPHA_PLAY_SERVICE_ACCOUNT_JSON`（服务账号 `play-release`）只给访问 Google 的那一步。日志是公开的：脚本不打印密钥、账号邮箱和令牌。
- 仅更换应用图标时勾选 `icon_only`（本地参数 `--icon-only`），只同步 en-US 图标，保留其他图片和文案。`apply` 和 `hold` 的送审行为不变。
- 内容来源：应用名、简短说明、完整说明取自 [docs/play-store/listing.md](../play-store/listing.md)（18 个 Play 语言，es-419 和 es-ES 共用一节）；`mobile/android/play-store/` 的 `icon-512.png` 和 `feature-graphic-1024x500.png` 只传到默认语言 en-US；`screenshots/*.png`（en-US）及 `screenshots/<lang>/*.png`（其余 16 种语言，`es/` 由 `es-419` 和 `es-ES` 共用）按文件名排序上传到各自语言，没有本地截图目录的语言沿用默认语言。本地化大标题截图由 `scripts/release/gen-localized-store-screenshots.py` 根据 `scripts/release/store-screenshot-captions.json` 生成。
- 默认 **dry run**：开一个编辑（edit），读取，按语言列出差异（同时写进 job summary），然后删掉编辑，不提交。
- 勾选 `apply`：只写有差异的文字和图片，校验后提交；任何一步失败就删掉整个编辑，什么都不改。**提交就是送审**：改动进入 Google 审核，Console 里已经待送审的改动会一起送；托管发布（Managed publishing）关闭时审核通过就上线。没有差异时不提交。提交前脚本会拉取 `main`，检出的商店文档或图片和 `main` 现在的不一样就拒绝（拉取失败也拒绝），不向 Google 发任何请求：“Re-run jobs” 和排队等待的运行用的还是触发时的提交，要重新 Run workflow，不要 re-run。Google 里已经有改动在审核中时提交失败（`ERROR_IF_IN_REVIEW`，不取消正在进行的审核，例如版本审核），等审完再重新 Run workflow。提交时遇到服务器错误或断网，结果不明，先看 Console 的“发布概览”再重跑。
- 勾选 `hold`（和 `apply` 一起）：带 `changesNotSentForReview` 提交，这次提交不送审，之后在 Console 的“发布概览”里手动送审。**`hold` 不能保证一直扣住**：Google 的接口说明说带这个参数的改动要在 Console 里手动送审才进审核，并和其他未送审的改动放在一起；Google 的并发说明又说任何一次提交都会把 Console 里待送审的改动一起送。两者对扣住的改动哪个生效没有核实过，所以按会被送出处理：之后任何不带 `hold` 的提交（不勾 `hold` 的 apply，或合并提高 versionCode 的 PR 触发的下一次版本发布）可能把它们一起送审，托管发布关闭时审核通过就上线。现在还不能公开的内容不要靠 `hold` 暂存；用了 `hold` 就在下一次这类提交之前到 Console 处理掉。Google 对当前状态的应用可能不接受这个参数，这时提交失败、什么都不改；反过来，应用被拒之后 Google 可能要求带它，按报错提示勾选 `hold` 重跑。脚本不会自己换参数重试。
- 不改仓库不管理的内容：其他语言（例如 es-US）和其他图片类型（平板、电视截图等）原样保留，宣传视频不动；其他语言在 Play 上有自己的图标、置顶大图或手机截图时只警告（它们显示自己的图，不显示 en-US 的）。不碰轨道、版本、测试人员、价格、订阅、联系方式、数据安全声明和账号权限（脚本只放行商店信息用到的接口）。上传图片时带“不是 AI 生成”（和 [console-answers.md](../play-store/console-answers.md#ai-生成内容) 的素材申告一致），换成生成式 AI 做的图时要改脚本里的 `AI_GENERATED_STATE`。
- 重传图片时，该类型先清空再按顺序上传（Play 没有排序接口），传完核对列表顺序。图片是否有变化按 Play 返回的 sha256 判断；如果 Play 返回的是处理后文件的哈希，脚本会警告，之后每次运行都会把图片当作有变化。
- 和发布任务同一个并发组（`android-play-alpha`），不会同时跑：同一个账号开新的编辑会让上一个失效。运行期间不要在 Play Console 里改东西（会让编辑失效）；在本机用同一把密钥运行脚本同样会打断正在进行的发布。
- **同步与送审节奏**：改动用户可见功能、界面或品牌（Logo、角色、名称、配色）的 PR，在同一次 PR 内只更新受其影响而过时的商店资料——覆盖全部所列语言的文字与 Console 表单答案（`docs/play-store/`）以及对应图片素材（图标、置顶大图、截图，`mobile/android/play-store/`）。不要每个 PR 后都立刻更新 Play Console：等进行中的功能都随 Play 版本发完、或所有者要求时，再一次性把 Console 同步到 `docs/play-store/listing.md` 与 `mobile/android/play-store/`。合规声明（数据安全、内容分级）和订阅商品/价格不攒批，随需要的版本即时更新。任何内容送审前先告知所有者将要改动什么；若任务不影响商店资料，在最终汇报中注明。
- 本机检查（不联网、不需要密钥）：`python3 scripts/release/play-store-listing.py --check`（字数上限和图片尺寸；文档里除“其他字段”外的 `## ` 标题必须带语言代码，描述正文里不能有以 `## ` 开头的行）。改到商店文档、`mobile/android/play-store/**`、脚本、工作流，或测试所对照的 `android-release.yml`（并发组）和 `ios-store-listing.py`（文档解析）的 PR 由 [`store-listing-pr.yml`](../../.github/workflows/store-listing-pr.yml) 运行这项检查和单元测试。

## 手机网页界面约定

手机浏览器打开网站时用同一套前端代码，靠屏幕宽度切换排版：小于 40rem 是"手机"，小于 64rem 左侧栏收成抽屉，电脑宽度保持原样（浏览器默认字号 16px 时即 640px / 1024px，文档里其它 px 断点也按这个字号换算）。断点一律写 rem，与 Tailwind 的 `sm:` / `lg:` 同值：CSS 的 `@media` 直接写 rem，JS 用 `src/lib/breakpoints.ts` 的常量。媒体查询里的 rem 以浏览器默认字号为准，用户把默认字号调大时，同一块屏幕会换成更窄一档的排版（例如 125% 字号的 1024px 宽是 51.2rem，侧栏收成抽屉、顶栏出现菜单按钮）；写成 px 会和 Tailwind 的断点错开，出现侧栏和菜单按钮都不显示的宽度。`base.css` 与 `globals.css` 里的规则未分层（unlayered），优先级高于 Tailwind 工具类：按断点改样式时须把同等或更高优先级的 `@media` 规则写在后面，不能靠 `hidden` / `sm:hidden` 覆盖。原生客户端的功能、入口、文案、品牌色和角色与这里的网页一致，材质、导航容器、手势、动效、弹层呈现可以按各端原生（见 [android-native.md](android-native.md#三端一致与原生分界)）。

- **首页的 Chat / Workspace 切换**：空聊天页和没打开页面的工作区，在顶栏下方放一个两键切换（`WorkspaceSwitch`，只在 1024px 以下显示）；开始聊天或打开页面后空状态消失，切换仍在抽屉最上面。
- **顶栏**：聊天中显示当前会话标题和"新建聊天"按钮；手机上不再重复显示页面里的大标题。
- **工作区首页（手机）**：切到 Workspace 时，有页面就显示首页（`notes-home.tsx`）：大标题 Workspace + 行尾圆形 `+`（按当前筛选立即新建）与 `…` 菜单（新建页面 / 新建项目 / 导入 Markdown / 仅 Slides 筛选时可导入 PowerPoint，隐藏桌面端的顶部工具胶囊与快速新建卡片）、类型筛选条、AI 输入卡、最近编辑的卡片（最多 8 个，横向滑动），以及收藏、各项目和按类型分区的页面列表；点一条再打开编辑器。一个页面都没有就显示空状态（保留快速新建卡片与 Markdown 导入入口）。列表模式对应"Workspace + 地址里没有 `page=`"（`src/app/[locale]/app/page.tsx` 的 `syncNotesList`）；编辑器顶栏有"<"回到首页，返回键依次是 页面 → 首页 → 聊天。电脑端没有 `page=` 时同样显示这个首页（大标题换成问候语，保留顶部工具胶囊与快速新建卡片），不自动打开第一个页面。
- **模型 / 推理强度**：手机上是底部抽屉（`model-sheet.tsx`），上方模型是大行，下方推理强度使用与桌面端一致的滑块（`ReasoningSlider`：厂商色填充、粒子流 / Gemini 四芒星、刻度点、圆形滑块、固定 LTR，并配当前档位与「更快 / 更深入」标签）；电脑上仍是小弹窗加滑块（`DesktopModelSelect`）。
- **"＋"**：手机上点"＋"始终弹出"添加文件 / 添加页面 / 创建图片"抽屉（`attach-sheet.tsx`；已保存且有消息的聊天多"Create page"和"Generate slides"两行），开启图片生成后输入框上方出现可取消的标签；图片生成独立于所选聊天模型，由服务端[自动选择图片模型](image-flow.md#2-图片生成)。桌面的"＋"弹出"添加文件 / 创建图片"的小菜单（同样条件下多"Create page"和"Generate slides"两行），"添加页面"留在输入栏里。
- **返回键**：抽屉、两个底部抽屉和图标选择器（1024px 以下，也就是侧栏变成抽屉的宽度），以及搜索、设置、登录等弹窗和各个菜单打开时，网页往历史里推一条记录，浏览器的返回只关面板（都走 `use-back-to-close.ts`）。不管叠着几层面板，历史里只有 1 条目印：每按一次返回只关最上面的一层，下面还有面板就把目印重新积回去，Esc 也只关最上面一层；最后一层被按钮或 Esc 关掉时才把目印退掉（延后一拍，期间又打开别的面板就沿用同一条）。应用自己投递的合成 `popstate` 不算返回。模态 `<dialog>` 关掉（不管是返回、Esc 还是按钮）后，同一个钩子把焦点还给打开它的元素（触屏上不还给输入框和正文，免得弹出键盘）。注意这类历史记录要由真实触摸触发，调试接口的模拟点击不算用户手势，浏览器会跳过。从抽屉里切换聊天 / 笔记时用替换而不是新增，避免留下一个按返回没反应的空记录。
- **尺寸**：手机宽度下输入栏控件 15px / 40px，侧边栏 16px / 44px，触屏图标按钮 40px；悬停样式只对有鼠标的设备生效。
- **大字号**：不缩小文字、不省略内容来"塞下"。抽屉顶栏放不下完整品牌名和操作按钮时，品牌只显示图标，搜索和关闭按钮保持原大小。小于 20rem 时，页面顶栏把保存状态、搜索和菜单移到第二行，避免遮住可编辑的标题。手机输入栏下方一行放不下"＋ / 模型 / 发送"时，模型胶囊先在自身内部把推理强度换到第二行，再窄（小于 18.5rem）就把模型胶囊单独放到上一行，"＋"和发送留在最下一行两端；设置页的语言按钮放不下就移到标签下方，外观三选一按钮放不下就折行铺满，标题折行而不加省略号。空聊天的大标题两行时平衡行长，日语按文节断行（`word-break: auto-phrase`）。日语抽屉先收紧导航和分区标题的留白，换行时避免小假名出现在行首，底部按钮按文节断行。

## Google 登录（App 内）

App 里点"登录"打开和网页相同的登录窗口（`ui/SignInDialog.kt`，见 [android-native.md](android-native.md)），里面按服务端开着的方式列出"使用 Google 继续"和邮箱验证码登录。邮箱登录直接用网页的 `/api/auth/email/start` 和 `/api/auth/email/verify`（原生请求不带 `Origin`，服务端放行），不经过下面的 `native-auth` 接口。

Google 不允许在内嵌 WebView 里走网页登录，App 用安卓系统的账号选择框（Credential Manager）拿 ID 令牌，再交给服务端换成和网页相同的会话 Cookie。

1. App 先 `POST /api/native-auth/nonce` 拿一个使用一次的 nonce（服务端同时把签名后的副本写进 `notefable_native_nonce` Cookie，路径限定 `/api/native-auth`，5 分钟有效）。
2. 把 nonce 交给 Credential Manager 弹出账号选择框，得到 Google ID 令牌（令牌里带 `nonce`）。Web 客户端 ID 从 `GET /api/account` 的 `googleClientId` 取。
3. `POST /api/native-auth/google`（`src/lib/native-google-login.ts`）：同源且 JSON；用 `jose` 对 Google 公开密钥做本地签名校验，检查发行者、受众（= 网站已有的 Web 客户端 ID `AUTH_GOOGLE_ID`）、有效期、邮箱已验证、`nonce` 与 Cookie 一致；然后签发和 Auth.js 相同格式的会话 Cookie（`authjs.session-token`，`salt` 是 Cookie 名，`googleSub` 对应现有账号绑定逻辑）。无效令牌返回 401；取不到 Google 密钥这类服务端问题返回 503。
4. 之后的账号绑定、匿名数据迁移与网页登录完全相同（`src/lib/auth.ts`）。

要点：
- **受众是 Web 客户端 ID，不是 Android 客户端 ID。** Google Cloud 里建的 Android 类型客户端（包名 + 签名 SHA-1）只是用来登记"这个安装包有资格调用登录"，代码里不会用到它的 ID。
- 只登记 Play 应用签名密钥的指纹（`NoteFable-Android`）。本机签名的包（debug、本机 release）在 Credential Manager 这一步就失败，只能用邮箱验证码登录（见“正式签名与 Google Play”）。
- OAuth 同意屏幕处于"测试"状态时，只有加入"测试用户"的账号能登录（现在是正式版）。
