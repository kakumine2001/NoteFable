# NoteFable

**English** · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

> Turn AI conversations into lasting, editable **notes**, **whiteboards**, and **slide decks** across Web, Android, and iOS.

[Website](https://notefable.com) · [Open App](https://app.notefable.com)

## Features

- **Multi-model AI chat** — Auto selects a model and reasoning level for each task. You can also pick OpenAI, Google Gemini, Anthropic or DeepSeek and set the reasoning level yourself. Chat supports web search, voice input, image and file uploads, visual follow-ups, branching, custom instructions and AI characters.
- **All-in-one Workspace** — Organize ideas into rich block-based **notes** (LaTeX math, tables, code blocks, backlinks, history, Markdown import/export), freeform **whiteboards** (mind maps, PDF import/annotation, sketch-to-image), and **slide decks** (AI-generated from topics, notes, or chats; presenter mode; PPTX / PDF / PNG export).
- **AI editing with preview & undo** — Attach pages or shared project knowledge to chat, or use the in-page AI assistant to edit or create notes, whiteboards, and slides with before/after previews and one-click undo. Review every change, let AI handle routine edits, or enable automatic execution.
- **Image generation & editing** — Create or iteratively edit images directly in chat, image mode, or from whiteboard sketches, with automatic image-model routing.
- **Unified projects & search** — Group chats, pages, instructions, and reference files into shared projects; find content with keyword search across chats and pages plus semantic search for pages.
- **Cross-platform & multilingual** — Native experiences on Web (with desktop split view), Android, and iOS in 17 languages (including Arabic RTL), light/dark themes, guest trial or sign-in (Google and email code across platforms, plus Sign in with Apple on iOS and configured Web), and unified Pro billing across platforms.

## Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients (17 Languages · Light / Dark)"]
        Web["Web & PWA<br/>notefable.com · app.notefable.com"]
        Android["Android Native<br/>Kotlin · Jetpack Compose"]
        iOS["iOS Native<br/>Swift · SwiftUI"]
    end

    subgraph Server["Web App & API Server (Next.js 16 on Vercel)"]
        Chat["Chat & AI Orchestration<br/>Auto · Reasoning · Tools · Image Routing"]
        Workspace["Workspace & Search<br/>Notes · Whiteboards · Slides · Semantic Search"]
        Account["Auth, Quotas & Billing<br/>Guest / OAuth / Email · Unified Pro Plan"]
    end

    subgraph Data["Data & Storage"]
        DB[("Neon PostgreSQL<br/>Chats · Pages · Projects · Billing")]
        Blob[("Private Vercel Blob<br/>Images & Attachments")]
    end

    subgraph External["External Services"]
        AI["AI & Voice Providers<br/>OpenAI · Google Gemini · Anthropic · DeepSeek"]
        Pay["Identity & Payments<br/>Google · Apple · Resend · Stripe · Play · App Store"]
    end

    Clients --> Server
    Chat & Workspace --> DB
    Chat & Workspace --> Blob
    Chat & Workspace --> AI
    Account --> DB
    Account --> Pay
```

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Web** | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4, BlockNote, Excalidraw, KaTeX |
| **Mobile** | Android (Kotlin, Jetpack Compose, Material 3), iOS (Swift, SwiftUI), shared embedded web editor |
| **Data & Storage** | Neon PostgreSQL, Prisma 7, Private Vercel Blob |
| **AI & Voice** | OpenAI, Google Gemini (chat, Auto selection, source ranking, draft checks, images and voice), Anthropic, DeepSeek |
| **Auth, Billing & Hosting** | Auth.js (Google, Apple, Resend email code), Stripe, Google Play Billing, StoreKit 2, Vercel |

## Docs

[Local setup](docs/setup.md#english) · [Project overview (中文)](docs/project-map.md) · [Architecture docs (中文)](docs/architecture/README.md)
