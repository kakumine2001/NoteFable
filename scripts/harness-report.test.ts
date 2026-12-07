import { describe, expect, it } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { MessageRole, NoteProposalStatus } from "@/generated/prisma/enums";
import {
  ABSENT_ANSWER_REPORT_NOTE,
  aggregateFeedbackData,
  ANSWER_FAILURE_CAVEAT,
  assertReadOnlyGuard,
  buildAnswerFailureSql,
  buildAnswerReportCountSql,
  buildAnswerReportTableExistsSql,
  buildProposalMetricsSql,
  collectHarnessReport,
  computeAlignedSince,
  formatHarnessReportTable,
  parseCliArgs,
  REPORT_STATEMENT_TIMEOUT,
  REPORT_TX_MAX_WAIT_MS,
  REPORT_TX_TIMEOUT_MS,
  runReadOnlyReport,
  type AnswerFailureWeekRow,
  type ProposalBucketRow,
  type RawQueryFn,
  type ReadOnlyTransactionClient,
} from "./harness-report";

// scripts/harness-report.ts の実 SQL 構造・スキーマ整合・読み取り専用トランザクション・集計の単体テスト（DB 接続なし）。

function extractTopLevelSelectAliases(sql: string): string[] {
  // 最初の SELECT 〜 最初のトップレベル FROM までの列エイリアス `AS "<name>"` を抜き出す。
  const fromMatch = sql.match(/\bSELECT\b([\s\S]*?)\n\s*FROM\b/i) ?? sql.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i);
  const selectClause = fromMatch ? fromMatch[1] : sql;
  const aliases: string[] = [];
  for (const match of selectClause.matchAll(/\bAS\s+"([^"]+)"/g)) {
    aliases.push(match[1]);
  }
  return aliases;
}

