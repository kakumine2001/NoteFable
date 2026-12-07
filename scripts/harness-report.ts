#!/usr/bin/env tsx
// 既存の暗黙フィードバック（提案の適用・破棄・取消、回答の失敗率、通報件数）を
// 本文列を一切読まずに集計する読み取り専用レポートスクリプト。
//
// 安全要件:
//   1. 必ず PostgreSQL の読み取り専用ロール（SELECT のみ許可）の DATABASE_URL を使用すること。
//   2. 環境変数 HARNESS_REPORT_READONLY=1 を明示的に指定しない限り実行を拒否する。
//   3. トランザクション内でも SET TRANSACTION READ ONLY を設定し、書き込みを二重に防ぐ。
//
// 使い方:
//   HARNESS_REPORT_READONLY=1 DATABASE_URL="postgresql://readonly_role:..." npx tsx scripts/harness-report.ts
//   HARNESS_REPORT_READONLY=1 DATABASE_URL="postgresql://readonly_role:..." npx tsx scripts/harness-report.ts --weeks 8 --json

import { pathToFileURL } from "node:url";
import { Prisma } from "@/generated/prisma/client";
import type { PageKind } from "@/lib/page-kinds";

const SAFE_SCHEMA = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const PENDING_STALE_DAYS = 7;
const ANSWER_REPORT_TABLE = "AnswerReport";

export type RawQueryFn = <T>(query: Prisma.Sql) => Promise<T>;

export type ProposalBucketRow = {
  isoWeek: string;
  model: string;
  pageKind: PageKind | string;
  proposalKind: "EDIT" | "CREATE" | string;
  created: number;
  applied: number;
  discarded: number;
  undone: number;
  autoAppliedThenUndone: number;
  pendingOver7Days: number;
};

export type AnswerFailureWeekRow = {
  isoWeek: string;
  model: string;
  totalAnswers: number;
  failedAnswers: number;
};

export type ProposalBucketSummary = ProposalBucketRow & {
  applyRate: number;
  discardRate: number;
  undoRate: number;
};

export type ModelFailureSummary = {
  model: string;
  totalAnswers: number;
  failedAnswers: number;
  failureRate: number;
};

export type HarnessFeedbackReport = {
  generatedAt: string;
  since: string | null;
  pendingCutoff: string;
  proposals: ProposalBucketSummary[];
  answerFailuresByModel: ModelFailureSummary[];
  answerFailuresByWeekModel: (AnswerFailureWeekRow & { failureRate: number })[];
  answerReports: {
    tableName: string;
    tableExists: boolean;
    count: number | null;
    usageCounterReportTotal: number;
  };
};

export type CliOptions = {
  json: boolean;
  weeks: number | null;
};

function safeSchemaIdent(schema: string): string {
  if (!SAFE_SCHEMA.test(schema)) {
    throw new Error(`Invalid database schema identifier: "${schema}"`);
  }
  return schema;
}

function tableSql(schema: string, table: string): Prisma.Sql {
  return Prisma.raw(`"${safeSchemaIdent(schema)}"."${table}"`);
}

