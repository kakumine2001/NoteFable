import { describe, expect, it } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import {
  aggregateFeedbackData,
  assertReadOnlyGuard,
  buildAnswerFailureSql,
  buildProposalMetricsSql,
  collectHarnessReport,
  formatHarnessReportTable,
  parseCliArgs,
  type AnswerFailureWeekRow,
  type ProposalBucketRow,
  type RawQueryFn,
} from "./harness-report";

// scripts/harness-report.ts の集計・SQL 安全性・読み取り専用ガードの単体テスト（DB 接続なし）。

describe("harness-report safety guards and CLI parsing", () => {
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

  it("never references content, payload, providerContext, or activity text columns in SQL", () => {
    const now = new Date("2026-12-07T00:00:00.000Z");
    const pendingCutoff = new Date("2026-11-30T00:00:00.000Z");
    const proposalSql = buildProposalMetricsSql("notefable", { pendingCutoff, since: new Date("2026-11-01T00:00:00.000Z") });
    const failureSql = buildAnswerFailureSql("notefable", { since: new Date("2026-11-01T00:00:00.000Z") });

    // 本文・ペイロード・推論詳細の列は一切選択・参照しない。
    for (const q of [proposalSql, failureSql]) {
      expect(q.sql).not.toMatch(/"content"/i);
      expect(q.sql).not.toMatch(/"payload"/i);
      expect(q.sql).not.toMatch(/"providerContext"/i);
      expect(q.sql).not.toMatch(/'detail'/i);
      expect(q.sql).not.toMatch(/'text'/i);
    }

    // パラメーター化クエリになっていること（日付文字列を直埋めしない）。
    expect(proposalSql.values).toContainEqual(pendingCutoff);
    expect(failureSql.sql).toContain('m."active" = true');
    expect(failureSql.sql).toContain("step->>'kind' = 'failure'");
    expect(now.getTime()).toBeGreaterThan(pendingCutoff.getTime());
  });
});

describe("harness-report aggregation with fake query runner", () => {
  it("aggregates proposal buckets, per-model failure rates, and absent AnswerReport table", async () => {
    const proposalRows: ProposalBucketRow[] = [
      {
        isoWeek: "2026-W49",
        model: "gpt-6-luna",
        pageKind: "note",
        proposalKind: "EDIT",
        created: 20,
        applied: 14,
        discarded: 3,
        undone: 2,
        autoAppliedThenUndone: 1,
        pendingOver7Days: 1,
      },
      {
        isoWeek: "2026-W49",
        model: "claude-haiku-5-5",
        pageKind: "slides",
        proposalKind: "CREATE",
        created: 10,
        applied: 6,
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
      if (query.sql.includes('"UsageCounter"')) return [{ count: 7 }] as T;
      throw new Error(`Unexpected query: ${query.sql}`);
    };

    const report = await collectHarnessReport(fakeQuery, {
      schema: "notefable",
      now: new Date("2026-12-07T00:00:00.000Z"),
      weeks: 4,
    });

    expect(calls).toHaveLength(4);
    expect(report.proposals).toHaveLength(2);
    // ソート順（週降順 → モデル昇順）で claude-haiku-5-5 が先、gpt-6-luna が次。
    expect(report.proposals[0].model).toBe("claude-haiku-5-5");
    expect(report.proposals[1]).toMatchObject({
      model: "gpt-6-luna",
      created: 20,
      applied: 14,
      discarded: 3,
      undone: 2,
      autoAppliedThenUndone: 1,
      pendingOver7Days: 1,
      applyRate: 0.7,
      discardRate: 0.15,
      undoRate: 0.125,
    });

    expect(report.answerFailuresByModel).toEqual([
      { model: "claude-haiku-5-5", totalAnswers: 50, failedAnswers: 5, failureRate: 0.1 },
      { model: "gpt-6-luna", totalAnswers: 250, failedAnswers: 5, failureRate: 0.02 },
    ]);
    expect(report.answerReports).toEqual({
      tableName: "AnswerReport",
      tableExists: false,
      count: null,
      usageCounterReportTotal: 7,
    });

    const table = formatHarnessReportTable(report);
    expect(table).toContain("gpt-6-luna");
    expect(table).toContain("70.0%");
    expect(table).toContain("10.0%");
    expect(table).toContain("UsageCounter(kind='report') sum: 7");
  });

  it("queries AnswerReport row count when the table exists", async () => {
    const fakeQuery: RawQueryFn = async <T>(query: Prisma.Sql): Promise<T> => {
      if (query.sql.includes('"NoteProposal"')) return [] as T;
      if (query.sql.includes('"Message"')) return [] as T;
      if (query.sql.includes("information_schema.tables")) return [{ exists: true }] as T;
      if (query.sql.includes('"AnswerReport"')) return [{ count: 12 }] as T;
      if (query.sql.includes('"UsageCounter"')) return [{ count: 12 }] as T;
      throw new Error(`Unexpected query: ${query.sql}`);
    };

    const report = await collectHarnessReport(fakeQuery, { now: new Date("2026-12-07T00:00:00.000Z") });
    expect(report.answerReports).toEqual({
      tableName: "AnswerReport",
      tableExists: true,
      count: 12,
      usageCounterReportTotal: 12,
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
          applied: 0,
          discarded: 0,
          undone: 0,
          autoAppliedThenUndone: 0,
          pendingOver7Days: 0,
        },
      ],
      failureRows: [{ isoWeek: "2026-W49", model: "", totalAnswers: 0, failedAnswers: 0 }],
      answerReportTableExists: false,
      answerReportCount: null,
      usageCounterReportTotal: 0,
    });
    expect(report.proposals[0].model).toBe("(unknown)");
    expect(report.proposals[0].applyRate).toBe(0);
    expect(report.proposals[0].undoRate).toBe(0);
    expect(report.answerFailuresByModel[0].failureRate).toBe(0);
  });
});
