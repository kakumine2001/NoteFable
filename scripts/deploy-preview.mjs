#!/usr/bin/env node
// Local only. Triggers a single Git-sourced Vercel Preview deployment for the
// current pushed PR branch using the signed-in GitHub and Vercel CLIs (never a
// token in the repo or PR jobs, and never uploading uncommitted local files).
//
//   npm run preview:deploy              reuse or create Preview for current PR
//   npm run preview:deploy -- --dry-run validate and print the planned request
//   npm run preview:deploy -- --force   create a new Preview even if one exists

import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { listPreviews, openPulls, project, repo, request, team } from "./cleanup-previews.mjs";

const UPSTREAM = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)kakumine2001\/NoteFable(?:\.git)?$/i;
const ACTIVE_STATES = new Set(["READY", "BUILDING", "INITIALIZING", "QUEUED"]);
const RECENT_CANCEL_MS = 2 * 60 * 1000;
const PROJECT_NAME = "notefable";
const SCOPE = "kaku10";

function git(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    throw new Error(`git ${args[0]} failed; check repository state and git configuration.`);
  }
}

function findMatchingPr(branch, sha) {
  const matchingPrs = openPulls().filter(
    p => p.head?.ref === branch && (p.head.repo?.id === repo || p.head.repo?.id === String(repo)),
  );
  if (!matchingPrs.length) {
    throw new Error(`No open PR found in kakumine2001/NoteFable for branch "${branch}". Push the branch and open a PR first.`);
  }
  const exactPrs = matchingPrs.filter(p => p.head.sha === sha);
  if (!exactPrs.length) {
    const remoteSha = matchingPrs[0].head.sha.slice(0, 8);
    throw new Error(
      `Local HEAD (${sha.slice(0, 8)}) does not match open PR #${matchingPrs[0].number} head (${remoteSha}). Push your commits before deploying a Preview.`,
    );
  }
  if (exactPrs.length > 1) {
    const numbers = exactPrs.map(p => `#${p.number}`).join(", ");
    throw new Error(`Multiple open PRs (${numbers}) match branch "${branch}" at ${sha.slice(0, 8)}.`);
  }
  return exactPrs[0];
}

export function parseArgs(argv) {
  let dryRun = false;
  let force = false;
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--force") force = true;
    else throw new Error(`Unknown option: ${arg}. Supported flags: --dry-run, --force.`);
  }
  return { dryRun, force };
}

function sameBranchPreview(d, branch) {
  const src = d.gitSource;
  return d.projectId === project && d.ownerId === team && d.target === null &&
    !d.customEnvironmentId && !d.customEnvironment &&
    src?.type === "github" && (src.repoId === repo || src.repoId === String(repo)) &&
    src.ref === branch;
}

function cancelTimestamp(d) {
  for (const ts of [d.canceledAt, d.ready, d.createdAt]) {
    if (Number.isSafeInteger(ts)) return ts;
  }
  return null;
}

function deploymentId(d) {
  return d.id ?? d.uid ?? "";
}

function deploymentState(d) {
  return d.readyState ?? d.status ?? d.state ?? "UNKNOWN";
}

function formatUrl(host) {
  if (typeof host !== "string" || !host) return null;
  return /^https?:\/\//i.test(host) ? host : `https://${host}`;
}

