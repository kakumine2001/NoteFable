import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EvalReport, EvalRunResult } from "./types";

// ライブ評価の結果を JSON と Markdown 要約表として evals/results/ へ書き出す。

export function formatReportTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function avg(values: number[]): string {
  if (!values.length) return "-";
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  return mean >= 100 ? String(Math.round(mean)) : mean.toFixed(1);
}

function formatPassRate(runs: EvalRunResult[]): string {
  if (!runs.length) return "N/A";
  const passed = runs.filter((r) => r.passed).length;
  const pct = Math.round((passed / runs.length) * 100);
  return `${passed}/${runs.length} (${pct}%)`;
}

// ケース × モデル別の通過率・ラウンド数・ツール回数・トークン・遅延を Markdown 表にする。
export function renderMarkdownReport(report: EvalReport): string {
  const timedOutOrErrored = report.runs.filter((r) => Boolean(r.error)).length;
  const lines: string[] = [
    `# NoteFable AI Eval Report (${report.generatedAt})`,
    "",
    `- Mode: \`${report.mode}\``,
    `- Models: ${report.models.map((m) => `\`${m}\``).join(", ")}`,
    `- Repetitions per case/model: ${report.repeat}`,
    `- Web search default: panel cases \`off\`, Chats cases \`auto\` (matches production Web/Android/iOS clients; per-case override supported)`,
    `- Total runs: ${report.runs.length} (${report.runs.filter((r) => r.passed).length} passed${timedOutOrErrored ? `, ${timedOutOrErrored} timed out / errored` : ""})`,
    "",
    "## Pass Rate Matrix (Case × Model)",
    "",
    `| Case | Category | ${report.models.join(" | ")} | Notes |`,
    `| --- | --- | ${report.models.map(() => "---").join(" | ")} | --- |`,
  ];

  for (const c of report.cases) {
    const cells = report.models.map((model) => {
      const runs = report.runs.filter((r) => r.caseId === c.id && r.model === model);
      return formatPassRate(runs);
    });
    const note = c.knownIssue ? `Known issue: ${c.knownIssue.replace(/\|/g, "\\|")}` : "";
    lines.push(`| \`${c.id}\` | ${c.category} | ${cells.join(" | ")} | ${note} |`);
  }

  lines.push(
    "",
    "## Per-Model Aggregates",
    "",
    "| Model | Pass Rate | Avg Rounds | Avg Tool Calls | Avg Tokens | Avg Latency (ms) |",
    "| --- | --- | --- | --- | --- | --- |",
  );

  for (const model of report.models) {
    const runs = report.runs.filter((r) => r.model === model);
    const tokenVals = runs.map((r) => r.tokens?.totalTokens).filter((v): v is number => typeof v === "number");
    lines.push(
      `| \`${model}\` | ${formatPassRate(runs)} | ${avg(runs.map((r) => r.rounds))} | ${avg(runs.map((r) => r.toolCalls.length))} | ${avg(tokenVals)} | ${avg(runs.map((r) => r.latencyMs))} |`,
    );
  }

  const failures = report.runs.filter((r) => !r.passed);
  if (failures.length) {
    lines.push("", "## Failed Runs", "");
    for (const run of failures) {
      const failedChecks = run.checks.filter((c) => !c.passed).map((c) => `${c.check.type}: ${c.detail}`);
      lines.push(`- \`${run.caseId}\` on \`${run.model}\` (run #${run.repeatIndex}): ${failedChecks.join("; ")}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function writeEvalReport(
  report: EvalReport,
  resultsDir = path.resolve(process.cwd(), "evals", "results"),
  timestamp = formatReportTimestamp(new Date(report.generatedAt)),
): { jsonPath: string; markdownPath: string } {
  mkdirSync(resultsDir, { recursive: true });
  const jsonPath = path.join(resultsDir, `${timestamp}.json`);
  const markdownPath = path.join(resultsDir, `${timestamp}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(markdownPath, renderMarkdownReport(report), "utf8");
  return { jsonPath, markdownPath };
}
