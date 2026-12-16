// チャットの自前ツール（Notes など）を、プロバイダーに依存しない形で扱う共通部品。
// 各プロバイダーのループ（anthropic-messages.ts / responses-tool-loop.ts）はここを経由して実行する。

import { createHash } from "node:crypto";
import { logHarness, safeErrorFields } from "@/lib/harness-log";
import { msg } from "@/lib/i18n/translate";
import { isTransientError } from "@/lib/transient-errors";
import type { ToolOutcome, ToolOutcomeCode } from "@/lib/answer-stats";

export type ToolDefinition = { name: string; description: string; parameters: Record<string, unknown> };
// ツール結果に添える画像（ページの予覧）。base64 は data: を付けない本体。
export type ToolImage = { mimeType: "image/png" | "image/jpeg" | "image/webp"; base64: string };
// label は進捗表示用の短い説明。content がモデルへ返すツール結果の本文になる。
// events はモデルには見せず、画面へ流すだけの追加イベント（編集案など）。
// images は結果の本文と一緒にモデルへ返す画像（Claude は tool_result の image、OpenAI・DeepSeek は function_call_output の input_image）。
// code はうまくいかなかった理由の種類。ログの集計にだけ使い、モデルにも画面にも送らない。
// A terminal tool hands the final answer to the route. Never replay a dangling
// call in a compaction checkpoint or ask the model to narrate its result.
export type ToolRun = { finishAnswer?: boolean; hasDrafts?: boolean; content: string; isError?: boolean; label: string; sourceUrl?: string; events?: object[]; images?: ToolImage[]; code?: ToolOutcomeCode };
export type DraftRef = { noteId: string; version: number };
export type PendingDraft = DraftRef & { pageId?: string; kind: string };
export type ToolRunner = (name: string, input: unknown, readSignal?: AbortSignal, replacement?: DraftRef) => Promise<ToolRun>;
// argumentsError：引数が JSON として読めなかったときのパーサーの説明。ツールは実行せず、モデルに直させる。
export type ToolCall = { id: string; name: string; input: unknown; argumentsError?: string };

// The shared budget normally ends work on
// completion, a stalled sequence, or time/context pressure before this point.
// The count includes the final answer. An open draft can get one submit-only step.
export const MAX_TOOL_ROUNDS = 17;
export const MAX_TOOL_CALLS_PER_ROUND = 5;
// Independent reads can use a second wave without increasing concurrency.
export const MAX_READ_CALLS_PER_ROUND = 2 * MAX_TOOL_CALLS_PER_ROUND;
// 読むだけのツールの待ち時間の上限。超えたらエラー結果を返し、モデルに 1 度だけ試し直すか、それなしで答えさせる。
export const READ_TOOL_TIMEOUT_MS = 30_000;
// 1 回の回答で、ストリームの途中の一時的な失敗からラウンドを送り直してよい回数（全ラウンドの合計）。
export const MAX_ROUND_RETRIES = 2;
// 回答の期限（リクエストの開始から）。関数の上限（maxDuration = 300 秒）より前に終え、保存とタイトルの分を残す。
export const ANSWER_DEADLINE_MS = 270_000;
// 止められたあと（停止・期限・切断）に、実行中の提案のツールの終わりを待つのをやめる時刻（リクエストの開始から）。
// 過ぎたら読むのをやめて、あるものを保存する。関数の上限（maxDuration = 300 秒）まで、保存とタイトルの分を必ず残す。
export const SAVE_RESERVE_MS = 20_000;
export const DRAIN_CUTOFF_MS = 300_000 - SAVE_RESERVE_MS;
// 停止・切断のあとに、実行中の提案のツールを待つ上限（停止がすぐ効くように。Web は停止から 8 秒で自分から切る）。
export const STOP_DRAIN_GRACE_MS = 5_000;
// Start delivering results before the deadline. ToolBudget reserves a submission window for pending work.
export const WRAP_UP_MARGIN_MS = 60_000;
// Web 検索の回数の上限。1 回の要求ごと（Claude の max_uses・OpenAI の max_tool_calls）と、1 回の回答の合計
// （Claude は検索の続き（pause_turn）を、これに達したらツールなしのまとめにする）。
// Claude の max_uses は 1 ターン単位で、pause_turn の続きと tool_result だけの続き（Notes ツールのラウンド）も同じターンに数えられる。
export const MAX_WEB_SEARCHES_PER_REQUEST = 5;
export const MAX_WEB_SEARCHES_PER_ANSWER = 10;

