# NoteFable

[English](README.md) · [简体中文](README.zh-CN.md) · **日本語**

> Web・Android・iOS で、AI との会話をそのまま編集できる**ノート**・**ホワイトボード**・**スライド**に変える個人向けワークスペース。

[公式サイト](https://notefable.com) · [アプリを開く](https://app.notefable.com)

## 主な機能

- **マルチモデル AI チャット** — 自動モードでは依頼に合わせてモデルと思考の深さを選択。OpenAI・Google Gemini・Anthropic・DeepSeek のモデルを手動で選んで、思考の深さを調整することもできる。Web 検索、音声入力、画像・ファイル添付、生成画像への視覚フォローアップ質問、会話ブランチ、カスタム指示・AI キャラクターに対応。
- **オールインワン・ワークスペース** — 会話やアイデアをブロック型**ノート**（LaTeX 数式、表、コードブロック、バックリンク、履歴、Markdown 入出力）、自由描画**ホワイトボード**（マインドマップ、PDF 取り込み・注釈、スケッチからの画像生成）、**スライド**（トピック／ノート／会話からの AI 生成、発表モード、PPTX / PDF / PNG 出力）として整理・編集。
- **プレビュー＆取り消し付きの AI 編集** — ページやプロジェクト知識をチャットに添付できるほか、ページ内 AI アシスタントがノート・ホワイトボード・スライドの編集や新規作成を提案。差分プレビューとワンクリックでの取り消しに対応。変更のたびに確認するか、日常的な編集だけを任せるか、自動実行するかを選べる。
- **画像生成・編集** — チャット内・画像モード・ホワイトボードのスケッチから画像を生成・連続編集でき、内容に応じて画像モデルを自動選択。
- **統一プロジェクト＆検索** — チャット、ページ、共通指示、参照ファイルをプロジェクト単位でまとめて管理。チャット・ページ横断のキーワード検索と、ワークスペースページの意味検索に対応。
- **クロスプラットフォーム＆多言語** — Web（デスクトップ分割表示対応）、Android・iOS ネイティブアプリを提供。17 言語（アラビア語 RTL 含む）・ライト／ダークテーマに対応し、ログイン不要ですぐ開始可能。Google・メールコードログイン（iOS と対応 Web では Apple ログインも対応）と Pro プランを 3 端末で同期。

## 全体アーキテクチャ

```mermaid
flowchart TB
    subgraph Clients["クライアント（17 言語 · ライト / ダーク）"]
        Web["Web / PWA<br/>notefable.com · app.notefable.com"]
        Android["Android ネイティブ<br/>Kotlin · Jetpack Compose"]
        iOS["iOS ネイティブ<br/>Swift · SwiftUI"]
    end

    subgraph Server["アプリ＆バックエンド（Vercel · Next.js 16）"]
        Chat["チャット＆AI オーケストレーション<br/>モデルと思考の深さの自動選択 · ツール · 画像生成"]
        Workspace["ワークスペース＆検索<br/>ノート · ホワイトボード · スライド · 意味検索"]
        Account["認証・利用上限・課金<br/>ゲスト / OAuth / メール · 共通 Pro プラン"]
    end

    subgraph Data["データ＆ストレージ"]
        DB[("Neon PostgreSQL<br/>会話 · ページ · プロジェクト · 契約")]
        Blob[("Private Vercel Blob<br/>画像・添付ファイル")]
    end

    subgraph External["外部サービス"]
        AI["AI・音声プロバイダー<br/>OpenAI · Google Gemini · Anthropic · DeepSeek"]
        Pay["認証・決済<br/>Google · Apple · Resend · Stripe · Play · App Store"]
    end

    Clients --> Server
    Chat & Workspace --> DB
    Chat & Workspace --> Blob
    Chat & Workspace --> AI
    Account --> DB
    Account --> Pay
```

## 技術スタック

| レイヤー | 技術 |
| --- | --- |
| **Web** | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4, BlockNote, Excalidraw, KaTeX |
| **モバイル** | Android (Kotlin, Jetpack Compose, Material 3), iOS (Swift, SwiftUI), 共通の埋め込み Web エディタ |
| **データ＆ストレージ** | Neon PostgreSQL, Prisma 7, Private Vercel Blob |
| **AI・音声** | OpenAI, Google Gemini（チャット・モデル選択・資料の並べ替え・下書きの確認・画像生成・音声認識）, Anthropic, DeepSeek |
| **認証・決済・ホスティング** | Auth.js (Google / Apple / Resend メールコード), Stripe, Google Play Billing, StoreKit 2, Vercel |

## ドキュメント

[ローカル起動](docs/setup.md#日本語) · [プロジェクト全体像（中国語）](docs/project-map.md) · [アーキテクチャ詳細（中国語）](docs/architecture/README.md)
