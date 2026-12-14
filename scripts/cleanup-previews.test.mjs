import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { cleanupPreviews } from "./cleanup-previews.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const repoId = 1248199372;
const ref = "feat/old";
const sha = "1".repeat(40);
const preview = {
  id: "dpl_1", projectId: "prj_Zejp6FeNKA9IaENTYNGWtz650UCj", ownerId: "team_QHYvkIu0T4UZkL9tAJCB2diU",
  target: null, readyState: "READY", isRollbackCandidate: false, createdAt: Date.now(),
  gitSource: { type: "github", repoId, ref, sha },
  meta: { githubCommitRepoId: String(repoId), githubCommitSha: sha, githubCommitRef: ref, githubPrId: "42" },
  alias: [], oidcTokenClaims: { environment: "preview" },
};
const open = {
  state: "open", number: 43, base: { repo: { id: repoId }, ref: "main" },
  head: { ref: "other", sha: "2".repeat(40) },
};
const noAliases = { aliases: [] };
const page = (...deployments) => ({ deployments, pagination: { next: null } });
const respond = (...replies) => {
  for (const reply of replies) execFileSync.mockReturnValueOnce(JSON.stringify(reply));
};
// The Windows .cmd wrapper quotes each argument.
const deletions = () => execFileSync.mock.calls
  .filter(([command]) => command === "vercel")
  .map(([, args]) => args.map(arg => arg.replace(/^"|"$/g, "")))
  .filter(args => args.includes("DELETE"));

it("sweeps completed Previews across pages only after checking fresh PRs", () => {
  respond({ deployments: [], pagination: { next: 123 } }, page(preview), [[]], preview, noAliases, [[]],
    { state: "DELETED", uid: preview.id });
  cleanupPreviews(false);
  expect(execFileSync.mock.calls[1][1][1]).toContain("&until=123");
  expect(deletions()).toEqual([expect.arrayContaining(["/v13/deployments/dpl_1"])]);
});

it("protects production, rollback, missing data, foreign, pending and pre-PR builds", () => {
  const entries = [
    { target: "production" }, { target: undefined }, { customEnvironmentId: "env" },
    { isRollbackCandidate: true }, { isRollbackCandidate: undefined }, { gitSource: null },
    { projectId: "other" }, { ownerId: "other" }, { readyState: "BUILDING" }, { id: "dpl_wrong?force=1" },
    { meta: { ...preview.meta, githubPrId: null } },
    { gitSource: { ...preview.gitSource, repoId: 2 } },
    { gitSource: { ...preview.gitSource, ref: "main" }, meta: { ...preview.meta, githubCommitRef: "main" } },
  ];
  respond(page(...entries.map(change => ({ ...preview, ...change }))));
  cleanupPreviews(false);
  expect(execFileSync).toHaveBeenCalledTimes(1);
});

it.each([
  { number: 42 }, { head: { ...open.head, ref } }, { head: { ...open.head, sha } },
  { base: { ...open.base, ref } },
])("protects an open PR from any page %j", change => {
  respond(page(preview), [[], [{ ...open, ...change }]]);
  cleanupPreviews(false);
  expect(execFileSync).toHaveBeenCalledTimes(2);
});

it("handles orphaned branches and defaults to dry-run", () => {
  const orphan = { ...preview, createdAt: 1, meta: { ...preview.meta, githubPrId: null } };
  respond(page(orphan), [[]], orphan, noAliases);
  cleanupPreviews();
  expect(execFileSync).toHaveBeenCalledTimes(4);
  expect(deletions()).toHaveLength(0);
});

it("protects a reopened PR", () => {
  respond(page(preview), [[]], preview, noAliases, [[{ ...open, number: 42 }]]);
  cleanupPreviews(false);
  expect(deletions()).toHaveLength(0);
});

it.each([
  { target: "production" }, { oidcTokenClaims: {} }, { alias: ["app.notefable.com"] },
  { isRollbackCandidate: true }, { id: "dpl_other" }, { gitSource: undefined },
])("rejects unsafe detail %j", change => {
  respond(page(preview), [[]], { ...preview, ...change });
  cleanupPreviews(false);
  expect(deletions()).toHaveLength(0);
});

it.each([
  [page(preview), []], [page(preview), [[{}]]], [page(preview), [[]], preview],
  [page(preview), [[]], preview, {}], [page(preview), [[]], preview, noAliases],
  [{ deployments: [preview], pagination: {} }],
])("stops on read failures or incomplete responses", (...responses) => {
  respond(...responses);
  expect(() => cleanupPreviews(false)).toThrow();
  expect(deletions()).toHaveLength(0);
});

it("protects domains assigned after creation", () => {
  respond(page(preview), [[]], preview, { aliases: [{ alias: "app.notefable.com" }] });
  cleanupPreviews(false);
  expect(deletions()).toHaveLength(0);
});

it("accepts a string repo ID and only the automatic branch alias", () => {
  const alias = "notefable-git-feat-old-kaku10.vercel.app";
  const branch = {
    ...preview, gitSource: { ...preview.gitSource, repoId: String(repoId) },
    meta: { ...preview.meta, branchAlias: alias }, automaticAliases: [alias], alias: [alias],
  };
  respond(page(branch), [[]], branch, { aliases: [{ alias }] }, [[]], { uid: branch.id, state: "DELETED" });
  cleanupPreviews(false);
  expect(execFileSync.mock.calls[2][1][1]).toContain("?withGitRepoInfo=true");
  expect(deletions()).toHaveLength(1);
});