// ツールなしのまとめの要求でもモデルがまだツールを求めたとき（実行はしない）の失敗文。
export const STEP_LIMIT_MESSAGE = msg("The AI needed more steps than one answer allows. Ask it to continue.");

// ツール引数の JSON 文字列を読み、読めなかった理由も返す。input は常にオブジェクト（壊れていれば {}）にして、
// Claude の tool_use をそのまま送り返せるようにする。
export function readToolArguments(raw: unknown): { input: unknown; error?: string } {
  let value: unknown;
  try {
    value = typeof raw === "string" ? JSON.parse(raw || "{}") : raw === undefined ? {} : raw;
  } catch (error) {
    return { input: {}, error: (error instanceof Error ? error.message : "invalid JSON").slice(0, 200) };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) return { input: value };
  return { input: {}, error: "the arguments must be a JSON object" };
}

// Responses API（OpenAI・DeepSeek）の function_call_output.output。画像があれば本文と画像の配列にする。
export function toResponsesToolOutput(run: ToolRun): string | object[] {
  if (!run.images?.length) return run.content;
  return [
    { type: "input_text", text: run.content },
    ...run.images.map((image) => ({ type: "input_image", image_url: `data:${image.mimeType};base64,${image.base64}` })),
  ];
}

// Messages API（Claude）の tool_result.content。画像があれば本文と画像のブロックの配列にする。
export function toAnthropicToolContent(run: ToolRun): string | object[] {
  if (!run.images?.length) return run.content;
  return [
    { type: "text", text: run.content },
    ...run.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.base64 } })),
  ];
}

// Interactions API（Gemini）の function_result.result。本文と画像（あれば）を Content ブロック配列で返す。
export function toGeminiToolResult(run: ToolRun): object[] {
  return [
    { type: "text", text: run.content },
    ...(run.images ?? []).map((image) => ({ type: "image", mime_type: image.mimeType, data: image.base64 })),
  ];
}

// 会話の文脈（圧縮のチェックポイント）に保存するツール結果。予覧の画像は保存しない（モデルはその回で見ている）。
export function storedToolText(run: ToolRun): string {
  if (!run.images?.length) return run.content;
  return `${run.content}\n\n[${run.images.length === 1 ? "The preview image is" : "The preview images are"} not kept in the conversation history.]`;
}

// Canonicalize object keys only. Array order matters for edits and selections.
export function callKey(call: ToolCall) {
  const input = call.argumentsError ?? JSON.stringify(call.input, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  return createHash("sha256").update(call.name).update("\0").update(input ?? "").digest("hex");
}

// 読むだけのツール。並列に実行し、時間切れと「停止」で待つのをやめる。
// それ以外（propose_* など、提案を作るツール）は 1 つずつ順に実行し、時間切れにせず、実行中なら停止でも待つ
// （作った提案が回答とカードに届くように）。待つ上限は chat route が決め、過ぎたら提案のツールも新しく保存・適用しない。
export function isReadOnlyTool(name: string) {
  return /^(?:search_|list_|read_|preview_)/.test(name);
}

const toolFailed = (call: ToolCall, error: unknown): ToolRun => {
  const transient = isTransientError(error);
  // 引数やページの本文は書かない（利用者の私的なデータ）。ツール名と例外の種類だけ。
  logHarness("chat.tool_threw", { tool: call.name, transient, ...safeErrorFields(error) }, "error");
  return {
    content: transient
      ? "A temporary server error occurred; you may call this tool once more, then tell the user if it fails again."
      : "The tool failed. Tell the user it could not be completed.",
    isError: true,
    label: msg("Tool failed"),
    code: transient ? "transient" : "threw",
  };
};

const skipped = (content: string, code: ToolOutcomeCode): ToolRun => ({ content, isError: true, label: msg("Skipped tool call"), code });

// 読むだけのツールを、時間切れと停止で打ち切る。打ち切ったあとに終わった結果は使わない。
function raceReadTool(start: (readSignal: AbortSignal) => Promise<ToolRun>, signal: AbortSignal | undefined, timeoutMs: number): Promise<ToolRun> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let settled = false;
    const finish = (result: ToolRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    // 同じタイマーで結果を確定してから読み取りを止める。遅れた画像が次の試行の予算を消費しないようにする。
    const cancel = (result: ToolRun) => {
      finish(result);
      controller.abort();
    };
    const onAbort = () => cancel(skipped("The answer was stopped before this tool finished.", "stopped"));
    const timer = setTimeout(() => cancel({
      content: `The tool did not finish within ${Math.round(timeoutMs / 1000)} seconds. You may call it once more, or answer without it.`,
      isError: true,
      label: msg("Tool timed out"),
      code: "timeout",
    }), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    void start(controller.signal).then(finish);
  });
}