// 必須ガード：HARNESS_REPORT_READONLY=1 と読み取り専用ロールの前提を満たさない実行を拒否する。
export function assertReadOnlyGuard(env: Record<string, string | undefined>): void {
  if (env.HARNESS_REPORT_READONLY !== "1") {
    throw new Error(
      "Refusing to run harness-report: set HARNESS_REPORT_READONLY=1 and point DATABASE_URL to a read-only PostgreSQL role.",
    );
  }
  if (!env.DATABASE_URL?.trim()) {
    throw new Error("Refusing to run harness-report: DATABASE_URL is not configured (use a read-only role).");
  }
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let json = false;
  let weeks: number | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--weeks") {
      const next = argv[i + 1];
      const parsed = Number(next);
      if (!next || !Number.isInteger(parsed) || parsed < 1 || parsed > 260) {
        throw new Error(`--weeks expects an integer between 1 and 260 (got "${next ?? ""}").`);
      }
      weeks = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown argument: "${arg}". Supported flags: --json, --weeks <N>.`);
    }
  }
  return { json, weeks };
}

// ISO 週 × Message.model × pageKind × proposalKind ごとの提案集計 SQL。
// NoteProposal.payload や Message.content などの本文列は一切参照しない。
export function buildProposalMetricsSql(schema: string, opts: { pendingCutoff: Date; since: Date | null }): Prisma.Sql {
  const proposalTable = tableSql(schema, "NoteProposal");
  const messageTable = tableSql(schema, "Message");
  const sinceClause = opts.since ? Prisma.sql`WHERE p."createdAt" >= ${opts.since}` : Prisma.empty;
  return Prisma.sql`
    SELECT
      to_char(p."createdAt" AT TIME ZONE 'UTC', 'IYYY-"W"IW') AS "isoWeek",
      COALESCE(m."model", '(unknown)') AS "model",
      p."pageKind"::text AS "pageKind",
      p."kind"::text AS "proposalKind",
      COUNT(*)::int AS "created",
      COUNT(*) FILTER (WHERE p."status" = 'APPLIED')::int AS "applied",
      COUNT(*) FILTER (WHERE p."status" = 'DISCARDED')::int AS "discarded",
      COUNT(*) FILTER (WHERE p."status" = 'UNDONE')::int AS "undone",
      COUNT(*) FILTER (WHERE p."status" = 'UNDONE' AND p."autoApplied" = true)::int AS "autoAppliedThenUndone",
      COUNT(*) FILTER (WHERE p."status" = 'PENDING' AND p."createdAt" < ${opts.pendingCutoff})::int AS "pendingOver7Days"
    FROM ${proposalTable} p
    LEFT JOIN ${messageTable} m ON m."id" = p."messageId"
    ${sinceClause}
    GROUP BY 1, 2, 3, 4
    ORDER BY 1 DESC, 2 ASC, 3 ASC, 4 ASC
  `;
}

// モデル別の回答失敗率 SQL。Message.content は一切読まず、Message.activity の JSON 配列から
// kind = 'failure' マーカーの有無だけを DB 側で数える（テキストや detail は返さない）。
// AGENTS.md の不変条件に従い active = true のアシスタント回答を対象にする。
export function buildAnswerFailureSql(schema: string, opts: { since: Date | null }): Prisma.Sql {
  const messageTable = tableSql(schema, "Message");
  const sinceClause = opts.since ? Prisma.sql`AND m."createdAt" >= ${opts.since}` : Prisma.empty;
  return Prisma.sql`
    SELECT
      to_char(m."createdAt" AT TIME ZONE 'UTC', 'IYYY-"W"IW') AS "isoWeek",
      COALESCE(m."model", '(unknown)') AS "model",
      COUNT(*)::int AS "totalAnswers",
      COUNT(*) FILTER (
        WHERE m."activity" IS NOT NULL
          AND pg_input_is_valid(m."activity", 'jsonb')
          AND jsonb_typeof(m."activity"::jsonb) = 'array'
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(m."activity"::jsonb) AS step
            WHERE step->>'kind' = 'failure'
          )
      )::int AS "failedAnswers"
    FROM ${messageTable} m
    WHERE m."role" = 'ASSISTANT'
      AND m."active" = true
      ${sinceClause}
    GROUP BY 1, 2
    ORDER BY 1 DESC, 2 ASC
  `;
}

// 通報テーブル（AnswerReport）が将来追加された場合だけ件数を数えるための存在確認 SQL。
export function buildAnswerReportTableExistsSql(schema: string): Prisma.Sql {
  return Prisma.sql`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = ${safeSchemaIdent(schema)}
        AND table_name = ${ANSWER_REPORT_TABLE}
    ) AS "exists"
  `;
}

export function buildAnswerReportCountSql(schema: string): Prisma.Sql {
  const reportTable = tableSql(schema, ANSWER_REPORT_TABLE);
  return Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${reportTable}`;
}

