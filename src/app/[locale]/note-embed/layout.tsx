import "../../workspace.css";
import "../../motion.css";

// 埋め込みエディター（/note-embed）だけでワークスペースのスタイルを読み込む。
// Cookie やリクエストヘッダーは読まず、静的なレイアウトのまま保つ。
export default function NoteEmbedLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return children;
}
