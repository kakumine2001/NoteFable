# NoteFable · Local web setup

[English](#english) · [简体中文](#简体中文) · [日本語](#日本語)

## English

Use Node.js 24.x and a dedicated PostgreSQL database or Neon branch for development. **Never run these steps against production.** Migrations write to the `notefable` schema regardless of the schema in the URL.

Set `DATABASE_URL` in your shell to the development connection string. The app and Prisma CLI also read the root `.env`, but the pre-migration schema check only sees exported variables. Avoid a conflicting `.env.local`.

For local development, you can set your own random `COOKIE_SECRET` for signing cookies. Leave `BLOB_READ_WRITE_TOKEN` unset to store files locally in `data/storage/` by default.

Confirm that the URL points to the development database, then run these commands from the repository root.

```sh
npm ci
npm run prisma:generate
npm run prisma:migrate
npm run dev -- --hostname 127.0.0.1
```

Open [the local workspace](http://127.0.0.1:3000/app). Create a note, wait for it to save, then reload. This works without signing in or configuring AI. If `/api/sessions` returns 503, check the database URL, network, and migration status.

For a production build running locally, use HTTPS. Some browsers drop the secure device cookie over HTTP, so a chat may disappear on reload or saving an answer may return “Session not found.”

For AI chat, configure the [provider’s API key](architecture/deployment.md#environment-variable-categories) on the server and select a matching model. Setting `OPENAI_API_KEY` also enables semantic search by default, which can send page text and search queries to OpenAI. Set `NOTEFABLE_SEMANTIC_SEARCH=false` to disable it.

## 简体中文

使用 Node.js 24.x，准备独立的开发用 PostgreSQL 数据库或 Neon 分支。**不要连接生产库。** 不管连接地址里写了什么 schema，迁移都会写入 `notefable`。

在终端中将开发库连接地址设为环境变量 `DATABASE_URL`。应用和 Prisma CLI 也会读取仓库根目录的 `.env`，但迁移前的 schema 检查只读取进程环境变量。避免在 `.env.local` 里配置不同的地址。

本地开发时，可用随机生成的 `COOKIE_SECRET` 给 Cookie 签名。不设置 `BLOB_READ_WRITE_TOKEN` 时，文件默认保存在本地 `data/storage/`。

确认连接的是开发库后，在仓库根目录执行以下命令。

```sh
npm ci
npm run prisma:generate
npm run prisma:migrate
npm run dev -- --hostname 127.0.0.1
```

打开[本地工作区](http://127.0.0.1:3000/app)，新建一篇笔记，等保存后刷新，确认内容还在。这个步骤无需登录或配置 AI。如果 `/api/sessions` 返回 503，检查数据库地址、网络和迁移状态。

本地测试生产构建时请使用 HTTPS。部分浏览器通过 HTTP 访问时不会保存安全设备 Cookie，导致刷新后看不到会话，或保存回答时提示找不到会话。

要用 AI 聊天，在服务端配置[服务商密钥](architecture/deployment.md#environment-variable-categories)，再选择对应的模型。配置 `OPENAI_API_KEY` 还会默认开启语义搜索，页面文字和搜索词可能会发给 OpenAI。设置 `NOTEFABLE_SEMANTIC_SEARCH=false` 即可关闭语义搜索。

## 日本語

Node.js 24.x と、開発専用の PostgreSQL データベースか Neon ブランチを用意する。**本番データベースには接続しない。** 接続先の URL でどのスキーマを指定しても、マイグレーションの書き込み先は `notefable` になる。

シェルの環境変数 `DATABASE_URL` に開発用の接続文字列を設定する。アプリと Prisma CLI はリポジトリ直下の `.env` も読むが、マイグレーション前のスキーマチェックはプロセスの環境変数だけを参照する。`.env.local` に別の接続先を設定しない。

開発用の `COOKIE_SECRET` にランダムな値を設定すると、Cookie の署名に使われる。`BLOB_READ_WRITE_TOKEN` を設定しなければ、ファイルは既定でローカルの `data/storage/` に保存される。

接続先が開発用データベースであることを確認し、リポジトリ直下で次のコマンドを実行する。

```sh
npm ci
npm run prisma:generate
npm run prisma:migrate
npm run dev -- --hostname 127.0.0.1
```

[ローカルのワークスペース](http://127.0.0.1:3000/app)でノートを作り、保存後に再読み込みして内容が残っているか確認する。ここまではログインも AI の設定も不要。`/api/sessions` が 503 を返す場合は、接続先の URL、ネットワーク、マイグレーションの状況を確認する。

本番ビルドをローカルで試すときは HTTPS を使う。HTTP ではブラウザによって端末識別用の Secure Cookie が保存されず、再読み込み後に会話が見えなくなったり、回答の保存時に会話が見つからなくなったりする。

AI とチャットするには、サーバー側で[利用するサービスの API キー](architecture/deployment.md#environment-variable-categories)を設定し、対応するモデルを選ぶ。`OPENAI_API_KEY` を設定すると、既定で意味検索も有効になり、ページのテキストや検索語が OpenAI に送られることがある。`NOTEFABLE_SEMANTIC_SEARCH=false` で意味検索を無効にできる。

## Checks · 校验 · 動作確認

```sh
npm run typecheck
npm run lint
npm test
npm run eval:scripted
npx prisma validate
```