// 通報は現状メール送信のみで DB テーブルを持たないため、レート制限用の UsageCounter (kind = 'report') の合計も併記する。
export function buildUsageCounterReportsSql(schema: string, opts: { since: Date | null }): Prisma.Sql {
  const usageTable = tableSql(schema, "UsageCounter");
  const sinceClause = opts.since ? Prisma.sql`AND u."day" >= (${opts.since} AT TIME ZONE 'UTC')::date` : Prisma.empty;
  return Prisma.sql`
    SELECT COALESCE(SUM(u."count"), 0)::int AS "count"
    FROM ${usageTable} u
    WHERE u."kind" = 'report'
      ${sinceClause}
  `;
}

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

// 取得した集計行からレート計算・モデル別ロールアップを行う純粋関数。
export function aggregateFeedbackData(input: {
  now: Date;
  since: Date | null;
  pendingCutoff: Date;
  proposalRows: readonly ProposalBucketRow[];
  failureRows: readonly AnswerFailureWeekRow[];
  answerReportTableExists: boolean;
  answerReportCount: number | null;
  usageCounterReportTotal: number;
}): HarnessFeedbackReport {
  const proposals: ProposalBucketSummary[] = [...input.proposalRows]
    .map((row) => ({
      isoWeek: row.isoWeek,
      model: row.model || "(unknown)",
      pageKind: row.pageKind,
      proposalKind: row.proposalKind,
      created: Number(row.created) || 0,
      applied: Number(row.applied) || 0,
      discarded: Number(row.discarded) || 0,
      undone: Number(row.undone) || 0,
      autoAppliedThenUndone: Number(row.autoAppliedThenUndone) || 0,
      pendingOver7Days: Number(row.pendingOver7Days) || 0,
    }))
    .sort((a, b) =>
      b.isoWeek.localeCompare(a.isoWeek)
      || a.model.localeCompare(b.model)
      || a.pageKind.localeCompare(b.pageKind)
      || a.proposalKind.localeCompare(b.proposalKind),
    )
    .map((row) => ({
      ...row,
      applyRate: roundRate(row.applied, row.created),
      discardRate: roundRate(row.discarded, row.created),
      undoRate: roundRate(row.undone, row.applied + row.undone),
    }));

  const answerFailuresByWeekModel = [...input.failureRows]
    .map((row) => {
      const totalAnswers = Number(row.totalAnswers) || 0;
      const failedAnswers = Number(row.failedAnswers) || 0;
      return {
        isoWeek: row.isoWeek,
        model: row.model || "(unknown)",
        totalAnswers,
        failedAnswers,
        failureRate: roundRate(failedAnswers, totalAnswers),
      };
    })
    .sort((a, b) => b.isoWeek.localeCompare(a.isoWeek) || a.model.localeCompare(b.model));

  const byModel = new Map<string, { totalAnswers: number; failedAnswers: number }>();
  for (const row of answerFailuresByWeekModel) {
    const acc = byModel.get(row.model) ?? { totalAnswers: 0, failedAnswers: 0 };
    acc.totalAnswers += row.totalAnswers;
    acc.failedAnswers += row.failedAnswers;
    byModel.set(row.model, acc);
  }
  const answerFailuresByModel: ModelFailureSummary[] = [...byModel.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, counts]) => ({
      model,
      totalAnswers: counts.totalAnswers,
      failedAnswers: counts.failedAnswers,
      failureRate: roundRate(counts.failedAnswers, counts.totalAnswers),
    }));

  return {
    generatedAt: input.now.toISOString(),
    since: input.since ? input.since.toISOString() : null,
    pendingCutoff: input.pendingCutoff.toISOString(),
    proposals,
    answerFailuresByModel,
    answerFailuresByWeekModel,
    answerReports: {
      tableName: ANSWER_REPORT_TABLE,
      tableExists: input.answerReportTableExists,
      count: input.answerReportTableExists ? (input.answerReportCount ?? 0) : null,
      usageCounterReportTotal: Number(input.usageCounterReportTotal) || 0,
    },
  };
}

