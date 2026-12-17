# NoteFable

[English](README.md) · **简体中文** · [日本語](README.ja.md)

> 在网页、Android 和 iOS 上，把与 AI 的对话沉淀为可持续编辑的**笔记**、**白板**和**幻灯片**。

[官网](https://notefable.com) · [打开应用](https://app.notefable.com)

## 产品功能

- **多模型 AI 聊天** — 自动模式按任务选择模型和思考深度。也可以手动选择 OpenAI、Google Gemini、Anthropic 或 DeepSeek 的模型，再调整思考档位。支持联网搜索、语音输入、图片与文件上传、看图追问、对话分支与版本切换、自定义指令和 AI 角色。
- **三合一工作区** — 将想法和回答沉淀为区块**笔记**（公式、表格、代码块、双链、编辑历史、Markdown 导入导出）、自由**白板**（思维导图、PDF 导入批注、草图生图）与**幻灯片**（按主题/笔记/对话一键生成、全屏放映、PPTX / PDF / PNG 导出）。
- **AI 协作编辑（可预览、可撤销）** — 在聊天中随时附加页面或项目知识，或在页面内唤起 AI 助手修改/新建笔记、白板和幻灯片；支持修改前后对比和一键撤销，可选始终询问、智能确认或自动执行。
- **图片生成与编辑** — 在普通聊天、图片模式或白板草图中直接画图与连续改图，服务端按任务自动分配生图模型。
- **统一项目与搜索** — 用同一套项目收纳聊天、页面、共通指令和参考文件；支持跨聊天与页面的关键词搜索，以及工作区页面的语义搜索。
- **三端原生与多语言** — 覆盖 Web（含桌面聊天/页面分屏）、Android 与 iOS 原生客户端，支持 17 种语言（含阿拉伯语 RTL）与浅色/深色模式；支持访客即开即用，登录（三端支持 Google 与邮箱验证码，iOS 及已配置网页支持 Apple 登录）与 Pro 权益三端同步。

## 整体架构

```mermaid
flowchart TB
    subgraph Clients["客户端（17 种语言 · 浅色 / 深色）"]
        Web["Web / PWA<br/>notefable.com · app.notefable.com"]
        Android["Android 原生 App<br/>Kotlin · Jetpack Compose"]
        iOS["iOS 原生 App<br/>Swift · SwiftUI"]
    end

    subgraph Server["服务端与应用层（Vercel · Next.js 16）"]
        Chat["聊天与 AI 编排<br/>自动选模与思考深度 · 工具调用 · 生图分流"]
        Workspace["工作区与检索<br/>笔记 · 白板 · 幻灯片 · 语义搜索"]
        Account["账号、额度与计费<br/>访客 / OAuth / 邮箱 · 三端统一 Pro"]
    end

    subgraph Data["数据与存储"]
        DB[("Neon PostgreSQL<br/>会话 · 页面 · 项目 · 订阅账务")]
        Blob[("Private Vercel Blob<br/>私有图片与附件")]
    end

    subgraph External["外部服务"]
        AI["AI 与语音服务<br/>OpenAI · Google Gemini · Anthropic · DeepSeek"]
        Pay["登录与三端支付<br/>Google · Apple · Resend · Stripe · Play · App Store"]
    end

    Clients --> Server
    Chat & Workspace --> DB
    Chat & Workspace --> Blob
    Chat & Workspace --> AI
    Account --> DB
    Account --> Pay
```

## 技术栈

| 层级 | 技术 |
| --- | --- |
| **Web 前端** | Next.js 16 (App Router)、React 19、TypeScript、Tailwind CSS v4、BlockNote、Excalidraw、KaTeX |
| **移动端** | Android（Kotlin、Jetpack Compose、Material 3）、iOS（Swift、SwiftUI），工作区共用内嵌编辑器 |
| **数据与存储** | Neon PostgreSQL、Prisma 7、Private Vercel Blob |
| **AI 与语音** | OpenAI、Google Gemini（对话、自动选模、资料排序、草稿核查、生图与语音转写）、Anthropic、DeepSeek |
| **认证、支付与托管** | Auth.js（Google / Apple / Resend 邮箱验证码）、Stripe、Google Play Billing、StoreKit 2、Vercel |

## 文档

[本地启动](docs/setup.md#简体中文) · [项目全景图](docs/project-map.md) · [详细架构文档](docs/architecture/README.md)
