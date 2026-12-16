import { fmt, localizeSystemText, type Translate } from "@/lib/i18n/translate";

// システムが付け足した失敗文の位置と詳細。本文の言い回しから失敗を推測しない。
// activity JSON と SSE に残すので DB スキーマの変更は不要。以前のメタデータのない回答は原文で表示する。
export type FailureInfo = { offset: number; detail: string };

export function isFailureInfo(value: unknown): value is FailureInfo {
  const info = value as Partial<FailureInfo> | null;
  return !!info && typeof info === "object" && typeof info.offset === "number" && Number.isSafeInteger(info.offset) && info.offset >= 0 && typeof info.detail === "string";
}

export function failureText(detail: string, t?: Translate) {
  return t ? t("Request failed: {detail}", { detail: localizeSystemText(detail, t) })
    : fmt("Request failed: {detail}", { detail });
}

function hasFailureSuffix(content: string, failure?: FailureInfo): failure is FailureInfo {
  return isFailureInfo(failure) && content.slice(failure.offset) === failureText(failure.detail);
}

// The stream adds two line feeds before its error. Keep the answer's own
// whitespace, including Markdown line breaks, and any quoted error messages.
export function answerMarkdown(content: string, failure?: FailureInfo) {
  if (!hasFailureSuffix(content, failure)) return content;
  const prefix = content.slice(0, failure.offset);
  return prefix.endsWith("\n\n") ? prefix.slice(0, -2) : prefix;
}

export function localizeFailureText(content: string, t: Translate, failure?: FailureInfo) {
  if (!hasFailureSuffix(content, failure)) return content;
  return content.slice(0, failure.offset) + failureText(failure.detail, t);
}
