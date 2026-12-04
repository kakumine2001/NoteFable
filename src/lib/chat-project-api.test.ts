import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PROJECT_COLOR_KEYS, PROJECT_ICON_KEYS } from "./chat-project-meta";
import {
  listProjectSummaries,
  MAX_PROJECT_DESCRIPTION,
  MAX_PROJECT_FILES,
  MAX_PROJECT_INSTRUCTIONS,
  MAX_PROJECT_NOTES,
  readProjectSummary,
  validProjectColor,
  validProjectDescription,
  validProjectIcon,
  validProjectInstructions,
  validProjectName,
  validProjectNoteIds,
  validProjectPinned,
} from "./chat-project-api";

const status = (action: () => unknown) => { try { action(); } catch (error) { return (error as { status?: number }).status; } };

describe("project limits", () => {
  it("shares the documented limits", () => {
    expect([MAX_PROJECT_INSTRUCTIONS, MAX_PROJECT_NOTES, MAX_PROJECT_DESCRIPTION, MAX_PROJECT_FILES]).toEqual([4000, 5, 200, 10]);
  });
});

describe("project metadata validators", () => {
  it("normalizes descriptions and rejects oversized or control characters", () => {
    expect(validProjectDescription("  UI  redesign \n notes ")).toBe("UI redesign notes");
    expect(validProjectDescription("   ")).toBeNull();
    expect(validProjectDescription(null)).toBeNull();
    expect(status(() => validProjectDescription("x".repeat(201)))).toBe(400);
    expect(status(() => validProjectDescription("a\u0000b"))).toBe(400);
    expect(status(() => validProjectDescription(123))).toBe(400);
  });

  it("accepts curated icons and colors, normalizing defaults to null", () => {
    expect(validProjectIcon("folder")).toBeNull();
    expect(validProjectIcon("flask")).toBe("flask");
    expect(validProjectIcon(null)).toBeNull();
    expect(status(() => validProjectIcon("unknown-icon"))).toBe(400);

    expect(validProjectColor("blue")).toBeNull();
    expect(validProjectColor("orange")).toBe("orange");
    expect(validProjectColor("")).toBeNull();
    expect(status(() => validProjectColor("neon"))).toBe(400);

    expect(validProjectPinned(true)).toBe(true);
    expect(validProjectPinned(false)).toBe(false);
    expect(status(() => validProjectPinned("yes"))).toBe(400);
  });
});

describe("project instructions", () => {
  it.each([
    ["  Be brief.  \n", "Be brief."],
    ["a\r\nb\rc", "a\nb\nc"],
    ["tab\there", "tab\there"],
    ["", null],
    ["   \n\t", null],
    [null, null],
    ["日本語で答える。", "日本語で答える。"],
  ])("normalizes %j", (input, expected) => {
    expect(validProjectInstructions(input)).toBe(expected);
  });

  it("allows 4000 characters after trimming and rejects more", () => {
    expect(validProjectInstructions(` ${"x".repeat(4000)} `)).toHaveLength(4000);
    expect(status(() => validProjectInstructions("x".repeat(4001)))).toBe(400);
  });

  it.each([[5], [true], [{}], [["a"]], ["a\u0000b"], ["bell\u0007"], ["del\u007f"]])("rejects %j", (input) => {
    expect(status(() => validProjectInstructions(input))).toBe(400);
  });
});

describe("project note IDs", () => {
  it("keeps the order and trims", () => {
    expect(validProjectNoteIds([" b ", "a"])).toEqual(["b", "a"]);
    expect(validProjectNoteIds([])).toEqual([]);
  });

  it.each([
    [["a", "b", "c", "d", "e", "f"]],
    [["a", "a"]],
    [["a", " a "]],
    [[""]],
    [["a", null]],
    [[1]],
    [["x".repeat(101)]],
    ["a"],
    [{ 0: "a" }],
    [null],
    [undefined],
  ])("rejects %j", (input) => {
    expect(status(() => validProjectNoteIds(input))).toBe(400);
  });
});

describe("project names keep their wording", () => {
  it("talks about projects, not groups", () => {
    expect(() => validProjectName("")).toThrow("Enter a project name.");
  });
});

describe("project summaries", () => {
  const db = (rows: unknown[], flagged: unknown[], one?: unknown) => ({
    chatProject: { findMany: vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(flagged), findFirst: vi.fn().mockResolvedValue(one) },
  }) as never;

  it("counts live notes, pages and files and flags projects that have instructions", async () => {
    const client = db(
      [
        {
          id: "a",
          name: "A",
          position: 0,
          description: "Desc",
          icon: "flask",
          color: "orange",
          pinned: true,
          notes: [{ note: { projectId: "a" } }, { note: { projectId: "other" } }, { note: { projectId: null } }],
          _count: { notes: 3, pages: 4, files: 2 },
        },
        { id: "b", name: "B", position: 1, notes: [], _count: { notes: 0, pages: 0, files: 0 } },
      ],
      [{ id: "b" }],
    );
    expect(await listProjectSummaries(client, "mine")).toEqual([
      { id: "a", name: "A", position: 0, description: "Desc", icon: "flask", color: "orange", pinned: true, noteCount: 3, pageCount: 4, fileCount: 2, knowledgeCount: 8, hasInstructions: false },
      { id: "b", name: "B", position: 1, description: null, icon: null, color: null, pinned: false, noteCount: 0, pageCount: 0, fileCount: 0, knowledgeCount: 0, hasInstructions: true },
    ]);
  });

  it("reads one summary for the owner only", async () => {
    const client = db([], [], { id: "a", name: "A", position: 2, instructions: "x", pinned: false, notes: [{ note: { projectId: null } }], _count: { notes: 1, pages: 2, files: 1 } });
    expect(await readProjectSummary(client, "mine", "a")).toEqual({
      id: "a", name: "A", position: 2, description: null, icon: null, color: null, pinned: false, noteCount: 1, pageCount: 2, fileCount: 1, knowledgeCount: 4, hasInstructions: true,
    });
    expect((client as unknown as { chatProject: { findFirst: { mock: { calls: [{ where: unknown }][] } } } }).chatProject.findFirst.mock.calls[0][0].where).toEqual({ id: "a", userId: "mine" });
    expect(await readProjectSummary(db([], [], null), "mine", "a")).toBeNull();
  });
});

describe("cross-platform project badge keys", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const extractList = (source: string, pattern: RegExp) => {
    const match = source.match(pattern);
    expect(match).not.toBeNull();
    return [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };

  it("keeps Android and iOS icon and color keys identical to chat-project-meta.ts", () => {
    const kt = readFileSync(path.join(root, "mobile/android/app/src/main/java/com/kakumine/notefable/ui/ProjectBadge.kt"), "utf8");
    const swift = readFileSync(path.join(root, "mobile/ios/NoteFable/Features/Sidebar/ProjectBadge.swift"), "utf8");
    expect(extractList(kt, /PROJECT_ICON_KEYS\s*=\s*listOf\(([\s\S]*?)\)/)).toEqual([...PROJECT_ICON_KEYS]);
    expect(extractList(kt, /PROJECT_COLOR_KEYS\s*=\s*listOf\(([\s\S]*?)\)/)).toEqual([...PROJECT_COLOR_KEYS]);
    expect(extractList(swift, /projectIconKeys:\s*\[String\]\s*=\s*\[([\s\S]*?)\]/)).toEqual([...PROJECT_ICON_KEYS]);
    expect(extractList(swift, /projectColorKeys:\s*\[String\]\s*=\s*\[([\s\S]*?)\]/)).toEqual([...PROJECT_COLOR_KEYS]);
  });
});