// 注入された queryRaw で読み取り専用クエリを実行し、レポート構造体を組み立てる。
export async function collectHarnessReport(
  queryRaw: RawQueryFn,
  opts: { schema?: string; now?: Date; weeks?: number | null } = {},
): Promise<HarnessFeedbackReport> {
  const schema = safeSchemaIdent(opts.schema ?? "notefable");
  const now = opts.now ?? new Date();
  const pendingCutoff = new Date(now.getTime() - PENDING_STALE_DAYS * 24 * 60 * 60 * 1000);
  const since = opts.weeks ? new Date(now.getTime() - opts.weeks * 7 * 24 * 60 * 60 * 1000) : null;

  const proposalRows = await queryRaw<ProposalBucketRow[]>(buildProposalMetricsSql(schema, { pendingCutoff, since }));
  const failureRows = await queryRaw<AnswerFailureWeekRow[]>(buildAnswerFailureSql(schema, { since }));
  const existsRows = await queryRaw<{ exists: boolean }[]>(buildAnswerReportTableExistsSql(schema));
  const answerReportTableExists = Boolean(existsRows[0]?.exists);
  const answerReportCount = answerReportTableExists
    ? Number((await queryRaw<{ count: number }[]>(buildAnswerReportCountSql(schema)))[0]?.count ?? 0)
    : null;
  const usageRows = await queryRaw<{ count: number }[]>(buildUsageCounterReportsSql(schema, { since }));
  const usageCounterReportTotal = Number(usageRows[0]?.count ?? 0);

  return aggregateFeedbackData({
    now,
    since,
    pendingCutoff,
    proposalRows,
    failureRows,
    answerReportTableExists,
    answerReportCount,
    usageCounterReportTotal,
  });
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => (row[col] ?? "").length)),
  );
  const formatRow = (cells: readonly string[]) =>
    cells.map((cell, col) => cell.padEnd(widths[col])).join(" | ");
  const divider = widths.map((w) => "-".repeat(w)).join("-+-");
  return [formatRow(headers), divider, ...rows.map(formatRow)].join("\n");
}

export function formatHarnessReportTable(report: HarnessFeedbackReport): string {
  const lines: string[] = [
    `NoteFable Harness Implicit Feedback Report (${report.generatedAt})`,
    `Window: ${report.since ? `since ${report.since}` : "all time"} | Pending > 7d cutoff: ${report.pendingCutoff}`,
    "",
    "=== Proposals (ISO Week x Model x PageKind x ProposalKind) ===",
  ];

  if (!report.proposals.length) {
    lines.push("(no proposals)");
  } else {
    lines.push(
      renderTable(
        ["Week", "Model", "Page", "Kind", "Created", "Applied", "Discarded", "Undone", "Auto->Undone", "Pending>7d", "Apply%"],
        report.proposals.map((r) => [
          r.isoWeek,
          r.model,
          r.pageKind,
          r.proposalKind,
          String(r.created),
          String(r.applied),
          String(r.discarded),
          String(r.undone),
          String(r.autoAppliedThenUndone),
          String(r.pendingOver7Days),
          pct(r.applyRate),
        ]),
      ),
    );
  }

  lines.push("", "=== Answer Failure Rate by Model (active assistant messages) ===");
  if (!report.answerFailuresByModel.length) {
    lines.push("(no assistant messages)");
  } else {
    lines.push(
      renderTable(
        ["Model", "Total", "Failed", "Failure%"],
        report.answerFailuresByModel.map((r) => [
          r.model,
          String(r.totalAnswers),
          String(r.failedAnswers),
          pct(r.failureRate),
        ]),
      ),
    );
  }

  lines.push("", "=== Answer Reports ===");
  if (report.answerReports.tableExists) {
    lines.push(`${report.answerReports.tableName} rows: ${report.answerReports.count}`);
  } else {
    lines.push(
      `${report.answerReports.tableName} table: not present (reports are emailed only); UsageCounter(kind='report') sum: ${report.answerReports.usageCounterReportTotal}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

async function main() {
  assertReadOnlyGuard(process.env);
  const options = parseCliArgs(process.argv.slice(2));
  const { prisma, databaseSchema } = await import("@/lib/prisma");
  try {
    const report = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
      return collectHarnessReport((sql) => tx.$queryRaw(sql), {
        schema: databaseSchema,
        weeks: options.weeks,
      });
    });
    process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatHarnessReportTable(report));
  } finally {
    await prisma.$disconnect();
  }
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
