import { CalendarDays, Lightbulb, ListChecks, TextQuote } from "lucide-react";
import { useEffect } from "react";
import { Mascot } from "@/components/mascot";
import { WorkspaceSwitch, type WorkspaceView } from "@/components/workspace-nav";
import { useT } from "@/components/i18n-provider";
import { preloadAssistantMarkdown } from "@/lib/assistant-markdown-loader";
import type { CharacterState } from "@/lib/characters";
import { scheduleIdleTask } from "@/lib/idle-preload";
import { msg } from "@/lib/i18n/translate";

// スマホのホーム画面では、上端に Chat / Notes の切替を出し、左揃えの見出し行の横に AI キャラクターを並べる（会話を始めると空状態ごと消える）。
// パソコン幅では見出しの上に選んだ AI キャラクターを中央揃えで置く。state に応じて待機・入力中・思考・エラーなどを表現する。
// loading（開いた会話の履歴を読んでいるあいだ）は絵を出さず、場所だけ空けておく。
export function EmptyConversation({ title, hasDraft, characterState, loading, onWorkspaceChange }: {
  title?: string;
  hasDraft: boolean;
  characterState?: CharacterState;
  loading: boolean;
  onWorkspaceChange: (view: WorkspaceView) => void;
}) {
  const t = useT();
  // 最初の回答が届く前に、回答の Markdown の描き手を描画のあとの空き時間に読んでおく（/app の最初の読み込みには入れていない）。
  useEffect(() => scheduleIdleTask(preloadAssistantMarkdown), []);
  return (
    <>
      <div className="notion-home-switch lg:hidden"><WorkspaceSwitch view="chat" onChange={onWorkspaceChange} /></div>
      <header className="notion-page-title notion-empty-title motion-page-enter">
        <div className="nf-empty-heading">
          <div className="nf-mascot-stage">
            {!loading && <Mascot state={characterState ?? (hasDraft ? "typing" : "idle")} lookDown={hasDraft} />}
          </div>
          <h1>{title ?? t("New chat")}</h1>
        </div>
        <p>{t("Ask a question, work through your Workspace, or bring in a file.")}</p>
      </header>
    </>
  );
}

// 書き出しの候補。押すと入力欄にその書き出しが入り、続きを打てる。
const STARTERS = [
  { icon: Lightbulb, label: msg("Explain a concept"), text: msg("Explain this in simple terms:") },
  { icon: ListChecks, label: msg("Quiz me"), text: msg("Quiz me on this topic:") },
  { icon: TextQuote, label: msg("Summarize key points"), text: msg("Summarize the key points of:") },
  { icon: CalendarDays, label: msg("Make a study plan"), text: msg("Make a study plan for:") },
];

// 半角のコロンで終わる言語（英語）は、続きを打ちやすいよう空白を足す。全角の「：」には足さない。
function starterText(text: string) {
  return text.endsWith(":") ? `${text} ` : text;
}

// 空の会話の入力欄の下に並べる（パソコンの幅だけ。スマホは入力欄が画面の下端にあるので出さない）。
// 文字を打ち始めたら消すが、場所は残す（入力欄が上下に動かないように）。
export function StarterPrompts({ hidden, onPick }: { hidden: boolean; onPick: (text: string) => void }) {
  const t = useT();
  return (
    <ul className="nf-starters notion-page-column" data-hidden={hidden || undefined} inert={hidden}>
      {STARTERS.map(({ icon: Icon, label, text }, index) => (
        <li key={label} style={{ "--i": index } as React.CSSProperties}>
          <button type="button" onClick={() => onPick(starterText(t(text)))}><Icon size={15} aria-hidden="true" /><span>{t(label)}</span></button>
        </li>
      ))}
    </ul>
  );
}
