import "../../workspace.css";
import "../../motion.css";

// 公開共有ページ（/s/:token と /s/:token/p/:pageId）でもワークスペースと同じスタイルと順序で読み込む。
export default function PublicShareLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return children;
}
