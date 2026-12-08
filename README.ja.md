# NoteFable

[English](README.md) · [简体中文](README.zh-CN.md) · **日本語**

> **個人のための AI 思考ワークベンチ（Personal AI Studio）**——会話を入口に、残せる成果物（ノート / ホワイトボード / スライド）をキャンバスに、複数モデルの AI パートナーが思考のループ全体に寄り添う。

**クイックナビ：**
[プロダクトの位置づけ](#プロダクトの位置づけ) · [アーキテクチャとドキュメント案内](#アーキテクチャとドキュメント案内) · [機能概要](#機能概要) · [モデルとアップロードストレージ](#モデルとアップロードストレージ) · [利用上限と制約](#利用上限と制約) · [デプロイと技術スタック](#デプロイと技術スタック) · [ローカル起動と設定](#ローカル起動と設定) · [検証](#検証)

---

## プロダクトの位置づけ

ただの AI チャットは、話し終えると埋もれてしまい、長期的に整理したり繰り返し磨いたりしにくい。従来のノートアプリは、先に人が構造を作り、手作業で体裁を整える必要があることが多い。NoteFable はこの二つを一つの個人スペースにまとめる：

- **会話がそのまま創作になり、成果が残る**：質問、Web での裏取り、画像やファイルの読み取りから始めて、アイデアと回答を、編集できる**ノート**、自由に描けて PDF を読み込んで書き込める**ホワイトボード**、全画面で発表でき PPTX / PDF に書き出せる**スライド**として残せる。AI はノート、ホワイトボード、スライドに対して、変更前後のプレビュー付きで修正や新規作成を提案でき（適用するかは自分で決め、ワンクリックで取り消せる）、回答やノートを編集可能なホワイトボードの図にしたり、テーマ / ノート / 会話からスライドを生成したりできる。
- **成果物が会話に戻ってくる**：残したページは静的なアーカイブではない。いつでも会話に添付したり、プロジェクトの参考ページに加えたりして、AI が自分の資料を踏まえて思考を進められる。
- **温かみがあり、モデルを自由に選べる**：複数の主要モデルと調整可能な思考の深さに対応し、カスタム指示と AI キャラクターを組み合わせられる。単一のモデルベンダーに縛られない。
- **個人のループに集中し、全プラットフォームをネイティブで磨く**：重いチーム協業はやらず、一人がインプットし、内面化し、アウトプットするまでの完全なループに集中する。広告なし。ノート単体（Markdown）、ホワイトボード、スライド、会話の書き出しに対応し、Web、ネイティブ Android、ネイティブ iOS の体験を磨き続けている。

---

## アーキテクチャとドキュメント案内

README はシステム全体の入口。より細かい流れは `docs/architecture/` に分けてある（中国語で書かれている）。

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

数か月メンテナンスしておらず、プロジェクトを理解し直す必要があるときは、ここから始める：

| テーマ | ドキュメント |
| --- | --- |
| クイックスタート | [プロジェクト全体図（入門版。全体構成、署名、リリース、課金を平易な言葉で説明）](docs/project-map.md) · [詳細アーキテクチャの入口：5 分でコンテキストを取り戻す](docs/architecture/README.md) |
| 主要な業務フロー | [チャットリクエストの流れ](docs/architecture/chat-flow.md) · [上流リクエストの構造例](docs/architecture/provider-requests.md) · [アプリ内ページと自動保存](docs/architecture/notes-flow.md) · [ホワイトボード](docs/architecture/whiteboard.md) · [スライド](docs/architecture/slides.md) · [画像アップロードと生成の流れ](docs/architecture/image-flow.md) |
| データと多言語 | [データベース設計](docs/architecture/database.md) · [表示言語（17 言語と RTL）](docs/architecture/i18n.md) |
| ネイティブクライアント | [Android アプリとリリース](docs/architecture/android.md) / [ネイティブ Android の UI](docs/architecture/android-native.md) · [iOS アプリとリリース](docs/architecture/ios.md) / [ネイティブ iOS の UI](docs/architecture/ios-native.md) |
| 運用と収益化 | [デプロイと実行環境](docs/architecture/deployment.md) · [有料プランと利用上限](docs/architecture/billing.md) |

---

## 機能概要

ユーザーはチャットから始めて、回答と資料をワークスペース（Workspace）のノート、ホワイトボード、スライドに整理し、さらに AI にそれらのページを読ませ、ノート、ホワイトボード、スライドへの修正を提案させて、確認後に適用できる（ノート、ホワイトボード、スライドの AI パネルでは「自動適用」をオンにでき、変更は取り消せる）。

現在の対応範囲：匿名での試用、Google / メール認証コードによるログイン（iOS には Apple でのログインもある）、ストリーミングチャット、ファイルコンテキスト、画像の入力と生成、Web 検索、システム共有の受け取り（Web / Android / iOS）、発言へのページ添付（ノート / ホワイトボード / スライド）、回答を引用しての追加質問、回答の保存 / 会話全体のノート化と会話全体の書き出し、図にする（回答またはノート → 編集可能なホワイトボード）、AI によるスライド生成（テーマ / ノート / 会話 → アウトライン → スライド）、ワークスペースでの AI 画像生成とホワイトボードのスケッチの画像化、ホワイトボードのマインドマップモードと学習テンプレート、回答と AI コンテンツの報告、Chats とワークスペースのページを横断する検索（ページにはセマンティック検索もある）、カスタム指示、プロジェクト共通の指示と参考ページ、AI キャラクター、ページのサブページ / お気に入り / ページ設定 / ゴミ箱 / 編集履歴と任意の一方向の公開読み取り専用共有リンク、ノートで選択したテキストやブロックについて AI に聞く機能、ノートのバックリンク、ノートの Markdown 書き出し / 読み込み、ノートのワンクリック発表とスライドとしての保存、ホワイトボードとスライド、デスクトップでのチャットとページの分割表示、ライト / ダークの外観、任意の Pro 月額サブスクリプションとアカウント削除。以下は現在の実装の記録である。現時点でチーム協業機能はなく、プライベートなチャットと未公開のページは作成者だけが見られる。

### ドメインの分離と多言語（17 言語と RTL）

- **ドメインを分けたアクセス**：プロダクト紹介のトップページは `notefable.com`、チャットとワークスペース（Workspace）は `app.notefable.com` にある（Notion のドメイン分離を参考にしている。同じコードがホストごとに振り分ける。[deployment.md](docs/architecture/deployment.md) を参照）。旧アドレス `notefable.com/app` と、`chat`、`message`、`view`、`page` パラメータ付きの旧リンクは、クエリパラメータをすべて保ったままワークスペースへ転送される。ドメイン分離の変数を設定していない環境（Preview、ローカル）では、従来どおり `/` が紹介ページ、`/app` がワークスペースになる。
- **17 の表示言語**：English、简体中文、繁體中文、日本語、한국어、Español、Français、Deutsch、Português (Brasil)、Italiano、Bahasa Indonesia、Tiếng Việt、ไทย、हिन्दी、العربية（右から左への RTL レイアウトに完全対応）、Türkçe、Русский、および「自動検出」オプション。
- **切り替えと検出のルール**：ログインユーザーは「設定」で選び、デバイス間で同期される。未ログインの訪問者は設定（サイドバー下部の歯車ボタンから開く）または紹介ページのフッターでこの端末の言語を選ぶ。ログアウトすると端末の設定は消去され、自動検出に戻る。自動検出は「ブラウザ / システムの言語 → 控えめなアクセス国によるフォールバック → 英語」の順で決まり、明示的に選んだ言語が環境からの判定より優先される。
- **静的生成と範囲**：トップページ、`/app`、`/note-embed` は 17 言語すべてで静的ページとして事前生成され、`src/proxy.ts` が URL を変えずに対応するページを返す。表示言語は、チャット、ワークスペースのページ、AI の出力言語を書き換えない。プライバシーポリシーと利用規約の本文は英語のまま、特定商取引法に基づく表記は日本語のままである。詳しくは[表示言語](docs/architecture/i18n.md)を参照。

### チャット、プロジェクト、デスクトップの分割表示

- **数式（LaTeX）**：回答内のインライン数式と独立した数式はどちらも組版されて表示される（Web は KaTeX、Android ネイティブアプリは KaTeX フォントを使うネイティブ組版ライブラリ、iOS ネイティブアプリは SwiftMath）。金額の `$` が数式と誤認されることはない。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#回答里的数学公式) を参照。
- **停止、書き換え、再生成、分岐**：
  - 回答の生成中は送信ボタンが停止ボタンに変わり、停止した時点までに生成された部分は保存される。
  - 各回答の「…」メニューに、再生成（現在選択中のモデルを使用）と「新しいチャットで分岐」（その回答までをコピーした新しいチャット）がある。自分の発言はコピーでき、書き換えて回答し直させることもできる。
  - 書き換えと再生成は元の内容を捨てない。同じ位置に `‹ 2/3 ›` が現れ、古いバージョンとその後の会話に戻れる。
  - 回答本文でテキストを選択すると「NoteFable に聞く」で引用して追加質問できる。発言時には「ページを添付」または空のチャット画面の最近の編集カードから、最大 5 ページを添付できる（ノート、ホワイトボード、スライドのいずれも可）。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#停止编辑重新生成与分支) を参照。
- **デスクトップでのチャットとページの分割表示**：
  - ビューポート幅が 1100px 以上のとき、チャットのトップバーに分割表示ボタンがあり、右側にワークスペースのページ（ノート、ホワイトボード、スライド）を通常のエディタで並べて開ける（ページ切り替え、バージョン履歴、ページメニュー、「全画面で開く」、閉じるボタン付き）。
  - 中央の区切り線はドラッグできる（ページ側は 30%–65%、既定は 46%。ダブルクリックで既定に戻り、フォーカス中は `←` / `→` で調整）。オン / オフ、開いているページ、比率は現在のブラウザ（`localStorage`）に保存される。
  - 広い画面のチャットでページリンク（検索結果、参考 / 添付ページのタグ、保存・ノート化・図にする・スライド生成の後に出る開くリンク）をクリックすると、会話を離れずに右側で直接開く。右側でノートのテキスト、ホワイトボードの要素、スライドの内容を選択して “Ask NoteFable” を押すと、チャットの入力欄に引用され、そのページが添付される（ホワイトボード / スライドは、モデルが画像を見られる場合に選択範囲のスクリーンショットも添付される）。メッセージ送信前に、右側の未保存の編集は自動保存される。スマホ幅とネイティブアプリには分割表示がない。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#聊天与页面分屏) を参照。
- **サイドバーのプロジェクト、アイコン、ドラッグでの並べ替え**：
  - チャットサイドバーの各行右側の三点メニューで、ピン留め / ピン留め解除、名前の変更、プロジェクトへの移動、確認付きの削除ができる。チャットとワークスペースは同じプロジェクトを共有する（カスタムアイコンバッジ、セマンティックカラー、説明、ピン留め、ドラッグ並べ替え、およびチャットとページを両方残して指示とアップロード済みファイルだけを削除する統一削除に対応）。プロジェクトハブ（Project Hub）では共通の指示、チャット、プロジェクトナレッジ（アップロード済みファイル、プロジェクト内のページ、優先的に含めるリンク済みページ）をまとめて扱える。共有とアーカイブはまだ提供していない。
  - Chat とワークスペースのリストには専用のドラッグハンドルがない。行全体（タイトル部分）を直接ドラッグしてチャット・ページ・プロジェクトを並べ替える（タッチ画面では長押ししてからドラッグ。行にフォーカスがあるときは `Alt+↑/↓` でも調整でき、再読み込み後も保たれる。タイトル部分でのスワイプは通常どおりリストをスクロールする）。Chat の行をプロジェクトの行にドラッグするとプロジェクトに入り（ピン留めが解除され、プロジェクトが自動で展開される）、Chats の見出しにドラッグするとプロジェクトから出る。
  - 各チャットには絵文字アイコンを設定できる（ワークスペースのページと共通のピッカー）。タイトル左のアイコン、またはサイドバーの行の左端のアイコンをクリックすると変更できる（`Remove` で既定のチャット吹き出しに戻る）。新しいチャットは最初のメッセージを送る前から選べ、スマホのトップバーでも変更できる。アイコンを変えても並び順は変わらず、素早く連続でクリックした場合は順に保存されて最後の選択が残り、失敗時は元に戻る。

### 回答のコピー、保存、書き出し

完了した各 AI 回答の下には、コピーと三点（More options）のアイコンがある（複数バージョンがあるときは `‹ 2/3 ›` も付く）。メニューの内容：Regenerate、Branch in new chat、Save to page（保存後は Open saved page に変わる）、Download conversation、Report answer（`POST /api/reports`。AI の提案カード、AI が書き込んだページ、スライドとホワイトボード内の AI 生成画像、ワークスペースの画像生成プレビューも報告できる）。加えて、入力バーの「＋」メニューに **Create page** がある（`POST /api/sessions/:id/page`。現在のモデルで会話全体を新しいノートにまとめ、チャット 1 回分として数える）。

- **Copy**：保存されている Markdown の原文をコピーする。
- **Save to page**：選んだ回答をワンクリックで新しいノートにする（Web は `POST /api/pages`、ネイティブは `POST /api/pages/from-answer`）。最初の見出しまたは最初の行をタイトルにし、リスト、コードブロック、引用、GFM の表（ネイティブの表ブロックとして保存）、Web 検索の出典リンクを保ち、末尾に区切り線と元の会話へのリンクを付ける。長すぎる場合はブロックの境界で切り、その旨を注記する（上限 2,000 ブロック、1 MiB）。「保存済み」は現在のページでのみ記憶され、再読み込み後にもう一度押すと 2 つ目のノートが作られる。
- **Download conversation**：会話全体の質問と回答を順番どおりに `.md` として書き出す（会話のタイトルがファイル名になる）。コード、引用リンク、添付ファイル名を保ち（画像は閲覧にログインが必要なリンクを残し、元ファイルは同梱しない）、末尾に元の会話へのリンクを付ける。
- **元の会話へのリンク**：`/c/<会話 ID>?message=<メッセージ ID>` の形式（旧形式 `/?chat=<会話 ID>&message=<メッセージ ID>` にも対応）。開くとそのメッセージへ直接移動し、スクロールして位置を合わせる。公開共有リンクではなく、所有はこれまでどおりデバイス Cookie またはログインアカウントで決まる。環境変数やマイグレーションの追加は不要。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#回答的复制保存为笔记与-markdown-导出) を参照。

### ワークスペース：ノート、ホワイトボード、スライド

#### サイドバー、ホーム、ページの外観
- **切り替えとホーム**：サイドバー上部の `Chat / Workspace` でチャットとワークスペースを切り替える（サイドバーを畳んでいるときは展開してから切り替える）。Workspace に切り替え、URL に `page=` がないときはワークスペースのホームを表示する：タイトル（640px 以上では挨拶文に変わる）、New project / Import Markdown、クイック作成カード（ノート / スライド / ホワイトボード）、続いて `updatedAt` の新しい順に 8 ページの「最近の編集」カード（どの幅でも表示、横スクロール、カバーと種類アイコン付き）、種類フィルターとページリスト（お気に入り、各プロジェクト、プロジェクトに入っていないページの種類別セクション。複数の種類を作成できるとき、640px 以上のリスト見出しは “All pages”）。640px 以上ではサイドバーの「ホーム」行で戻れる。ページを開くと `page=` 付きの履歴が積まれ、ブラウザの「戻る」、または開いているページの削除でホームに戻る。
- **整理と外観**：作成、選択、お気に入り（Favorites）、チャットと共通の統一プロジェクト（アイコンバッジ、カラー、ピン留め、ドラッグ並べ替え、プロジェクトハブへの移動に対応）、入れ子のサブページ（`parentId`）、Import Markdown、Trash に対応する。編集画面のトップバーの「…」メニューには、フォント（Default / Serif / Mono）、小さい文字、全幅（この 3 つはノートのみ）、ページをロック、Present（ノートのワンクリック発表）、お気に入り、サブツリーの複製、サブページの新規作成、Draw as diagram（図にする。ノートのみ）、Generate slides（スライドを生成。ノートのみ）、移動、Markdown の書き出し（ノートのみ）、Report AI content（AI が書き込んだページ）、ゴミ箱への移動がある。タイトル部分にカーソルを置くと `Add icon / Add cover` が出る（絵文字アイコンはサイドバーと上部に同期される。カバーはプリセットのグラデーション / 単色、または最大 4 MiB の画像のアップロードとドラッグでの位置調整に対応）。ページは保存されたドラッグ順に並び、同じ順位では作成日時の新しい順になる。編集と自動保存は並び順を変えない。
- **モーションとジェスチャー**：Chat / Workspace の切り替え、スマホでのページリストの出入り、リストの追加・削除・移動にはブラウザの View Transition を使う（未対応の場合は直接切り替える）。スマホのドロワーは左スワイプで閉じられ、モデル / 添付 / ページ AI のボトムシートはハンドルを下にドラッグして閉じられる（距離が足りなければ跳ね戻る）。ボタンには軽い押下フィードバックがある。システムで「視差効果を減らす」がオンのときは、画面遷移と跳ね戻りのアニメーションをオフにする。

#### ノートエディタと自動保存
- **エディタの機能**：BlockNote コミュニティ版をベースに、段落、H1–H3（折りたたみ見出しを含む）、箇条書き / 番号付き / ToDo / 折りたたみリスト、引用、Callout、コードブロック（シンタックスハイライト、言語選択、ワンクリックコピー）、区切り線、表、インラインとブロックの数式（KaTeX）、目次ブロック（右側のフローティングアウトラインもある）、複数カラムレイアウト、ページと日付の `@` メンション、アップロードした画像とファイルのブロックに対応する。`/` メニュー、Markdown ショートカット入力、インライン書式ツールバー、ブロック選択（複数ブロックをまとめて種類変換、色付け、複製、削除、または AI に聞く）、ドラッグでの整理に対応する。ノートの添付は 1 つあたり上限 4 MiB（4,194,304 バイト。チャット添付の制限とは別）。詳しくは [notes-flow.md](docs/architecture/notes-flow.md#图片与文件) を参照。
- **ショートカット操作**：
  - タイトルは自動で折り返し、`Enter` で本文に移る。最初のブロックの先頭で `↑` を押すとタイトルに戻る。本文の下の空白をクリックすると続けて入力できる。ブロックのプラスボタンは既定で下に挿入し、`Alt`＋クリックで上に挿入する。
  - ハンドルメニューで種類の変換、色、複製、削除ができる。`/turn` は現在のテキストブロックを変換し、`Ctrl/Cmd+D` は現在の、または選択中のブロック（子ブロックを含む）を複製する。
  - ブロック種類のショートカット：Windows は `Ctrl+Shift+0/1/2/3/4/5/6/7/8`（Mac は `Cmd+Option+0..8`）で順に、テキスト、H1 / H2 / H3、ToDo、箇条書きリスト、番号付きリスト、折りたたみリスト、コードに変換する。`Ctrl/Cmd+E` はインラインコード、`Ctrl/Cmd+Shift+S` は取り消し線。
- **自動保存、競合、上限**：
  - 入力を止めて約 1 秒後に自動保存され、上部に `Saving… / Saved` が表示される。本文はネイティブのブロック JSON として `NotePage` テーブルに保存される。ブラウザは未保存の下書きだけをキャッシュし、失敗時は再試行または再読み込みで復元できる。複数タブでの競合はバージョン番号で防ぎ、新しいページとして保存するか最新版を読み込める。
  - 未ログインで作ったページは現在のブラウザとドメインに紐づく。ログイン後はデバイスをまたいで取り戻せる（別のデバイスの匿名データは自動では統合されない）。タイトルは上限 200 文字、1 ページのリクエストは上限 1 MiB、2,000 ブロック、ブロックの入れ子 8 階層。

#### ページ内 AI アシスタント
- ページの編集と自動保存は AI モデルを呼び出さない（セマンティック検索がオンのときは、保存後に埋め込みインデックスが更新される。下の「検索」を参照）。ページ内 AI アシスタント（ノート、ホワイトボード、スライドで共通のパネル。3 種類すべてで AI に修正を提案させられる）は、リクエストを送信したときだけ選択中のモデルを呼び出す。
- テキストを選択すると書式ツールバーの先頭に “Ask NoteFable” があり、複数のブロックを選択したときはフローティングバーにも出る。クリックするとアシスタントが開いて選択内容が引用され、クイック操作（文章を改善、誤字・文法を修正、短くする、解説、翻訳）が付く。
- Android / iOS アプリでは、書式・ブロックの挿入・ブロックの操作（移動、複製、削除、種類の変更、色）はキーボードの上のネイティブの編集バー（iOS は Liquid Glass、Android は Material 3）にあり、選択しているものに応じて中身が変わる。アプリではウェブのフローティングツールバーは出ず（編集バーにない画像・ファイルの操作とセルの結合ボタンだけが残る）、編集中はページの AI ボタンが編集バーに入る（[notes-flow.md](docs/architecture/notes-flow.md) を参照）。
- アシスタントの会話はサーバー側に永続化され、初めて開いたときは直近の会話を復元する。タイトルバーの “New chat” で新しい会話を始められる。入力バーの「＋」メニューにはファイルや写真を追加とページを添付がある（デスクトップのチャット入力バーの「＋」にはファイルや写真を追加と画像を作成があり、保存済みでメッセージのあるチャットにはさらにノートにまとめるとスライドを生成がある。スマホの「＋」ドロワーはこれらをまとめ、ページを添付も含む）。モデル / 推論強度の選択はチャットと共通。編集可能なページの「＋」メニューにはさらに “Generate an image” がある（生成後にまずプレビューし、それから現在のページに挿入する）。チャット式の画像モードと Web 検索は提供しない。Android / iOS の `/note-embed` はアプリからモデルを受け取り、モデルピッカーを表示しない。詳しくは [notes-flow.md](docs/architecture/notes-flow.md) を参照。

#### Markdown の読み込みと書き出し
- **書き出し**：ページメニューの “Export Markdown” で `.md` をダウンロードする（`# タイトル` + 本文、`GET /api/pages/:id/export`）。画像とファイルは同梱せず、アップロードした画像 / ファイルのブロックは `[Image: 名前]` / `[File: 名前]` として出力する。ワークスペース全体の ZIP 書き出しはない。
- **読み込み**：ワークスペースのホーム、空の状態にある “Import Markdown” は、一度に最大 20 個の `.md` / `.markdown` / `.txt` ファイルを選べる（1 ファイル ≤ 1 MiB、合計 ≤ 4 MiB）。ファイルごとにノートを 1 つ作成する（`POST /api/pages/import`。最初の見出し行またはファイル名がタイトルになる）。プロジェクトを作成済みの場合は、先に読み込み先のプロジェクト（または「プロジェクトなし」）を尋ねる。1 つでも不適格なファイルがあれば、一括で何も作成しない。詳しくは [notes-flow.md](docs/architecture/notes-flow.md#markdown-导出与导入) を参照。

#### ホワイトボード（`whiteboard`）
- MIT ライセンスの Excalidraw をベースにしている（ツールバーとパネルは NoteFable の自作）：筆圧対応のペン、蛍光ペン、消しゴム、レーザーポインター、図形、線と矢印、テキスト、付箋、画像、フレームに加え、スタイルパネル、ミニマップ、グリッド、スナップ、ロック、ノート / ホワイトボード / スライドを指すページカードに対応する。検索ではホワイトボードの要素まで特定できる。
- PDF の読み込み（各ページをフレームに入れ、下絵をロックして直接書き込める）、PNG・SVG・PDF の書き出し（内容のあるフレームごとに 1 ページ、フレーム外の内容は最後のページ）、公開読み取り専用リンクの発行に対応する。Android / iOS は `/note-embed` を通じて同じエディタを使い、書き出したファイルはシステムに渡して保存する。詳しくは [whiteboard.md](docs/architecture/whiteboard.md) を参照。
- **図にする（Draw as diagram）**：チャットの回答またはノートの「…」メニュー（および Web のノート AI パネルのクイックボタン）から、AI がまず Mermaid を書き、サーバー側で編集可能なホワイトボード要素に変換して（マインドマップは自作のレイアウトエンジンを使用）、新しいホワイトボードとして保存する（ノートから作ったものはそのサブページになる）。チャット 1 回分として数える（`POST /api/pages/diagram`）。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#画成图draw-as-diagram) と [whiteboard.md](docs/architecture/whiteboard.md#画成图ai-把回答或笔记画成可编辑的图153) を参照。
- **マインドマップと学習テンプレート**：マインドマップ、コーネルノート、タイムライン、ベン図、比較表のテンプレートを挿入できる。テンプレートと、図にするで生成されたマインドマップは直接編集できる（Tab で子ノードを追加、Enter で同じ階層に追加、折りたたみ、ドラッグでの付け替え、自動レイアウト）。詳しくは [whiteboard.md](docs/architecture/whiteboard.md#思维导图模式与学习模板154-we1--we2) を参照。
- **AI 画像生成とスケッチの画像化**：AI で画像を生成してホワイトボードに挿入できる。内容を選択して「画像にする」を押すと、選択範囲を参考に新しい画像を生成して右側に置き、元のスケッチは残る。どちらも画像生成の回数に数えられ、AI が生成した画像は報告できる。詳しくは [whiteboard.md](docs/architecture/whiteboard.md#保存) を参照。

#### スライド（`slides`）
- Figma Slides を手本にしている：一覧（1 行に 1 章）と 1 枚ずつの編集、8 種類のレイアウト、8 種類のライト / ダークテーマ、テキストボックス（書式、リスト、リンク、コード、KaTeX 数式、CJK の IME 入力）、画像（アップロード、貼り付け、チャットの画像、AI 生成）、図形、線、表、自由配置（ドラッグ、拡大縮小、回転、スナップ、整列、等間隔配置、重ね順、グループ化）、発表者ノート、ページ切り替えのトランジション（フェードイン / スライドイン）、元に戻す / やり直し、ショートカットに対応する。
- 全画面での発表（デスクトップでは発表者ビュー、黒 / 白の画面、番号でのページ移動付き）、PDF（ノート付きも選択可）・PNG・編集可能な PPTX（トランジションは含まない）の書き出し、公開発表リンクの発行（非表示のページとノートは含まない）に対応する。Android / iOS は `/note-embed` で同じエディタを使い、発表時は自動で横向き、全画面、画面常時オンになり、書き出したファイルはシステムに渡して保存する。詳しくは [slides.md](docs/architecture/slides.md) を参照。
- 通常のノートの「…」メニューには **Present** がある：ノートを一時的にスライドに組んで発表する（区切り線または見出し 1 でページを分け、データベースには書き込まない）。発表中に “Save as slide deck” でスライドとして保存できる。
- **AI によるスライド生成**：一文のテーマ、最大 5 件のノート、または現在の会話から、編集できるアウトラインを生成し、続いてスライド一式を生成する（入口：チャット「＋」の Generate slides、ノートの「…」メニューと AI パネル、新規作成箇所の “Generate with AI”。Android / iOS も同様に提供）。アウトラインとスライド一式はそれぞれチャット 1 回分として数える。詳しくは [slides.md](docs/architecture/slides.md#ai-生成幻灯片) を参照。

### 検索、プロジェクトのコンテキスト、ゴミ箱

この 3 つの機能のデータはテーブルと NULL 許容の列を追加するだけで、`npm run prisma:migrate` とともにデプロイされる。外部 API を呼び出すのはワークスペースのページのセマンティック検索だけである（OpenAI の埋め込み。`OPENAI_API_KEY` を共用し、任意で `NOTEFABLE_SEMANTIC_SEARCH` / `OPENAI_EMBEDDING_MODEL` を指定できる。[deployment.md](docs/architecture/deployment.md) を参照）。

- **Chats とワークスペースのページを横断する検索**（`Ctrl/Cmd+K` で開く。カテゴリは All / Chats / Pages）：
  - API は `GET /api/search?q=…&scope=all|chats|notes[&projectId=…][&kind=note|slides|whiteboard]`：`q` は 1–100 文字で、空白で最大 8 語に分けてすべてに一致する必要があり、カテゴリごとに最大 15 件を返す。
  - 一致判定では、大文字 / 小文字、全角 / 半角、ひらがな / カタカナ（たとえば `ＡＰＩ` は `API` に、`でーた` は `データ` に一致する）、曲線引用符と各種ハイフンを同一視する。1–2 文字の英数字の語は単語の先頭でのみ一致し、それ以外は部分文字列として一致する。
  - Chats はタイトル、複数のメッセージ、添付ファイルから抽出したテキストをまたいで一致でき、会話ごとに 1 件を返す（並び順：すべての語がタイトルにある → 1 つのメッセージにすべての語がある → 複数のメッセージに分散）。`messageId` と任意の `attachmentName` が付く。`projectId`（Chats）と `kind`（Pages）での絞り込みに対応する。Trash 内のページは検索対象外。ページ AI パネルのチャットは検索できる。結果をクリックすると該当の会話 / ページへ直接移動し、スクロールして短時間ハイライトする。
  - ページにはセマンティック検索もある：`OPENAI_API_KEY` を設定していて（かつオフにしていない）場合、キーワードの一致が 15 件に満たなければ、OpenAI の埋め込みで意味の近いページを補う（言い換えや別の言語でも一致する）。キーワードの結果の後に並ぶ。未設定、タイムアウト、1 日の上限超過のときは、何も表示せずキーワードのみに戻る。
  - 制約：Chats はキーワード一致のみで、類義語、翻訳、繁体字 / 簡体字の変換、空白のない中国語の分かち書きはない。インデックスなしの順次スキャンである（ローカルでは 20,000 メッセージ・1 語で約 50 ms、Neon 本番では未計測）。データベースは UTF8 である必要がある。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#跨-chats--pages-搜索) を参照。
- **チャットプロジェクトのハブ、共通指示とプロジェクト知識**：
  - 各チャットプロジェクトには専用のプロジェクトハブがあり、カスタムアイコン・カラー・任意の説明・ピン留め・最大 4,000 文字の共通指示に加えて、プロジェクト知識としてローカルファイルのアップロード（PDF / テキスト / コード / 画像、最大 10 件 × 4 MiB）と手動で選ぶ最大 5 件のワークスペースページ（ノート、ホワイトボード、スライド。Trash 内のものは無効）に対応する。
  - 送信のたびにリアルタイムで読み取り、システム指示に注入する（共通指示は既定の言語と書式より優先される。アップロードしたファイルと参考ページは資料としてのみ扱い、ホワイトボード / スライドは保存時に抽出したテキストを使う。1 件あたり・合計の上限を超えた分は切り捨て、モデルの入力使用量に数える）。回答前の進行バーに “Used project …” が表示され、参考ページやプロジェクトファイルのタグを確認できる。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#项目主页共通指示与项目知识库) を参照。
- **Trash と編集履歴**：
  - ページを削除するとまず Trash に移り、30 日以内なら完全に復元できる（位置、グループ、本文を保持）。1 件ずつ、または Trash を空にして完全に削除することもできる。期限切れのページは、Trash を開いたとき、別のページを削除したとき、Trash を空にしたときに遅延的に消去される（定期タスクはない）。完全に削除すると編集履歴とプロジェクトの参考ページの関連も消えるが、ページ AI パネルのチャットは Chats に残る。
  - 各ノートは最大 50 件の編集履歴を保持する（自動保存のスナップショット 30 件、間隔は 10 分以上。AI の提案を適用する前と各復元の前のスナップショット 20 件）。ホワイトボード / スライドは本体が大きいため 10 件だけ残す（自動 5 件、間隔は 30 分以上。AI / 復元前 5 件）。自動スナップショットは 90 日後に消去される。復元で変わるのはタイトル、アイコン、本文（ホワイトボード / スライドは本体）だけで、カバー、グループ、位置は変わらない。詳しくは [notes-flow.md](docs/architecture/notes-flow.md#trash回收站) を参照。

### アカウント、設定、外観、AI キャラクター

- **入口とレイアウト**：サイドバー下部の左側がアカウント領域（未ログイン時は隣に設定の歯車ボタンがある）、右側がメインの新規作成ボタン。未ログインで “Sign in” を押すと、設定に応じて Google / メール認証コードが提供され（どちらも無効なら非表示）、歯車から設定（一般 / ヘルプ：言語、外観、公式サイト、Privacy、Terms、Commercial disclosure）を開ける。ログイン後はアバター / 名前 / 歯車をクリックすると、唯一の設定の入口が開く。PC では左ナビゲーション（一般 / パーソナライズ / プラン / アカウント / ヘルプ）+ 右に内容のダイアログ、スマホでは全画面の 2 階層ページになる（ルールは `src/lib/settings-navigation.ts`。Android / iOS も同じ）。
- **設定項目**：表示名の変更、アバターのアップロードとトリミング、絵文字の選択、17 言語と自動検出の検索可能なピッカー、最大 4,000 文字のカスタム指示（以降のチャットとページ AI アシスタントに適用され、プロジェクトの共通指示より優先度が低い）、プランと使用量の確認（Pro へのアップグレード / 管理に対応）、ログアウトとアカウント削除（`DELETE /api/account`、公開の説明ページ `/delete-account`）。プロフィール、言語、アイコンは即時に保存される。カスタム指示だけは下部の「保存 / 破棄」バーを押す必要があり、処理するまで設定は閉じない。
- **AI キャラクター（アイコン）**：7 種類のプリセットキャラクター（Foldie、Piko、Velo、既定の Quill、Sora、Loop、Orbit。入力 / 思考 / 回答 / 完了 / エラーの軽いアニメーション付きで、「視差効果を減らす」がオンのときは静止）、またはアップロードした独自の静止画像を使え、新しい会話のホーム、AI の回答マーク、サイドバーのロゴ、ページ AI ボタンを統一して置き換える。端末では `localStorage` に保存し（`src/lib/app-icon.ts`）、ログイン後は `GET/PUT /api/app-icon` を通じて Web / Android / iOS 間で同期する（アップロードした画像はプライベート Blob に保存。[image-flow.md](docs/architecture/image-flow.md) を参照）。ログアウトすると既定に戻る。ページ AI ボタンは自由にドラッグして位置を変えられ、位置は現在のブラウザに記録される（`src/lib/fab-position.ts`）。
- **外観（システム / ライト / ダーク）**：現在のデバイスにのみ保存し（Web は `localStorage` の `notefable:theme:v1`、`src/lib/theme.ts`）、アカウントでは同期しない。ログインユーザーも未ログインの訪問者も「設定 → 一般」で選ぶ。ルートレイアウトは `THEME_INIT_SCRIPT`（`src/lib/theme-init.ts`）をインラインで埋め込み、初回描画の前に `data-theme` と `color-scheme` を書き込んでダークでの白いちらつきを防ぐ。Cookie / リクエストヘッダーを読まないので、ページは静的なまま保たれる。ダークの配色は `src/app/globals.css` の `:root[data-theme="dark"]` にある（BlockNote は切り替えに追従し、絵文字ピッカーはライトのまま。ドメイン分離した紹介ページ `notefable.com` はシステムに従う）。Android / iOS の設定にも同じ項目があり、埋め込みエディタに同期して渡す。

### モバイルアプリ（Android / iOS）

- **Android**（`mobile/android/`、Kotlin / Compose）：チャット、サイドバー、検索、添付、画像生成、ワークスペースのホームとページリスト（ノート / ホワイトボード / スライド）/ プロジェクト / サブページ / お気に入り / ページメニュー、公開読み取り専用共有、ノートとスライドの発表、ホワイトボードとスライドの書き出し、AI によるスライド生成、ゴミ箱、2 階層の設定（Google Play の Pro サブスクリプションを含む）、Google / メール認証コードによるログイン、引用しての追加質問、回答の報告、発言へのページ添付、ノートにまとめる、図にする、システム共有の受け取り、外観の切り替え、Markdown の読み込み / 書き出しはすべて実装済み。ノート、ホワイトボード、スライドのエディタは WebView で `/note-embed` を読み込む。既定では `https://app.notefable.com` に接続する（API はこのホストでのみ提供され、`notefable.com/api/*` は 421 を返す）。詳しくは [android-native.md](docs/architecture/android-native.md) と [android.md](docs/architecture/android.md) を参照。
- **iOS**（`mobile/ios/`、Swift / SwiftUI）：Android を手本に移植したネイティブクライアントで、CI でのコンパイル、Core のユニットテスト、シミュレーターのスクリーンショットで確認している。ビルド番号を上げた PR をマージすると TestFlight に自動でアップロードされる。ビルドは実機にインストール済みだが、UI の項目ごとの受け入れ確認はまだ終わっていない。Sign in with Apple と App Store のサブスクリプション（アプリ内課金）は実装済み（Apple ログインの本番サーバー側は設定済み。アプリ内課金は、サーバー側と App Store Connect の設定がそろってから開放する）で、実機 / サンドボックスでの受け入れ確認がまだ必要。ユニバーサルリンク（サイトは `apple-app-site-association` を提供済みで、共有リンクにのみ一致する）も同様に実機での検証待ち。構成と残りの項目は [ios-native.md](docs/architecture/ios-native.md)、PR チェックと TestFlight への自動アップロードは [ios.md](docs/architecture/ios.md) を参照。

---

## モデルとアップロードストレージ

### モデルの機能とコンテキスト管理

| モデル | 主な機能 | 推論強度の段階 | 備考 |
| --- | --- | --- | --- |
| **GPT-6 Luna** | 画像入力、Web 検索、Notes ツール | `none / low / medium / high / xhigh / max` | OpenAI Responses API。ネイティブの自動圧縮 |
| **Claude Haiku 5.5** | 画像入力、ネイティブ Web 検索、Notes ツール | `low / medium / high / xhigh / max`（既定 `medium`） | Anthropic Messages API。adaptive thinking。推論スライダーは暖色 |
| **DeepSeek-V4.1-Flash** | 画像入力、内蔵 Web 検索（`deepseek_web_search`）、Notes ツール | `low / high / max`（既定 `high`） | DeepSeek Responses API |
| **Gemini 4 Hydrogen** | 画像入力、ネイティブ Google 検索（`google_search`）、Notes ツール | `low / medium / high / xhigh`（既定 `medium`） | Google Gemini Interactions API。推論スライダーは星光パーティクル |
| **Gemini 4 Neon** | 画像入力、ネイティブ Google 検索（`google_search`）、Notes ツール | `low / medium / high / xhigh`（既定 `medium`） | Google Gemini Interactions API。推論スライダーは星光パーティクル |

- **画像生成**：現在のチャットモデルとは独立している。どのモデルでも Create an image を開け、`/api/images` は常に OpenAI の画像 API を呼び出し、選択中のチャットモデルはメッセージに記録されるだけである。
- **Notes ツールと提案システム**：4 社のモデルはいずれも、`search_notes` / `list_pages` / `read_note` で現在のユーザーのページを読み（Trash を除く）、`list_chat_attachments` で現在のチャットの添付を調べ、`propose_note_edit` / `propose_note_create` でノートの修正または新規作成を提案し（条件を満たすチャットの画像をノートに入れられる）、`propose_whiteboard_edit` / `propose_whiteboard_create` でホワイトボードの修正または新規作成を提案し、`propose_slides_edit` / `propose_slides_create` でスライドの修正（安定した `slide.id` による編集、分割 / 結合、並べ替え、文字を変えずに全体のスタイルを変える `restyle_deck` を含む）または新規作成を提案できる（どのカードでも変更前 / 変更後のサムネイルと要約を見られる）。提案は `NoteProposal` テーブルに保存され、既定では確認待ちのカードを表示し、Apply / Create note / Create whiteboard / Create slides を押した後に 1 回だけ反映される。ノート、ホワイトボード、スライドの AI パネルで「自動適用」をオンにすると、開いているロックされていないページへの修正と新規ページの作成は即時に保存される（ほかのページへの変更は引き続き確認が必要）。適用済みの提案はワンクリックで取り消せ（編集は巻き戻し、新規作成は Trash に移る）、提案カードと AI が書き込んだページは報告できる。詳しくは [chat-flow.md](docs/architecture/chat-flow.md#ai-操控底座框架--各类型适配器158) を参照。
- **長いコンテキストとネイティブの自動圧縮**：
  - Claude は既定で `max_tokens: 128000`（思考と回答を含む）、1,000,000 トークンのコンテキスト。`compact-2026-01-12` ベータと `compact_20260112` を使う（公式の既定である入力 150,000 トークンで発動）。GPT-6 Luna は `context_management: [{type: "compaction"}]` をリクエストする（公式の既定の発動値をそのまま使う）。要約が発動すると追加の使用量が発生する。
  - どちらも前回の圧縮状態とそれ以降のすべてのテキスト履歴を送信し、最初の圧縮の前はすべてのテキスト履歴を送信する（30 件や過去の添付 120,000 文字での切り捨ては行わない。DeepSeek と Gemini 4 も同様にコンテキスト予算内ですべてのテキスト履歴を送信するが、過去の添付テキストは合計 120,000 文字までに制限される）。ファイル単位の抽出と過去の画像の制限は残る。`Message.providerContext` は provider と上流の model ごとに分けてサーバー側の圧縮状態を保存し、ブラウザには返さない。上流のハードリミットを超えた場合はエラーになる。リアルタイムのチャットは Batch API を呼び出さない。[OpenAI の圧縮](https://developers.openai.com/api/docs/guides/compaction)と [Claude の圧縮](https://platform.claude.com/docs/en/build-with-claude/compaction-threshold)を参照。
- **サーバー側のネイティブ Web 検索**：それぞれ OpenAI `web_search`、DeepSeek `deepseek_web_search`（`tool_choice` で強制指定できず、`"auto"` に固定。このモデルは `web_search` を無視する）、Anthropic `web_search_20250305`（`max_uses: 5`、既定の `"auto"`。`pause_turn` のときはネイティブブロックを保持して続行し、Notes ツールと合わせて上流への継続リクエストは最大 8 回）、Google Gemini `google_search`（DeepSeek と同じく `tool_choice` は `"auto"`）を使う。4 社の引用はいずれもクリック可能なリンクに変換して保存する。[DeepSeek の検索の説明](https://api-docs.deepseek.com/guides/web_search)と [Claude の検索の説明](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool)を参照。
- **各社の接続の詳細**：Claude は `ANTHROPIC_API_KEY` で `/v1/messages` を使う（サブスクリプションの課金とは別）。仕様は [Haiku の公式仕様](https://platform.claude.com/docs/en/models/haiku-5-5/overview)と [effort の説明](https://platform.claude.com/docs/en/build-with-claude/effort)を参照。コード実行 / 構造化出力は開放しておらず、PDF は共通のテキスト抽出を通し、思考ブロックは保存しない。Google Gemini 4 は `GEMINI_API_KEY` で `/v1/interactions`（`store: false`）を使い、ステートレスなツールループのために思考・検索の署名をサーバー側で保持し、インライン画像は 20 MB のリクエスト上限内に収まるよう最適化する。DeepSeek は `response.output_text.delta` に DSML / ツール結果のマーカーがないか検査し、該当した場合、ストリームの異常、空の回答はいずれも失敗として扱う。異常なテキストは以降のコンテキストに送らないが、元の記録は残す。

### アップロードの制限とファイルストレージ

チャットの入力欄でファイルを選んだり画像を貼り付けたりした時点で、数、種類、1 ファイルのサイズ、合計サイズを即時に検証し、サーバー側も同じ検証を再利用する。上限を超えた場合は一括で追加せず、元の添付とテキストを保ち、送信前にもう一度検証する。テキスト、Markdown、JSON、CSV、TSV、TXT、PDF、PNG / JPEG / WEBP 画像に対応する。

| 制限項目 | ルール |
| --- | --- |
| チャット 1 回あたりの添付数 | 画像とファイルを合わせて最大 **10 個**（枠は共用） |
| チャット 1 回あたりの添付サイズ | 1 ファイル ≤ **20 MiB**、合計 ≤ **100 MiB** |
| ワークスペースのページの添付 1 つ（ノートの画像 / ファイル、ホワイトボードとスライドの画像、カバー） | 1 つ ≤ **4 MiB** |
| ユーザーのファイルストレージ総容量 | ゲスト **100 MB** / ログイン無料 **500 MB** / Pro **10 GB**（`src/lib/usage-plans.ts` の `STORAGE_LIMITS`） |

- **プライベート Blob への直接アップロード**：ブラウザは `/api/uploads` からパス限定・サイズ限定・短時間有効の認証情報を受け取り、`@vercel/blob/client` でプライベート Blob に直接アップロードする。チャットと画像生成のリクエストは署名付きの添付参照（`uploads`）だけを送り、Vercel Function の 4.5 MB の受信リクエスト上限を回避する。アップロードは進捗を表示し、失敗時は状態を保って再試行できる。サーバー側は署名、所有、数、サイズを検証し、量を制限して読み取る。一時アップロードは読み取り後すぐ削除し、次のアップロードのついでに 2 時間を超えて残った一時 Blob を掃除する（1 回につき最大 3,000 個を確認）。過去の画像は元のパスに別途保存し、テキスト / PDF は抽出結果を保持する。
- **過去の画像へのアクセスとローカルのフォールバック**：`/api/attachments/[id]/image` で所有を検証した後、キャッシュなしで、画像 1 枚だけの 5 分間有効なプライベート Blob 読み取りリンクにリダイレクトする（4.5 MB のレスポンス上限を回避）。Blob を設定していないローカル開発では `/api/uploads/local` を使い、画像を直接返す（本番ではバイナリのフォールバックを無効化。旧 multipart クライアントは互換だが 4.5 MB の制限を受ける）。
- **Claude 向け画像のモデル用コピーの最適化**：元の画像は保持し（5 MiB 超でも送信可）、モデルに送るコピーだけを最適化する（必要に応じて JPEG への変換、画質の引き下げ、縦横比を保った縮小を行い、切り抜きはしない）。エンコード前の内部予算は 1 枚 ≤ 5 MiB、現在のメッセージ ≤ 10 MiB、現在と履歴の合計 ≤ 20 MiB で、履歴からは直近の最大 3 枚を復元し、上流の 32 MB の保護を維持する。UI には常時の案内を出さず、上限を超えたときに知らせる。
- **容量超過と回収**：すべてのチャット画像、生成画像、ワークスペースのページ内の画像とファイル（ノートの画像 / ファイル、ホワイトボードとスライドの画像）、カバーとページアイコン、アバター、設定のアイコン、AI 提案のサムネイルが合計で容量枠に数えられる。超過すると `413 storage_limit` を返し、使用量とログイン / アップグレードの案内を表示する（設定の「プラン」ページで使用済み容量を確認できる）。参照されなくなったファイルは約 1 週間後に遅延的に削除される（Cron なし）。[database.md](docs/architecture/database.md#storedfile) を参照。

### 画像ストレージ（Vercel Blob）

- 本番環境は `src/lib/storage.ts`（`@vercel/blob`）を通じてプライベート Vercel Blob に書き込む。パスの形式：`images/YYYY/MM/DD/<uuid>.<ext>`。
- 画像のバイナリは PostgreSQL に書き込まない。データベースは `imageStoragePath` と `StoredFile` の登録（所有者、サイズ、参照状態）だけを保存し、読み取り時は `/api/attachments/:id/image` で所有を検証する。
- ローカルで `BLOB_READ_WRITE_TOKEN` を設定していない場合は `NOTEFABLE_STORAGE_DIR` にフォールバックする。ローカルの `.env.local` に Blob トークンを設定すると、ファイルはその Blob Store に書き込まれ、このとき未参照ファイルの掃除は実行されない。ローカルのデータベースが本番のファイルを誤って削除するのを防ぐためである。
- Vercel Serverless は `/tmp` 以外が読み取り専用で、再起動で消えるため、本番では `BLOB_READ_WRITE_TOKEN` の設定が必須（未設定の場合は明確にエラーを出し、一時ディスクに黙って書き込むことはしない）。

---

## 利用上限と制約

### API の保護と利用上限

「日」は日本時間の 0 時にリセットされる。上限を超えると `429` を返し、失敗して何も届けられなかったリクエストは数えない。ページの保存や検索などに回数制限はない（セマンティック検索とインデックス作成で OpenAI の埋め込みを呼び出す回数は 1 人あたり 1 日各 200 回で、超えると検索は何も表示せずキーワードに戻る）。より細かいレート制限は Vercel のファイアウォール / ゲートウェイ層で設定できる。数値の定義は `src/lib/usage-plans.ts`、カウンターのテーブルは [database.md](docs/architecture/database.md#usagecounter) を参照。

| 利用者 | チャット（ページ AI アシスタント、Create page、図にするを含む。AI によるスライド生成はアウトラインと一式で各 1 回） | 画像生成（ワークスペースのノート / ホワイトボード / スライドの AI 画像生成を含む） | 報告（`REPORT_LIMITS`。回答と AI コンテンツで共用） |
| --- | --- | --- | --- |
| ゲスト（未ログイン） | 20 件 / 日（Cookie を消して枠を増やすのを防ぐため、同一ネットワークでの共有上限も別に設ける） | 10 枚 / 月 かつ 3 枚 / 日 | 10 回 / 日（未ログインは同一ネットワーク合計で 20 回 / 日） |
| ログイン無料 | 40 件 / 日 | 20 枚 / 月 かつ 5 枚 / 日 | 10 回 / 日 |
| Pro サブスクリプション | 2,000 件 / 請求期間 | 60 枚 / 請求期間 かつ 10 枚 / 日 | 10 回 / 日 |

ゲストが上限を超えると、入力欄の上にアニメーション付きのログイン案内が表示される。ログイン済みの無料ユーザーには、サブスクリプションが有効な場合にアップグレードの案内（`UpgradePrompt`）が表示される。閉じた後も上限超過の理由は残り、「視差効果を減らす」がオンのときはアニメーションを止める。

### 現在の制約

- AI との対話と個人の知識整理を対象とし、ノート 1 件（および任意でサブページ）、ホワイトボード、スライドを手動で公開読み取り専用 / 発表リンクとして発行できる。現時点でチーム協業やコメントの機能はない。Pro サブスクリプションは Stripe / Google Play / App Store の環境変数で有効になる（[billing.md](docs/architecture/billing.md) を参照）。
- モデルとサードパーティサービスの認証情報はサーバー側の環境変数でまとめて設定し、ブラウザには公開しない。
- 署名付きデバイス Cookie は、ブラウザごとの会話と添付を分けるためだけのもので、ログインやアクセス制御と同じではない。
- Google / メール認証コードによるログイン（Auth.js の JWT セッション。iOS には Apple でのログインもあり、そのアカウントは独立していて Google / メールのアカウントとは統合されない）は、デバイスをまたいでデータを取り戻すためのものである：初回ログインでは現在のデバイスの匿名データを紐づけ、既存のアカウントへのログインでは別のデバイスの匿名データを自動で統合しない。ログアウトすると新しい匿名の利用者に戻り、アカウントのデータは再ログインで取り戻せる。紐づけのルールは [database.md](docs/architecture/database.md#user) を参照。
- デプロイ先の URL が他人に知られる可能性がある場合、1 日の上限は 1 人あたりの消費しか抑えられない。本当のアクセス制御が必要なら、Vercel、リバースプロキシ、またはアプリケーション層で認証を追加すること。
- チャット、添付、コンテキストとして選んだページは、リクエストごとに対応する AI サービスへ送信される。セマンティック検索がオン（`OPENAI_API_KEY` を設定していて、オフにしていない）のときは、ページの新規作成、保存、読み込みなどの後に、ページのタイトルと本文（ホワイトボード / スライドは抽出したテキスト）も分割して OpenAI の埋め込み API に送ってインデックスを作り、検索語もそのリクエストの中で送る。利用時は、資料が属する組織のデータ取り扱い規定に従うこと。

---

## デプロイと技術スタック

### 技術スタック

- **フロントエンドとフルスタック**：Next.js 16 App Router · React 19 · Tailwind CSS v4
- **データとストレージ**：Prisma 7 · Neon PostgreSQL 18 · Private Vercel Blob
- **モデル API**：OpenAI Responses API / Images API · DeepSeek Responses API · Anthropic Messages API · Google Gemini Interactions API
- **デプロイと計測**：Vercel（GitHub `main` と連動して自動デプロイ）· `@vercel/analytics` · `@vercel/speed-insights`（`src/app/layout.tsx` で有効化済み。公開共有ページ `/s/…` とネイティブアプリに埋め込む編集ページ `/note-embed` からは送信しない）

### 本番デプロイの概要

> ソースリポジトリ、Vercel のプロジェクト名、ドメインは 2026-11-15 に確認した。データベースのリソース情報は以前の記録を引き継いでおり、実際の稼働状態は本番が正である。確認方法は [deployment.md](docs/architecture/deployment.md) を参照。

| 項目 | 設定 |
| --- | --- |
| ソースリポジトリ | GitHub `kakumine2001/NoteFable`（メインブランチ `main`） |
| アプリのホスティング | Vercel プロジェクト `notefable` · Next.js · Node.js 24.x · Region `iad1` |
| 本番ドメイン | `https://notefable.com`（紹介ページ）· `https://app.notefable.com`（ワークスペース）· `www.notefable.com`（メインドメインへ転送）· `notefable-kaku10.vercel.app` |
| データベース | Neon project `neon_db` · Region `aws-us-east-1` · PostgreSQL 18 · Branch `production` · DB `neondb` · Schema `notefable` |

Vercel の `iad1` と Neon の `aws-us-east-1` はどちらも米国東部にあり、ネットワーク遅延は妥当である。

---

## ローカル起動と設定

### ローカルでの起動

Node.js 24.x を使う（Vercel と同じ）。先に `.env` を用意してから、アプリを起動する。

現在の開発環境は Neon の独立ブランチ `local/notefable`（PostgreSQL 18、データベース `neondb`、スキーマ `notefable`）に接続しており、本番ブランチ `production` とは分離されている。ローカルの Docker PostgreSQL コンテナを起動する必要はない。

`.env` の接続例：

```bash
DATABASE_URL="postgresql://user:password@ep-...-pooler.us-east-1.aws.neon.tech/neondb?channel_binding=require&sslmode=require"
```

`DATABASE_URL` が開発ブランチを指していることを確認してから実行する：

```bash
npm ci
npm run prisma:generate
npm run prisma:migrate
npm run dev
```

既定のアクセス先：`http://localhost:3000`

> **トラブルシューティングのヒント**：
> - ページは開けるのに `/api/sessions` が `503 Database is unavailable.` を返すときは、ネットワーク接続、Neon ブランチの状態、接続先を確認する（ページが読み込めてもデータベースに接続できているとは限らない）。
> - アプリは `.env.local` の同名の変数を優先して読み、Prisma CLI は `dotenv/config` を通じて `.env` を読む。`DATABASE_URL` は `.env` またはプロセスの環境変数にまとめて置き、`.env.local` で別のデータベースに上書きしないこと。

### 環境変数

#### 基本・必須
```bash
DATABASE_URL="postgresql://user:password@host:5432/neondb?schema=notefable"
COOKIE_SECRET="replace-with-a-long-random-secret"
# 本番環境の画像ストレージに必須
BLOB_READ_WRITE_TOKEN="vercel_blob_rw_..."
```

#### ログイン認証（任意）
```bash
# Google ログイン（3 項目がそろうと有効。ドメイン分離後の OAuth コールバック：https://app.notefable.com/api/auth/callback/google）
AUTH_SECRET="replace-with-a-long-random-secret"
AUTH_GOOGLE_ID="....apps.googleusercontent.com"
AUTH_GOOGLE_SECRET="..."

# メール認証コードによるログインと回答報告のメール送信（本番では 3 項目がそろうと有効。AUTH_SECRET を共用。送信元ドメインは Resend での認証が必要）
RESEND_API_KEY="your-resend-sending-key"
EMAIL_FROM="NoteFable <login@your-verified-domain.example>"
```
production 以外の環境で送信用キーまたは送信元を設定していない場合、認証コードは開発サーバーのログにそのまま出力される。詳しくは [deployment.md](docs/architecture/deployment.md#邮箱验证码登录可选) と [database.md](docs/architecture/database.md#user) を参照。

#### AI モデルと任意の上書き
```bash
OPENAI_API_KEY="sk-..."
OPENAI_BASE_URL="https://api.openai.com/v1"
DEEPSEEK_API_KEY="sk-..."
DEEPSEEK_BASE_URL="https://api.deepseek.com"
ANTHROPIC_API_KEY="sk-ant-..."
ANTHROPIC_BASE_URL="https://api.anthropic.com"
GEMINI_API_KEY="AIza..."
GEMINI_BASE_URL="https://generativelanguage.googleapis.com"

# 任意のモデルとストレージの上書き
OPENAI_IMAGE_MODEL="gpt-image-2.6-sunburst"
OPENAI_TEXT_MODEL="gpt-6-luna"
DEEPSEEK_FLASH_MODEL="deepseek-flash"
ANTHROPIC_HAIKU_MODEL="claude-haiku-5-5"
GEMINI_HYDROGEN_MODEL="gemini-4-hydrogen"
GEMINI_NEON_MODEL="gemini-4-neon"
# どのモデルを提供するか（JSON 配列。形式は docs/architecture/deployment.md を参照）。未設定なら内蔵モデルをすべて使う
NOTEFABLE_MODELS='[{"id":"gpt-6-luna"},{"id":"claude-haiku-5-5"}]'
NOTEFABLE_STORAGE_DIR="data/storage"
```
内蔵モデルは `src/lib/models.ts` で定義している。サーバー側が `NOTEFABLE_MODELS` で提供リスト、表示名、上流のモデル名を制御し、Web、Android、iOS はいずれもサーバーから読み取る。

#### ドメイン分離と Pro サブスクリプション（任意）
```bash
# 公式サイトとワークスペースのドメイン分離（両方を設定すると notefable.com / app.notefable.com の振り分けが有効になる）
NEXT_PUBLIC_SITE_ORIGIN="https://notefable.com"
NEXT_PUBLIC_APP_ORIGIN="https://app.notefable.com"

# Stripe の Web サブスクリプション（3 項目がそろうとアップグレードを開放）
STRIPE_SECRET_KEY="sk_..."
STRIPE_PRICE_ID="price_..."
STRIPE_WEBHOOK_SECRET="whsec_..."

# Google Play のアプリ内サブスクリプション（最初の 2 項目がそろうと開放）
GOOGLE_PLAY_SERVICE_ACCOUNT_JSON="{...}"
GOOGLE_PLAY_PUSH_SERVICE_ACCOUNT="pubsub-push@..."
GOOGLE_PLAY_PUSH_AUDIENCE="https://app.notefable.com/api/billing/google/notify"
GOOGLE_PLAY_PACKAGE_NAME="com.kakumine.notefable"
GOOGLE_PLAY_PRODUCT_ID="notefable_pro"
```
iOS の Apple ログインと App Store のサブスクリプションには、別途 `AUTH_APPLE_*` / `APP_STORE_*` が必要。完全な説明は [deployment.md](docs/architecture/deployment.md) と [billing.md](docs/architecture/billing.md) を参照。

### データベースと Vercel へのデプロイ

```bash
npm run prisma:generate   # Prisma Client を生成
npm run prisma:migrate    # マイグレーションをデプロイ（内部では prisma migrate deploy だけを実行）
```

- **固定スキーマ**：`src/lib/database-url.ts`（`DATABASE_SCHEMA`）、`src/lib/prisma.ts`、`prisma.config.ts` はいずれも `schema` パラメータを `notefable` に固定し、Prisma の PostgreSQL adapter に明示的に渡す。
- **TLS とコネクションプール**：本番は Neon の pooled endpoint に接続する。Node ランタイムは旧来の `sslmode=prefer/require/verify-ca` を明示的に `verify-full` にして、pg 8 の証明書とホスト名の検証を保つ。明示的な `uselibpqcompat=true` とローカルの非 TLS はそのまま変えない。
- **安全上の境界**：本番では `prisma migrate deploy` だけを使う（Neon のコールドスタートによる瞬断には回数を限って再試行し、SQL / 認証 / スキーマのエラーは再試行しない）。`prisma db push` と `prisma migrate reset` の実行は厳禁。
- **Vercel のビルド**：Build Command は先に `npm run prisma:migrate` を実行してからアプリをビルドする。デプロイ前に `DATABASE_URL` など上記の環境変数がそろっていることを確認し、Preview 環境を本番データベースに向けないこと。

---

## 検証

```bash
npm run typecheck
npm run lint
npm test
npm run eval:scripted
npx prisma validate
```
