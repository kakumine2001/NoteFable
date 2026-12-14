import { useEffect, useSyncExternalStore, type ComponentType } from "react";

// 回答の Markdown の描き手（react-markdown・GFM・コードの色付けと数式の読み込み口。assistant-markdown-body.tsx）は大きいので、
// /app の最初の読み込みには入れず、ここから別の断片として読む。空の新しいチャットでは使わないので、描画のあとの空き時間に先読みする。
// 読み込みが済む前に回答を出すことになったら、会話の一覧（workspace-message-list.tsx）は少しのあいだ描くのを待ち、
// 生成中の回答は途中経過のまま待つ（書きかけの記号を見せない）。待てる時間を過ぎた・読めなかった・オフラインのときは、
// 記号を外した読める文字（assistant-markdown.tsx の PlainAnswer）で出し、読み込みが済んだら描き直す。

export type AssistantMarkdownProps = {
  content: string;
  // true（既定）: チャットの回答。"dollars": ノートの履歴プレビュー（$ の数式だけ）。false: 数式として読まない。
  math?: boolean | "dollars";
};

// ready: 描き手がある。loading: 読み込み中（まだ待てる）。fallback: 読めなかった・待てる時間を過ぎた・オフライン（記号を外した文字で出す）。
export type AssistantMarkdownStatus = "ready" | "loading" | "fallback";

// 回答の高さが、メッセージの追加以外の理由で変わったときに window へ投げるイベント。
export const ANSWER_RESIZED_EVENT = "notefable:answer-resized";

// 回答を出すのに描き手を待つ最長の時間。これを過ぎたら記号を外した文字で出す（検索結果への移動が待つ 4 秒より短く）。
export const ASSISTANT_MARKDOWN_PATIENCE_MS = 3000;

// 履歴プレビューの表セル内の数式にある | を、GFM のセル分割から守るための一時文字。remark-math が数式ノードにした直後に | へ戻す。
export const PREVIEW_MATH_PIPE = "";

export function remarkRestorePreviewMathPipes() {
  type MdastNode = { type?: string; value?: string; data?: { hChildren?: { value?: string }[] }; children?: MdastNode[] };
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if ((node.type === "inlineMath" || node.type === "math") && typeof node.value === "string" && node.value.includes(PREVIEW_MATH_PIPE)) {
        node.value = node.value.replaceAll(PREVIEW_MATH_PIPE, "|");
        node.data?.hChildren?.forEach((child) => {
          if (typeof child.value === "string") child.value = child.value.replaceAll(PREVIEW_MATH_PIPE, "|");
        });
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}

type AssistantMarkdownModule = { AssistantMarkdownBody: ComponentType<AssistantMarkdownProps> };
let bodyImporterForTests: (() => Promise<AssistantMarkdownModule>) | null = null;
let body: ComponentType<AssistantMarkdownProps> | null = null;
let loading: Promise<void> | null = null;
// 打包の実行時は一度失敗した断片を覚えていて、同じページの中では取り直せない（lazy-ui.tsx と同じ）。失敗したら再読み込みまで記号を外した文字で出す。
let failed = false;
let patienceOver = false;
let patienceTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getAssistantMarkdownStatus(): AssistantMarkdownStatus {
  if (body) return "ready";
  return failed || patienceOver ? "fallback" : "loading";
}

// 描き手の断片が評価されたときに呼ばれる（断片が自分で登録する。ノートの AI パネルなど、断片を一緒に読む画面はすぐ描ける）。
export function provideAssistantMarkdownBody(component: ComponentType<AssistantMarkdownProps>) {
  if (body) return;
  body = component;
  if (patienceTimer !== null) clearTimeout(patienceTimer);
  patienceTimer = null;
  emit();
}

export function peekAssistantMarkdownBody() {
  return body;
}

// 読み込みを始める（会話を出す・回答が来るのが確かなとき）。
export function loadAssistantMarkdown() {
  if (typeof window === "undefined" || body || loading || failed) return;
  const load = bodyImporterForTests ? bodyImporterForTests() : import("@/components/assistant-markdown-body");
  loading = load.then(
    (mod) => provideAssistantMarkdownBody(mod.AssistantMarkdownBody),
    () => {
      loading = null;
      failed = true;
      if (patienceTimer !== null) clearTimeout(patienceTimer);
      patienceTimer = null;
      emit();
    },
  );
}

// 見込みの先読み。空き時間に scheduleIdleTask から呼ぶ（省データ・低速回線では呼ばれない）。オフラインでは始めない。実際に要るときは上の 2 つが読む。
export function preloadAssistantMarkdown() {
  if (typeof window === "undefined" || body || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
  loadAssistantMarkdown();
}

// 回答の本文を今出したい。読み込みを始め、待てる時間を数え始める。オフラインなら断片は届かないので待たない。
export function requireAssistantMarkdown() {
  if (typeof window === "undefined" || body) return;
  loadAssistantMarkdown();
  if (failed || patienceOver || patienceTimer !== null) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    patienceOver = true;
    emit();
    return;
  }
  patienceTimer = setTimeout(() => {
    patienceTimer = null;
    if (body) return;
    patienceOver = true;
    emit();
  }, ASSISTANT_MARKDOWN_PATIENCE_MS);
}

// サーバーの描画と、それを引き継ぐ最初の描画（hydration）では常に「読み込み中」とする（サーバー側で断片が評価されていても食い違わない）。
const getServerStatus = (): AssistantMarkdownStatus => "loading";

// 描き手の状態。needed（本文のある回答を出す）なら読み込みと待ち時間を始める。
export function useAssistantMarkdownStatus(needed: boolean): AssistantMarkdownStatus {
  const status = useSyncExternalStore(subscribe, getAssistantMarkdownStatus, getServerStatus);
  useEffect(() => {
    if (needed && status !== "ready") requireAssistantMarkdown();
  }, [needed, status]);
  return status;
}

// 会話を開くリンク（?chat=、再読み込みを含む）で来たときは、ページの読み込みと同時に取りに行く。
// 端末に残した会話は描画の直後に出るので、空き時間まで待つと間に合わない。
if (typeof window !== "undefined" && typeof location !== "undefined" && /[?&]chat=/.test(location.search)) {
  loadAssistantMarkdown();
}

// テスト用：読み込み中の断片を待つ。
export async function ensureAssistantMarkdownForTests() {
  loadAssistantMarkdown();
  await loading;
}

// テスト用：断片の動的 import を差し替える（Vitest の非同期 vi.mock ファクトリが再入で実ファイルへ落ちるのを防ぐ）。
export function setAssistantMarkdownImporterForTests(importer: (() => Promise<AssistantMarkdownModule>) | null) {
  bodyImporterForTests = importer;
}

// テスト用：状態を最初に戻す。
export function resetAssistantMarkdownForTests() {
  body = null;
  loading = null;
  failed = false;
  patienceOver = false;
  if (patienceTimer !== null) clearTimeout(patienceTimer);
  patienceTimer = null;
}
