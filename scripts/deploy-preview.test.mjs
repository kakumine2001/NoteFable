import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { deployPreview, parseArgs } from "./deploy-preview.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const ORIGIN = "https://github.com/kakumine2001/NoteFable.git";
const PROJECT = "prj_Zejp6FeNKA9IaENTYNGWtz650UCj";
const TEAM = "team_QHYvkIu0T4UZkL9tAJCB2diU";
const REPO = 1248199372;
const BRANCH = "feat/ui-polish";
const SHA = "a".repeat(40);
const NOW = 1_700_000_000_000;

function makePr(overrides = {}) {
  return {
    state: "open",
    number: 453,
    base: { repo: { id: REPO }, ref: "main" },
    head: { repo: { id: REPO }, ref: BRANCH, sha: SHA },
    ...overrides,
  };
}

function makePreview(overrides = {}) {
  return {
    id: "dpl_existing1",
    projectId: PROJECT,
    ownerId: TEAM,
    target: null,
    readyState: "READY",
    createdAt: NOW - 10_000,
    url: "notefable-abc-kaku10.vercel.app",
    gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: SHA },
    meta: { branchAlias: "notefable-git-feat-ui-polish-kaku10.vercel.app" },
    ...overrides,
  };
}

function setupCli({
  origin = ORIGIN,
  status = "",
  branch = BRANCH,
  sha = SHA,
  pulls = [makePr()],
  previews = [],
  postResponse = {
    id: "dpl_new123",
    projectId: PROJECT,
    target: null,
    status: "INITIALIZING",
    url: "notefable-new-kaku10.vercel.app",
    gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: SHA },
    meta: { branchAlias: "notefable-git-feat-ui-polish-kaku10.vercel.app", githubPrId: "453" },
  },
} = {}) {
  const posts = [];
  execFileSync.mockImplementation((command, args, options) => {
    if (command === "git") {
      const key = args.join(" ");
      if (key === "remote get-url origin") return origin;
      if (key === "status --porcelain") return status;
      if (key === "symbolic-ref --quiet --short HEAD") {
        if (branch === null) throw new Error("detached");
        return branch;
      }
      if (key === "rev-parse HEAD") return sha;
      throw new Error(`unexpected git: ${key}`);
    }
    const flatArgs = command === "cmd.exe" ? args[3].split('"').map(s => s.trim()).filter(Boolean) : [command, ...args];
    if (flatArgs[0] === "gh") return JSON.stringify([pulls]);
    if (flatArgs[0] === "vercel") {
      if (flatArgs.includes("POST")) {
        posts.push({ args: flatArgs, body: JSON.parse(options.input), stdio: options.stdio });
        if (postResponse instanceof Error) throw postResponse;
        return JSON.stringify(postResponse);
      }
      return JSON.stringify({ deployments: previews, pagination: { next: null } });
    }
    throw new Error(`unexpected command: ${command}`);
  });
  return { posts };
}

describe("parseArgs", () => {
  it("accepts --dry-run, --force, and standalone --", () => {
    expect(parseArgs([])).toEqual({ dryRun: false, force: false });
    expect(parseArgs(["--", "--dry-run", "--force"])).toEqual({ dryRun: true, force: true });
  });

  it("rejects unknown options like --prod", () => {
    expect(() => parseArgs(["--prod"])).toThrow("Unknown option: --prod");
  });
});