// 1 ラウンドの呼び出しを実行し、結果を呼び出し順で返す。
// ・読むだけのツールは並列、提案を作るツールは順に 1 つずつ（同じページへの自動適用が食い違わないように）
// ・まったく同じ呼び出し（名前と引数が同じ）は 1 回だけ実行し、2 つ目以降には短い注記だけを返す
// ・引数が JSON として読めない呼び出しは実行せず、直して送り直すように返す
// 途中経過は notefable.tool イベントとして送り、chat-activity.ts が表示用に変換する。
// outcomes を渡すと、呼び出しごとの結果（名前・成否・理由の種類・かかった時間）を足す（ログ用。引数は入れない）。
export async function runToolCalls(
  calls: ToolCall[],
  runTool: ToolRunner,
  send: (event: object) => void,
  { signal, readTimeoutMs = READ_TOOL_TIMEOUT_MS, outcomes, pending = [], readUntil, submitOnly, committed, repairIndex }: {
    signal?: AbortSignal; readTimeoutMs?: number; outcomes?: ToolOutcome[]; pending?: PendingDraft[];
    readUntil?: number; submitOnly?: boolean; committed?: ReadonlySet<string>; repairIndex?: number;
  } = {},
): Promise<ToolRun[]> {
  const record = (call: ToolCall, run: ToolRun, ms: number) => {
    outcomes?.push({ name: call.name, ok: !run.isError, ...(run.isError ? { code: run.code ?? "error" } : {}), ms });
  };
  const execute = async (call: ToolCall, readOnly: boolean, replacement?: DraftRef): Promise<ToolRun> => {
    const timeout = Math.min(readTimeoutMs, (readUntil ?? Infinity) - Date.now());
    if (readOnly && timeout <= 0) {
      const run = skipped("There is no time for another read. Use the available results.", "timeout");
      record(call, run, 0);
      return run;
    }
    // Clients count generic tool events as page reads.
    const image = call.name === "generate_image";
    const web = call.name === "read_webpage";
    const item = { type: "web_search_call", id: `webpage-${call.id}` };
    if (web) send({ type: "response.output_item.added", item });
    else if (!image) send({ type: "notefable.tool", id: call.id, name: call.name, status: "running" });
    const startedAt = Date.now();
    const start = async (readSignal?: AbortSignal): Promise<ToolRun> => {
      if (call.argumentsError !== undefined) return {
        content: `Your arguments were not valid JSON (${call.argumentsError}). Send the call again with valid JSON.`,
        isError: true, label: msg("Invalid tool arguments"), code: "invalid_args",
      };
      try {
        return replacement
          ? await runTool(call.name, call.input, readSignal, replacement)
          : await runTool(call.name, call.input, readSignal);
      } catch (error) {
        return toolFailed(call, error);
      }
    };
    const raw = readOnly ? await raceReadTool(start, signal, timeout) : await start();
    record(call, raw, Date.now() - startedAt);
    // 壊れたサロゲート（単独の \uD800 など）は上流の JSON で弾かれることがあるので、送る前に直す。
    const result = { ...raw, content: raw.content.toWellFormed() };
    if (web) {
      const url = result.sourceUrl;
      send({ type: "response.output_item.done", item: url
        ? { ...item, status: "completed", action: { type: "open_page", url } }
        : { ...item, status: "failed" } });
      if (url) send({ type: "response.output_text.annotation.added", annotation: { type: "url_citation", url } });
    } else if (!image) send({ type: "notefable.tool", id: call.id, name: call.name, status: "done", label: result.label });
    for (const event of result.events ?? []) send(event);
    return result;
  };

  const waiting: Array<() => void> = [];
  let activeReads = 0;
  const read = async (call: ToolCall) => {
    if (activeReads === MAX_TOOL_CALLS_PER_ROUND) await new Promise<void>(resolve => waiting.push(resolve));
    else activeReads++;
    try {
      return await execute(call, true);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else activeReads--;
    }
  };

  const results: Promise<ToolRun>[] = [];
  const limit = calls.every(call => isReadOnlyTool(call.name)) ? MAX_READ_CALLS_PER_ROUND : MAX_TOOL_CALLS_PER_ROUND;
  const keys = calls.map(callKey);
  // A successful image call ends the whole answer. Do not silently pick one
  // of several different requests. Identical duplicates still run only once.
  const imageIndex = calls.findIndex(call => call.name === "generate_image");
  const mixedImages = imageIndex >= 0 && keys.some(key => key !== keys[imageIndex]);
  const firstIndex = new Map<string, number>();
  // Reads of an edited target must see the preceding write, including
  // submit/undo of a draft. Other pages remain independent.
  const latestWrite = new Map<string, { index: number; job: Promise<ToolRun> }>();
  let writes: Promise<unknown> = Promise.resolve();
  let paired = -1;
  calls.forEach((call, index) => {
    if (paired === index) return;
    const readOnly = isReadOnlyTool(call.name);
    const target = (call.input as { noteId?: unknown } | null)?.noteId;
    const noteId = typeof target === "string" ? target.trim().slice(0, 200) : undefined;
    const prior = readOnly && noteId ? latestWrite.get(noteId) : undefined;
    const key = prior ? keys[index] + "/" + prior.index : keys[index];
    const skip = (content: string, code: ToolOutcomeCode) => {
      const result = skipped(content, code);
      record(call, result, 0);
      results.push(Promise.resolve(result));
    };
    if (index >= limit) return skip(`Too many tool calls in one turn. Call at most ${limit} tools in this batch.`, "too_many");
    if (repairIndex !== undefined && index !== repairIndex) {
      return skip("Only one correction to the failed edit was available. This call did not run.", "reserved");
    }
    if (call.name === "generate_image" && mixedImages) {
      return skip("Finish other tools first, then call generate_image alone, once, with one prompt and the full accompanying answer.", "invalid_args");
    }
    if (submitOnly && (call.name !== "finish_page_draft" || (call.input as { action?: unknown } | null)?.action !== "submit")) {
      return skip("Only submission of checked drafts was available. No change was made.", "reserved");
    }
    if (committed?.has(key)) {
      return skip("That exact change was already delivered. Use the earlier proposal result. Do not repeat it.", "duplicate");
    }
    const first = firstIndex.get(key);
    if (first !== undefined) {
      // 同じ結果をもう一度送ると文脈が倍になるので、注記だけにする。画面の途中経過にも出さない。
      results.push(results[first].then((run) => {
        outcomes?.push({ name: call.name, ok: !run.isError, code: "duplicate", ms: 0 });
        return {
          content: "This call is identical to an earlier call in this step, so it ran only once; use that call's result.",
          isError: run.isError, code: "duplicate",
          label: run.label,
        };
      }));
      return;
    }
    firstIndex.set(key, index);
    if (readOnly || call.argumentsError !== undefined) {
      const run = () => readOnly ? read(call) : execute(call, false);
      results.push(prior ? prior.job.then(run) : run());
      return;
    }

    // A discard followed by a replacement of this page is one operation.
    // Don't execute the discard half alone if the replacement is skipped.
    const input = call.input as { action?: unknown; version?: unknown } | null;
    const draft = pending.find(d => d.noteId === noteId);
    const next = calls[index + 1];
    const edit = next?.input as { noteId?: unknown; draft?: unknown } | null;
    const replacement = call.name === "finish_page_draft" && input?.action === "discard" &&
      draft?.pageId && draft.version === input.version && next?.name === `propose_${draft.kind}_edit` &&
      (next.argumentsError || (edit?.draft === true && typeof edit.noteId === "string" && draft.pageId === edit.noteId.trim().slice(0, 200)));
    const queue = (item: ToolCall, previous?: DraftRef) => {
      const job = writes.then(() => {
        if (!signal?.aborted) return execute(item, false, previous);
        const run = skipped("The answer was stopped before this tool ran.", "stopped");
        record(item, run, 0);
        return run;
      });
      writes = job;
      if (noteId) latestWrite.set(noteId, { index, job });
      if (draft?.pageId) latestWrite.set(draft.pageId, { index, job });
      return job;
    };
    if (replacement) {
      if (index + 1 >= limit || next.argumentsError || firstIndex.has(keys[index + 1]) || committed?.has(keys[index + 1])) {
        return skip("The replacement could not run. The previous draft was kept.", "replacement_failed");
      }
      // Both provider call IDs need results, but only the replacement is
      // allowed to mutate the session. The engine rechecks ID and version.
      paired = index + 1;
      const job = queue(next, { noteId: draft.noteId, version: draft.version });
      results.push(job.then(result => {
        const run = result.isError
          ? skipped("The replacement did not discard the previous draft. Use the current open draft ID and version to continue.", "replacement_failed")
          : { content: "Replaced the previous draft. Use the new draft ID and version.", label: msg("Discarded") };
        record(call, run, 0);
        return run;
      }));
      firstIndex.set(keys[index + 1], index + 1);
      results.push(job);
      return;
    }
    results.push(queue(call));
  });
  return Promise.all(results);
}
