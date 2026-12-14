import type { Metadata } from "next";
import "../../globals.css";
import "../../motion.css";
import { buildEarlyWorkspaceScript } from "@/lib/early-workspace";
import { resolveAssistantMarkdownChunks } from "@/lib/early-workspace-chunks";

// ワークスペースのホスト（本番では app.notefable.com）だけで PWA マニフェスト（share_target）を配る。
// 紹介サイト（notefable.com）からインストールされると Service Worker の無いホストへ共有 POST が届いてしまうため、ルートには置かない。
export const metadata: Metadata = {
  manifest: "/manifest.webmanifest",
};

// 識別子を確立する最初の 1 本（GET /api/sessions）と ?view=pages の一覧は、JS の本体を待たずに取り始める（src/lib/early-workspace.ts）。
// 静的なまま配る（Cookie もリクエストヘッダーも読まない）。スクリプトは文字列の定数だけで、利用者ごとの値は入らない。
export default function WorkspaceLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const earlyScript = buildEarlyWorkspaceScript(resolveAssistantMarkdownChunks());
  return <>
    <script dangerouslySetInnerHTML={{ __html: earlyScript }} />
    {children}
  </>;
}
