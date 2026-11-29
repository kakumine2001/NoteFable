import type { Metadata } from "next";
import { NoteEmbed } from "@/components/note-embed";
import { EARLY_PAGE_SCRIPT } from "@/lib/early-page";

export const metadata: Metadata = {
  title: "NoteFable",
  robots: { index: false, follow: false },
};

// Android アプリが WebView に載せるノートのエディターだけの画面（/note-embed?page=<id>）。言語ごとの静的なページで、
// どの言語を出すかは src/proxy.ts が決める（アプリは ?lang= で指定できる）。開くノートはブラウザ側で URL から読む。
export default function NoteEmbedPage() {
  // 開くページの本文は、JS の本体を待たずに取り始める（src/lib/early-page.ts）。
  return <>
    <script dangerouslySetInnerHTML={{ __html: EARLY_PAGE_SCRIPT }} />
    <NoteEmbed />
  </>;
}
