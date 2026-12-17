# 幻灯片（Slides）

工作区的第三种页面（`NotePage.kind = slides`，[notes-flow.md](notes-flow.md#页面类型笔记--白板--幻灯片)）。编辑器仿 Figma Slides：总览（一行 = 一章）和单页编辑（左侧缩略图带），版式、主题、自由摆放、放映、导出、公开放映链接。网页做全部功能，Android / iOS 在 `/note-embed` 的 WebView 里用同一个编辑器，原生只接放映（横屏、全屏、常亮）和导出文件的保存。

代码：`src/lib/slides/`（数据形状和纯函数，服务端也能用，有测试 `slides.test.ts`、`ai-edit.test.ts`），`src/components/slides/`（画面），公开页面 `src/components/public-slides-view.tsx`。编辑器在 `CANVAS_EDITORS.slides` 登记（`src/components/canvas-editors.tsx`，`next/dynamic` 按需加载，并由 `preloadPageEditor("slides")` 在桌面悬停/聚焦或触屏端工作区空闲（非省流量）预热），`PAGE_KIND_FEATURES.slides = { editor: true, publicShare: true, markdownExport: false, typography: false, aiEdit: true }`。

## 数据

本体在 `NoteCanvas.data`（服务端只校验外框，见 notes-flow.md；内容由 `src/lib/slides/model.ts` 定义）：

```text
{ format: 1, theme: { id, mode: "light" | "dark" },
  slides: [{ id, layout, hidden?, notes?, section?, background?, transition?, elements: [...] }] }
```

- 一页是 1920 × 1080 的逻辑像素（16:9），显示时缩放。PPTX 里是 13.333 × 7.5 英寸（1 px = 1/144 英寸，字号 1 px = 0.5 pt）。
- `section`：有这个字段的页开始总览的新一行（章），值是章名（可空）；第一页总在第一行。
- `transition`：可选的简易翻页转场（`"fade"` 淡入 / `"slide"` 滑入；`"none"` 或省略时字段不写入，保持旧 Deck JSON 100% 兼容）。右侧页属性栏（`slide-inspector.tsx`）提供单页选择与“应用到全部幻灯片”（均进撤销栈）。
- 元素共有 `id, x, y, w, h, rotation, group?, role?, opacity?`。类型：`text`（富文本 `doc` + `style`）、`shape`（15 种形状，可带文字）、`line`（箱子的对角线，`flipH` / `flipV` 定方向，两端可带箭头）、`image`（`src` 只能是本人的 `/api/pages/files?key=…`；`generated.prompt` 记着 AI 生成的说明，用于举报；`pendingImagePrompt` 仅在待生成配图的空占位上暂存，一旦填入 `src` 即由 `normalizeDeck` 清除，且 `publicDeck` 严格剥离）、`table`（纯文字单元格，最多 50 × 20）、`whiteboard`（白板框的静态图；由白板端注册选框入口，见下）。
- 颜色是主题色名（`background, surface, text, muted, heading, accent, accent2, accent3, line`）或 `#rrggbb`；换主题时用色名的元素一起变。
- 富文本是 ProseMirror 的 JSON（`src/lib/slides/rich-text.ts`）：段落（对齐）、项目符号 / 编号列表、代码块（可选 `attrs.language`）、块级公式，行内文字带粗体、斜体、下划线、删除线、代码、链接（只允许 http / https / mailto / tel）、颜色、字号，以及行内公式（KaTeX）。
- 读入时一律经过 `normalizeDeck`：坏值换默认值，未知元素丢掉，重复 ID 重新分配，外部图片地址清空（公开页面不会去外部取图）。搜索用的 `segments` 由服务端从所有 `text` 字段和备注里取（`extractCanvasSegments`，公式的 TeX 也算），ID 是页的 ID。

## 编辑器

- **两种视图**：总览（行 = 章；行名可改；拖动可跨行，拖到下面的空白处开新行）和单页编辑（缩略图带：桌面在左、手机在下）。缩略图拖动排序：鼠标移动 6 px 开始，触摸要先长按。
- **页操作**：新建（选版式）、复制、删除、隐藏 / 显示、分章 / 合并章、拖动排序，可多选（Shift / Ctrl）。
- **版式**（8 种，`src/lib/slides/layouts.ts`）：标题、章节、要点、两栏、图文、引用、全幅图片、空白。每个版式有按角色（title / subtitle / body / body2 / image / quote / attribution / caption）的占位。换版式时把角色对得上的元素移到新占位并套用尺寸和格式；对不上的有内容就留在原地变成自由元素，空的才删掉——内容不会丢。同一位置有多个候选时优先用有内容的元素，保留新版式有专属位置的角色。单页到 1,000 个元素时只省略放不下的新空占位。空占位只在编辑时显示提示，放映和导出不画。
- **主题**（8 种，`src/lib/slides/themes.ts`）：标题和正文的字体组合 + 浅色 / 深色配色，一键切换整套。字体全部是 Google Fonts（SIL OFL），用 `next/font` 在构建时取入、自己分发（`slide-fonts.ts`，不 preload，只下载用到的字体）。
- **元素**：文字框、形状、线 / 箭头、表格、图片（上传、粘贴、从聊天里选、AI 生成）、白板框（由白板端注册选框组件后在工具栏提供，见“与其他功能的接口”）。拖动、八个手柄缩放（Shift 保持比例，图片的角默认保持）、旋转（Shift 每 15 度）、吸附到页边 / 中线 / 其他元素并显示参考线、框选、对齐、等间距分布（3 个以上）、层级、组合 / 取消组合。
- **文字**：ProseMirror（`text-editor.tsx`）。输入法（中日韩）组字期间不从外面替换内容。输入规则：行首 `- ` / `1. ` 列表、` ``` ` 代码块、`$…$` 行内公式、行首 `$$ ` 块级公式。编辑文字时上方出现格式栏。公式用 KaTeX，有公式的页才加载（与笔记的公式相同的延迟加载）。
- **演讲者备注**：每页一段纯文字（最多 20,000 字符），在单页编辑下方。
- **撤销 / 重做**：编辑器自己保存之前的本体（连续的同类操作——打字、备注、方向键移动——合并成一步）。保存交给 `NotesWorkspace` 的保存队列（`onChange(data)`）。
- **快捷键**：Ctrl/⌘+Z / Shift+Z / Y 撤销重做，Ctrl/⌘+M 新页，Ctrl/⌘+D 复制，Ctrl/⌘+G / Shift+G 组合 / 取消，Ctrl/⌘+] / [（加 Shift 到最前 / 最后）层级，Delete 删除，方向键微移（Shift 大步），Enter 编辑文字，Esc 取消选择，T / R / O / L 插入文字 / 矩形 / 椭圆 / 线，Ctrl/⌘+C / X / V 复制粘贴元素或页（也能粘贴图片和纯文字），F5 从头放映、Shift+F5 从当前页放映。作用对象按焦点决定（`src/lib/slides/editor-keys.ts`）：在总览或页带（缩略图列表）里，以及页的右键菜单，Delete / Ctrl/⌘+D / C / X / A 只作用于所选页，绝不落到元素选择上；在单页画面才作用于所选元素。切到总览、在缩略图上选页（含 Shift / Ctrl 多选）时清掉元素选择和文字编辑。整页粘贴保留章名和无名分隔，插在最后一张选中页后。剪切后焦点留在编辑器内，剪空整套也能直接粘贴或撤销。
- **拖动**：移动 / 缩放 / 旋转 / 线端点的草稿只记几何差分（`GeometryPatch`：x、y、w、h、rotation，文字框的 autoHeight，线的 flipH / flipV），预览和松手提交都叠到最新的元素上（提交以函数形式交给 `commitSlide`，按保存时最新的页计算，`replaceSlide`），拖动中送达的 AI 配图（`src`、清掉 `pendingImagePrompt`）不会被拖动开始时的旧占位覆盖。
- **只读**：锁定的页面、Trash 里的页面和历史预览不能编辑（`editable: false`），仍可放映和导出。
- **检索跳转**：搜索命中幻灯片时 `blockId` 是页的 ID；`revealNoteBlock` 发 `notefable:reveal-canvas-item`，编辑器打开那一页并高亮缩略图（`src/lib/search-reveal.ts` 的 `canvasItemSelector`）。

## 图片

- **上传 / 粘贴**：和笔记一样传到 `POST /api/pages/files`（note-files，按套餐的存储上限），保存时由 `claimStoredFiles` 设为使用中。
- **聊天里的图片**：`GET /api/pages/chat-images` 列出本人聊天里（当前显示的分支，`active: true`）的图片附件（发送的照片和 AI 生成的图，新的在前，最多 60 张），`POST /api/pages/chat-images { attachmentId }` 把那一张复制成 note-files 并返回 URL。预览走 `/api/attachments/:id/image`（检查所有者）。
- **AI 生成**：`POST /api/pages/images { prompt, size }`。与笔记、白板共用 `WorkspaceImageDialog`，默认由 AI 决定画面比例（`auto`），也可在输入框左下角指定横向 3:2（`1536x1024`）、方形 1:1（`1024x1024`）或纵向 2:3（`1024x1536`）。结果在输入框上方预览，可改描述或比例后重新生成，也可确认插入或替换。接口返回保存后图片的像素宽高 `width`、`height`，用于按自然比例插入。和聊天一样[自动选择图片模型](image-flow.md#2-图片生成)（共用 `src/lib/image-generation.ts`），计一次图片生成次数（失败退回）、先检查存储空间，结果存成 note-files（笔记文件经函数返回，Vercel 的响应上限是 4.5 MB，所以超过 4 MiB 的 PNG 转成 WebP、必要时缩小）。不留在聊天记录里。入口文案统一为“生成图片（Generate an image）”（与工作区统一 AI 生成页面区分），位于工具栏图片菜单、右侧图片检查器与页面 AI 面板的“＋”菜单。
- **举报 AI 图片**：AI 生成的图片元素右键菜单有 “Report image”，发 `POST /api/reports { pageId, elementId, reason }`；服务端在本人未删除的幻灯片里找到这个带 `generated` 的元素，把说明（prompt）和文件路径发到开发者邮箱（`slideImageReportEmail`，`src/lib/answer-report.ts`），和回答的举报共用每日次数。

## 放映

- 全屏一页一页放（`slide-player.tsx`），键位与 PowerPoint / Google 幻灯片相同（`player-keys.ts`）：下一页 → ↓ 空格 PageDown Enter N，上一页 ← ↑ PageUp Backspace P，Home / End，数字 + Enter 跳页，B / . 黑屏，W / , 白屏，Esc 结束（正在输入数字时先清数字）。点击、滑动也能翻页。隐藏的页跳过（从隐藏页开始或按数字跳转时仍显示，离开后再前后翻页仍跳过它，Home / End 只定位可见页）。
- **转场动画**：全屏放映（`SlidePlayer`）与公开放映页（`PublicSlidesPlayer`）按目标页的 `transition` 播放淡入或方向感知的滑入动画（首次挂载不播放；`[dir="rtl"]` 下自动镜像滑入方向；系统开启 `prefers-reduced-motion: reduce` 时完全禁用）。
- **笔记一键放映**：普通笔记的“…”菜单提供 **Present**（锁定页面也可放映），不写库、按需动态加载 `src/components/slides/note-present-player.tsx`（常规浏览笔记不拉入幻灯片代码与 CSS）。纯函数 `src/lib/slides/note-to-deck.ts`（`noteToDeck` / `noteToDeckResult`）把 BlockNote 块就地转为临时 `Deck`：优先按 `divider` 分页，其次按顶层 H1 分页，否则封面 + 正文；支持标题（按宽度自适应字号与高度）、列表、引用、Callout、公式（KaTeX）、代码块、表格（展开 `colspan`/`rowspan` 并对 >20 列横向分页）、站内图片、分栏与文件，单页内容超出安全高度时自动拆出续页（标题带 `(2)` 等序号）；超过 500 页上限时在放映顶栏提示并在另存前二次确认。放映顶栏提供 **Save as slide deck**（`POST /api/pages` 建同级 `kind: "slides"` 页面，派发 `notefable:page-created` 后打开新建幻灯片；原生端经 `openPage` 打开）。
- 放映时请求 Wake Lock（屏幕常亮）；触摸设备全屏后尝试锁定横屏（浏览器不支持就算了）。
- **演讲者视图**（桌面）：另开一个窗口，显示当前页、下一页、备注（可调字号）、已用时间和时钟，两个窗口都能用键盘翻页。焦点在放映层或演讲者视图里的按钮上时，Enter / 空格交给按钮（演讲者视图的元素属于另一个窗口，用 `nodeType` 而不是 `instanceof Element` 判断，`isPlayerControlTarget`）。
- **手机与窄容器**：窄屏（`≤ 40rem`，默认字号下为 640px，`SLIDES_PHONE_QUERY`）下标题和图标移至顶栏就地编辑（网页走 `SubscribedTopbarPageTitle`，App 走原生顶栏），编辑器工具栏保持单行：开始侧是可横滑的工具带（视图 / 插入 / 设计，带边缘淡出提示且 `overscroll-behavior-x: contain` 不触发页面返回），结束侧固定撤销 / 重做与从当前页放映（从头放映、导入 PPTX 和导出在页面“…”菜单，不重复放进工具栏）；编辑器自身宽度 `≤ 760px`（如手机或窄分屏）时缩略图带自动折到底部横排、设置收进底部抽屉以免挤压画布；放映在 App 里交给原生（见下），在手机浏览器里用全屏 + 横屏锁定。

## 导出

全部在浏览器里生成（`src/lib/slides/export-files.ts`），重的库只在导出时加载：modern-screenshot（DOM → 图片）、jsPDF、JSZip、PptxGenJS（都是 MIT）。每页在屏幕外按原尺寸画（`slide-capture.tsx`），等图片、字体、公式就绪后截图。页面中已放入的图片读取失败会中止导出并报错，避免保存缺图文件。放映和各格式导出都不显示全幅图片默认的空说明底色。

- **PDF**：一页一张图（16:9）；“带演讲者备注”是 A4 竖版，上面是页图、下面是备注。备注超出一页时按实际换行位置续页，续页保留标题和原幻灯片页码。隐藏页不导出。
- **PNG**：一页一张，两页以上打成 ZIP。隐藏页不导出。
- **PPTX**：文字、形状、线、表格是 PowerPoint / Google 幻灯片里可编辑的对象（主题字体写字体名，没装时 PowerPoint 用替代字体）；图片按框裁切（cover）或缩放（contain）后放入；隐藏页标为隐藏；备注写进备注页。公式写成 TeX 文字（`$…$`），不转成 PowerPoint 公式；幻灯片转场不包含在 PPTX 导出中（网页导出菜单与 Android / iOS “…”菜单均注明）。
- 文件交给 `saveExportFile(blob, name)`（`src/lib/export-file.ts`，白板的导出也用它）：浏览器里是下载（`download`）；App 里分块交给原生保存（`app`，见下）；不能收文件的旧版 App 返回 `unsupported`，编辑器提示 “Update the app to save exported files.”（WebView 处理不了 `blob:` 下载）；超过 64 MiB（`MAX_APP_FILE_BYTES`）不交给 App，返回 `tooLarge`（“This file is too large to save in the app.”）；发送途中失败是 `failed`（“Could not save the file.”）。

## 公开放映链接

沿用页面的分享（“Share” → 发布到网页，`/s/:token`）。幻灯片是分享树的**叶子**（`leafKind`，`src/lib/note-share-server.ts`）：只公开这套幻灯片本身，下面的子页面永远不公开（分享对话框也不显示“包含子页面”）；作为别的页面的子页面时，可以在那个页面的分享里打开它，但它下面的页面仍然不可达。

公开页面（`PublicSlidesView`）一页一页大图显示、下面是缩略图，可以全屏放映（同样的键位），只读。由于外层 `body` 锁定 `overflow: hidden`，`.public-slides-shell` 在自身 `100dvh` 容器内纵向滚动，矮屏或横屏时也能滑到下方缩略图条。服务端先过 `publicDeck`：去掉隐藏页、演讲者备注以及 AI 图片的 `generated` 和 `pendingImagePrompt` 说明；图片地址改成 `/s/:token/file?…`，该路由对幻灯片只放行公开页面引用的图片（`publicDeckFilePaths`）；公式在服务端用 KaTeX 预先渲染，浏览器不加载 KaTeX。

## 原生应用（Android / iOS）

编辑器就是 `/note-embed?page=<id>` 里的网页编辑器。新增的桥接（`src/lib/native-bridge.ts`）：

| 方向 | 消息 / 方法 | 作用 |
| --- | --- | --- |
| App → 网页（能力） | `NoteFableNative.canPresent()` | 为 true 时，放映交给 App：网页发 `presentation`，不用浏览器全屏 |
| App → 网页（能力） | `NoteFableNative.canSaveFile()` | 为 true 时，导出的文件分块交给 App 保存 |
| 网页 → App | `{ type: "presentation", state: "start" \| "slide" \| "end", index, count }` | start：横屏、全屏（隐藏系统栏）、屏幕常亮、收起原生顶栏；end：恢复 |
| 网页 → App | `fileStart { id, name, mime, size }` → `fileChunk { id, index, data }`（base64，每块原始 512 KiB）→ `fileEnd { id }` / `fileAbort { id }` | App 写入临时文件，结束后让用户选位置保存（和白板共用一条路：Android `ExportFileAssembler` + `ExportFileSaver`，系统“保存到”（SAF CreateDocument）；iOS `ExportFileAssembler`（`ExportFile.swift`）+ `NotesViewModel`，`.fileExporter` 的“存储到文件”）。收 PNG / SVG / PDF / PPTX / ZIP（多页的 PNG），最多 64 MiB，见 [whiteboard.md](whiteboard.md)、[android-native.md](android-native.md)、[ios-native.md](ios-native.md) |
| App → 网页 | `notefableEmbed.slides({ action, index?, format? })` | `present` / `end` / `next` / `previous` / `goto` / `export`（`pdf` / `pdf-notes` / `png` / `pptx`）；App 的“…”菜单（放映、导出）和返回键（放映中先结束放映）用它 |
| App → 网页（能力） | `NoteFableNative.canShowPptxImport()` | 为 true 时，原生端承载 PowerPoint 导入全屏面板；网页按需发送 `pptxImport` / `openPage` / `pagesChanged` / `storageLimit` |
| 网页 → App | `{ type: "pptxImport", state: "open" \| "closed" }` | PowerPoint 导入窗口打开 / 关闭；打开期间原生端隐藏顶栏并把返回键交给 `notefableEmbed.pptxImport({ action: "back" })` |
| App → 网页 | `notefableEmbed.pptxImport({ action, groupId?, parentId? })` | `open`（带上可选的 `groupId` / `parentId` 定位新建目标）或 `back`（关闭导入窗口；解析/上传中会中止并触发已上传图片的清理，最终建页提交阶段则等待提交完成而不丢弃已建页面） |

旧版 App（没有 `canPresent` / `canSaveFile`）：放映只在 WebView 里进行（不横屏、不常亮），导出提示更新 App。

## AI 生成幻灯片

把一个主题、自己的几篇笔记或一段对话做成一套新的幻灯片（#150）。先出大纲，用户改好后再生成整套；生成成功才建页，中途放弃不会留下空白页。生成向导里模型只写文字，版式和坐标由服务端的纯函数排。页面助手另支持下文的精确编辑。下面先是向导和各端入口，再是服务端接口。

### 向导（网页和 App 的 WebView 共用）

`src/components/slides-wizard.tsx`（常驻壳 `SlidesWizardHost` 与 `useSlidesJobState`，画面上只放一个；对话框本体在 `src/components/slides-wizard-dialog.tsx`，经 `src/components/ai-creation-dialogs.ts` 按需加载）、`src/lib/slides-wizard-jobs.ts`（状态与请求）、`src/lib/slides-image-jobs-client.ts` + `src/lib/slides-image-jobs.ts`（逐页配图队列，按需动态加载）、`src/lib/slides-wizard-draft.ts`（本机草稿）。电脑是小窗，手机宽度（≤639px）全屏；不用 Sparkles 图标。

- **三步**：① 材料和设置（页数、语气、受众、语言、文字处理、**“Generate images for slides”** 开关（默认关）；主题和深浅色收在 “Advanced”）→ “Create outline”；② 可改的大纲（整套标题、每页改名 / 上下移 / 删除 / 增删要点、加页，最多 29 页；有空标题时不能生成；同样可切换逐页配图并在点击生成前按实际内容页数提示最多消耗多少次图片额度）→ “Generate slides”，另有 Back、“Regenerate outline”（总是新请求）；③ 进度 → “Open slides”。①② 都写明聊天额度（以及开启配图时的最大图片额度预览）；“Start over” 丢掉草稿。成功前不建页。
- **代码下载失败**。导入 PowerPoint、导出幻灯片、刷新白板快照与逐页配图的代码下载失败时，提供重新加载页面的操作。此时原来的选文件、继续配图等操作在同一文档里无法恢复。普通导入或配图任务失败仍可重试。
- **逐页配图（`src/lib/slides-image-jobs-client.ts` → `src/lib/slides-image-jobs.ts`）**：客户端状态入口（`slides-image-jobs-client.ts`）留在首屏包内，`slides-image-jobs.ts`（及其依赖的 `slides/model`、`slides/rich-text`、`slides/ai-images`）仅在开启 `generateImages` 生成整套时预先拉取或实际启动/续配时按需 `import()`（下载的短暂失败由 `src/lib/chunk-retry.ts` 自动重试，分块已不存在、回 404 / 410 时立刻放弃；最终失败才进入既有 `status: "error"` 路径，横幅提示“Check your connection, then reload the page.”，打包运行时会记住最终失败的分块，同一页面内再按 Resume 仍会失败，重新加载页面后才能再取；幻灯片编辑器挂载后亦会自动注册运行时实例）。开启 `generateImages` 时，整套建成后（1 次聊天额度）按服务端返回的 `imageTasks` 逐页调用 `POST /api/pages/images`（每张计 1 次图片额度）。向导与幻灯片编辑器顶部横幅同步显示进度（已完成数 / 总数、当前页标题）、**Stop**（等当前已发起的这一张保存完再停，避免浪费已扣额度，等待期间显示“Stopping after this slide…”）、**Resume**（续配）与 **Open slides**（随时打开）。每张成功即写回该页（编辑器已挂载时经注册的实时提交写入，避免版本冲突覆盖用户编辑；未挂载时读最新版 `PATCH /api/pages/:id` 并在 409 时重读合并最多重试 3 次，随后派发 `notefable:page-updated` / `pagesChanged`；请求前和回填时都核对页、图片元素和原提示词。生成期间若用户删掉占位、改变描述、取消配图或手动填图，旧结果不写入、不改其他占位，也不计入已生成张数），同时设置 `generated.prompt`（支持单图 Report image）并清除 `pendingImagePrompt`。用户点 Stop、触发 429 `usage_limit`、413 `storage_limit` 或失败时，干净停止并保留已生成的所有图片，显示成功数与剩余数；单端续配前重新读取最新页面，只为仍带 `pendingImagePrompt` 且尚未放图的占位生成，不重复扣费（若多个标签页或设备同时并发点 Resume，客户端互相不可见仍可能重复生成同一页）。编辑器里也可点击 **Dismiss** 清掉剩余未生成的占位提示词。
- **入口决定材料**：聊天来的固定是这段对话；笔记来的固定带这篇笔记（可再加，合计 5 篇，在向导里的选笔记面板上选，列表来自 `GET /api/pages` 里 `kind` 为 note 的页）；“新建幻灯片”来的选一句话主题或笔记，从项目 / 页面行的“+”打开时整套建在那里（deck 请求带 `groupId` / `parentId`；服务端的位置规则见下，选了单篇笔记时它仍排在 `groupId` 前面）。
- **草稿**：`localStorage` 的 `notefable:slides-wizard:v1:<scope>:<入口>`（`scope` 来自 `GET /api/pages/slides/outline`；入口 = `new`、`new:g:<项目>`、`new:p:<页面>`、`note:<页面>`、`chat:<会话>`），存步骤、材料、设置、大纲和未拿到结果的请求；30 天过期，每个用户保留最新 10 份。关闭窗口不丢，整套建成后删除。读写失败（隐私模式等）时只是不跨刷新保存。
- **请求**：每个入口一个状态（idle / working / done / error），关闭窗口请求继续，大纲写进草稿，整套建成派发 `notefable:page-created`（并发 `pagesChanged`）。同一内容（不含 `clientRequestId` 的请求体）还没成功时重试沿用同一个 `clientRequestId`（刷新或 WebView 重建后也是），不自动重发；404 后换新的。材料里有正开着的笔记时先保存，保存不了就不发（“Resolve the page's unsaved changes first, then ask again.”）。400 / 404 / 409 / 413 / 429 显示服务端原句，其余显示 “Could not generate slides. Try again.”。
- **上限**：429 时网页显示 `GuestLimitPrompt` / `UpgradePrompt`（同画成图），413 时显示 `StorageLimitPrompt`；App 里发 `usageLimit`（大纲/整套 `kind: "chat"`，逐页配图 `kind: "image"`）与 `storageLimit`（不带 `pageId`）；草稿与已生成的配图均保留。
- **网页入口**：聊天“＋”菜单 / 抽屉里 Create page 旁的 “Generate slides”（同样的显示和禁用条件）；笔记的 “…” 菜单（含分屏）和笔记 AI 面板常用按钮里 “Generate whiteboard” 旁。工作区首页、空状态以及侧栏“新建”、项目和页面行“+”、幻灯片分区“+”均接入统一的 AI 生成面板（`src/components/ai-generate-panel.tsx`，见 [notes-flow.md](notes-flow.md#工作区统一-ai-生成254)），选定幻灯片类型后无损保留输入文字并直接复用本向导的 `POST /api/pages/slides/outline` 与 `/deck`、可编辑大纲及逐页配图流程。

### 在 App 的 WebView 里

同一个向导开在常驻的 `/note-embed` WebView 里（页面开着或只是温着都行），约定见 [notes-flow.md](notes-flow.md#原生应用内嵌编辑器note-embed)：App 调 `notefableEmbed.slidesWizard({ action: "open", source, model? })` 打开、`{ action: "back" }` 返回；网页发 `slidesWizard` 的 `open` / `closed`、`slidesJobs`（正在做幻灯片的笔记，原生“…”菜单的“生成幻灯片”显示进行中）、`openPage`（Open slides，先于 `closed`）、`pagesChanged`、`usageLimit`、`storageLimit`。笔记 AI 面板里的 “Generate slides” 只对声明了 `canShowSlidesWizard()` 的 App 显示。Android（`SlidesWizardScreen.kt`）与 iOS（`SlidesWizardScreen.swift`）已接入与网页一致的全部入口和常驻 WebView 承载，详见 [android-native.md](android-native.md#ai-生成幻灯片) 与 [ios-native.md](ios-native.md)。

### 服务端

自动模式下，大纲和整套生成分别在扣除对应额度后按任务选择模型与推理深度。大纲去重用原始偏好 `auto`，同一请求不因最终模型不同而重新扣次数。整套保存前，Decision 2 可把正文、备注与对应大纲要点和来源摘录逐页核对。只补写缺页和明确标记的页，合并为一轮。纯语义修正最多 18 秒，结果无效或只有标题时保留原稿。原有缺页的 60% 下限和部分交付提示不变。


- **形状与上限**（`src/lib/slides/ai-wizard.ts`，画面和服务端共用，不依赖 prisma / DOM；主题 ID 列表拆至 `src/lib/slides/theme-ids.ts`，避免校验时拖入 `themes.ts` 与 `model.ts`）：
  - 来源 `source`：`{ type: "topic", topic }`（1–2,000 字符，`MAX_TOPIC_CHARS`，换行并成空格）、`{ type: "notes", pageIds, instructions? }`（1–5 篇，`MAX_MESSAGE_NOTES`；可选额外 `instructions` ≤ 2,000 字符，在提示词里置于 `<user_instructions>`，与 `<material>` 内的私有笔记严格隔离）、`{ type: "chat", sessionId }`。
  - 选项 `options`（省略的项取默认值，值不对返回 400）：`pageCount`（`"auto"` 或含封面的总页数 3–30）、`tone`（auto / professional / casual / academic / persuasive）、`audience`（一行，≤ 200）、`language`（`"auto"`＝跟随材料或主题，或 17 种界面语言代码）、`wording`（condense 精简 / keep 保留原文）、`theme`（8 个主题之一 + light / dark）、`generateImages`（布尔值，默认 `false`）。
  - 大纲 `outline`：`{ title, slides: [{ title, points }] }`，不含封面；1–29 页，标题 1–200，每页最多 12 条要点、每条 ≤ 500（空要点丢弃）。
- **接口**（`runtime = "nodejs"`，`maxDuration = 300`，请求体 ≤ 1 MiB；`model` 为可用模型 ID 或 `auto`）：
  - `GET /api/pages/slides/outline` → `{ scope }`（`Cache-Control: private, no-store`）：由用户 ID 哈希出的值，向导用它按用户隔离本机草稿（浏览器拿不到用户 ID）。
  - `POST /api/pages/slides/outline` `{ source, options, model?, clientRequestId }` → 200 `{ outline, partial? }`，不建页。
  - `POST /api/pages/slides/deck` `{ source, options, outline, model?, clientRequestId, groupId?, parentId? }` → 201 `{ page, partial?, imageTasks? }`（页面摘要；开启 `generateImages` 且存在待配图页时返回 `imageTasks: [{ slideId, elementId, slideTitle, prompt }]`）；同一 `clientRequestId` 已建过时 200 `{ page, imageTasks? }`（需要配图时用 `readOwnedPage` 单条 SQL 重读页面和 Deck，从同一版本返回页面摘要和仍待配图的任务，已配好图的不重复返回。并发建页撞到相同 ID 后的重试也遵守这一规则），该页在 Trash 里则 404 “These slides were moved to the trash.”。
- **材料**（`src/lib/page-ai/one-shot.ts`，不联网搜索）：笔记只读本人、`deletedAt: null`、`kind: "note"` 的页，每次现读，用 `delimitPageContent` 包住（私有数据，不是指令），每篇 20,000、合计 60,000 字符；对话只读本人会话里 `active: true` 的 USER / ASSISTANT 正文和附件文件名（和 Create page 同一套 `buildTranscript`），不读 SYSTEM 与 `providerContext`。缺任一篇笔记或会话返回 404，没有可用文字返回 400，都在扣额度之前。被上限截短时响应带 `partial`。
- **额度**：大纲和整套各扣 1 条聊天额度（整套补写缺页的第二次请求不另扣），任何失败（502 上游 / 超时 / 大纲被截断 / 补写后整套读出的页仍不到六成，503 保存等，父页面或项目不存在的 404）都退还（整套读不出时记一行 `deck_parse.failed` 日志：模型、回复长度、`@@@SLIDE` 数、大纲页数，以及是被截断、缺 `@@@END` 还是页数不够，不记回复文字）；满额返回 429 `usage_limit`。
- **整套回复的读取与补救**（`parseDeckReply`）：标记行不分大小写，允许多余空格和冒号（`@@@slide: 标题`）。各块按标题相似度和正文覆盖大纲要点的程度（要点按三字片段比对）、保持顺序与大纲对应：标题相近，或标题被改写 / 翻译但正文几乎原样覆盖要点，都算确定的对应；确定的对应之间数目相同时按位置配对，数目不同时只在保持顺序的前提下配对有足够相似度的块（毫无线索的块不配，不会把标题和别页的正文错位配对），没配上的大纲页算缺页，交给下面的补写；大纲里没有的块（模型自己加的封面、结尾页等）丢弃；页标题总用大纲里的。被输出上限截断或缺 `@@@END` 时保留完整的页，丢掉最后一块（可能写了一半）。缺页时（包括一页都没读出），若函数剩余时间还够（min(240 秒, 300 秒 − 已用 − 30 秒) ≥ 45 秒），用同样的指令只为缺的页再请求一次；补写后读出的页（含补上的）仍不到大纲的 60% 时失败并退额度，否则仍缺的页用大纲要点做正文、备注留空，响应带 `partial: true`。发生补救（缺页、多余块、截断）时记一行 `deck_parse.salvaged`，失败时记 `deck_parse.failed`（两者都只记回复长度、`@@@SLIDE` 数、块数、大纲页数、缺页、多余块、补上的页、仍是草稿的页和原因代码，不记文字）。逐页配图由客户端调用 `POST /api/pages/images` 按张扣图片额度。
- **重试不重复扣费**：整套用由（用户、用途、`clientRequestId`）决定的页面 ID（同画成图）。大纲不建页，用 `UsageCounter` 里的标记行（`src/lib/usage-requests.ts`，见 [database.md](database.md#usagecounter)）：同一 ID 且来源、选项、模型都相同的请求，成功后可免费重跑 3 次（响应丢失时用），仍在生成时返回 409 `request_in_progress`（超过 300 秒视为原请求已中断，可免费接着做）。
- **组装**（`src/lib/slides/ai-build.ts`，客户端共用的配图占位读取与回填辅助函数抽离在 `src/lib/slides/ai-images.ts` 并由 `ai-build.ts` 再导出，避免把 `note-to-deck.ts` 打进客户端首屏包）：封面（只有标题）+ 大纲每页单独走 `noteToDeckResult`（和笔记放映同一套排版，放不下时续页“(2)”，续页可能让总页数超过 30，但不超过 `MAX_SLIDES`）；若该页带 `imagePrompt`，首张采用左文右图 `imageText` 版式并放一个带 `pendingImagePrompt` 的空图片占位（续页不重复放图）；不加 `section`；图片、分割线、目录丢弃，正文一级标题降为三级；演讲备注放在该页的第一张。建页走 `createCanvasPage`（`ai: true`，所以有 Report AI content）。位置：`parentId`，否则来源是单篇笔记时作为它的子页面，否则 `groupId` 项目，否则最上层。

## 与其他功能的接口

- **白板（#152）**：`src/lib/slides/whiteboard-embed.tsx`。白板端调用 `registerWhiteboardFrameProvider({ renderPicker })` 注册“选框并转成图片”的组件后，幻灯片工具栏才出现“白板框”按钮；选中的框由白板端上传成 note-files 后通过 `onPick({ pageId, frameId, frameName, src, width, height })` 交回，幻灯片里放的是那一刻的静态图（`whiteboard` 元素）。没注册时不显示按钮。
  - **已接入白板框与手动刷新（#154 PR 10）**：`SlidesEditor` 挂载时调用 `ensureWhiteboardSlidesEmbedRegistered()`（`src/components/whiteboard/register-slides-embed.tsx`）注册两步选择器（选白板 → 选整板或框）与按源刷新的 `refreshFrame`。工具栏已显示“白板框”按钮，快照经 `POST /api/pages/files` 计入存储额度；`WhiteboardElement` 新增可选 `sourceVersion`（由 `publicDeck` 剥离，不泄露到公开页），编辑器对照工作区实时白板版本，源白板改动后在单页画布编辑态（反向缩放不随页面缩放失真、放映/导出/公开页不出现）与右侧属性栏显示“可刷新”标记，由用户手动点“刷新快照”更新图片或“更换框”重选。
- **AI（#150 / #158）**：编辑器在选择变化时发 `notefable:slides-selection`（`{ pageId, slideIds, elementIds }`），并通过 `CanvasEditorProps.onSelectionChange` 把选中的元素或总览 / 缩略图带多选页实时同步到 `PageAssistant`（点右下角 AI 按钮或在已展开的面板里提问也会自动附带选区，且不抢画布焦点）；同时接入 `CanvasEditorProps.onAskAi`。AI 入口每个画面只有一个主要可见入口：有右下 AI 按钮（`aiSlot` 存在，即非分屏的桌面、手机与 `/note-embed`，总览与单页都有）时它就是入口（选中元素 / 多选页自动附带），工具栏不放 **Ask NoteFable**，桌面右侧设置栏也不为选中元素重复放；按钮带不了“这一页”，所以没选元素时设置栏顶部放 **Ask about this slide**（只附这一页，iPad 等长按不出菜单的触屏也能用）。分屏没有 AI 按钮，只在桌面工具栏放 **Ask NoteFable**（把当前页或选区交给左侧聊天），设置栏与窄分屏底部抽屉均不放。非分屏窄容器 / 手机设置抽屉打开时 `<html>` 带 `nf-slides-sheet-on`，AI 按钮隐藏（拖动过的按钮也不会浮在面板上），入口是面板顶部的 **Ask about this slide** / 选中元素时的 **Ask NoteFable**（都置于锁页禁用的 `<fieldset>` 外以便锁页可问，点后收起面板）。缩略图（总览、侧栏、手机底部条）与元素的右键 / 长按菜单保留 **Ask NoteFable**（问所选各页 / 所选元素）。`slidesContextText(deck, selection, options?)` 与 `slidesSelectionIds(deck, selection)` 抽离至 `src/lib/slides/context-text.ts`（仅由懒加载的 `SlidesEditor` 引用，使事件/宿主桥 `src/lib/slides/ai-context.ts` 不带入 `slides/model`、`layouts`、`rich-text`）：前者把所选页 / 元素变成给 AI 看的文字（仅选中整页或显式 `includeNotes: true` 时附带演讲备注；仅选中个别元素时不自动带入整页备注），后者生成与 `read_note` 对齐的稳定 ID。模型支持看图时，通过 `slide-capture.tsx` + `captureSlideSelectionPng` 导出当前选中页或选中元素外接区域的浅色/主题 PNG（长边 ≤ 1568 px）随对话上传，失败时降级发纯文字并轻提示。`GenerateImageDialog` 遇到 429 `usage_limit` 时保留已输入的描述词（并在登录 / 升级跳转间用 `pending-draft` 暂存）：网页端显示 `GuestLimitPrompt` / `UpgradePrompt`，`/note-embed` 优先发 `usageLimit` 交由原生处理。编辑器的 `aiSlot` 属性（`ReactNode`，`CanvasEditorProps.aiSlot`）放在单页编辑画面的右下（`.slides-ai-slot`）：#158 的 AI 按钮没被拖动过时就放在这里（`NotesWorkspace` 放一个看不见的目印，`PageAssistant` 的 `anchor`），重叠顺序和这个位置一样（z-index 5），所以手机的设置面板和菜单会盖住它。
  - **AI 读写的文字与操作约定（`src/lib/slides/ai-edit.ts`、`src/lib/slides/ai-marks.ts`、`canvas-adapter.ts` 的幻灯片读取）**：
    - **读**：标题、正文等文本框里的富文本一律按和笔记相同的 Markdown 输出（`richDocToMarkdown` 经 `note-markdown` 往返，粗体/斜体/删除线/行内代码/链接/行内与块级公式、列表、代码块，行内 `*` `` ` `` `[` `$` `~~` 反斜杠转义），模型写回同样的 Markdown 就不会丢格式。`slides-adapter.ts` 的 `readNote` 同时呼应系统指令 `USER_FACING_LINE`，提醒把 ID、版本号与内部主题/版式/角色/图形 ID 留作内部参考、只引用幻灯片自身文字。Markdown 写不出的下划线、文字色、字号在元素后标注 `[formatting not shown: underline, color; kept on unchanged text]`，固定文字色另标 `[text color #hex]`。主题行带显示名（如 `Theme: grotesk "Bold" (light)`），有页面用了固定背景 / 文字色时加一行 “Fixed colors: N slide(s) …”；每页头部附 `section`（无名分节显示 `(unnamed break)`）、`transition`、`background`。整套超出 20,000 字符时，未被选中且超过 800 字的演讲备注只给前 400 字并写明 `Notes (clipped, N chars; ids: ["<slideId>"] reads all)`。图片元素分三种显示：有图是 `[Image: 说明]`，等待生成的占位是 `[Image to generate after the user starts it in the editor: 提示词]`，空占位是 `[Empty image slot: blank when presenting]`（都不输出文件地址）。文字超出幻灯片边缘被裁掉、或溢出带底色的框时，元素后标注 `[text runs past the slide edge and is cut off: needs about Npx]` / `[text spills out of its filled box: …]`（只是比框高、往下露出空白处的不标）。
    - **写**：标题也按 Markdown 解析（`titleDoc`，没有 Markdown 符号时直接当纯文字），所以标题里的 `**`、`$` 等和正文同样处理（字面 `$` 写成 `\$`）。改写已有文字时 `transferUnwritableMarks` 按段落对齐（先找文字相同的段，再按位置），把下划线 / 文字色 / 字号留在没改的前后缀上（新 Markdown 自己带的同类格式优先，如 `###` 标题的标题色和字号覆盖整段，不只覆盖新加的字），被替换的部分若原本整段同一标记则新文字也带上，段落对齐方式沿用；仍有带这些格式的文字丢了格式时，变更标记 `dropsFormatting`，提案卡片显示和笔记相同的“格式会丢失”提示。
    - **操作约定**：每个操作只看它用到的字段，传了不用的字段（非空，`""`、`"none"`、`[]` 视为空）直接报错 “`<op> does not use <fields>; pass null for them`”，不再静默忽略；带标题 / 正文的 `set_layout` 按 `update_slide` 处理（其中空的 `title` / `body` / `notes` / `section` 和 `transition: "none"` 当作没填，不清掉原有内容）。`update_element` 也接受 `notes` / `section` / `hidden` / `transition`（空的 `notes` / `section` 和 `"none"` 同样当作没填），`merge_slides` 接受 `hidden` / `transition` / `section`；`section: ""` 去掉这一页的分节（null 保持不变）。错误都带 `operations[i] (<op> <slideId>): …` 前缀，拒绝日志另记整套页数（`counts.slides`）。
    - **结果摘要**：`applySlidesEdits` 返回 `summary`（最终页数、新建页的 ID / 页码 / 标题 / `ref`（最多 20 个）、`createdElements`（通过精确操作新增或复制且最终仍存在的元素 ID、所在页 ID 与 `ref`，最多 20 个，超出数目见 `moreCreatedElements`）、删除页数、警告（最多 8 条：正文放不下而加了几张续页、`restyle_deck` 保留了哪些页的原版式、放了待生成的图片、换成图片版式却没有图片、有格式丢失等）），工具结果把它放在 `result` 里；自动应用成功时再带 `noteId` 和适用后的 `version`，模型在同一回答里接着改不必重读。提案仍待确认时（没开自动应用、改的是别的页、页面已锁定或自动应用失败），`result` 旁边另有 `resultNote`，说明其中的 ID 要等用户应用后才在页面上，不能拿来接着改（各种页面的提案都一样，由 `tools.ts` 统一加）。新建（`propose_slides_create`）只带页数（有待生成的图片时另带一条警告）。
    - **排版检查（`src/lib/slides/ai-fit.ts`）**：文字高度按字号、行高、框宽估算（不量字体，CJK 按约 1.85 个字宽，公式另估），允许 5% 误差；元素的“实际占用范围”按垂直对齐和估出的高度收窄，不换行的短文字再按最长一行的宽度和对齐方式收窄。每次改动后检查被改动的文字：超出幻灯片上下边缘（会被裁掉）、溢出带底色的框、以及与其他文字或表格**新出现**的重叠（导入稿里原本就叠着且没动过的不算；图片、图形、线常作背景，不算重叠）。换版式（`set_layout`、带 `layout` 的 `update_slide` / `split_slide`、`restyle_deck` 的 `slideLayouts`）时，放进占位框的文字先按 0.92 倍逐步缩小字号，最小到原字号的 70%（不小于 24px）；仍有问题时 `set_layout` / `update_slide` 拒绝并说明原因，同时列出这页文字原样放得下的版式（没有图片的页不推荐 `imageText` / `fullImage`：空图片占位在放映和导出里是空白）；`restyle_deck` 不整批拒绝，只让那一页保留原版式并在摘要里警告，没有图片的页换图片版式也同样保留。新建页（`add_slide`、新建整套、`split_slide` 的第二页、合并）指定版式时，正文移进该版式的正文位置（`title` / `section` 进副标题，`fullImage` 进说明文字，`quote` 进引用），正文位置放不下的部分转到续页；短文字专用的版式放不下就拒绝。正文带图片（聊天图片）而版式没有图片位置时，若标题、正文等文字框（按框，不按文字实际占用范围）会盖到新放的图片上，也算放不下（图片版式把图片移进图片占位，不检查；原页上已有的图片仍按背景处理）。沿用原页的版式（没有指定）或 `bullets` 放不下（如正文带表格、或正文加了图片）时，改用默认排法（带图片时为左文右图），不拒绝；其他版式，以及 `update_slide` / `split_slide` 第一页明确指定的无图片位置版式，拒绝并提示用 `imageText` 或 null。`update_element` 也检查新出现的重叠（自动增高的框长到别的文字上会被拒绝）。
    - **导入的幻灯片与颜色**：重排正文时，本次不替换的带角色文字（副标题、说明文字等）原样保留（同时换版式时，原版式的标题与正文角色——`quote` 的引文与出处、`title` / `section` 的副标题、`fullImage` 的说明文字——也被新标题和正文替换，不留在新正文旁；`fullImage` 没有标题位置，不给 `title` 时不放标题：换成 `fullImage` 时旧标题也被替换，原本就是 `fullImage` 的页上已有的标题框原样保留；只改标题、同时换成没有标题位置的版式（`fullImage`、`blank`）时，旧标题也被新标题替换（`title: ""` 时去掉），不会留下降成自由文本框的旧标题）；正文若放在一个盖住正文区域 15% 以上的自由文本框里（PowerPoint 导入稿常见，即使页上还有空的正文占位也优先用这个框），就在原位改写这个框（保留位置、字体、颜色，正文开头的标题作为加粗的一行留在框里、续页重复的“(2)”标题不重复，放不下的转续页；这个框只能放文字，正文带表格或图片时拒绝），有几个这样的框分不清时拒绝并列出它们的 ID（让模型用 `update_element`），同时换版式也拒绝（旧框会留在新正文上）。较小的自由文本框（脚注、出处、标注）、图片、白板框、保留的表格和角色文字都当作障碍，新正文放在它们四周面积最大的空处（至少 360 × 120），放不下就拒绝并列出挡住的元素。新放的或重建的文字沿用原页同一角色的固定文字色和字体；与背景（或文字框底色）的对比度仍低于 3:1 时，改用原页上读得清的固定色，没有就用白色或接近黑色；表格同理。续页和 `split_slide` 的第二页沿用原页的固定背景和文字色；`split_slide` 不给 `secondLayout` 时第二页沿用原页版式，但原页是图片版式（`imageText` / `fullImage`）或空白版式时按内容自动选版式（图片留在第一页，不在第二页留空图片框）；换版式时，被放进占位框的文字保留原来的固定色。`split_slide` 的第一页按 `update_slide` 的规则改写原页（`title` 为 null 时保留原标题；图片、自由文本框、副标题和表格留在第一页，`secondBody` 里有表格时原表格视为移到第二页）。
    - **图片**：`update_slide` / `add_slide` / `set_layout` 和新建整套的每页可带 `imagePrompt`（一行，≤ 500 字符）：在版式的图片占位里放一个带 `pendingImagePrompt` 的空占位（版式为 `imageText` / `fullImage`，或为 null 时不是图片版式的页改成 `imageText`；图片版式的页上占位已被 `delete_element` 删掉时，重新放回该版式的空占位；其他版式、或占位里已有图片时拒绝，后者提示先 `delete_element`）。不会立即生成、不扣额度：用户适用提案后，编辑器顶部的横幅（与向导的逐页配图相同）点 Resume 才逐张生成并计图片额度，摘要的警告让模型照实说明。正文里单独一行 `![说明](attachment:ID)`（ID 来自 `list_chat_attachments`）把当前聊天里的图片放上幻灯片：`slides-adapter` 用与笔记相同的 `createAttachmentResolver` 复制成 note-files（作为使用中保存，整批操作校验后只保留最终幻灯片实际用到的文件随提案返回 `copiedFiles`，被后续操作删掉、未实际放上或提案存不下 / 被拒绝的副本立即删除；没有实际替换引用的正文栏保持原样），超过 60,000 字符的正文在复制图片之前就按原文被拒绝；正文里（代码块外）单独一行的 `/api/pages/files?…` 图片保留为图片（只限图片类型的文件，PDF 等其他文件的行不算图片；说明文字里有括号也可以；行首尾的不换行空格、全角空格等空白按普通空白处理，不视为缩进），其他图片丢弃。哪些行会真正成为幻灯片上的图片，由实际读正文的同一条管线（`readSlideBody`：先 `cleanText` 并去首尾空白，再经开 `dropImages` 与 `listFences` 的 `prepareNoteMarkdown` 和 `markdownToBlocks`）决定：只有最终保留在最外层独立成段的 `attachment:ID` 或站内 `/api/pages/files?…` 候选行才算图片，落在列表、引用、提示框等子块里以及代码块（`` ``` ``、`~~~`、列表行开头的 `` - ``` ``、行尾带 U+2028/U+2029 的围栏、空行后列表外缩进 4 空格或 Tab 的代码块）、表格与多行公式（`$$`、`> $$`、`\[…\]`）里的行都不放图、不复制；丢弃行内外部图片时不会让同行剩余字符变成新的代码围栏或 `$$` 块。复制 `attachment:ID` 前先做同样的 `cleanText`，再由 `slideBodyImageLines` 按 `readSlideBody` 返回会真正放上去的行号，因而复制的文件集合与幻灯片上放出的图片集合必然一致（不留孤立文件，也不把地址写进代码或公式，也不静默丢图）；列表行开头的代码块拆成列表项和项里的代码块；图片行下面缩进的行留在图片后面（不插入多余空行，列表里缩进的图片行也不打断后续缩进公式的识别）；没能作为最外层独立段落放出的候选行还原成原文，不露出内部标记。向导生成整套（`ai-build.ts`）读正文也开 `listFences`，与把回复拆成各页的 `ai-prompt.ts` `openFence` 一致；提案（新建与编辑）校验后立即用 `assertCanvasFilesOwner` 确认所有 note-files 都属于本人，含别人的文件时直接拒绝（同时删除已复制的文件），不会存成无法适用的提案卡片。
  - **AI 编辑与整套换风格（`src/lib/page-ai/slides-adapter.ts`、`src/lib/slides/ai-edit.ts`）**：`propose_slides_create` 与 `propose_slides_edit` 都支持自动排版和按元素精确编辑。编辑时按 `read_note` 返回的稳定 `slide.id` 与 `element.id` 精确匹配，不按页码定位。两种模式共用服务端校验和提案卡片的改前/改后版本化可视化预览（支持自动应用与一键 Undo，写入前留 `AI_EDIT` 历史，自动应用写入原子带 `locked: false` 条件防与锁页竞态）。支持 `update_slide`（保留既有图片/白板框/图形/线、其他自由文本框、不替换的角色文字与未替换的既有表格并避让重排；正文在大自由文本框里时原位改写，见上面的“导入的幻灯片与颜色”）、`add_element` / `update_element` / `arrange_elements`（见下文）、`delete_element`（按稳定 `element.id` 删除指定元素）、`set_layout`（放不下时拒绝并列出放得下的版式）、`split_slide`、`merge_slides`、`add_slide`、`duplicate_slide`（复制一页插到原页之后或 `afterSlideId` / `atStart` 处，不带章名）、`delete_slides`、`reorder_slides`（按行/章维护节标题）与 `restyle_deck`。`restyle_deck` 只改 8 套内置主题、深浅色与每页版式（某页放不下新版式时保留原版式并警告；整次因此什么都没变时，工具错误 “The edits change nothing.” 后面附上这些警告，让模型知道原因），服务端通过 `assertDeckTextPreserved` 按稳定 `slide.id` 与 `element.id` 校验 100% 保留全部文字、富文本格式/链接/代码语言/公式、表格、演讲备注、章名、媒体（含 `pendingImagePrompt`）与装饰图形，任何改动或归一化截断即拒绝；超过 20,000 字符的大幻灯片集在 `read_note` 截断尾部附带省略页的稳定 ID 索引和继续读的确切调用：`fromSlide: N` 从第 N 页起完整输出（之前的页只列 ID），`ids` 先完整输出指定的页或元素（最多 30 个）。`propose_slides_edit` 每次最多 100 个操作，同一套幻灯片可在临时草稿中分步修改，最后只提交一个版本；被拒绝的操作会记一行 `page_tool.rejected` 日志（只有操作名、序号和种类，见 [chat-flow.md](chat-flow.md)）。面板按选区类型与锁页状态动态过滤快捷操作（整套：Restyle deck / Summarize / Suggest improvements；元素选区仅展示走 `update_element` 的改写类按钮；单页含拆分；多页含合并；锁页隐藏自动应用开关）。`SlidesEditor` 以单一同步 `historyRef` 同步 `commit`/`undo`/`redo`，通过 `registerCanvasFlusher` 挂接共享冲刷机制，在 AI 发送/历史/提案应用前传递冲刷结果并等待进行中的图片上传，切页或重挂载后完成的上传经 `liveSlideEditors` 接管或直接写入保存队列不丢图。

### 页面助手的精确编辑

使用[回答内草稿](chat-flow.md#在一次回答里检查和修正)时，`read_note` 指定 `ids` 能读到旋转前的实际位置、大小、角度、图层、组合、段落对齐和行内标记。`preview_page` 按稳定的 `slideId` 预览指定幻灯片。渲染全部图层（单页最多 1,000 个元素），超出图形节点预算则明确返回预览失败，避免把缺少前景的图交给模型。空字符串和空数组在未使用的可选几何、分组、表格和白板目标字段中按未填处理。正文、备注等允许清空的字段保留原有清空语义。

`src/lib/slides/ai-elements.ts` 与 `ai-element-style.ts` 复用编辑器的元素工厂、几何运算、图层和组合操作。原有标题、Markdown 正文、自动分页及整套换风格路径仍可单独使用。工具参数沿用严格模式，未用字段填 null，样式仅列要改的属性，服务端逐项核对类型、取值和适用对象。整批按顺序执行，任一步失败就拒绝整份提案。

- **创建和定位**。新建整套时，每张的 `elements` 可按从后到前的顺序增加元素（自动分页时放在第一张），`group` 同名的至少两个元素组成一组。编辑时 `add_element` 指定 `slideId` 和 `elementType`，`update_element` 指定 `slideId` 和 `elementId`，只改给出的属性。新元素和单个复制品可用 `ref` 供本批后续操作引用。`duplicate_slide` 后可在新页上用原页的元素 ID 指向对应副本。已有 ID 的空格也必须匹配，临时名称不能遮盖原 ID。
- **几何与样式**。画布为 1920 × 1080 逻辑像素，`x/y` 是旋转前左上角，`w/h` 是宽高，`rotation` 是顺时针角度，`opacity` 范围 0.05–1。指定文字框高度默认关闭自动增高。`style` 是 `{property,value}` 数组，值用字符串，例如 `{"property":"size","value":"48"}`。文字框和带字图形支持字体角色、字号、颜色、字重、斜体、水平与垂直对齐、行距和填充。图形可选全部 15 个 `shape`，图形与线都能设置描边、线宽和虚实。线沿外框对角线，允许单边为零，用 `flipH/flipV` 改方向，`start/end` 改两端箭头。
- **富文本**。文字框与图形的 `body` 仍按 Markdown 改写。只改位置和样式时保留原文档。`spans` 在改写后按单个段落内的原文 `text` 匹配，跨已有格式也能选中。多次出现时必须指定从 1 起算的 `occurrence`。可增删粗体、斜体、下划线、删除线、行内代码、安全链接、文字色、字号，或改所在段落的对齐。代码块和公式仍用 Markdown 编辑。
- **表格**。`rows` 为整表的矩形纯文字数组，`cells` 按 `{row,column,text}` 从 1 起算修改单元格，`rowCount/columnCount` 从底部和右侧增删，`cols` 为相对列宽。最多 50 行 × 20 列，每格 2000 字符。样式支持表头开关、表头底色、边框、文字色、字号和字体。
- **图片与白板框**。图片可设置 `alt`、裁切方式和圆角。精确插入或替换用一整行 `![说明](attachment:ID)`，与正文图片共用当前聊天附件解析、归属校验和未用副本清理。空图片可用 `imagePrompt` 排队，仍由用户在编辑器启动后生成。移动、复制和改样式保留原图及生成信息，换图会清掉旧生成信息。现有白板快照能移动、缩放、旋转、组合、复制和删除。创建 `whiteboard` 元素或更新已有快照时，传已保存白板的 `boardId` 和可选 `frameId`。服务端只读取当前用户未删除的白板，按编辑器的框重叠规则裁剪，在本地绘制画板后将图片存入本人的文件区。来源页版本、框名及图片引用都由服务端写入。刷新保留原 ID、几何位置与组合。快照里有图片无法读取时，在对应位置保留缺图标记，同时提示模型告知用户快照不完整。多次修正后的提案只保留最终稿仍引用的缺图提示。快照和聊天图片在同一提案中共用 5 份资源上限，重复来源在一次调用内共用。提案直接在对应幻灯片的改前摘要标出移除的图片、白板框和待生成的图片描述及其数量。已在同一份草稿中移到另一页的元素不算删除，也不显示笔记附件警告。
- **多选和章节**。`arrange_elements` 用 `elementIds` 和 `action` 选择整组，支持置顶、置底、前移、后移、组合、取消组合、六向对齐、横纵等距分布、移动、复制、删除。单个选择按页面对齐，多个按整体边界对齐，分布至少要三个独立单元。移动与复制可带 `offset: [dx,dy]` 和目标 `toSlideId`。单独的 `delete_element` 仍只删指定元素。`update_slides` 按 `slideIds` 或显式 `allSlides: true` 批量设背景、隐藏与转场。新建或更新单页可用 `background` 改底色，用 `sectionBreak: true` 开无名章节或配合 `section` 命名，`sectionBreak: false` 并入前章。
- **保护**。精确编辑检查旋转后的页边界、文字和单元格容量，以及文字、带字图形中的文字和表格之间新增的重叠。文本按实际元素的尺寸和字号测量，背景变化时自动调整低对比度的默认字色。切换主题后，固定页底色或固定图形填色上原本可读的默认主题字色若低于 3:1，会在内容保留检查通过后重新选择对比度足够的主题色。固定色值、强调色与行内标记保留。跨页移动的文字框按元素 ID 比对，丢失格式的提示跟随最终所在页。文字宽高与表格换行均为估算，空图形、线和图片可作背景。超限时拒绝，不通过截断、默默删除或重建兄弟元素来适配。锁页、版本、历史与自动应用仍走统一提案流程。

## PPTX 导入

在浏览器端用 `JSZip` + `DOMParser` 解析 PowerPoint（`.pptx`），不依赖服务端转换、不新增第三方包（`src/lib/slides/pptx/{types,zip-reader,colors,image-probe,theme-master,parse}.ts`、`src/lib/slides/pptx-import.ts`、`src/lib/pptx-import-jobs.ts`、`src/components/pptx-import-dialog.tsx` 常驻壳 + `src/components/pptx-import-body.tsx` 懒加载本体）。解析器与 `JSZip` 在 `pptx-import-jobs.ts` 中按需动态加载（打开导入弹窗时后台预热，不打入 `/app` 与 `/note-embed` 首屏包）。

- **解析与映射**：解析 `slideMaster`、`slideLayout` 占位符继承（含默认文字样式、标题/正文/页脚字体与位置）、`theme1.xml` 主题色（含 `tint` / `shade` / `lumMod` / `lumOff` / `alpha` 与 `clrMap` 映射）与字体、嵌套组变换（`p:grpSp` 与旋转/翻转），并将原始幻灯片画幅等比适配到 1920 × 1080 居中画布。支持可编辑富文本（字号/颜色/加粗/斜体/下划线/删除线/项目符号与编号列表、仅保留 `http` / `https` / `mailto` 链接）、15 种常见形状及别名映射、线条/箭头连接符、按包内路径去重的图片与 `srcRect` 裁剪、基础表格（最多 50 × 20）、演讲备注、隐藏页与章节（`p14:sectionLst`）。
- **明确兼容边界与逐页报告**：图表（`c:chart`）、SmartArt（`dgm:*`）、视频/音频、动画（`p:timing`）、不支持的转场（`fade` / `push` / `cover` / `uncover` 之外）、EMF/WMF/SVG 图片、外部链接图片、超限图片（单张超 32 MiB 或超像素上限时仅跳过该图而不中止整份导入）、嵌入式 OLE 对象以及单页超出 1,000 元素上限时被省略的额外元素（优先保留幻灯片正文元素而非母版/版式装饰，并裁剪被省略元素引用的图片）均不静默忽略，导入后在完成界面**按页列出**；若文件内含静态预览图（如 `<mc:Fallback><p:pic>`、视频封面或 OLE 预览图），自动按原框位置放入静态图片并注明“已放置静态预览图”。
- **安全与硬上限**：文件大小上限 50 MB、页数上限 200 页；流式校验解压后总字节数不超过 160 MiB（防 ZIP 炸弹）；拒绝含 `<!DOCTYPE` / `<!ENTITY` 的 XML（防 XXE / 实体扩展）；忽略所有 `TargetMode="External"` 媒体/资源关系（仅允许安全协议超链接），绝不发起外部请求；按二进制魔数识别图片，仅接收 PNG / JPEG / GIF / WebP，解码前解析文件头拒绝超过 2500 万像素或单边超过 10,000 px 的超大图片；最终 `CanvasData` 序列化后不得超过 2 MiB。
- **原子建页与清理**：所有图片先经 `POST /api/pages/files` 上传为当前用户的 `NOTE_FILE`（计入存储额度，单张超 4 MiB 时在客户端无损缩图/转码）并在全部转换成功后一次性 `POST /api/pages` 建页，不留半成品页面；用户取消、遇到 413 `storage_limit` 或任一步失败时调用 `DELETE /api/pages/files` 清理本次已上传但未被任何页面引用的文件（只删本人且未被引用的 `NOTE_FILE`）。
- **入口**：网页、Android、iOS 仅在侧栏幻灯片分区 `+`、工作区首页 Slides 标签、幻灯片编辑器的“…”菜单提供 **Import PowerPoint**，网页桌面端另保留幻灯片工具栏入口。All、空状态、通用新建菜单、页面行 `+`、项目行与项目主页不显示导入。Android（`PptxImportScreen.kt` + `RememberWebFileChooser`）与 iOS（`PptxImportScreen.swift` + `NoteEditorWebView`）通过常驻 `/note-embed` 承载同一导入窗口。

## 已知限制

- PPTX 里的公式是 TeX 文字；表格单元格是纯文字（不支持单元格内的格式）；幻灯片转场不包含在 PPTX 导出中；PPTX 导入不支持可编辑图表、SmartArt、音视频、动画、EMF/WMF/SVG 与外部链接图片（导入报告逐页列出，有静态预览图时保留为静态图）。
- iOS 的横屏放映、文件保存、常亮与 PPTX 导入界面只做了 Core 测试与语法/CI 编译检查，没在真机 / 模拟器上验证（[ios-native.md](ios-native.md)）。