describe("deployPreview", () => {
  it("creates a Git-sourced Preview with omitted target and githubPrId", () => {
    const { posts } = setupCli();
    const lines = [];
    const result = deployPreview({ now: () => NOW, log: line => lines.push(line) });
    expect(result).toEqual({
      action: "created",
      id: "dpl_new123",
      state: "INITIALIZING",
      url: "https://notefable-new-kaku10.vercel.app",
      branchUrl: "https://notefable-git-feat-ui-polish-kaku10.vercel.app",
      prNumber: 453,
    });
    expect(posts).toHaveLength(1);
    expect(posts[0].args).toContain("/v13/deployments");
    expect(posts[0].stdio[0]).toBe("pipe");
    expect(posts[0].body).toEqual({
      name: "notefable",
      project: PROJECT,
      gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: SHA },
      meta: { githubPrId: "453" },
    });
    expect("target" in posts[0].body).toBe(false);
    expect(lines.some(l => l.includes("Neon may cancel"))).toBe(true);
  });

  it("supports dry-run without posting a deployment", () => {
    const { posts } = setupCli();
    const result = deployPreview({ dryRun: true, now: () => NOW, log: vi.fn() });
    expect(result.action).toBe("dry-run");
    expect(posts).toHaveLength(0);
  });

  it.each(["READY", "BUILDING", "INITIALIZING", "QUEUED"])("reuses an existing %s Preview for the same commit", readyState => {
    const { posts } = setupCli({ previews: [makePreview({ readyState })] });
    const result = deployPreview({ now: () => NOW, log: vi.fn() });
    expect(result.action).toBe("reused");
    expect(result.state).toBe(readyState);
    expect(posts).toHaveLength(0);
  });

  it("blocks duplicate creation right after a canceled Preview unless --force is passed", () => {
    const canceled = makePreview({ readyState: "CANCELED", createdAt: NOW - 30_000 });
    const { posts } = setupCli({ previews: [canceled] });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("canceled less than 2 minutes ago");
    expect(deployPreview({ dryRun: true, now: () => NOW, log: vi.fn() }).action).toBe("recent-cancel");
    expect(posts).toHaveLength(0);

    const forced = setupCli({ previews: [canceled] });
    const result = deployPreview({ force: true, now: () => NOW, log: vi.fn() });
    expect(result.action).toBe("created");
    expect(forced.posts[0].args).toContain("/v13/deployments?forceNew=1");
  });

  it("uses cancellation timestamp (ready) and branch-level pending cancel guard", () => {
    const slowCancel = makePreview({
      id: "dpl_slow_cancel",
      readyState: "CANCELED",
      createdAt: NOW - 5 * 60_000,
      ready: NOW - 30_000,
    });
    const { posts: p1 } = setupCli({ previews: [slowCancel] });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("canceled less than 2 minutes ago");
    expect(p1).toHaveLength(0);

    const earlierCommitCancel = makePreview({
      id: "dpl_prev_sha_cancel",
      readyState: "CANCELED",
      createdAt: NOW - 40_000,
      ready: NOW - 20_000,
      gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: "b".repeat(40) },
    });
    const { posts: p2 } = setupCli({ previews: [earlierCommitCancel] });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("canceled less than 2 minutes ago");
    expect(p2).toHaveLength(0);

    const preCancelActive = makePreview({
      id: "dpl_before_cancel",
      readyState: "READY",
      createdAt: NOW - 30_000,
      gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: "c".repeat(40) },
    });
    const { posts: p2b } = setupCli({ previews: [earlierCommitCancel, preCancelActive] });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("canceled less than 2 minutes ago");
    expect(p2b).toHaveLength(0);

    const replacement = makePreview({
      id: "dpl_prev_sha_ready",
      readyState: "READY",
      createdAt: NOW - 15_000,
      gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: "b".repeat(40) },
    });
    const { posts: p3 } = setupCli({ previews: [earlierCommitCancel, replacement] });
    expect(deployPreview({ now: () => NOW, log: vi.fn() }).action).toBe("created");
    expect(p3).toHaveLength(1);
  });

  it("allows deploying when the previous Preview errored or was canceled more than 2 minutes ago", () => {
    const oldCancel = makePreview({ readyState: "CANCELED", createdAt: NOW - 5 * 60_000 });
    const errored = makePreview({ id: "dpl_err", readyState: "ERROR", createdAt: NOW - 5_000 });
    const { posts } = setupCli({ previews: [oldCancel, errored] });
    expect(deployPreview({ now: () => NOW, log: vi.fn() }).action).toBe("created");
    expect(posts).toHaveLength(1);
  });

  it("ignores previews for other commits, other branches, or production", () => {
    const { posts } = setupCli({
      previews: [
        makePreview({ gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: "b".repeat(40) } }),
        makePreview({ gitSource: { type: "github", repoId: REPO, ref: "feat/other", sha: SHA } }),
        makePreview({ target: "production" }),
      ],
    });
    expect(deployPreview({ now: () => NOW, log: vi.fn() }).action).toBe("created");
    expect(posts).toHaveLength(1);
  });

  it.each([
    ["foreign origin", { origin: "https://github.com/fork/NoteFable.git" }, "not kakumine2001/NoteFable"],
    ["dirty worktree", { status: " M src/app/page.tsx" }, "uncommitted changes"],
    ["detached HEAD", { branch: null }, "detached HEAD"],
    ["main branch", { branch: "main" }, "from main"],
    ["missing PR", { pulls: [] }, "No open PR found"],
    ["fork PR", { pulls: [makePr({ head: { repo: { id: 999 }, ref: BRANCH, sha: SHA } })] }, "No open PR found"],
    ["unpushed commit", { pulls: [makePr({ head: { repo: { id: REPO }, ref: BRANCH, sha: "c".repeat(40) } })] }, "does not match open PR #453"],
    ["multiple matching PRs", { pulls: [makePr({ number: 1 }), makePr({ number: 2 })] }, "Multiple open PRs"],
  ])("refuses %s", (_label, opts, message) => {
    const { posts } = setupCli(opts);
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow(message);
    expect(posts).toHaveLength(0);
  });

  it("revalidates PR head right before POST and rejects stale SHA", () => {
    let ghCalls = 0;
    const posts = [];
    execFileSync.mockImplementation((command, args, options) => {
      if (command === "git") {
        const key = args.join(" ");
        if (key === "remote get-url origin") return ORIGIN;
        if (key === "status --porcelain") return "";
        if (key === "symbolic-ref --quiet --short HEAD") return BRANCH;
        if (key === "rev-parse HEAD") return SHA;
      }
      const flatArgs = command === "cmd.exe" ? args[3].split('"').map(s => s.trim()).filter(Boolean) : [command, ...args];
      if (flatArgs[0] === "gh") {
        ghCalls += 1;
        const sha = ghCalls === 1 ? SHA : "d".repeat(40);
        return JSON.stringify([[makePr({ head: { repo: { id: REPO }, ref: BRANCH, sha } })]]);
      }
      if (flatArgs[0] === "vercel") {
        if (flatArgs.includes("POST")) {
          posts.push(options.input);
          return JSON.stringify({});
        }
        return JSON.stringify({ deployments: [], pagination: { next: null } });
      }
      throw new Error(`unexpected: ${command}`);
    });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("does not match open PR #453");
    expect(posts).toHaveLength(0);
  });

  it("rejects unexpected production, repo, custom env, PR mismatch, terminal state, and strips diagnostics", () => {
    setupCli({
      postResponse: { id: "dpl_badprod", projectId: PROJECT, target: "production", gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: SHA } },
    });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("Unexpected Vercel Preview response");

    setupCli({
      postResponse: { id: "dpl_badrepo", projectId: PROJECT, target: null, gitSource: { type: "github", repoId: 999, ref: BRANCH, sha: SHA } },
    });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("Unexpected Vercel Preview response");

    setupCli({
      postResponse: { id: "dpl_badenv", projectId: PROJECT, target: null, customEnvironmentId: "env_1", gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: SHA } },
    });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("Unexpected Vercel Preview response");

    setupCli({
      postResponse: { id: "dpl_badpr", projectId: PROJECT, target: null, gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: SHA }, meta: { githubPrId: "999" } },
    });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("Unexpected Vercel Preview response");

    setupCli({
      postResponse: { id: "dpl_blocked", projectId: PROJECT, target: null, status: "BLOCKED", gitSource: { type: "github", repoId: REPO, ref: BRANCH, sha: SHA }, meta: { githubPrId: "453" } },
    });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow("returned terminal state BLOCKED");

    setupCli({ postResponse: new Error("secret bearer token") });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow(/^vercel request failed; check CLI installation, login and access$/);

    execFileSync.mockImplementationOnce(() => {
      throw new Error("fatal: bad config line 1 https://user:secret@github.com");
    });
    expect(() => deployPreview({ now: () => NOW, log: vi.fn() })).toThrow(/^git remote failed; check repository state and git configuration\.$/);
  });

  it("uses cmd.exe wrapper with piped stdin on Windows", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const { posts } = setupCli();
    expect(deployPreview({ now: () => NOW, log: vi.fn() }).action).toBe("created");
    expect(posts).toHaveLength(1);
    expect(execFileSync.mock.calls.some(([cmd]) => cmd === "cmd.exe")).toBe(true);
    expect(posts[0].stdio[0]).toBe("pipe");
  });
});
