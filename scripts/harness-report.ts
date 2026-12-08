#!/usr/bin/env tsx
// 既存の暗黙フィードバック（提案の適用・破棄・取消、回答の失敗率、通報件数）を
// 本文列を一切読まずに集計する読み取り専用レポートスクリプト。
//
// 安全要件・ロール準備:
//   1. 必ず PostgreSQL の読み取り専用ロール（default_transaction_read_only = on）の DATABASE_URL を使用すること。
//      最小権限ロールの作成手順（Neon / PostgreSQL 18、schema: notefable）は docs/architecture/deployment.md を参照。
//      概要:
//        CREATE ROLE harness_report LOGIN PASSWORD '...';
//        ALTER ROLE harness_report SET default_transaction_read_only = on;
//        ALTER ROLE harness_report SET timezone = 'UTC';
//        GRANT USAGE ON SCHEMA notefable TO harness_report;
//        GRANT SELECT ("id","messageId","kind","status","pageKind","autoApplied","createdAt") ON "notefable"."NoteProposal" TO harness_report;
//        GRANT SELECT ("id","messageId") ON "notefable"."Attachment" TO harness_report;
//        -- 注: Message.activity には思考要約・検索語が含まれるため、厳格に本文・メタデータを隔離したい場合は
//        --     (id, role, model, active, createdAt, failed) だけを返すビュー経由での権限付与を推奨。
//        --     本スクリプトを直接実行する場合は content / providerContext を除いた列のみ GRANT する:
//        GRANT SELECT ("id","role","model","active","createdAt","activity") ON "notefable"."Message" TO harness_report;
//   2. 環境変数 HARNESS_REPORT_READONLY=1 を明示的に指定しない限り実行を拒否する。
//   3. トランザクション内でも SET TRANSACTION READ ONLY / SET LOCAL TIME ZONE 'UTC' /
//      SET LOCAL statement_timeout = '55s' を先頭で実行し、書き込み・タイムゾーンずれ・長時間占有を防ぐ。
//
// 集計上の注意:
//   - 回答失敗率はプロジェクト不変条件に従い Message.active = true のみ対象とするため、
//     ユーザーが再生成・編集して置き換えた失敗回答は含まれず低めに偏る。
//   - クライアント切断も kind = 'failure' ステップとして保存されるため、ネットワーク切断分も含まれる。
//   - 画像生成回答（Attachment を持つ ASSISTANT 行）はチャット失敗率の分母から除外する。
//   - AnswerReport テーブルは現状存在しない（通報はメール送信のみ）。UsageCounter(kind='report') は
//     ゲスト二重計上・5 種別混在・7 日保持のため誤解を招くので集計しない。
//
// 使い方:
//   HARNESS_REPORT_READONLY=1 DATABASE_URL="postgresql://harness_report:..." npx tsx scripts/harness-report.ts
//   HARNESS_REPORT_READONLY=1 DATABASE_URL="postgresql://harness_report:..." npx tsx scripts/harness-report.ts --weeks 8 --json

import { pathToFileURL } from "node:url";
import { Prisma } from "@/generated/prisma/client";
import type { PageKind } from "@/lib/page-kinds";

const SAFE_SCHEMA = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const PENDING_STALE_DAYS = 7;
const ANSWER_REPORT_TABLE = "AnswerReport";

// レポート集計用の明示的トランザクション設定（Prisma 既定の 5s/2s では全期間集計やコールドスタートで切れやすいため）。
export const REPORT_TX_MAX_WAIT_MS = 10_000;
export const REPORT_TX_TIMEOUT_MS = 60_000;
export const REPORT_STATEMENT_TIMEOUT = "55s";

export const ANSWER_FAILURE_CAVEAT =
  "Filtered to Message.active = true (project invariant): failures superseded by Regenerate/Edit are excluded, biasing rates low. Client disconnects also record kind='failure'. Image-generation answers (with Attachment) are excluded.";

export const ABSENT_ANSWER_REPORT_NOTE =
  "AnswerReport table not present (reports are emailed only; UsageCounter mixes all report kinds, double-counts guests, and keeps ~7 days, so no fallback counter is reported).";

