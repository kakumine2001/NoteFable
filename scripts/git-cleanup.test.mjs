import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { cleanupPreviews } from "./cleanup-previews.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("./cleanup-previews.mjs", () => ({ cleanupPreviews: vi.fn() }));
const origin = "https://github.com/kakumine2001/NoteFable.git";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.resetModules();
  vi.unstubAllGlobals();
});

async function run({ url = origin, branch = "main", here = "/main", dirty = false,
  synced = true, dry = false, ahead = false } = {}) {
  vi.stubGlobal("process", { ...process, argv: dry ? ["--dry-run"] : [], exitCode: 0 });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  execFileSync.mockImplementation((command, args) => {
    if (command !== "git") throw new Error("unexpected command");
    switch (args.join(" ")) {
      case "worktree list --porcelain": return `worktree /main\nHEAD local\nbranch refs/heads/${branch}`;
      case "rev-parse --show-toplevel": return here;
      case "remote get-url origin": return url;
      case "-C /main status --porcelain": return dirty ? " M file" : "";
      case "rev-parse origin/main": return synced ? "local" : "remote";
      case "-C /main rev-parse HEAD":
      case "rev-parse HEAD": return "local";
      case "merge-base --is-ancestor HEAD origin/main":
        if (ahead) throw new Error("not an ancestor");
    }
    return "";
  });
  await import("./git-cleanup.mjs");
}

it.each([origin, "ssh://git@github.com/kakumine2001/NoteFable.git",
  "git@github.com:kakumine2001/NoteFable", "https://user@github.com/kakumine2001/NoteFable"])(
  "runs the sweep on clean main at %s", async url => {
    await run({ url });
    expect(cleanupPreviews).toHaveBeenCalledWith(false);
  },
);

it.each([{ url: "https://github.com/fork/NoteFable" }, { dirty: true }, { branch: "topic" },
  { synced: false }, { dry: true, synced: false, ahead: true }])("reports skipped cleanup %j", async state => {
  await run(state);
  expect(cleanupPreviews).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Preview cleanup skipped"));
});

it("does not sweep from task worktrees", async () => {
  await run({ here: "/task" });
  expect(cleanupPreviews).not.toHaveBeenCalled();
});

it("shows the plan even before a dry-run fast-forward", async () => {
  await run({ dry: true, synced: false });
  expect(cleanupPreviews).toHaveBeenCalledWith(true);
});

it("reports failures to the caller", async () => {
  cleanupPreviews.mockImplementationOnce(() => { throw new Error("failed"); });
  await run();
  expect(process.exitCode).toBe(1);
  expect(console.error).toHaveBeenCalledWith("Preview cleanup incomplete: failed");
});