export function deployPreview({ dryRun = false, force = false, now = () => Date.now(), log = console.log } = {}) {
  const origin = git(["remote", "get-url", "origin"]);
  if (!UPSTREAM.test(origin)) {
    throw new Error("Refusing to deploy Preview: origin remote is not kakumine2001/NoteFable.");
  }

  if (git(["status", "--porcelain"]) !== "") {
    throw new Error("Refusing to deploy Preview: working tree has uncommitted changes. Commit and push first.");
  }

  let branch;
  try {
    branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    throw new Error("Refusing to deploy Preview: detached HEAD. Check out the PR branch first.");
  }
  if (!branch || branch === "main") {
    throw new Error("Refusing to deploy Preview from main. Merging to main triggers Production automatically.");
  }

  const sha = git(["rev-parse", "HEAD"]);
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error("Refusing to deploy Preview: could not resolve a 40-character HEAD commit SHA.");
  }

  const pr = findMatchingPr(branch, sha);

  const branchPreviews = listPreviews()
    .filter(d => sameBranchPreview(d, branch))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const sameCommit = branchPreviews.filter(d => d.gitSource?.sha === sha);

  if (!force) {
    const active = sameCommit.find(d => ACTIVE_STATES.has(deploymentState(d)));
    if (active) {
      const id = deploymentId(active);
      const state = deploymentState(active);
      const url = formatUrl(active.url);
      const branchUrl = formatUrl(active.meta?.branchAlias);
      log(`Reusing Preview ${id} (${state}) for PR #${pr.number} (${branch} @ ${sha.slice(0, 8)})${url ? `: ${url}` : ""}`);
      if (branchUrl && branchUrl !== url) log(`Branch URL: ${branchUrl}`);
      return { action: "reused", id, state, url, branchUrl, prNumber: pr.number };
    }

    const recentCancel = branchPreviews.find(d => {
      if (deploymentState(d) !== "CANCELED") return false;
      const canceledAt = cancelTimestamp(d);
      if (canceledAt === null || now() - canceledAt >= RECENT_CANCEL_MS) return false;
      const hasReplacement = branchPreviews.some(
        other => other !== d && ACTIVE_STATES.has(deploymentState(other)) && (other.createdAt ?? 0) >= (d.createdAt ?? 0),
      );
      return !hasReplacement;
    });
    if (recentCancel) {
      const id = deploymentId(recentCancel);
      const message = `Preview ${id} for PR #${pr.number} was canceled less than 2 minutes ago (Neon may still be creating the isolated branch database and redeploying). Wait a moment and rerun, or pass --force.`;
      if (dryRun) {
        log(`[dry-run] ${message}`);
        return { action: "recent-cancel", id, prNumber: pr.number };
      }
      throw new Error(message);
    }
  }

  // Omit `target` intentionally: per Vercel's /v13/deployments schema, omitting
  // `target` creates a Preview deployment (target: null). Passing "preview" is
  // treated as a custom environment name instead.
  const body = {
    name: PROJECT_NAME,
    project,
    gitSource: { type: "github", repoId: repo, ref: branch, sha },
    meta: { githubPrId: String(pr.number) },
  };
  const endpoint = force ? "/v13/deployments?forceNew=1" : "/v13/deployments";

  if (dryRun) {
    log(`[dry-run] Would POST ${endpoint} for PR #${pr.number} (${branch} @ ${sha.slice(0, 8)})`);
    return { action: "dry-run", endpoint, body, prNumber: pr.number };
  }

  // Revalidate open PR head right before POST in case the branch was updated while paginating previews.
  const latestPr = findMatchingPr(branch, sha);
  if (latestPr.number !== pr.number) {
    throw new Error(`Open PR for branch "${branch}" changed from #${pr.number} to #${latestPr.number}; rerun to deploy.`);
  }

  const created = request(
    "vercel",
    ["api", endpoint, "--scope", SCOPE, "-X", "POST", "--input", "-"],
    JSON.stringify(body),
  );
  const id = deploymentId(created);
  if (!/^dpl_[a-zA-Z0-9]+$/.test(id) || created.projectId !== project || created.target !== null ||
      created.customEnvironmentId || created.customEnvironment ||
      created.gitSource?.type !== "github" ||
      (created.gitSource.repoId !== repo && created.gitSource.repoId !== String(repo)) ||
      created.gitSource.ref !== branch || created.gitSource.sha !== sha ||
      (created.meta?.githubPrId !== undefined && String(created.meta.githubPrId) !== String(pr.number))) {
    throw new Error("Unexpected Vercel Preview response; verify deployment target and state in Vercel.");
  }

  const state = deploymentState(created);
  if (state === "ERROR" || state === "BLOCKED") {
    throw new Error(`Vercel Preview ${id} returned terminal state ${state}; inspect deployment in Vercel.`);
  }
  const url = formatUrl(created.url);
  const branchUrl = formatUrl(created.meta?.branchAlias);
  log(`Created Preview ${id} (${state}) for PR #${pr.number} (${branch} @ ${sha.slice(0, 8)})`);
  if (url) log(`Deployment URL: ${url}`);
  if (branchUrl && branchUrl !== url) log(`Branch URL: ${branchUrl}`);
  log("Note: On a branch's first Preview, Neon may cancel this initial build to create the isolated branch database and automatically start a replacement deployment. Wait for the PR's Vercel check to pass.");
  return { action: "created", id, state, url, branchUrl, prNumber: pr.number };
}

const isDirectRun = Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  try {
    deployPreview(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