describe("harness-report safety guards, CLI parsing, and ISO-week alignment", () => {
  it("refuses to run unless HARNESS_REPORT_READONLY=1 and DATABASE_URL are set", () => {
    expect(() => assertReadOnlyGuard({})).toThrow(/HARNESS_REPORT_READONLY=1/);
    expect(() => assertReadOnlyGuard({ HARNESS_REPORT_READONLY: "0", DATABASE_URL: "postgres://ro" })).toThrow(/HARNESS_REPORT_READONLY=1/);
    expect(() => assertReadOnlyGuard({ HARNESS_REPORT_READONLY: "1" })).toThrow(/DATABASE_URL/);
    expect(() => assertReadOnlyGuard({ HARNESS_REPORT_READONLY: "1", DATABASE_URL: "postgres://ro@host/db" })).not.toThrow();
  });

  it("parses --json and --weeks flags and rejects invalid arguments", () => {
    expect(parseCliArgs([])).toEqual({ json: false, weeks: null });
    expect(parseCliArgs(["--json", "--weeks", "8"])).toEqual({ json: true, weeks: 8 });
    expect(() => parseCliArgs(["--weeks", "0"])).toThrow(/--weeks/);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/Unknown argument/);
  });

  it("aligns --weeks windows cleanly to Monday 00:00:00 UTC ISO-week boundaries", () => {
    // 2026-12-10 は木曜（ISO 週 2026-W50、月曜は 2026-12-07）
    expect(computeAlignedSince(new Date("2026-12-10T15:45:00.000Z"), 1).toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(computeAlignedSince(new Date("2026-12-10T15:45:00.000Z"), 4).toISOString()).toBe("2026-11-16T00:00:00.000Z");
    // 2026-12-06 は日曜（ISO 週 2026-W49、月曜は 2026-11-30）
    expect(computeAlignedSince(new Date("2026-12-06T23:59:59.000Z"), 1).toISOString()).toBe("2026-11-30T00:00:00.000Z");
    // 2026-12-07 は月曜
    expect(computeAlignedSince(new Date("2026-12-07T00:00:00.000Z"), 2).toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });
});

describe("harness-report real SQL shape & schema invariants", () => {
  it("asserts exact SELECT column lists, schema enums, no content columns, active filter, Attachment exclusion, and TZ-independent week labels", () => {
    const pendingCutoff = new Date("2026-11-30T00:00:00.000Z");
    const since = new Date("2026-11-16T00:00:00.000Z");

    const proposalSql = buildProposalMetricsSql("notefable", { pendingCutoff, since });
    const failureSql = buildAnswerFailureSql("notefable", { since });
    const existsSql = buildAnswerReportTableExistsSql("notefable");
    const countSql = buildAnswerReportCountSql("notefable");

    // 1. 全 4 クエリの SELECT エイリアス一覧が厳密に一致し、本文・activity 生列を一切返さないこと。
    expect(extractTopLevelSelectAliases(proposalSql.sql)).toEqual([
      "isoWeek",
      "model",
      "pageKind",
      "proposalKind",
      "created",
      "userApplied",
      "autoApplied",
      "stillApplied",
      "discarded",
      "undone",
      "autoAppliedThenUndone",
      "pendingOver7Days",
    ]);
    expect(extractTopLevelSelectAliases(failureSql.sql)).toEqual([
      "isoWeek",
      "model",
      "totalAnswers",
      "failedAnswers",
    ]);
    expect(existsSql.sql).toMatch(/AS "exists"\s*$/);
    expect(extractTopLevelSelectAliases(countSql.sql)).toEqual(["count"]);

    // 2. 本文・ペイロード・圧縮文脈・思考/詳細テキストの列や JSON キーを一切参照しないこと。
    for (const q of [proposalSql, failureSql, existsSql, countSql]) {
      expect(q.sql).not.toMatch(/"content"/i);
      expect(q.sql).not.toMatch(/"payload"/i);
      expect(q.sql).not.toMatch(/"providerContext"/i);
      expect(q.sql).not.toMatch(/'detail'/i);
      expect(q.sql).not.toMatch(/'text'/i);
      expect(q.sql).not.toMatch(/\bSELECT\s+\*/i);
    }

    // 3. SQL 内のステータス・ロールリテラルが prisma/schema.prisma の生成 enum 値と一致すること。
    const validStatuses = new Set<string>(Object.values(NoteProposalStatus));
    const statusLiterals = [...proposalSql.sql.matchAll(/p\."status"\s*(?:=\s*'([^']+)'|IN\s*\(([^)]+)\))/g)].flatMap(
      (m) => (m[1] ? [m[1]] : [...m[2].matchAll(/'([^']+)'/g)].map((inner) => inner[1])),
    );
    expect(statusLiterals.length).toBeGreaterThanOrEqual(4);
    for (const lit of statusLiterals) {
      expect(validStatuses.has(lit), `unexpected NoteProposalStatus literal "${lit}"`).toBe(true);
    }

    const validRoles = new Set<string>(Object.values(MessageRole));
    const roleLiterals = [...failureSql.sql.matchAll(/m\."role"\s*=\s*'([^']+)'/g)].map((m) => m[1]);
    expect(roleLiterals).toEqual(["ASSISTANT"]);
    for (const lit of roleLiterals) {
      expect(validRoles.has(lit)).toBe(true);
    }

    // 4. active = true 不変条件、画像回答（Attachment）除外、LATERAL による単一 jsonb 変換を確認する。
    expect(failureSql.sql).toContain('m."active" = true');
    expect(failureSql.sql).toContain('NOT EXISTS');
    expect(failureSql.sql).toContain('"notefable"."Attachment"');
    expect(failureSql.sql).toContain('a."messageId" = m."id"');
    expect(failureSql.sql).toContain("LEFT JOIN LATERAL");
    expect(failureSql.sql.match(/::jsonb/g)?.length ?? 0).toBe(1);
    expect(failureSql.sql).toContain("step->>'kind' = 'failure'");

    // 5. createdAt は既に UTC timestamp without time zone のため、AT TIME ZONE を挟まず直接 to_char すること。
    expect(proposalSql.sql).toContain(`to_char(p."createdAt", 'IYYY-"W"IW')`);
    expect(proposalSql.sql).not.toContain(`p."createdAt" AT TIME ZONE`);
    expect(failureSql.sql).toContain(`to_char(m."createdAt", 'IYYY-"W"IW')`);
    expect(failureSql.sql).not.toContain(`m."createdAt" AT TIME ZONE`);

    // 6. 日付パラメーターはプレースホルダーとしてバインドされ、UTC timestamp へ明示変換されていること。
    expect(proposalSql.values).toContainEqual(pendingCutoff);
    expect(proposalSql.values).toContainEqual(since);
    expect(failureSql.values).toContainEqual(since);
    expect(proposalSql.sql).toContain("AT TIME ZONE 'UTC'");
    expect(failureSql.sql).toContain("AT TIME ZONE 'UTC'");
  });

  it("executes SET TRANSACTION READ ONLY first inside an explicit-timeout transaction and routes every query through tx", async () => {
    const events: string[] = [];
    let capturedOptions: { maxWait?: number; timeout?: number } | undefined;
    const fakeClient: ReadOnlyTransactionClient = {
      $transaction: async (fn, options) => {
        capturedOptions = options;
        return fn({
          $executeRaw: async (sql: Prisma.Sql) => {
            events.push(`exec:${sql.sql.trim()}`);
            return 0;
          },
          $queryRaw: async <T>(sql: Prisma.Sql): Promise<T> => {
            events.push(`query:${sql.sql.includes('"NoteProposal"') ? "proposals" : sql.sql.includes('"Message"') ? "failures" : "exists"}`);
            if (sql.sql.includes("information_schema.tables")) return [{ exists: false }] as T;
            return [] as T;
          },
        });
      },
    };

    await runReadOnlyReport(fakeClient, {
      schema: "notefable",
      now: new Date("2026-12-10T00:00:00.000Z"),
      weeks: 4,
    });

    expect(capturedOptions).toEqual({
      maxWait: REPORT_TX_MAX_WAIT_MS,
      timeout: REPORT_TX_TIMEOUT_MS,
    });
    expect(events[0]).toBe("exec:SET TRANSACTION READ ONLY");
    expect(events[1]).toBe("exec:SET LOCAL TIME ZONE 'UTC'");
    expect(events[2]).toBe(`exec:SET LOCAL statement_timeout = '${REPORT_STATEMENT_TIMEOUT}'`);
    expect(events.slice(3)).toEqual(["query:proposals", "query:failures", "query:exists"]);
  });
});

describe("harness-report aggregation with fake query runner", () => {
  it("separates user-applied and auto-applied proposals, gives auto-undo its own denominator, and omits UsageCounter fallback", async () => {
    const proposalRows: ProposalBucketRow[] = [
      {
        isoWeek: "2026-W49",
        model: "gpt-6-luna",
        pageKind: "note",
        proposalKind: "EDIT",
        created: 30,
        userApplied: 12,
        autoApplied: 10,
        stillApplied: 19,
        discarded: 4,
        undone: 3,
        autoAppliedThenUndone: 2,
        pendingOver7Days: 1,
      },
      {
        isoWeek: "2026-W49",
        model: "claude-haiku-5-5",
        pageKind: "slides",
        proposalKind: "CREATE",
        created: 10,
        userApplied: 6,
        autoApplied: 0,
        stillApplied: 6,
        discarded: 2,
        undone: 0,
        autoAppliedThenUndone: 0,
        pendingOver7Days: 2,
      },
    ];
    const failureRows: AnswerFailureWeekRow[] = [
      { isoWeek: "2026-W48", model: "gpt-6-luna", totalAnswers: 100, failedAnswers: 2 },
      { isoWeek: "2026-W49", model: "gpt-6-luna", totalAnswers: 150, failedAnswers: 3 },
      { isoWeek: "2026-W49", model: "claude-haiku-5-5", totalAnswers: 50, failedAnswers: 5 },
    ];

    const calls: string[] = [];
    const fakeQuery: RawQueryFn = async <T>(query: Prisma.Sql): Promise<T> => {
      calls.push(query.sql);
      if (query.sql.includes('"NoteProposal"')) return proposalRows as T;
      if (query.sql.includes('"Message"')) return failureRows as T;
      if (query.sql.includes("information_schema.tables")) return [{ exists: false }] as T;
      throw new Error(`Unexpected query: ${query.sql}`);
    };

    const report = await collectHarnessReport(fakeQuery, {
      schema: "notefable",
      now: new Date("2026-12-10T12:00:00.000Z"),
      weeks: 4,
    });

    // UsageCounter クエリは発行されない（提案・失敗率・AnswerReport 存在確認の 3 クエリのみ）。
    expect(calls).toHaveLength(3);
    expect(calls.some((sql) => sql.includes("UsageCounter"))).toBe(false);
    // --weeks 4 は 2026-12-10（木）から ISO 週月曜境界（2026-11-16T00:00:00.000Z）へ揃う。
    expect(report.since).toBe("2026-11-16T00:00:00.000Z");
    expect(report.answerFailureCaveat).toBe(ANSWER_FAILURE_CAVEAT);

    expect(report.proposals).toHaveLength(2);
    // ソート順（週降順 → モデル昇順）で claude-haiku-5-5 が先、gpt-6-luna が次。
    expect(report.proposals[0].model).toBe("claude-haiku-5-5");
    expect(report.proposals[1]).toMatchObject({
      model: "gpt-6-luna",
      created: 30,
      userApplied: 12,
      autoApplied: 10,
      stillApplied: 19,
      discarded: 4,
      undone: 3,
      autoAppliedThenUndone: 2,
      pendingOver7Days: 1,
      // userApplyRate = 12 / (30 - 10) = 0.6
      userApplyRate: 0.6,
      // discardRate = 4 / (30 - 10) = 0.2
      discardRate: 0.2,
      // userUndoRate = (3 - 2) / 12 = 0.0833
      userUndoRate: 0.0833,
      // autoUndoRate = 2 / 10 = 0.2
      autoUndoRate: 0.2,
      // undoRate = 3 / (12 + 10) = 0.1364
      undoRate: 0.1364,
    });

    expect(report.answerFailuresByModel).toEqual([
      { model: "claude-haiku-5-5", totalAnswers: 50, failedAnswers: 5, failureRate: 0.1 },
      { model: "gpt-6-luna", totalAnswers: 250, failedAnswers: 5, failureRate: 0.02 },
    ]);
    expect(report.answerReports).toEqual({
      tableName: "AnswerReport",
      tableExists: false,
      count: null,
      note: ABSENT_ANSWER_REPORT_NOTE,
    });

    const table = formatHarnessReportTable(report);
    expect(table).toContain("gpt-6-luna");
    expect(table).toContain("UserApply%");
    expect(table).toContain("AutoUndo%");
    expect(table).toContain("60.0%");
    expect(table).toContain("20.0%");
    expect(table).toContain("Message.active = true");
    expect(table).toContain("not present");
    expect(table).not.toContain("UsageCounter(kind='report') sum");
  });

  it("queries AnswerReport row count when the table exists", async () => {
    const fakeQuery: RawQueryFn = async <T>(query: Prisma.Sql): Promise<T> => {
      if (query.sql.includes('"NoteProposal"')) return [] as T;
      if (query.sql.includes('"Message"')) return [] as T;
      if (query.sql.includes("information_schema.tables")) return [{ exists: true }] as T;
      if (query.sql.includes('"AnswerReport"')) return [{ count: 12 }] as T;
      throw new Error(`Unexpected query: ${query.sql}`);
    };

    const report = await collectHarnessReport(fakeQuery, { now: new Date("2026-12-07T00:00:00.000Z") });
    expect(report.answerReports).toEqual({
      tableName: "AnswerReport",
      tableExists: true,
      count: 12,
    });
    expect(formatHarnessReportTable(report)).toContain("AnswerReport rows: 12");
  });

  it("handles zero denominators cleanly without NaN", () => {
    const report = aggregateFeedbackData({
      now: new Date("2026-12-07T00:00:00.000Z"),
      since: null,
      pendingCutoff: new Date("2026-11-30T00:00:00.000Z"),
      proposalRows: [
        {
          isoWeek: "2026-W49",
          model: "",
          pageKind: "whiteboard",
          proposalKind: "EDIT",
          created: 0,
          userApplied: 0,
          autoApplied: 0,
          stillApplied: 0,
          discarded: 0,
          undone: 0,
          autoAppliedThenUndone: 0,
          pendingOver7Days: 0,
        },
      ],
      failureRows: [{ isoWeek: "2026-W49", model: "", totalAnswers: 0, failedAnswers: 0 }],
      answerReportTableExists: false,
      answerReportCount: null,
    });
    expect(report.proposals[0].model).toBe("(unknown)");
    expect(report.proposals[0].userApplyRate).toBe(0);
    expect(report.proposals[0].autoUndoRate).toBe(0);
    expect(report.proposals[0].undoRate).toBe(0);
    expect(report.answerFailuresByModel[0].failureRate).toBe(0);
  });
});
