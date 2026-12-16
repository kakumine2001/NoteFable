# Image Upload & Generation Flow

首条消息可以是生图。网页、Android 和 iOS 发送 `POST /api/images` 时不预建会话。新聊天可带 `projectId`，服务端在处理上传和扣次数之前核对项目归属，无效或非本人项目返回 404。已有 `sessionId` 时忽略请求中的 `projectId`。成功后客户端用结果里的 `sessionId` 接续当前草稿。

生成失败时，`/api/images` 和 [聊天接口](chat-flow.md#发送失败时不留下半截的一轮) 使用相同的 `turnStored` 约定。提问、回答和新会话一起提交，生成前后都没有单独保留半条提问的阶段。临时数据库错误只重试一次保存，复用同一组 ID，不再次调用生图服务。若提交确认丢失，按回答 ID 核实成功后才返回图片；仍然无法确认时返回 `null`，不主动删图或把文字作为可重发的草稿恢复。

NoteFable 的“图片”其实有两条完全不同的流程：

1. 用户上传图片给模型看
2. 用户让模型生成/编辑图片

不要把这两条链路混在一起。

## 1. 普通聊天中的图片上传

```mermaid
sequenceDiagram
    actor User
    participant Browser
    participant ChatAPI
    participant Files
    participant Storage
    participant Database
    participant Provider

    User->>Browser: Select image
    Browser->>ChatAPI: POST /api/uploads (storage check, owner-bound ticket)
    Browser->>Storage: Direct upload to private Blob right away, in the background
    User->>Browser: Send once the tile is ready
    Browser->>ChatAPI: Text and signed upload references
    ChatAPI->>Storage: Verify owner and actual size/type, read and remove temporary original
    ChatAPI->>Files: Prepare attachment
    Files->>Storage: Store image
    Storage-->>Files: Return storage path
    Files-->>ChatAPI: Return image input and path
    ChatAPI->>Database: Save attachment metadata
    ChatAPI->>Provider: Send image input
    Provider-->>ChatAPI: Stream answer
    ChatAPI-->>Browser: Stream answer
```

图片（和其他附件）一选上就在后台上传，同时最多 3 个，缩略图上显示进度、失败时可以重试；发送时只交出凭证，「生成图片」模式发给 `/api/images` 的参考图也一样。当前模型不能读图时图片先不上传，换到能读图的模型或打开「生成图片」后才开始。规则见 [chat-flow.md](chat-flow.md#附件的后台上传)。服务端读临时原图时最多 4 个并行，保持顺序。

### 为什么有两份表示

同一张图片在一次请求中有两个用途：

```text
Buffer
├── data:image/...;base64,...   -> 给 AI 看
└── imageStoragePath            -> 以后重新显示、在后续对话中读取
```

Base64 data URL 不长期保存到 PostgreSQL。

Claude 使用独立的模型输入副本（`src/lib/claude-image.ts`、Sharp）：先尝试保留尺寸的 JPEG，再按需降低质量、等比缩小，不裁剪。原图字节、MIME、尺寸元数据和历史预览保持原样；超过 5 MiB 的原图不直接报错。模型副本完成处理后才保存原图；批量附件中任一处理或存储失败时，清理本批已保存且尚未写入数据库的原图，避免重试产生无引用文件。清理失败记入服务器日志，并保留原始处理错误。当前消息为图片分配最多 10 MiB、单张最多 5 MiB，当前与历史合计最多 20 MiB 未编码数据；历史读取也优化原图。上传限制仍为图片和文件合计 10 个、每个 20 MiB、合计 100 MiB。

这些是应用内部传输预算。Claude 直连 API 的官方单图限制按 Base64 后计算（10 MB），标准请求上限为 32 MB；Base64 约增加三分之一体积，因此服务端预留文字、历史和工具内容空间。见 [Claude Vision 文档](https://platform.claude.com/docs/en/build-with-claude/vision)。

历史预览从附件图片 API 开始：确认当前用户拥有该附件后，Blob 存储使用限单文件、5 分钟有效的签名 GET URL 重定向；普通读取不经 Vercel Function 代理回传。只有客户端连续两次无法读图时，才通过下文的站内流式响应兜底。签名令牌只授予该图片的读取操作，私有存储访问凭据保留在服务器。

## 2. 图片生成

### 普通聊天里的自动生图

Web、Android 和 iOS 沿用普通聊天的发送和停止流程。当前聊天模型只在用户要求生成或修改实际图片时调用 `generate_image`。介绍图片、点评构图、撰写提示词都用文字回答。意图或参考对象不清楚时先追问。普通文字回答不调用生图选择器。聊天开启 Auto 时另有一次[模型和思考深度判断](chat-flow.md#自动选择模型和思考深度)。手动「生成图片」和工作区生图入口保持独立。

- 工具作为最后一步单独调用。同一轮重复的相同请求只执行一次。如果模型同时给出不同的生图请求，先让它整理为一次调用，不擅自挑选其中一张。参数是最多 4,000 字符的画面描述、参考来源和配套正文（纯图为空）。有正文时先经聊天的正文过滤再发送。上游完整结束后才开始生图，避免工具重试重复生成。没有额外一轮模型解说，也不保存缺少配对结果的压缩记录。
- 模型完成工具调用后，服务端先固定 `thinkingMs`（首段正文与开始画图取较早者），发送临时 SSE 事件 `data: {"generatingImage":true}`，再发送过滤后的配套正文、开始生图。事件不写入 `Message.activity`。新会话此时就能拿到响应头里的会话 ID 并停止生成。Web、Android 和 iOS 从思考状态切到 3:2 的矢量明信片（PaperArtist），正文显示在卡片下方。收到成图时一次性替换生成状态和图片，等图片加载成功再翻页。停止或失败会结束动画，保留已经交付的文字。

三端在生成中和完成后都省略纯图片回答的头像和标题行，保留读屏用的“AI 回答”标签。显式生图和聊天自动调用生图遵循同一规则。纯图片即使有思考或搜索记录也只保留可展开的过程行。自动生图时原角色和模型名一起收起；有正文或生成失败时显示标题行。图文回答在绘制期间让小头像静止，避免两处同时绘制。图片卡片、生成动画和图下的生图模型说明独立于标题行。
- 新图不带历史图片。改图可以使用本轮上传、最近有图片的历史消息、最近一次历史上传，或上一组图片加本轮上传。按发言快照、当前活动分支和会话所有者查询，排除被拒请求和重生成时即将被替换的消息。同一时间保存的原图和成图按父子关系区分。工具不接受文件路径、网址或附件 ID。参考图最多 10 张、合计 100 MiB。指定参考图缺失或超限时停止，不改成无参考生图。
- 先预占聊天次数。要画图时检查存储和图片额度，再走与手动模式共用的选模、重试和 PNG 验证。只交付图片时退还聊天次数，图文各计一次。失败、停止或未能保存时退还未交付的额度，清理没有引用的成图。流已开始后的额度错误通过回答失败事件返回。聊天已满时仍可用手动入口单独使用图片额度。
- 成图和正文保存在同一条助手消息中。完成事件带 `attachments: true`，当前分支另带 `generatedImage`（附件 ID、仅指向该附件的站内地址、PNG 类型、可选模型名）。三端先展示再同步历史，同步失败仍可读取图片。纯图与图文回答均会向后续对话标明已有成图，供“再亮一点”等追问使用。

### 普通聊天里追问生成的图片

手动图片模式和普通聊天生成的图片都保存在助手消息上。之后提问、编辑提问或重新生成回答时，只要当前模型支持视觉，服务端就从私有存储读取[历史预算](chat-flow.md#history)内的成图，随上下文注记放进用户消息。切换聊天模型也能继续看图，无需重新上传。图片分析只使用聊天请求。工具按引用改图和手动生图各自独立选取参考图，不依赖本轮是否附上视觉副本。

- 本轮上传先占预算。未经 Base64 编码的历史图片最多 3 张、合计最多 15 MiB。Claude 和 Gemini 的本轮与历史总预算分别为 20 和 12 MiB，本轮上传最多占一半，编辑或重新生成时也按一半预留。历史副本按剩余字节与名额均分，单张最多 5 MiB。DeepSeek 从 30 MiB 总预算扣除本轮上传，Luna 沿用历史上限。
- 读取生成图时原文件最多 20 MiB。Claude 和 Gemini 沿用 `prepareClaudeImage`，Luna 和 DeepSeek 只在生成图超过可用字节时尝试同样的 JPEG 压缩和等比缩小。只调整本次请求的副本，原图、下载和改图引用保持不变。
- 视觉关闭、读取失败、格式不支持、无法压缩或超出预算时保留文字和成图记录，注记说明哪些图片可见。图片不会写入用户的新发言，也不会把存储地址发给模型。

### 手动生图与工作区

聊天与工作区收到上游图片后，即使 HTTP 成功也先排除带错误的结果，再识别格式并实际解码像素，无法解码时走原有的失败和退还次数流程。图片接口不把上游错误原文发给用户。下载中断或 JSON 截断时沿用同一模型重试一次。聊天保存 PNG，完成后以一个 JSON 对象返回 `sessionId` 和 `image: { id, mimeType, dataUrl, modelLabel? }`。传输时使用流式响应，客户端仍一次读取完整结果。返回的图片 ID 就是保存后的附件 ID，旧版服务端未返回时客户端使用临时 ID。历史同步用正式附件替换临时图片时，按历史图片加载，三端均不重复播放生成和翻页动画。

`/api/images` 使用独立的双层生图额度（月 / 账期总量 + 每日张数，与聊天次数分开统计）：未登录 10 张/月且 3 张/天（同网络另共享 30 张/月）、免费登录 20 张/月且 5 张/天、Pro 60 张/账期且 10 张/天。在调用 OpenAI 前在同一事务内预占两层计数，任一层满额即返回 `429`（`{ error, code: "usage_limit", tier, kind: "image" }`）；游客看到登录引导，已登录免费用户在启用订阅时看到升级引导（`UpgradePrompt`）。设置的“方案”页里 Pro 只显示本月消息和本月图片生成用量（按订阅续费日重置），保留存储空间，免费方案平时只显示今日图片生成（后台仍执行月总量上限，触顶时补显示满额的本月条）。生成或保存失败、没有交付图片时退还次数。档位与重置规则见[用量计数](database.md#usagecounter)与[付费方案](billing.md)。生成前还检查文件存储：用量已满或参考图放不下时返回 413 `code: "storage_limit"`（不调用 OpenAI、不计次数）；生成后的图片和参考图登记为 `StoredFile`（`CHAT_IMAGE`）并计入用量，这时不再检查上限（费用已经产生）。新聊天的会话、提问消息、带生成图的回答以及标题和更新时间在同一个事务里保存（和 `/api/chat` 一样，新聊天的会话和第一条发言一起创建；已有会话先锁住会话行再读末尾，生成期间会话被删掉时 404 `Session not found.`、退还次数并删除已存的图片）：会话和两条消息的 ID 事先生成，遇到暂时性的数据库错误时整个事务再试一次（和 `/api/chat` 保存回答一样；第一次其实已提交、只是确认没传回时，再试会撞上同一 ID，就按已保存处理），不因一次连接抖动丢掉已付费生成的图片。仍然保存失败时会话和消息都不留下，已存的参考图和生成图立即删除（仍有附件行指向的不删，以防提交其实成功了），返回 500 并退还次数，重发不会留下空会话或重复的提问。

工作区（笔记、白板、幻灯片）的“AI 生成图片”与白板选区“草图变图片”（`POST /api/pages/images`，共用 `src/components/workspace-image-dialog.tsx` 与 `src/lib/page-images.ts`）用同一个生图额度（同样预占、没有交付图片时退还）和同一段请求代码（`src/lib/image-generation.ts` 的 `createImageApiGeneration` 与 `createImageApiEdit`），但不建会话、不留聊天记录：支持纯文字请求（`application/json`）和带参考草图的请求（`multipart/form-data`，字段 `referenceImage`，经格式识别与解码校验为 PNG/JPEG/WebP 且不超过 4 MiB，`prompt` 可省略、默认补草图转换提示词），**参考草图只在内存转交上游，绝不落盘或入库**。生成前先查存储空间，完成图片存成笔记文件（`NOTE_FILE`，计入存储用量），返回 `201 { url, name, modelLabel, mimeType, size, width, height, prompt, reportToken }`。`size` 是保存后的字节数，`width` 和 `height` 是按显示方向计算的最终像素尺寸（包括转换或缩小后的结果），白板和幻灯片可直接按自然比例放置。两项尺寸缺失或无效时，客户端再加载图片测量，测量失败则使用指定比例，“自动”回退到 1024 × 1024。

工作区生图对话框（包括草图变图片）默认由 AI 决定画面比例（请求的 `size` 省略或无效时也用 `auto`）。输入框左下角的比例菜单可改成横向 3:2、方形 1:1 或纵向 2:3。生成进度和预览在输入框上方，可改描述或比例重新生成，也可在预览下方举报。确认插入或替换后写入当前页面，页面保存时设为使用中，未使用的图片由文件清理删除。笔记支持斜杠菜单 `/generate image` 与图片块上传/替换面板的“生成图片”；白板支持工具栏图片菜单（工具折叠时在更多工具菜单内）的“生成图片”以及选中元素后右侧属性面板的“变成图片”（草图变图片，插在原选区右侧并保留原草图）；幻灯片支持工具栏图片菜单与右侧图片检查器的“生成图片”；三种类型处于可编辑状态时也可在页面 AI 面板的“＋”菜单直接打开。见 [slides.md](slides.md#图片) 与 [whiteboard.md](whiteboard.md#保存)。AI 幻灯片向导开启逐页配图时也调这个接口（纯文字请求），不经预览对话框，生成后直接填进对应页的图片占位，见 [slides.md](slides.md#ai-生成幻灯片)。

**自动选择图片模型**。Google 和 OpenAI 共用上述额度。聊天和工作区先验证权限、检查存储空间并预占两层计数，然后向 [Gemini Decisions API](https://ai.google.dev/gemini-api/docs/decisions-api) 提交一道 `choice` 题。决策模型 `gemini-decision-2` 接收本次描述（草图转图时包含保留布局的要求）和参考图数量。只有明确属于“美化一下”一类笼统编辑或未写描述的草图，才附上首张本次上传参考图或选区草图的缩略图。缩略图在内存中自动校正方向、去除元数据，最长边 384 像素，JPEG 不超过 96 KiB。缩略图能让选择器区分需要保留文字布局的截图、文档和普通图标、插画。缩略图处理失败时仍用文字判断。传给选择器前会去除文字里的 URL 和内部链接目标。历史图片、完整原图、聊天记录和文件名不会交给选择器。服务端校验选项后仅调用一个生图模型，临时错误重试沿用同一选择，不因拒绝或失败切换供应商。

| 选项 | 上游模型 | 初始选择条件 |
| --- | --- | --- |
| `flare` | `gpt-image-2.6-flare` | 常规插画、图标、草稿、简单修改，满足要求后优先考虑成本和速度 |
| `sunburst` | `gpt-image-2.6-sunburst` | 需要保留其他区域的精准修改、复杂构图和高细节成图 |
| `nano_banana` | `gemini-nano-banana-3` | 新制教学标注图、信息图、多语言文字及多图融合 |

严格保留原图优先于文字排版。决策超时（2 秒）、请求失败或返回无效选项时使用 Flare。决策日志只记录模型、耗时、可用的置信度和回退原因。置信度未用真实请求校准，不硬设阈值。未配置 Gemini 密钥时，使用 `OPENAI_IMAGE_MODEL` 或默认 Sunburst。

[Google 生图](https://ai.google.dev/gemini-api/docs/image-generation)使用 Interactions API，`store: false`，请求单张不透明背景的 1K PNG（`background: "opaque"`），按传入尺寸映射到 1:1、3:2 或 2:3，自动比例时不指定。参考图只在模型副本上按需等比压缩，合计最多 12 MiB，传输顺序不变。参考图处理失败时，返回通用错误，不重试。Google 返回 429 时，余额耗尽、账单账号错误、额度上限为零或明确的每日额度耗尽不重试，临时限流仍可重试一次。聊天与工作区保存前验证返回图片能解码。聊天通过流式 JSON 返回原图与附件 ID，客户端仍一次读取完整结果。

OpenAI 图片生成和编辑与 GPT-6 Luna 聊天共用服务端 `OPENAI_API_KEY`，默认接入点为 `https://api.openai.com/v1`（可通过 `OPENAI_BASE_URL` 覆盖）。手动图片模式输入上限为 4,000 字符（超出返回 413）。工作区 `/api/pages/images` 的上限也是 4,000 字符，超出返回 400。OpenAI 请求可选 `size`（`1024x1024 | 1024x1536 | 1536x1024 | auto`，默认 `auto`）与 `quality`（`low | medium | high | auto`，默认 `auto`），固定 `background: "opaque"`、`output_format: "png"`、`n: 1`（避免模型在流程图 / 示意图等场景下擅自输出透明或半透明 PNG），上游临时失败自动重试一次（最多 2 次尝试；只重试网络失败、超时、408/409、限流的 429 和 5xx，安全拒绝、参数错误等其他 4xx 和余额不足的 429 不重试，工作区生图 `/api/pages/images` 同样）；当前上传参考图只接受 PNG / JPEG / WebP（其他格式返回 400）。模型访问权限取决于各供应商的项目设置。

前端开启：

```text
Create an image
```

以后，发送目标从：

```text
/api/chat
```

切换为：

```text
/api/images
```

### 无参考图

```mermaid
sequenceDiagram
    actor User
    participant Browser
    participant ImageAPI
    participant Decisions
    participant Generator
    participant Storage
    participant Database

    User->>Browser: Enter image prompt
    Browser->>ImageAPI: Submit request
    ImageAPI->>Decisions: Current prompt and reference count
    Decisions-->>ImageAPI: Choose one model
    ImageAPI->>Generator: Generate or edit image
    Generator-->>ImageAPI: Return image data
    ImageAPI->>Storage: Store generated image
    Storage-->>ImageAPI: Return storage path
    ImageAPI->>Database: Save messages and attachment
    ImageAPI-->>Browser: Return generated image
```

### 有参考图

Nano Banana 3 在同一个请求中按顺序附上参考图。两款 OpenAI 模型按有无参考图选择接口。

```text
无参考图片 -> /images/generations
有参考图片 -> /images/edits
```

参考图也会作为用户 Message 的 Attachment 保存。

已有会话生成图片时，服务端在确认会话归属后读取最近 24 条 USER/ASSISTANT 消息，将最近最多 8,000 字符的对话及附件提取文本作为背景加入已选模型的 prompt；本次用户指令优先，转换后的 prompt 不写入可见聊天记录。无会话历史时直接使用本次输入。

本次上传的参考图保留，并与最近 24 条消息中的历史 PNG/JPEG/WebP（包括助手生成的图片）一起传给已选模型；历史图片不重复存储为本次上传。当前图片与历史图片合计最多 10 张、100 MiB，其中历史图片的模型副本合计最多占 15 MiB。历史候选先保留最新结果和最早的用户上传原图，再按新到旧填充剩余名额；字节预算按可用名额分配，超出单张份额的历史图片仅对模型副本进行等比缩小和保留透明度的 WebP 压缩（先尝试最长边 2048，再按需降低到 1536/1024/768），以便原图和编辑结果同时可见。存储原图及历史预览不变。无法读取、无法处理或原始文件超过 100 MiB 的旧图片跳过，以免阻断全新题材的生成。模型结合编号映射和当前指令决定使用哪些参考图，不通过原图关键词猜测用户意图。

发送前按历史时间、附件顺序排列历史图片，再附加本次上传；prompt 中的编号映射精确对应二进制顺序，标明来源、对话轮次、附件位置与文件名。对话文字达到上限后仍保留每轮的图片数量和轮次，模型可按当前指令选择实际提供的原图、生成结果或新附件，忽略无关图片。只有编号映射中的图片可见；模型不得假装能看到未提供的历史图片或用其他图片冒充，需要精确编辑未能复用的旧图时应重新上传。

## 3. 历史图片怎么显示

数据库不会把服务器路径直接给浏览器。

```mermaid
sequenceDiagram
    participant Browser
    participant MessagesAPI
    participant Database
    participant ImageRoute
    participant Storage

    Browser->>MessagesAPI: Load messages
    MessagesAPI->>Database: Read messages and attachments
    Database-->>MessagesAPI: Return attachment metadata
    MessagesAPI-->>Browser: Return protected image route
    Browser->>ImageRoute: Request image
    ImageRoute->>Database: Check ownership and active message
    alt Attachment fallback after failed redirects (direct=1)
        ImageRoute->>Storage: Open private origin stream
        ImageRoute-->>Browser: Stream image (private, no-store)
    else Private Blob attachment under 60 seconds old or retry
        ImageRoute->>Storage: Sign one origin read (cache=0)
        ImageRoute-->>Browser: 302 redirect (private, no-store)
        Browser->>Storage: Fetch image from origin
        Storage-->>Browser: Return image bytes
    else Normal Private Blob read
        ImageRoute->>Storage: Create or reuse single-image read URL (5 minutes)
        ImageRoute-->>Browser: 302 redirect (private, max-age up to 240, Vary Cookie)
        Browser->>Storage: Fetch image with short-lived URL
        Storage-->>Browser: Return image bytes
    else Local file storage
        ImageRoute->>Storage: Read stored image
        Storage-->>ImageRoute: Return image bytes
        ImageRoute-->>Browser: Return image
    end
```

聊天附件读取先检查当前用户归属和消息是否在当前分支，再签发单张图片的短时读取权限。切回旧版本后可重新读取那一版的图。Blob 模式下浏览器会看到签名后的读取 URL，但拿不到 Blob 写入密钥或其他图片的访问权限；本地模式直接返回文件字节。

`/api/attachments/:id/image` 与 `/api/proposals/:id/image` 共用 `src/lib/storage.ts` 的 `getStoredImageReadGrant` + `storedImageRedirect`：

- **签名 URL 复用**：签发单图读取权限要往返一次 Blob API（`issueSignedToken`），所以同一存储路径（规范化后的 pathname）的签名 URL 在本实例内存里复用：有效期仍是 5 分钟，只在剩余 ≥ 90 秒（签发后 210 秒内）时复用；同时发起的同一张只签发一次；最多 500 条，超出时先丢不能再复用的、再按最久未用丢弃；`deleteStoredImage` / `deleteStoredPrefix`（含签发中的）立刻作废对应条目。缓存的只是“这一张图”的签名 URL，从不签发通配符权限；归属检查在每次请求、签发或复用之前都会执行。
- **浏览器私有缓存**：302 的 `Cache-Control` 是 `private, max-age=<N>`，`N = min(240, 签名 URL 剩余秒数 − 60)`（全新签发时 240；剩余不足 60 秒时退回 `private, no-store`），所以同一会话里反复渲染同一张图不再每次往返服务器、数据库和 Blob，而浏览器也不会在签名过期后还沿用缓存的跳转。带 `Vary: Cookie`（登录、退出、切换账号后 Cookie 变化，不复用旧身份缓存的跳转，重新走归属检查）和 `Referrer-Policy: no-referrer`。绝不使用 `public` / `s-maxage`，CDN 等共享缓存不会保存。本地文件存储模式仍直接返回字节（`private, max-age=3600`）。

以下例外只适用于聊天附件，每次请求都先按附件、会话和当前用户核对归属：

- 附件创建不满 60 秒或带非空 `retry` 时，跳过内存里已签发和正在签发的链接，单独签发 `useCache: false`（`cache=0`，从源站读取）的单图链接，不覆盖普通缓存。302 使用 `private, no-store`，仍带 `Vary: Cookie` 和 `Referrer-Policy: no-referrer`。
- 三端生成图首次读取失败后等 500 毫秒加 `?retry=1` 重试，仍失败再等 800 毫秒用 `?retry=2&direct=1`，可绕过网络对跨域跳转的拦截。此时才由站内接口直接从源站流式回传，响应为 `private, no-store`，只允许受支持的图片类型，其他类型按二进制返回，禁用类型嗅探并启用沙箱。直接读取仍失败才显示重试按钮，之后每次点击递增 `retry` 并保留 `direct=1`。放大和保存沿用成功的地址。内联图片不加参数。读图重试不调用生成服务、不扣次数。

原生客户端另有内容由地址决定的本站图片的磁盘缓存（iOS `Core/Support/ImageDiskCache.swift`，见 [ios-native.md](ios-native.md)；Android `data/ImageDiskCache.kt`，见 [android-native.md](android-native.md#图片缓存磁盘与内存)），两端同一套规则：

- 只存图片的原始字节，键是本站的那个稳定地址（`/api/attachments/<id>/image`、`/api/proposals/<id>/image?change=&side=` 存 7 天；`/api/pages/covers?key=`、`/api/pages/files?key=`、带 `v` 的 `/api/account/avatar` 存 30 天）。302 转去的短时签名地址只在那一次请求里用，从不落盘，也不需要通配符读取权限：命中时不发请求，过期后重新走本站接口的归属检查、拿新的签名地址。
- 没带版本的头像、外站图片、`data:` 和本机文件地址、非 200、不是图片或超过 16 MB 的不存；总上限 100 MB。
- 按身份分区（对应 `Vary: Cookie`）：换身份（登录、退出、切换账号、删除账号）时磁盘上的整个清空，内存里解好的图片也不再命中；换身份之前发出的请求回来后写不进新身份的缓存。放在系统的缓存目录，不进备份。

### 聊天图片卡片与全屏查看器（Web / Android / iOS）

普通聊天自动生图、手动图片模式与工作区预览在生成时显示 3:2 的纯矢量明信片动画（600 × 400，浅色和深色）。当前预设角色探头看着铅笔画出山景和河谷，上传头像或未设置时使用 Quill。三端复用角色、铅笔、星星和场景路径，绘制、等待图片加载与 840ms 对角翻页共用同一个起点。等成图加载完成才翻页，开启减少动态效果时显示静态插画并直接切到成图。打开历史记录不重播。聊天同步到同一附件的历史地址后，当前卡片继续使用已收到的原图来显示、打开和下载。历史图片或工作区预览加载失败时可单独重试读图，不再生图或扣次数。工作区只有成功加载的预览可以插入。

聊天图片和工作区预览加载成功后，图下方间隔 6 显示一行次要文字「由 {model} 生成」。按当前界面语言即时翻译，模型商品名保持原样。服务端根据本次实际生图模型提供 `modelLabel`，聊天另在助手附件的 `imageModel` 记录模型 ID，历史和分支都从该字段取名。旧图或未识别的模型不显示图注，不从聊天模型推断。图注不写入图片或工作区文档。

生成图片卡片（`chat-message.tsx`、Android `AssistantTurn.kt`、iOS `GeneratedImages.swift`）三端统一为 16 圆角、极淡内细线（浅色 `rgba(15,23,42,.06)` / 深色 `rgba(255,255,255,.10)`）与浅色 `#fcfcfc` 加载底；图片加载完成后在三端的聊天卡片（含用户上传的图片缩略图）、工作区 AI 预览与全屏查看器里均在**图片自身显示矩形**背后垫不透明纯白底（`#ffffff`，不改变查看器四周黑幕 / 毛玻璃与未加载占位色），确保历史生成的半透明图与用户上传的透明 PNG 在深色模式和黑底查看器下依然清晰可读。右下角保存按钮为 36 圆形（Web / Android 暗色半透明 + 白色 20 图标、无阴影，桌面 40 / 触控 44 命中区、视觉距底与行尾 12；iOS 同位置尺寸并沿用应用玻璃/材质规范），点击保存不触发查看器。点击整张生成图片或用户消息里的图片附件缩略图，打开全屏图片查看器（`data:` 与 `/api/attachments/<id>/image` 及发送中的本机预览地址均支持）：

- **Web 桌面端（`>= 640px`，`src/components/image-viewer.tsx`、`src/lib/image-viewer.ts`；查看器按需加载 `LazyImageViewer`，能打开它的图片出现时空闲预加载一次，悬停 / 聚焦图片时也预加载）**：Portal 渲染的半透明毛玻璃浮层（浅色 `rgba(252,252,252,.82)` / 深色 `rgba(24,24,24,.82)` + 16px 模糊），居中显示 16 圆角带轻阴影的图片；右上角浮动 36px 胶囊/圆形控制组（缩放胶囊 `− / 相对原图百分比（点按复位适应屏幕） / +`，范围 1× 适应屏幕至原图 400% 或 5× 适应屏幕取大者；下载；支持 `navigator.canShare({ files })` 时显示带图标的分享；关闭）。Ctrl/⌘ + 滚轮与触控板捏合围绕指针缩放且拦截浏览器页面缩放，普通滚轮仅在放大时平移，支持拖拽平移、双击 1× ↔ 2.5×、`+`/`-`/`0`/方向键、Esc、浏览器返回（`useBackToClose`）、点击空白背景关闭、焦点锁定与关闭后焦点回到原图按钮；200ms 打开 / 150ms 关闭过渡（尊重 `prefers-reduced-motion`）。
- **Web 手机端（`< 640px`）、Android（`ui/ImageViewerDialog.kt` + `ui/ImageViewerMath.kt`）、iOS（`Features/Chat/Answer/ImageViewer.swift` + `Core/Chat/ImageViewerLogic.swift`）**：纯黑不透明全屏背景、直角居中原图（图片自身范围垫白底）、安全区顶部浮动控制栏（行首关闭圆钮，行尾保存圆钮与白色“分享”胶囊，RTL 自动镜像。手机网页在关闭和保存的白色图标下使用半透明深色圆底，查看白纸照片或放大截图时也可辨认）；支持 1×–5× 双指捏合（松手 ≤ 1.05× 自动吸附回 1×，避免残留极小倍率卡住下滑关闭）、双击 1× ↔ 2.5×、放大平移与 1× 跟手滑动关闭。Web 手机端与 Android 支持宽松角度的二维跟手拖动微缩关闭（Android 同时支持上下纵滑与系统返回键/预测性返回，带平滑进出动效）；iOS 18+ 采用 UIKit 原生缩放转场（`UIViewController.Transition.zoom` + 来源卡片锚点 `.imageViewerSource`，点开从原图卡片平滑展开，1× 下全屏自由下拉 / 斜滑缩回原卡片，经 `interactiveDismissShouldBegin` 与 1× 禁用 `scrollView.panGestureRecognizer` 确保既不吞下滑也不影响放大平移与捏合缩放），iOS 17 回退为 `.overFullScreen` + 二维跟手缩放下拉关闭。Android 用 FileProvider（`attachments/share/`）分享原图字节并复用 `rememberImageSaver`；iOS 用浅色状态栏 + `UIScrollView` 原生缩放回弹，`UIActivityViewController` 分享原图字节文件（iPad 锚定在分享按钮）并复用 `GeneratedImageSaver.save`。

## 设置里的图标

设置里的“图标”（7 个预设 AI 角色或上传的图片）和上面两条流程无关，不发给模型。上传的图片在端末上居中裁成正方形、缩到 96×96、存成 PNG 的 data URL（网页 `imageFileToIcon`，Android / iOS 同样），每个端末先存在本机（网页 `localStorage` 的 `notefable:app-icon`、Android `SharedPreferences`、iOS `UserDefaults`），所以离线和未登录也能用。

已登录时随账号同步（网页 `src/lib/app-icon-sync.ts`，Android `data/AppIconSync.kt`，iOS `Core/Support/AppIconSync.swift`，规则相同）：

- 本机除了图标还记两项（网页 `localStorage` 的 `notefable:app-icon-owner` / `notefable:app-icon-pending`，Android `SharedPreferences` `app_icon` 的 `owner` / `pending`，iOS `UserDefaults` 的 `app_icon.owner` / `app_icon.pending`）：**归属账号**是本机的图标属于哪个账号（`GET` / `PUT` 返回的 `account`，账号的不透明键，不是用户 ID；未登录时选的没有归属账号），**待发送**是登录时选了、还没送到账号。`GET /api/account` 在顶层 `userId` 返回相同的不透明键。网页用它检查删除确认时的账号，账号不一致时中止。三端在已知账号键时，随图标写入一并发送 `expectedUserId`。服务端在保存图片之前核对，账号已变或传入的键无效则返回 409。兼容未携带该字段的旧客户端。换号后撤销排队中的图标写入，丢弃过期响应和迟到的选图结果。
- 启动（或登录）后和打开设置时 `GET /api/app-icon`，按顺序判断：
  1. 本机图标属于其他账号，或标记为待发送但缺少归属时，恢复默认图标并清除待发送标记，防止把前一个人的照片传给新账号。
  2. 有待发送：不用账号上的旧值覆盖，把本机的值再 `PUT` 一次；送不上就继续等下一次。
  3. 账号上有值（`updatedAt` 不为 `null`）：以账号为准写进本机，归属账号记成这个账号。
  4. 账号上还没有，而本机选过非默认的（未登录时选的，或这个账号的）：把本机的值 `PUT` 上去一次。

  读不到（离线等）时保留本机的值。
- 在设置里选了就先写本机，再 `PUT /api/app-icon`（发之前立起待发送，送到后放下并记下归属账号）；按选的顺序一个个送，读的途中又选了，读到的值不用。送不上时本机的选择保留，设置里显示“无法保存你的图标，请重试。”（网页显示服务端给的原因），下次读时再送。
- 未登录（访客）不读也不送，只用本机的值，选的值没有归属账号。明确退出登录、删除账号时，本机的图标如果属于账号（有归属账号或待发送）就恢复成默认，不留给下一个人；未登录时选的保留。
- 原生端在启动和会话过期后，先隐藏未确认归属的账号图片。单独一次 401 不能把账号选择转成访客选择，即使接下来删除账号失败也要等待重新确认。登录后多次读不到资料时，下一次回到前台会重试。访客原本只存在本机的选择不受影响。原账号的离线修改在确认归属后重试。

账号上的图片存在私有 Blob 的 `app-icons/<用户 ID>/`（本地开发是 `NOTEFABLE_STORAGE_DIR` 下同一路径），Postgres 只存路径（`User.appIconImage`，见 [database.md](database.md)）。图片在存储里不见了（Blob 404 / 本地文件不存在，`StoredImageNotFoundError`）时，`GET` 记日志并按默认角色回答（`icon: null`，`updatedAt` 照旧）；一时读不到才返回 503。

## 4. 当前图片实际存在哪里

生产环境（Vercel）由 `src/lib/storage.ts` 通过 `@vercel/blob` 写入私有 Blob：

```text
src/lib/storage.ts
    ↓
@vercel/blob.put(..., { access: "private" })
    ↓
Vercel Blob（notefable-images）
```

本地开发在未配置 `BLOB_READ_WRITE_TOKEN` 时使用 `NOTEFABLE_STORAGE_DIR`：

```text
data/storage/
└── images/
    └── YYYY/
        └── MM/
            └── DD/
                └── <uuid>.<ext>   # 按 MIME 决定（.png / .jpg / .webp / .gif / .bin）
```

PostgreSQL 只存：

```text
Attachment.imageStoragePath
StoredFile（路径、持有者、种类、字节数、引用状态：存储上限与未引用文件的清理，见 database.md）
```

## 5. 当前 production 的实际状态

Vercel Production 已配置 `BLOB_READ_WRITE_TOKEN`，并运行通过 Blob 接线的 Storage Layer：

```mermaid
flowchart LR
    Browser["Browser"] --> App["Next.js on Vercel"]
    App --> Blob["Private Vercel Blob"]
    App --> Neon["Neon PostgreSQL"]
    Neon --> Ref["Attachment imageStoragePath"]
```

当前职责：

```text
Vercel Blob
-> 图片二进制

Neon PostgreSQL
-> filename
-> mimeType
-> size
-> message relationship
-> blob pathname / storage key
```

生产部署必须配置 `BLOB_READ_WRITE_TOKEN`；缺少该变量时，Vercel 环境会明确报错，不会静默写入临时磁盘。

### 当前完成度

- Vercel Blob Store：已启用（`notefable-images`）
- NoteFable production 代码：通过 `@vercel/blob` 的 `put()` / `get()` / `del()` / `list()` 与 `issueSignedToken()` / `presignUrl()` 读写、删除并签发私有 Blob 单图短时读取链接
- `@vercel/blob`：已加入 `package.json`
- Storage Layer 接线：已完成

## 6. Storage Layer 约束

业务层只调用 Storage Layer（`src/lib/storage.ts`）：

```ts
newChatImagePath(mimeType): string
writeStoredImage(buffer, mimeType): Promise<string>
writeStoredImageAt(storagePath, buffer, mimeType): Promise<string>
readStoredImage(storagePath, maxBytes?): Promise<Buffer>
deleteStoredImage(storagePath): Promise<void>
deleteStoredPrefix(prefix): Promise<void>
listStoredFiles(prefix, cursor?, limit?): Promise<{ files, cursor? }>
storedFileMetadata(storagePath): Promise<StoredFileListing | null>
getStoredImageReadUrl(storagePath): Promise<string | null>
getStoredImageReadGrant(storagePath, options?: { fresh?: boolean }): Promise<{ url, expiresAt } | null>
storedImageRedirect(grant, now?, options?: { noStore?: boolean }): Response
openStoredImageStream(storagePath, signal?): Promise<ReadableStream<Uint8Array>>
sharesForeignStorage(): boolean
```

新文件不直接调用 `writeStoredImageAt`，而是经 `src/lib/stored-files.ts` 的 `storeFile()`：先检查存储上限并登记 `StoredFile` 行，再写文件；不用了的文件用 `discardStoredFiles()` 删除（文件和行一起）。写完会核对登记，账号已删除则清理迟到的文件。`storedFileMetadata` 用于核对未登记的旧文件，只读取大小和上传时间，确认文件不存在时返回 `null`，临时故障抛错。`listStoredFiles` 只给清理任务的盘点和临时上传的清理用；`sharesForeignStorage()` 为真（本地开发用着与生产共享的 Blob token）时不运行清理。

上层 `/api/chat`、`/api/images`、封面/笔记文件/头像路由与账号删除等逻辑尽量不直接依赖具体供应商，这样未来从 Vercel Blob 换 S3 / R2 时不需要重写业务流程。
