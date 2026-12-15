# NoteFable

**English** · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

> **A personal AI studio for thinking**: conversation is the way in, lasting work (notes / whiteboards / slides) is the canvas, and multi-model AI partners stay with you through the whole thinking loop.

**Quick navigation:**
[Product positioning](#product-positioning) · [Architecture and docs](#architecture-and-docs) · [Features](#features) · [Models, uploads and storage](#models-uploads-and-storage) · [Usage limits and boundaries](#usage-limits-and-boundaries) · [Deployment and tech stack](#deployment-and-tech-stack) · [Local setup and configuration](#local-setup-and-configuration) · [Checks](#checks)

---

## Product positioning

A plain AI chat sinks out of sight once it ends and is hard to organize over time or refine again and again; traditional note apps usually make you build the structure first and format by hand. NoteFable merges the two into one personal space:

- **Conversation is creation, and the results last**: start by asking, checking facts on the web, or reading images and files, then turn ideas and answers into editable **notes**, freely drawn **whiteboards** that can import and annotate PDFs, and **slides** that present full screen and export to PPTX / PDF. AI can propose edits or new pages for notes, whiteboards and slides with a before/after preview (you decide whether to apply, with one-click undo), can draw an answer or a note as an editable whiteboard diagram, and can generate slides from a topic, notes or a conversation.
- **Your work feeds the conversation**: saved pages are not a static archive. Attach them to a chat or add them as project references at any time, so the AI keeps thinking with your material.
- **Warm, and free across models**: several mainstream models with adjustable thinking depth, plus custom instructions and AI characters, so you are not tied to one model vendor.
- **Focused on the personal loop, polished natively on every platform**: no heavy team collaboration. The focus is one person's full loop from taking in, to internalizing, to expressing. No ads; single-note (Markdown), whiteboard, slide and conversation export; the Web, native Android and native iOS experiences keep being refined.

---

## Architecture and docs

The README is the system overview; detailed flows live in `docs/architecture/` (written in Chinese).

```mermaid
flowchart LR
    Browser["Browser"]
    App["Next.js on Vercel"]
    Neon["Neon PostgreSQL"]
    Blob["Private Vercel Blob"]
    OpenAI["OpenAI APIs"]
    DeepSeek["DeepSeek API"]
    Anthropic["Anthropic API"]
    Gemini["Google Gemini API"]

    Browser --> App
    App --> Neon
    App --> Blob
    App --> OpenAI
    App --> DeepSeek
    App --> Anthropic
    App --> Gemini
```

If the project has gone unmaintained for a few months and you need to understand it again, start here:

| Topic | Docs |
| --- | --- |
| Getting started | [Project map (beginner version: overall structure, signing, releases and billing in plain words)](docs/project-map.md) · [Detailed architecture entry: recover context in 5 minutes](docs/architecture/README.md) |
| Core flows | [Chat request flow](docs/architecture/chat-flow.md) · [Upstream request examples](docs/architecture/provider-requests.md) · [In-app pages and autosave](docs/architecture/notes-flow.md) · [Whiteboard](docs/architecture/whiteboard.md) · [Slides](docs/architecture/slides.md) · [Image upload and generation flow](docs/architecture/image-flow.md) |
| Data and languages | [Database design](docs/architecture/database.md) · [Interface languages (17 languages and RTL)](docs/architecture/i18n.md) |
| Native clients | [Android app and release](docs/architecture/android.md) / [Native Android UI](docs/architecture/android-native.md) · [iOS app and release](docs/architecture/ios.md) / [Native iOS UI](docs/architecture/ios-native.md) |
| Operations and monetization | [Deployment and runtime environment](docs/architecture/deployment.md) · [Paid plans and usage limits](docs/architecture/billing.md) |

---

## Features

Users can start from a chat, organize answers and material into the Workspace's notes, whiteboards and slides, then let AI read those pages and propose edits to notes, whiteboards and slides, applied after confirmation (the AI panel in notes, whiteboards and slides can turn on "Auto-apply"; changes can be undone).

Currently covered: anonymous trial, Google / email-code sign-in (plus Sign in with Apple on iOS), streaming chat, file context, image input and generation, web search, receiving system shares (Web / Android / iOS), attaching pages to a message (notes / whiteboards / slides), quoting an answer to ask a follow-up, saving an answer / organizing a whole chat into a note and exporting a whole conversation, Draw as diagram (answer or note → editable whiteboard), AI-generated slides (topic / notes / conversation → outline → slides), AI image generation in the Workspace and turning whiteboard sketches into images, whiteboard mind-map mode and study templates, reporting answers and AI content, search across Chats and Workspace pages (pages also have semantic search), custom instructions, project-wide instructions and reference pages, AI characters, subpages / favorites / page settings / trash / edit history and optional one-way public read-only share links for pages, asking AI about selected text or selected blocks in a note, note backlinks, Markdown export / import for notes, presenting a note in one click and saving it as slides, whiteboards and slides, side-by-side chat and page on desktop, light / dark appearance, and an optional monthly Pro subscription and account deletion. The following records the current implementation; there are no team collaboration features, and private chats and unpublished pages are visible only to their author.

### Domain split and languages (17 languages and RTL)

- **Split domains**: the product landing page is at `notefable.com`, and chat and the Workspace are at `app.notefable.com` (modeled on Notion's split; the same code routes by host, see [deployment.md](docs/architecture/deployment.md)). The old address `notefable.com/app` and old links with `chat`, `message`, `view` or `page` parameters go to the Workspace with every query parameter kept. Environments without the split-domain variables (Preview, local) still serve the landing page at `/` and the Workspace at `/app`.
- **17 interface languages**: English, 简体中文, 繁體中文, 日本語, 한국어, Español, Français, Deutsch, Português (Brasil), Italiano, Bahasa Indonesia, Tiếng Việt, ไทย, हिन्दी, العربية (with full right-to-left RTL layout), Türkçe, Русский, plus an "Auto detect" option.
- **Switching and detection rules**: signed-in users choose in Settings and it syncs across devices; signed-out visitors choose a language for this device in Settings (from the sidebar gear button) or the landing page footer; signing out clears the device preference and returns to auto detection. Auto detection decides by "browser / system language → conservative fallback by visitor country → English", and an explicitly chosen language beats environment detection.
- **Static generation and boundaries**: the home page, `/app` and `/note-embed` are pre-generated as static pages in all 17 languages, and `src/proxy.ts` returns the matching page without changing the URL. The interface language does not rewrite the output language of chats, Workspace pages or AI; the Privacy Policy and Terms of Service stay in English, and the Japanese commercial disclosure (特定商取引法) stays in Japanese. See [Interface languages](docs/architecture/i18n.md).

### Chat, projects and desktop split view

- **Voice input** lets you dictate in chats, project hubs and the page AI assistant on the web, Android and iOS. Tap the microphone, then confirm to transcribe up to five minutes of audio with Google Gemini. Review or edit the draft before sending.
- **Math (LaTeX)**: inline and display formulas in answers are typeset (KaTeX on the web, a native typesetting library with KaTeX fonts in the native Android app, SwiftMath in the native iOS app), and a `$` in an amount of money is not mistaken for a formula. See [chat-flow.md](docs/architecture/chat-flow.md#回答里的数学公式).
- **Stop, edit, regenerate and branch**:
  - While an answer is in progress the send button becomes a stop button, and the part already generated is saved when you stop.
  - The "…" menu on each answer offers Regenerate (with the currently selected model) and "Branch in new chat" (a new chat copied up to that answer); your own messages can be copied, or edited and answered again.
  - Editing and regenerating never discard the original: `‹ 2/3 ›` appears at the same position, and you can switch back to an older version and the conversation that followed it.
  - Select text in an answer and tap "Ask NoteFable" to quote it in a follow-up; when sending, attach up to 5 pages (notes, whiteboards and slides all work) through "Attach pages" or the recently edited cards on the empty chat screen. See [chat-flow.md](docs/architecture/chat-flow.md#停止编辑重新生成与分支).
- **Side-by-side chat and page on desktop**:
  - At viewport widths of 1100px and up, the chat top bar has a split-view button that opens a Workspace page (note, whiteboard or slides) on the right in its normal editor (with page switching, version history, the page menu, "Open in full view" and close).
  - The divider in the middle can be dragged (the page side takes 30%–65%, 46% by default; double-click restores the default, and `←` / `→` adjust it when focused); the on/off state, the open page and the ratio are saved in the current browser (`localStorage`).
  - Clicking a page link in a wide-screen chat (search results, reference / attached page chips, and the open links after saving, organizing, drawing a diagram or generating slides) opens it on the right without leaving the conversation; after selecting note text, whiteboard elements or slide content on the right, "Ask NoteFable" quotes it into the chat input and attaches that page (for whiteboards / slides a screenshot of the selection is also attached when the model can see images); unsaved edits on the right are saved automatically before a message is sent. Phone widths and the native apps have no split view. See [chat-flow.md](docs/architecture/chat-flow.md#聊天与页面分屏).
- **Sidebar projects, icons and drag-to-reorder**:
  - The three-dot menu on the right of each chat row in the sidebar supports pin / unpin, rename, move to a project, and delete with confirmation. Chat and Workspace share the same projects (with custom icon badges, semantic colors, descriptions, pinning, drag-to-reorder, and unified delete that keeps both chats and pages while removing project instructions and uploaded files). The Project Hub shows project instructions, chats, and project knowledge (uploaded files, pages living in the project, and explicitly pinned priority pages). Sharing and archiving are not offered yet.
  - Chat and Workspace lists have no separate drag handle: drag the whole row (the title area) to reorder chats, pages, and projects (long-press then drag on touch screens; with focus on a row, `Alt+↑/↓` also works, and the order survives a refresh; swiping on the title area still scrolls the list normally). Drag a chat row onto a project row to move it into the project (it is unpinned and the project expands), or onto the Chats heading to move it out.
  - Every chat can have an emoji icon (the same picker as Workspace pages): click the icon to the left of the title to change it; in the sidebar, clicking a row's leftmost icon with a mouse or pen (or pressing Enter / Space on it) changes it, while a finger tap on a phone, the Android / iOS apps or a touchscreen laptop just opens the chat, and the row menu's "Change chat icon" changes it everywhere (Workspace page rows follow the same rule with "Change icon") (`Remove` restores the default chat bubble); a new chat can pick one before the first message is sent; the phone top bar can change it too. Changing the icon does not change the order; rapid clicks are saved in order with the last choice kept, and a failure rolls back.

### Copying, saving and exporting answers

Under each finished AI answer are the copy icon and the three-dot (More options) icon (with `‹ 2/3 ›` when there are several versions). The menu contains: Regenerate, Branch in new chat, Save to page (becomes Open saved page after saving), Download conversation, Report answer (`POST /api/reports`; AI proposal cards, pages AI has written to, AI-generated images in slides and whiteboards, and Workspace image-generation previews can be reported too). In addition, the "+" menu of the input bar offers **Create page** (`POST /api/sessions/:id/page`, which uses the current model to organize the whole conversation into a new note and counts as 1 chat message).

- **Copy**: copies the saved Markdown source.
- **Save to page**: turns the chosen answer into a new note in one click (the web goes through `POST /api/pages`, the native apps through `POST /api/pages/from-answer`). The first heading or first line becomes the title; lists, code blocks, quotes, GFM tables (stored as native table blocks) and web-search source links are kept, and a divider with a link back to the original chat is appended; overly long answers are cut at a block boundary with a note (limits: 2,000 blocks, 1 MiB). "Saved" is remembered only on the current page; clicking again after a refresh creates a second note.
- **Download conversation**: exports the questions and answers of the whole conversation in order as `.md` (named after the chat title), keeping code, citation links and attachment names (images keep links that require sign-in to view; original files are not bundled), with a link to the original chat at the end.
- **Original chat link**: of the form `/c/<session ID>?message=<message ID>` (the old `/?chat=<session ID>&message=<message ID>` still works); opening it goes straight to that message and scrolls to it. It is not a public share link and still follows ownership by device cookie or signed-in account. No new environment variables or migrations are needed. See [chat-flow.md](docs/architecture/chat-flow.md#回答的复制保存为笔记与-markdown-导出).

### Workspace: notes, whiteboards and slides

#### Sidebar, home and page appearance
- **Switching and home**: `Chat / Workspace` at the top of the sidebar switches between chat and the Workspace (a collapsed sidebar must be expanded to switch). Switching to Workspace with no `page=` in the URL shows the Workspace home: a title (replaced by a greeting at 640px and up), New project / Import Markdown, quick-create cards (note / slides / whiteboard), then "Recently edited" cards for the 8 most recent pages by `updatedAt` (shown at every width, scrolling horizontally, with cover and type icon), a type filter and the page list (favorites, each project, and pages outside projects grouped by type; when several types can be created, the list heading at 640px and up is "All pages"). At 640px and up the "Home" row of the sidebar returns here. Opening a page pushes a history entry with `page=`; the browser's Back, or deleting the open page, returns to home.
- **Organization and appearance**: create, select, favorite (Favorites), shared projects (the same projects shown in Chat, with icon badges, colors, pinning, drag-to-reorder, and direct access to the Project Hub), nested subpages (`parentId`), Import Markdown and Trash are supported; the "…" menu in the editor top bar offers font (Default / Serif / Mono), small text, full width (these three apply to notes only), lock page, Present (present a note in one click), favorite, duplicate subtree, new subpage, Draw as diagram (notes only), Generate slides (notes only), move, export Markdown (notes only), Report AI content (pages AI has written to) and move to trash. Hovering the title area shows `Add icon / Add cover` (the emoji icon syncs to the sidebar and the top; covers support preset gradients / solid colors or an uploaded image of up to 4 MiB that can be dragged to reposition). Pages are ordered by the saved drag order, and by creation time descending within the same order; editing and autosave do not change the order.
- **Motion and gestures**: switching Chat / Workspace, entering and leaving the page list on phones, and adding, removing or moving list items use the browser's View Transition (a direct switch when unsupported); the phone drawer closes with a left swipe, and the model / attachment / page-AI bottom sheets close by dragging the handle down (springing back when the distance is too short); buttons have light press feedback; when the system's "Reduce motion" is on, transitions and spring-back animations are turned off.

#### Note editor and autosave
- **Editor capabilities**: built on the BlockNote community edition, with paragraphs, H1–H3 (including toggle headings), bullet / numbered / to-do / toggle lists, quotes, callouts, code blocks (syntax highlighting, language selection, one-click copy), dividers, tables, inline and block math (KaTeX), a table-of-contents block (plus a floating outline on the right), multi-column layout, `@` mentions of pages and dates, and uploaded image and file blocks; it supports the `/` menu, Markdown shortcuts, the inline formatting toolbar, block selection (convert the type of, color, duplicate, delete, or ask AI about several blocks at once) and drag-to-arrange. A single note attachment is limited to 4 MiB (4,194,304 bytes, separate from the chat attachment limit); see [notes-flow.md](docs/architecture/notes-flow.md#图片与文件).
- **Shortcuts**:
  - The title wraps automatically, and `Enter` moves into the body; `↑` at the start of the first block returns to the title; clicking the blank area below the body continues typing; the block plus button inserts below by default, and `Alt` + click inserts above.
  - The handle menu supports converting type, color, duplicate and delete; `/turn` converts the current text block, and `Ctrl/Cmd+D` duplicates the current or selected blocks (including child blocks).
  - Block-type shortcuts: on Windows `Ctrl+Shift+0/1/2/3/4/5/6/7/8` (on Mac `Cmd+Option+0..8`) convert to text, H1 / H2 / H3, to-do, bullet list, numbered list, toggle list and code in that order; `Ctrl/Cmd+E` is inline code, and `Ctrl/Cmd+Shift+S` is strikethrough.
- **Autosave, conflicts and limits**:
  - Autosave runs about 1 second after typing stops, the top shows `Saving… / Saved`, and the body is stored as native block JSON in the `NotePage` table. The browser only caches unsaved drafts; a failure can be retried or recovered by refreshing; multi-tab conflicts are caught by the version number, and you can save as a new page or load the latest version.
  - Pages created while signed out are bound to the current browser and domain; after signing in they can be recovered across devices (anonymous data from another device is not merged automatically). The title is limited to 200 characters, and a single page request to 1 MiB, 2,000 blocks and 8 levels of block nesting.

#### In-page AI assistant
- Editing and autosaving a page do not call an AI model (when semantic search is on, the embedding index is updated after a save; see "Search" below); the in-page AI assistant (one panel shared by notes, whiteboards and slides; AI can propose edits across all three) calls the selected model only after a request is sent.
- When text is selected, "Ask NoteFable" is the first item of the formatting toolbar, and the floating bar shows it too when several blocks are selected; clicking it opens the assistant with the selection quoted, along with quick actions (improve writing, fix spelling and grammar, shorten, explain, translate).
- In the Android / iOS apps, formatting, inserting blocks and block actions (move, duplicate, delete, turn into, color) are in a native edit bar above the keyboard (Liquid Glass on iOS, Material 3 on Android) that changes with what is selected; the web's floating toolbars are not shown there (only the image / file actions and the merge-cells button stay, since the bar has no equivalent), and the page AI button moves into the bar while it is shown (see [notes-flow.md](docs/architecture/notes-flow.md)).
- The assistant's conversation is stored on the server; opening it for the first time resumes the most recent one, and "New chat" in the title bar starts another. The "+" menu of the input bar has Add files or photos and Attach pages (on desktop, the "+" of the chat input has Add files or photos and Create an image, and a saved chat with messages also has Create page and Generate slides; the phone "+" drawer merges these and includes Attach pages), and it shares the model / reasoning-level picker with chat; on an editable page the "+" menu also has "Generate an image" (previewed after generation, then inserted into the current page); the chat-style image mode and web search are not offered. On Android / iOS, `/note-embed` receives the model from the app and shows no model picker. See [notes-flow.md](docs/architecture/notes-flow.md).

#### Markdown import and export
- **Export**: "Export Markdown" in the page menu downloads a `.md` (`# title` + body, `GET /api/pages/:id/export`). Images and files are not bundled; uploaded image / file blocks are written as `[Image: name]` / `[File: name]`; there is no whole-Workspace ZIP export.
- **Import**: "Import Markdown" in the Workspace home and empty state accepts up to 20 `.md` / `.markdown` / `.txt` files at once (each file ≤ 1 MiB, ≤ 4 MiB in total), creating one note per file (`POST /api/pages/import`, with the first heading line or the file name as the title). If you have created projects, it first asks which project to import into (or "No project"); if any file is invalid, none of the batch is created. See [notes-flow.md](docs/architecture/notes-flow.md#markdown-导出与导入).

#### Whiteboard (`whiteboard`)
- Built on the MIT-licensed Excalidraw (with NoteFable's own toolbar and panels): pressure-sensitive pen, highlighter, eraser, laser pointer, shapes, lines and arrows, text, sticky notes, images, frames, plus a style panel, minimap, grid, snapping, locking, and page cards that point to notes / whiteboards / slides; search can locate whiteboard elements.
- Supports importing PDFs (each page goes into a frame with the base image locked, so you annotate directly), exporting PNG, SVG and PDF (one page per frame with content, and content outside frames on the last page), and publishing a public read-only link. Android / iOS use the same editor through `/note-embed`, and exported files are handed to the system to save. See [whiteboard.md](docs/architecture/whiteboard.md).
- **Draw as diagram**: the "…" menu of a chat answer or a note (and the quick button in the web note AI panel) has AI write Mermaid first, which the server then converts into editable whiteboard elements (mind maps use an in-house layout engine) and saves as a new whiteboard (one created from a note is its subpage), counting as 1 chat message (`POST /api/pages/diagram`). See [chat-flow.md](docs/architecture/chat-flow.md#画成图draw-as-diagram) and [whiteboard.md](docs/architecture/whiteboard.md#画成图ai-把回答或笔记画成可编辑的图153).
- **Mind maps and study templates**: mind map, Cornell notes, timeline, Venn diagram and comparison table templates can be inserted; templates and mind maps produced by Draw as diagram can be edited directly (Tab adds a child node, Enter adds a sibling, collapse, drag to re-parent, automatic layout). See [whiteboard.md](docs/architecture/whiteboard.md#思维导图模式与学习模板154-we1--we2).
- **AI images and sketch to image**: AI can generate an image to insert into the whiteboard; select content and tap "Turn into image" to generate a new image with the selection as reference, placed on the right with the original sketch kept. Both count toward image generations, and AI-generated images can be reported. See [whiteboard.md](docs/architecture/whiteboard.md#保存).

#### Slides (`slides`)
- Modeled on Figma Slides: overview (one section per row) and single-slide editing, 8 layouts, 8 light / dark themes, text boxes (formatting, lists, links, code, KaTeX formulas, CJK input methods), images (upload, paste, chat images, AI-generated), shapes, lines, tables, free placement (drag, resize, rotate, snap, align, distribute, layer order, group), speaker notes, slide transitions (fade / slide in), undo / redo and keyboard shortcuts.
- Supports full-screen presenting (on desktop with presenter view, black / white screen and jumping to a slide by number), export to PDF (optionally with notes), PNG and editable PPTX (without transitions), and publishing a public presentation link (without hidden slides and notes). Android / iOS use the same editor in `/note-embed`; presenting switches to landscape, full screen and keep-awake automatically, and exported files are handed to the system to save. See [slides.md](docs/architecture/slides.md).
- The "…" menu of an ordinary note has **Present**: it lays the note out as slides temporarily for presenting (split at dividers or level-1 headings, nothing written to the database), and "Save as slide deck" during the presentation saves it as slides.
- **AI-generated slides**: generate an editable outline from a one-sentence topic, up to 5 notes or the current conversation, then generate the whole deck (entry points: Generate slides in the chat "+", the note "…" menu and AI panel, and "Generate with AI" where new pages are created; Android / iOS offer the same). The outline and the full deck each count as 1 chat message. See [slides.md](docs/architecture/slides.md#ai-生成幻灯片).

### Search, project context and trash

The data for these three features only adds tables and nullable columns, deployed with `npm run prisma:migrate`. Only semantic search over Workspace pages calls an external API (OpenAI embeddings; it shares `OPENAI_API_KEY`, with optional `NOTEFABLE_SEMANTIC_SEARCH` / `OPENAI_EMBEDDING_MODEL`, see [deployment.md](docs/architecture/deployment.md)).

- **Find in chat**: inside a chat that has messages, the search button (the top bar on Web and Android, the Search tab on iOS) finds text in the open conversation without leaving it, like in-page find: the bar replaces the composer (Android: the top bar), matches are highlighted with a "3/12" counter and previous / next, the draft stays, and it closes on Esc / Back or when switching chats; search in the sidebar or an empty new chat still searches everything.
- **Search across Chats and Workspace pages** (opened with `Ctrl/Cmd+K`; categories All / Chats / Pages):
  - API `GET /api/search?q=…&scope=all|chats|notes[&projectId=…][&kind=note|slides|whiteboard]`: `q` is 1–100 characters, split on whitespace into at most 8 terms that must all match, returning at most 15 results per category.
  - Matching folds case, full-width / half-width, hiragana / katakana (for example `ＡＰＩ` matches `API`, and `でーた` matches `データ`), and curly quotes and the various hyphens; alphanumeric terms of 1–2 characters match only at the start of a word, and everything else matches as a substring.
  - Chats can match across the title, several messages and text extracted from attachments, returning 1 result per chat (order: all terms in the title → all terms in a single message → spread over several messages), with `messageId` and an optional `attachmentName`; filtering by `projectId` (Chats) and `kind` (Pages) is supported. Pages in Trash are not searched; chats from the page AI panel can be found. Clicking a result goes straight to the chat / page and scrolls to it with a brief highlight.
  - Pages also have semantic search: when `OPENAI_API_KEY` is configured (and it is not turned off), if keyword hits number fewer than 15, OpenAI embeddings fill in pages with similar meaning (rephrasings and other languages can match too), ranked after the keyword results; when it is not configured, times out or exceeds the daily cap, search silently falls back to keywords only.
  - Limitations: Chats use keyword matching only, with no synonyms, translation, Traditional / Simplified conversion or word segmentation for unspaced Chinese; it is a sequential scan with no index (about 50 ms for a single term over 20,000 messages locally; not measured on Neon production), and the database must be UTF8. See [chat-flow.md](docs/architecture/chat-flow.md#跨-chats--pages-搜索).
- **Project Hubs, instructions and knowledge for chat projects**:
  - Each chat project has its own Project Hub with a custom icon, semantic color, optional description, pinning, standing instructions of up to 4,000 characters, and Project knowledge supporting both uploaded files (PDF, text, code or images, up to 10 files × 4 MiB) and up to 5 linked Workspace pages (notes, whiteboards and slides; pages in Trash have no effect).
  - On every send they are read live and injected into the system instructions (the project-wide instructions take priority over the default language and formatting; uploaded files and reference pages are treated only as private material, whiteboards / slides use the text extracted at save time, truncated past the per-item and shared context limits, and counted toward the model's input usage). The process bar before the answer shows "Used project …", with chips for reference pages and project files. See [chat-flow.md](docs/architecture/chat-flow.md#项目主页共通指示与项目知识库).
- **Trash and edit history**:
  - Deleting a page first moves it to Trash, where it can be fully restored within 30 days (position, group and body kept), or permanently deleted one at a time or by emptying the Trash; expired pages are cleared lazily when Trash is opened, another page is deleted or Trash is emptied (no scheduled job). Permanent deletion also removes the edit history and project reference links, while chats from the page AI panel stay in Chats.
  - Each note keeps up to 50 history entries (30 autosave snapshots, at least 10 minutes apart; 20 snapshots taken before an AI proposal is applied and before each restore); whiteboards / slides are larger, so they keep only 10 (5 automatic, at least 30 minutes apart; 5 before AI / restore); automatic snapshots are cleared after 90 days. A restore changes only the title, icon and body (the document itself for whiteboards / slides), not the cover, group or position. See [notes-flow.md](docs/architecture/notes-flow.md#trash回收站).

### Account, settings, appearance and AI characters

- **Entry points and layout**: the bottom of the sidebar has the account area on the left (with a Settings gear button when signed out) and the primary new-item button on the right. When signed out, "Sign in" offers Google / email code as configured (hidden if neither is enabled), and the gear opens Settings (General / Help: language, appearance, website, Privacy, Terms and Commercial disclosure); when signed in, clicking the avatar / name / gear opens the single settings entry. On desktop it is a dialog with navigation on the left (General / Personalization / Plan / Account / Help) and content on the right; on phones it is a full-screen two-level page (rules in `src/lib/settings-navigation.ts`, the same on Android / iOS).
- **Settings**: change the display name, upload and crop an avatar, choose an emoji, a searchable picker for the 17 languages and auto detect, custom instructions of up to 4,000 characters (applied to later chats and the page AI assistant, with lower priority than project-wide instructions), view the plan and usage (with upgrade / manage Pro), sign out and delete the account (`DELETE /api/account`, public explanation page `/delete-account`). Profile, language and icon save immediately; only custom instructions need the "Save / Discard" bar at the bottom, and settings do not close until it is handled.
- **AI characters (icons)**: 7 preset characters (Foldie, Piko, Velo, the default Quill, Sora, Loop, Orbit, with light animations for typing / thinking / answering / done / error, static when "Reduce motion" is on) or an uploaded custom static image, which consistently replaces the new-chat home, the AI answer marker, the sidebar logo and the page AI button. Stored on the device in `localStorage` (`src/lib/app-icon.ts`), and after sign-in synced across Web / Android / iOS through `GET/PUT /api/app-icon` (uploaded images go to private Blob, see [image-flow.md](docs/architecture/image-flow.md)); signing out restores the default. The page AI button can be dragged anywhere, and its position is remembered in the current browser (`src/lib/fab-position.ts`).
- **Appearance (System / Light / Dark)**: stored only on the current device (the web uses `notefable:theme:v1` in `localStorage`, `src/lib/theme.ts`) and not synced with the account; both signed-in users and visitors choose it in "Settings → General". The root layout inlines `THEME_INIT_SCRIPT` (`src/lib/theme-init.ts`) to write `data-theme` and `color-scheme` before first paint, preventing a white flash in dark mode, and reads no cookies / request headers so pages stay static. Dark colors are in `:root[data-theme="dark"]` of `src/app/globals.css` (BlockNote follows the switch, the emoji picker stays light; the split-domain landing page `notefable.com` follows the system). Android / iOS settings include the same item and pass it to the embedded editor.

### Mobile apps (Android / iOS)

- **Android** (`mobile/android/`, Kotlin / Compose): chat, sidebar, search, attachments, image generation, Workspace home and page list (notes / whiteboards / slides) / projects / subpages / favorites / page menu, public read-only sharing, presenting notes and slides, whiteboard and slide export, AI-generated slides, trash, two-level settings (including the Google Play Pro subscription), Google / email-code sign-in, quoting to ask a follow-up, reporting answers, attaching pages to a message, Create page, Draw as diagram, receiving system shares, appearance switching and Markdown import / export are all implemented; the note, whiteboard and slide editors load `/note-embed` in a WebView. It connects to `https://app.notefable.com` by default (the API is served only on that host; `notefable.com/api/*` returns 421). See [android-native.md](docs/architecture/android-native.md) and [android.md](docs/architecture/android.md).
- **iOS** (`mobile/ios/`, Swift / SwiftUI): a native client ported from the Android one, checked by CI compilation, Core unit tests and simulator screenshots; merging a PR that raises the build number uploads to TestFlight automatically. Builds have been installed on a real device, but the UI has not yet been accepted item by item. Sign in with Apple and App Store in-app subscriptions are implemented (the production server side of Apple sign-in is configured; in-app purchase opens once the server and App Store Connect are fully configured) and still need real-device / sandbox acceptance; universal links (the website already serves `apple-app-site-association`, matching share links only) likewise await real-device verification. Structure and remaining items are in [ios-native.md](docs/architecture/ios-native.md), and the PR check and automatic TestFlight upload in [ios.md](docs/architecture/ios.md).

---

## Models, uploads and storage

### Model capabilities and context management

| Model | Core capabilities | Reasoning levels | Notes |
| --- | --- | --- | --- |
| **GPT-6 Luna** | Image input, web search, Notes tools | `none / low / medium / high / xhigh / max` | OpenAI Responses API; native automatic compaction |
| **Claude Haiku 5.5** | Image input, native web search, Notes tools | `low / medium / high / xhigh / max` (default `medium`) | Anthropic Messages API; adaptive thinking; warm-colored reasoning slider |
| **DeepSeek-V4.1-Flash** | Image input, built-in web search (`deepseek_web_search`), Notes tools | `low / high / max` (default `high`) | DeepSeek Responses API |
| **Gemini 4 Hydrogen** | Image input, native Google Search (`google_search`), Notes tools | `low / medium / high / xhigh` (default `medium`) | Google Gemini Interactions API; subtle starlight reasoning slider |
| **Gemini 4 Neon** | Image input, native Google Search (`google_search`), Notes tools | `low / medium / high / xhigh` (default `medium`) | Google Gemini Interactions API; subtle starlight reasoning slider |

- **Image generation** works directly in chat. Ask for a picture, edit an upload or a previous result, or request an illustrated explanation. The selected chat model decides when to draw. Explicit image mode skips that step. In chat and Workspace, Gemini Decision 1 chooses GPT Image 2.6 Flare, GPT Image 2.6 Sunburst or Nano Banana 3 for each request. Failed decisions default to Flare. Without a Gemini key, the server uses the configured OpenAI image model.
- **Notes tools and the proposal system**: all four providers' models can read the current user's pages (except Trash) with `search_notes` / `list_pages` / `read_note`, look up the current chat's attachments with `list_chat_attachments`, propose editing or creating a note with `propose_note_edit` / `propose_note_create` (eligible chat images can be placed into the note), propose editing or creating a whiteboard with `propose_whiteboard_edit` / `propose_whiteboard_create`, and propose editing (including edits by stable `slide.id`, split / merge, reorder, and `restyle_deck`, which restyles the whole deck without changing text) or creating slides with `propose_slides_edit` / `propose_slides_create` (every card shows before / after thumbnails and a summary). Proposals are stored in the `NoteProposal` table; by default a card awaiting confirmation is shown, and it takes effect, once only, after Apply / Create note / Create whiteboard / Create slides is clicked; when "Auto-apply" is on in the AI panel of a note, whiteboard or slides, edits to the current unlocked page and newly created pages are saved immediately (other pages still need confirmation). An applied proposal can be undone in one click (an edit is rolled back, a new page moves to Trash), and proposal cards and pages AI has written to can be reported. See [chat-flow.md](docs/architecture/chat-flow.md#ai-操控底座框架--各类型适配器158).
- **Long context and native automatic compaction**:
  - Claude defaults to `max_tokens: 128000` (thinking and answer included) with a 1,000,000-token context; it uses the `compact-2026-01-12` beta with `compact_20260112` (triggered at the official default of 150,000 input tokens). GPT-6 Luna requests `context_management: [{type: "compaction"}]` (keeping the official default trigger). A triggered summary incurs extra usage.
  - Both send the last compaction state plus all later text history, and the full text history before the first compaction (no longer truncated to 30 messages or 120,000 characters of past attachments; DeepSeek and Gemini 4 also send the full text history within their context budgets, with past attachment text still capped at 120,000 characters in total); per-file extraction and past-image limits remain. `Message.providerContext` keeps the server-side compaction state separately per provider and upstream model and is never returned to the browser. Exceeding the upstream hard limit still fails; live chat does not call the Batch API. See [OpenAI compaction](https://developers.openai.com/api/docs/guides/compaction) and [Claude compaction](https://platform.claude.com/docs/en/build-with-claude/compaction-threshold).
- **Server-side native web search**: uses OpenAI `web_search`, DeepSeek `deepseek_web_search` (it cannot be forced in `tool_choice`, which is fixed to `"auto"`; that model ignores `web_search`), Anthropic `web_search_20250305` (`max_uses: 5`, default `"auto"`; on `pause_turn` the native blocks are kept and the turn continues, with at most 8 upstream continuation requests combined with Notes tools), and Google Gemini `google_search` (like DeepSeek, `tool_choice` stays `"auto"`). Citations from all four providers are saved as clickable links. See the [DeepSeek search guide](https://api-docs.deepseek.com/guides/web_search) and the [Claude search guide](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool).
- **Per-provider details**: Claude goes through `/v1/messages` with `ANTHROPIC_API_KEY` (billed separately from subscriptions); specs are in the [official Haiku specs](https://platform.claude.com/docs/en/models/haiku-5-5/overview) and the [effort guide](https://platform.claude.com/docs/en/build-with-claude/effort); code execution / structured output are not enabled, PDFs go through the shared text extraction, and thinking blocks are not saved. Google Gemini 4 goes through `/v1/interactions` (`store: false`) with `GEMINI_API_KEY`, preserving thought / search signatures server-side for stateless tool loops and optimizing inline images to stay within Gemini's 20 MB request cap. For DeepSeek, `response.output_text.delta` is checked for DSML / tool-result markers; a hit, a stream error or an empty answer is treated as a failure, and the abnormal text is no longer sent into later context, though the original record is kept.

### Upload limits and file storage

When files are picked or images pasted in the chat input, count, type, per-file size and total size are checked immediately, and the server reuses the same checks; when a limit is exceeded, the whole batch is not added and the existing attachments and text are kept, with another check before sending. Text, Markdown, JSON, CSV, TSV, TXT, PDF and PNG / JPEG / WEBP images are supported.

| Limit | Rule |
| --- | --- |
| Attachments per chat message | At most **10** images and files combined (shared quota) |
| Attachment size per chat message | Each file ≤ **20 MiB**, ≤ **100 MiB** in total |
| A single Workspace page attachment (note images / files, whiteboard and slide images, covers) | Each ≤ **4 MiB** |
| Total file storage per user | Guest **100 MB** / signed-in free **500 MB** / Pro **10 GB** (`STORAGE_LIMITS` in `src/lib/usage-plans.ts`) |

- **Direct upload to private Blob**: the browser gets a path-limited, size-limited, short-lived credential from `/api/uploads` and uploads directly to private Blob through `@vercel/blob/client`; chat and image-generation requests carry only signed attachment references (`uploads`), bypassing the 4.5 MB inbound request limit of Vercel Functions. Uploads show progress, and a failure keeps everything in place for a retry; the server verifies signature, ownership, count and size and reads within limits; temporary uploads are deleted once read, and the next upload also cleans up temporary Blobs left for more than 2 hours (checking at most 3,000 each time). Past images are stored separately at their original path, and text / PDF keep the extracted result.
- **Past-image access and local fallback**: after `/api/attachments/[id]/image` checks ownership, it redirects without caching to a 5-minute private Blob read link for that single image (bypassing the 4.5 MB response limit); local development without Blob goes through `/api/uploads/local` and returns the image directly (the binary fallback is disabled in production; old multipart clients still work but are subject to the 4.5 MB limit).
- **Model-copy optimization for Claude images**: the original image is kept (even over 5 MiB), and only the copy sent to the model is optimized (converted to JPEG, lowered in quality and scaled down proportionally as needed, never cropped). The internal unencoded budget is ≤ 5 MiB per image, ≤ 10 MiB for the current message and ≤ 20 MiB for current plus history; at most the 3 most recent past images are restored, and the 32 MB upstream guard is kept. The UI shows no permanent hint, only a notice when a limit is exceeded.
- **Storage limit and reclamation**: all chat images, generated images, images and files in Workspace pages (note images / files, whiteboard and slide images), covers and page icons, avatars, icons from settings and AI proposal thumbnails count toward the quota; exceeding it returns `413 storage_limit` and shows usage with a sign-in / upgrade prompt (the "Plan" page in settings shows used space). Files no longer referenced are deleted lazily after about a week (no cron), see [database.md](docs/architecture/database.md#storedfile).

### Image storage (Vercel Blob)

- Production writes to private Vercel Blob through `src/lib/storage.ts` (`@vercel/blob`), with the path format `images/YYYY/MM/DD/<uuid>.<ext>`.
- Image binaries are not written to PostgreSQL; the database stores only `imageStoragePath` and the `StoredFile` record (owner, size, reference state), and reads check ownership through `/api/attachments/:id/image`.
- Locally, without `BLOB_READ_WRITE_TOKEN`, storage falls back to `NOTEFABLE_STORAGE_DIR`; if the local `.env.local` has a Blob token, files are written to that Blob store, and cleanup of unreferenced files does not run then, so a local database cannot delete production files by mistake.
- Vercel Serverless is read-only except for `/tmp`, which is cleared on restart, so production must configure `BLOB_READ_WRITE_TOKEN` (without it there is an explicit error rather than silently writing to the temporary disk).

---

## Usage limits and boundaries

### API protection and usage limits

A "day" resets at 0:00 Japan time; exceeding a limit returns `429`, and failed requests that delivered nothing are not counted. Page saves, search and the like have no count limit (calls to OpenAI embeddings for semantic search and for indexing are each capped at 200 per person per day, beyond which search silently falls back to keywords); finer rate limiting can be configured at the Vercel firewall / gateway layer. The values are defined in `src/lib/usage-plans.ts`, and the counter table is in [database.md](docs/architecture/database.md#usagecounter).

| Identity | Chat (including the page AI assistant, Create page and Draw as diagram; the outline and the full deck of AI-generated slides count 1 each) | Image generation (including AI images in Workspace notes / whiteboards / slides) | Reports (`REPORT_LIMITS`, shared by answers and AI content) |
| --- | --- | --- | --- |
| Guest (signed out) | 20 messages / day (plus a shared per-network cap against clearing cookies to reset the quota) | 10 images / month and 3 / day | 10 / day (20 / day in total for signed-out users on the same network) |
| Signed-in free | 40 messages / day | 20 images / month and 5 / day | 10 / day |
| Pro subscription | 2,000 messages / billing period | 60 images / billing period and 10 / day | 10 / day |

When a guest hits a limit, an animated sign-in prompt appears above the input; a signed-in free user sees an upgrade prompt (`UpgradePrompt`) when subscriptions are enabled; after it is dismissed the reason stays visible, and the animation is disabled when "Reduce motion" is on.

### Current boundaries

- Built for AI conversation and personal knowledge organization; a single note (optionally with its subpages), a whiteboard or slides can be published manually as a public read-only / presentation link; there are currently no team collaboration or comment features; the Pro subscription is enabled by Stripe / Google Play / App Store environment variables (see [billing.md](docs/architecture/billing.md)).
- Credentials for models and third-party services are configured in server-side environment variables and never exposed to the browser.
- The signed device cookie only separates the chats and attachments of different browsers; it is not sign-in or access control.
- Google / email-code sign-in (Auth.js JWT sessions; iOS also has Sign in with Apple, whose accounts are separate and not merged with Google / email accounts) is for recovering data across devices: the first sign-in binds the current device's anonymous data, and signing in to an existing account does not automatically merge another device's anonymous data; signing out returns to a new anonymous identity, and the account's data can still be recovered by signing in again. Linking rules are in [database.md](docs/architecture/database.md#user).
- If the deployment URL may become known to others, daily limits only cap one person's consumption; for real access control, add authentication at Vercel, a reverse proxy or the application layer.
- Chats, attachments and pages chosen as context are sent per request to the corresponding AI service; when semantic search is on (`OPENAI_API_KEY` configured and not turned off), after a page is created, saved, imported and so on, its title and body (the extracted text for whiteboards / slides) are also sent in chunks to the OpenAI embeddings API for indexing, and search terms are sent to it within that request. Follow the data-handling rules of the organization the material belongs to.

---

## Deployment and tech stack

### Tech stack

- **Frontend and full stack**: Next.js 16 App Router · React 19 · Tailwind CSS v4
- **Data and storage**: Prisma 7 · Neon PostgreSQL 18 · Private Vercel Blob
- **Model APIs**: OpenAI Responses API / Images API · DeepSeek Responses API · Anthropic Messages API · Google Gemini Interactions API / Decisions API
- **Deployment and observability**: Vercel (auto-deploys from GitHub `main`) · `@vercel/analytics` · `@vercel/speed-insights` (enabled in `src/app/layout.tsx`; not sent from public share pages `/s/…` or the editor page `/note-embed` embedded in the native apps)

### Production deployment overview

> The source repository, Vercel project name and domains were verified on 2026-11-15; the database resource details carry over from earlier records, the live state is authoritative, and the way to verify is in [deployment.md](docs/architecture/deployment.md).

| Item | Configuration |
| --- | --- |
| Source repository | GitHub `kakumine2001/NoteFable` (main branch `main`) |
| App hosting | Vercel project `notefable` · Next.js · Node.js 24.x · Region `iad1` |
| Production domains | `https://notefable.com` (landing page) · `https://app.notefable.com` (Workspace) · `www.notefable.com` (redirects to the main domain) · `notefable-kaku10.vercel.app` |
| Database | Neon project `neon_db` · Region `aws-us-east-1` · PostgreSQL 18 · Branch `production` · DB `neondb` · Schema `notefable` |

Vercel's `iad1` and Neon's `aws-us-east-1` are both in the US East, so network latency is reasonable.

---

## Local setup and configuration

### Running locally

Use Node.js 24.x (the same as Vercel). Prepare `.env` first, then start the app.

The current development environment connects to a dedicated Neon branch `local/notefable` (PostgreSQL 18, database `neondb`, schema `notefable`), isolated from the `production` branch. No local Docker PostgreSQL container is required.

Example `.env` connection:

```bash
DATABASE_URL="postgresql://user:password@ep-...-pooler.us-east-1.aws.neon.tech/neondb?channel_binding=require&sslmode=require"
```

After confirming that `DATABASE_URL` points to the development branch, run:

```bash
npm ci
npm run prisma:generate
npm run prisma:migrate
npm run dev
```

Default address: `http://localhost:3000`

> **Troubleshooting**:
> - If the page opens but `/api/sessions` returns `503 Database is unavailable.`, check your network connection, the Neon branch status and the connection URL (a page that loads does not mean the database is connected).
> - The app prefers same-named variables in `.env.local`, while the Prisma CLI reads `.env` through `dotenv/config`; keep `DATABASE_URL` in `.env` or the process environment only, and do not override it in `.env.local` with a different database.

### Environment variables

#### Required
```bash
DATABASE_URL="postgresql://user:password@host:5432/neondb?schema=notefable"
COOKIE_SECRET="replace-with-a-long-random-secret"
# Required for image storage in production
BLOB_READ_WRITE_TOKEN="vercel_blob_rw_..."
```

#### Sign-in (optional)
```bash
# Google sign-in (enabled when all three are set; OAuth callback after the domain split: https://app.notefable.com/api/auth/callback/google)
AUTH_SECRET="replace-with-a-long-random-secret"
AUTH_GOOGLE_ID="....apps.googleusercontent.com"
AUTH_GOOGLE_SECRET="..."

# Email-code sign-in and answer-report mail (enabled in production when all three are set, sharing AUTH_SECRET; the sender domain must be verified in Resend)
RESEND_API_KEY="your-resend-sending-key"
EMAIL_FROM="NoteFable <login@your-verified-domain.example>"
```
In non-production environments without a mail key or sender, the code is printed in the dev server log; see [deployment.md](docs/architecture/deployment.md#邮箱验证码登录可选) and [database.md](docs/architecture/database.md#user).

#### AI models and optional overrides
```bash
OPENAI_API_KEY="sk-..."
OPENAI_BASE_URL="https://api.openai.com/v1"
DEEPSEEK_API_KEY="sk-..."
DEEPSEEK_BASE_URL="https://api.deepseek.com"
ANTHROPIC_API_KEY="sk-ant-..."
ANTHROPIC_BASE_URL="https://api.anthropic.com"
GEMINI_API_KEY="AIza..."
GEMINI_BASE_URL="https://generativelanguage.googleapis.com"

# Optional model and storage overrides
OPENAI_IMAGE_MODEL="gpt-image-2.6-sunburst"
OPENAI_TEXT_MODEL="gpt-6-luna"
DEEPSEEK_FLASH_MODEL="deepseek-flash"
ANTHROPIC_HAIKU_MODEL="claude-haiku-5-5"
GEMINI_HYDROGEN_MODEL="gemini-4-hydrogen"
GEMINI_NEON_MODEL="gemini-4-neon"
# Which models are offered (JSON array, format in docs/architecture/deployment.md); all built-in models when unset
NOTEFABLE_MODELS='[{"id":"gpt-6-luna"},{"id":"claude-haiku-5-5"}]'
NOTEFABLE_STORAGE_DIR="data/storage"
```
Built-in models are defined in `src/lib/models.ts`; the server controls the offered list, display names and upstream model names through `NOTEFABLE_MODELS`, and Web, Android and iOS all read them from the server.

#### Domain split and Pro subscription (optional)
```bash
# Split the website and the Workspace (setting both enables notefable.com / app.notefable.com routing)
NEXT_PUBLIC_SITE_ORIGIN="https://notefable.com"
NEXT_PUBLIC_APP_ORIGIN="https://app.notefable.com"

# Stripe web subscription (upgrade opens when all three are set)
STRIPE_SECRET_KEY="sk_..."
STRIPE_PRICE_ID="price_..."
STRIPE_WEBHOOK_SECRET="whsec_..."

# Google Play in-app subscription (opens when the first two are set)
GOOGLE_PLAY_SERVICE_ACCOUNT_JSON="{...}"
GOOGLE_PLAY_PUSH_SERVICE_ACCOUNT="pubsub-push@..."
GOOGLE_PLAY_PUSH_AUDIENCE="https://app.notefable.com/api/billing/google/notify"
GOOGLE_PLAY_PACKAGE_NAME="com.kakumine.notefable"
GOOGLE_PLAY_PRODUCT_ID="notefable_pro"
```
Apple sign-in and App Store subscriptions on iOS additionally need `AUTH_APPLE_*` / `APP_STORE_*`. Full details are in [deployment.md](docs/architecture/deployment.md) and [billing.md](docs/architecture/billing.md).

### Database and Vercel deployment

```bash
npm run prisma:generate   # Generate Prisma Client
npm run prisma:migrate    # Deploy migrations (runs only prisma migrate deploy internally)
```

- **Fixed schema**: `src/lib/database-url.ts` (`DATABASE_SCHEMA`), `src/lib/prisma.ts` and `prisma.config.ts` all fix the `schema` parameter to `notefable` and pass it explicitly to the Prisma PostgreSQL adapter.
- **TLS and connection pooling**: production connects to the Neon pooled endpoint, and the Node runtime makes the old `sslmode=prefer/require/verify-ca` explicitly `verify-full` to keep pg 8's certificate and host-name verification; an explicit `uselibpqcompat=true` and local non-TLS stay unchanged.
- **Safety boundary**: production only runs `prisma migrate deploy` (with limited retries for brief Neon cold-start disconnects, never retrying SQL / authentication / schema errors); running `prisma db push` or `prisma migrate reset` is strictly forbidden.
- **Vercel build**: the Build Command runs `npm run prisma:migrate` before building the app; make sure `DATABASE_URL` and the other environment variables above are fully configured before deploying, and never point a Preview environment at the production database.

---

## Checks

```bash
npm run typecheck
npm run lint
npm test
npm run eval:scripted
npx prisma validate
```