export type RawQueryFn = <T>(query: Prisma.Sql) => Promise<T>;

export type ReadOnlyTx = {
  $executeRaw: (query: Prisma.Sql) => Promise<unknown>;
  $queryRaw: RawQueryFn;
};

export type ReadOnlyTransactionClient = {
  $transaction: <T>(
    fn: (tx: ReadOnlyTx) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ) => Promise<T>;
};

export type ProposalBucketRow = {
  isoWeek: string;
  model: string;
  pageKind: PageKind | string;
  proposalKind: "EDIT" | "CREATE" | string;
  created: number;
  userApplied: number;
  autoApplied: number;
  stillApplied: number;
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
  // 手動承認対象（created - autoApplied）に対するユーザー承認率・破棄率。
  userApplyRate: number;
  discardRate: number;
  // 手動承認後に取り消された率（(undone - autoAppliedThenUndone) / userApplied）。
  userUndoRate: number;
  // 自動適用後に取り消された率（autoAppliedThenUndone / autoApplied）。
  autoUndoRate: number;
  // 適用全体（userApplied + autoApplied）に対する取消率。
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
  weeksRequested: number | null;
  pendingCutoff: string;
  answerFailureCaveat: string;
  proposals: ProposalBucketSummary[];
  answerFailuresByModel: ModelFailureSummary[];
  answerFailuresByWeekModel: (AnswerFailureWeekRow & { failureRate: number })[];
  answerReports: {
    tableName: string;
    tableExists: boolean;
    count: number | null;
    note?: string;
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

// --weeks N の開始日時を ISO 週の境界（UTC 月曜 00:00:00）へ揃え、最古の週が途中欠けにならないようにする。
export function computeAlignedSince(now: Date, weeks: number): Date {
  const utcDay = now.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const daysSinceMonday = (utcDay + 6) % 7;
  const currentMondayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - daysSinceMonday,
  );
  return new Date(currentMondayUtcMs - (weeks - 1) * 7 * 24 * 60 * 60 * 1000);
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
// createdAt は UTC 壁時計を格納した timestamp without time zone なので、
// to_char(p."createdAt", ...) を直接呼びセッションの TimeZone に依存させない。
export function buildProposalMetricsSql(schema: string, opts: { pendingCutoff: Date; since: Date | null }): Prisma.Sql {
  const proposalTable = tableSql(schema, "NoteProposal");
  const messageTable = tableSql(schema, "Message");
  const sinceClause = opts.since
    ? Prisma.sql`WHERE p."createdAt" >= (${opts.since}::timestamptz AT TIME ZONE 'UTC')`
    : Prisma.empty;
  return Prisma.sql`
    SELECT
      to_char(p."createdAt", 'IYYY-"W"IW') AS "isoWeek",
      COALESCE(m."model", '(unknown)') AS "model",
      p."pageKind"::text AS "pageKind",
      p."kind"::text AS "proposalKind",
      COUNT(*)::int AS "created",
      COUNT(*) FILTER (WHERE p."status" IN ('APPLIED', 'UNDONE') AND p."autoApplied" = false)::int AS "userApplied",
      COUNT(*) FILTER (WHERE p."autoApplied" = true)::int AS "autoApplied",
      COUNT(*) FILTER (WHERE p."status" = 'APPLIED')::int AS "stillApplied",
      COUNT(*) FILTER (WHERE p."status" = 'DISCARDED')::int AS "discarded",
      COUNT(*) FILTER (WHERE p."status" = 'UNDONE')::int AS "undone",
      COUNT(*) FILTER (WHERE p."status" = 'UNDONE' AND p."autoApplied" = true)::int AS "autoAppliedThenUndone",
      COUNT(*) FILTER (WHERE p."status" = 'PENDING' AND p."createdAt" < (${opts.pendingCutoff}::timestamptz AT TIME ZONE 'UTC'))::int AS "pendingOver7Days"
    FROM ${proposalTable} p
    LEFT JOIN ${messageTable} m ON m."id" = p."messageId"
    ${sinceClause}
    GROUP BY 1, 2, 3, 4
    ORDER BY 1 DESC, 2 ASC, 3 ASC, 4 ASC
  `;
}

// モデル別の回答失敗率 SQL。Message.content は一切読まず、Message.activity の JSON 配列を
// LATERAL で 1 回だけ jsonb 化し、kind = 'failure' マーカーの有無だけを DB 側で数える（テキストは返さない）。
// AGENTS.md の不変条件に従い active = true を維持（再生成で隠れた失敗が抜ける偏りは出力とドキュメントに明記）。
// 画像生成ルートが同じモデル名で保存する ASSISTANT 行（Attachment 付き）は分母から除外する。
export function buildAnswerFailureSql(schema: string, opts: { since: Date | null }): Prisma.Sql {
  const messageTable = tableSql(schema, "Message");
  const attachmentTable = tableSql(schema, "Attachment");
  const sinceClause = opts.since
    ? Prisma.sql`AND m."createdAt" >= (${opts.since}::timestamptz AT TIME ZONE 'UTC')`
    : Prisma.empty;
  return Prisma.sql`
    SELECT
      to_char(m."createdAt", 'IYYY-"W"IW') AS "isoWeek",
      COALESCE(m."model", '(unknown)') AS "model",
      COUNT(*)::int AS "totalAnswers",
      COUNT(*) FILTER (WHERE parsed."hasFailure")::int AS "failedAnswers"
    FROM ${messageTable} m
    LEFT JOIN LATERAL (
      SELECT
        CASE
          WHEN m."activity" IS NOT NULL AND pg_input_is_valid(m."activity", 'jsonb') THEN m."activity"::jsonb
          ELSE NULL
        END AS "steps"
    ) act ON true
    LEFT JOIN LATERAL (
      SELECT (
        act."steps" IS NOT NULL
        AND jsonb_typeof(act."steps") = 'array'
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(act."steps") AS step
          WHERE step->>'kind' = 'failure'
        )
      ) AS "hasFailure"
    ) parsed ON true
    WHERE m."role" = 'ASSISTANT'
      AND m."active" = true
      AND NOT EXISTS (
        SELECT 1
        FROM ${attachmentTable} a
        WHERE a."messageId" = m."id"
      )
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

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

// 取得した集計行からレート計算・モデル別ロールアップを行う純粋関数。
export function aggregateFeedbackData(input: {
  now: Date;
  since: Date | null;
  weeksRequested?: number | null;
  pendingCutoff: Date;
  proposalRows: readonly ProposalBucketRow[];
  failureRows: readonly AnswerFailureWeekRow[];
  answerReportTableExists: boolean;
  answerReportCount: number | null;
}): HarnessFeedbackReport {
  const proposals: ProposalBucketSummary[] = [...input.proposalRows]
    .map((row) => ({
      isoWeek: row.isoWeek,
      model: row.model || "(unknown)",
      pageKind: row.pageKind,
      proposalKind: row.proposalKind,
      created: Number(row.created) || 0,
      userApplied: Number(row.userApplied) || 0,
      autoApplied: Number(row.autoApplied) || 0,
      stillApplied: Number(row.stillApplied) || 0,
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
    .map((row) => {
      const userCandidates = Math.max(0, row.created - row.autoApplied);
      const userUndone = Math.max(0, row.undone - row.autoAppliedThenUndone);
      return {
        ...row,
        userApplyRate: roundRate(row.userApplied, userCandidates),
        discardRate: roundRate(row.discarded, userCandidates),
        userUndoRate: roundRate(userUndone, row.userApplied),
        autoUndoRate: roundRate(row.autoAppliedThenUndone, row.autoApplied),
        undoRate: roundRate(row.undone, row.userApplied + row.autoApplied),
      };
    });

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
    weeksRequested: input.weeksRequested ?? null,
    pendingCutoff: input.pendingCutoff.toISOString(),
    answerFailureCaveat: ANSWER_FAILURE_CAVEAT,
    proposals,
    answerFailuresByModel,
    answerFailuresByWeekModel,
    answerReports: input.answerReportTableExists
      ? {
          tableName: ANSWER_REPORT_TABLE,
          tableExists: true,
          count: input.answerReportCount ?? 0,
        }
      : {
          tableName: ANSWER_REPORT_TABLE,
          tableExists: false,
          count: null,
          note: ABSENT_ANSWER_REPORT_NOTE,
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
  const since = opts.weeks ? computeAlignedSince(now, opts.weeks) : null;

  const proposalRows = await queryRaw<ProposalBucketRow[]>(buildProposalMetricsSql(schema, { pendingCutoff, since }));
  const failureRows = await queryRaw<AnswerFailureWeekRow[]>(buildAnswerFailureSql(schema, { since }));
  const existsRows = await queryRaw<{ exists: boolean }[]>(buildAnswerReportTableExistsSql(schema));
  const answerReportTableExists = Boolean(existsRows[0]?.exists);
  const answerReportCount = answerReportTableExists
    ? Number((await queryRaw<{ count: number }[]>(buildAnswerReportCountSql(schema)))[0]?.count ?? 0)
    : null;

  return aggregateFeedbackData({
    now,
    since,
    weeksRequested: opts.weeks ?? null,
    pendingCutoff,
    proposalRows,
    failureRows,
    answerReportTableExists,
    answerReportCount,
  });
}

// 読み取り専用トランザクション内でレポートを実行する（単体テストで実行順とタイムアウト設定を検証可能にする）。
export async function runReadOnlyReport(
  client: ReadOnlyTransactionClient,
  opts: { schema?: string; now?: Date; weeks?: number | null } = {},
): Promise<HarnessFeedbackReport> {
  return client.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL TIME ZONE 'UTC'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = ${Prisma.raw(`'${REPORT_STATEMENT_TIMEOUT}'`)}`);
      return collectHarnessReport((sql) => tx.$queryRaw(sql), opts);
    },
    { maxWait: REPORT_TX_MAX_WAIT_MS, timeout: REPORT_TX_TIMEOUT_MS },
  );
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
  const windowLabel = report.since
    ? `since ${report.since}${report.weeksRequested ? ` (ISO-week aligned, ${report.weeksRequested}w)` : ""}`
    : "all time";
  const lines: string[] = [
    `NoteFable Harness Implicit Feedback Report (${report.generatedAt})`,
    `Window: ${windowLabel} | Pending > 7d cutoff: ${report.pendingCutoff}`,
    "",
    "=== Proposals (ISO Week x Model x PageKind x ProposalKind) ===",
    "Note: UserApply% = userApplied / (created - autoApplied); AutoUndo% = autoAppliedThenUndone / autoApplied.",
  ];

  if (!report.proposals.length) {
    lines.push("(no proposals)");
  } else {
    lines.push(
      renderTable(
        [
          "Week", "Model", "Page", "Kind", "Created", "UserApplied", "AutoApplied",
          "StillApplied", "Discarded", "Undone", "Auto->Undone", "Pending>7d", "UserApply%", "AutoUndo%",
        ],
        report.proposals.map((r) => [
          r.isoWeek,
          r.model,
          r.pageKind,
          r.proposalKind,
          String(r.created),
          String(r.userApplied),
          String(r.autoApplied),
          String(r.stillApplied),
          String(r.discarded),
          String(r.undone),
          String(r.autoAppliedThenUndone),
          String(r.pendingOver7Days),
          pct(r.userApplyRate),
          r.autoApplied > 0 ? pct(r.autoUndoRate) : "-",
        ]),
      ),
    );
  }

  lines.push(
    "",
    "=== Answer Failure Rate by Model (active chat answers only; image answers excluded) ===",
    `Note: ${report.answerFailureCaveat}`,
  );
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
    lines.push(`${report.answerReports.tableName} table: not present — ${report.answerReports.note ?? ABSENT_ANSWER_REPORT_NOTE}`);
  }

  return `${lines.join("\n")}\n`;
}

async function main() {
  assertReadOnlyGuard(process.env);
  const options = parseCliArgs(process.argv.slice(2));
  const { prisma, databaseSchema } = await import("@/lib/prisma");
  try {
    const report = await runReadOnlyReport(prisma as unknown as ReadOnlyTransactionClient, {
      schema: databaseSchema,
      weeks: options.weeks,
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
