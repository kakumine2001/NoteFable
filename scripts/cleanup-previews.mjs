// Local only. Use the signed-in CLIs, never a token in the repo or PR jobs.
import { execFileSync } from "node:child_process";

export const project = "prj_Zejp6FeNKA9IaENTYNGWtz650UCj";
export const team = "team_QHYvkIu0T4UZkL9tAJCB2diU";
export const repo = 1248199372;
const finished = new Set(["READY", "ERROR", "CANCELED", "BLOCKED"]);
const hour = 60 * 60 * 1000;

export function request(command, args, input) {
  try {
    const options = { encoding: "utf8", timeout: 30000, maxBuffer: 32 * 1024 * 1024,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(input === undefined ? {} : { input }) };
    // Windows npm installs vercel.cmd. Quote the entire URL so query separators
    // remain literal and reject expansions or escapes before invoking cmd.
    const windows = process.platform === "win32" && command === "vercel";
    if (windows && args.some(arg => /[^a-zA-Z0-9_/?=&-]/.test(arg))) throw new Error("unsafe argument");
    const output = windows
      ? execFileSync("cmd.exe", ["/d", "/s", "/c", `"vercel "${args.join('" "')}""`],
          { ...options, windowsVerbatimArguments: true })
      : execFileSync(command, args, options);
    return JSON.parse(output);
  } catch {
    // Do not print response bodies, environment data or CLI diagnostics.
    throw new Error(`${command} request failed; check CLI installation, login and access`);
  }
}

function vercel(endpoint, remove = false) {
  return request("vercel", ["api", endpoint, "--scope", "kaku10",
    ...(remove ? ["--method", "DELETE", "--dangerously-skip-permissions"] : [])]);
}

export function openPulls() {
  const pages = request("gh", ["api", "--hostname", "github.com", "--paginate", "--slurp",
    "repos/kakumine2001/NoteFable/pulls?state=open&per_page=100"]);
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray))
    throw new Error("missing GitHub PR list");
  const pulls = pages.flat();
  if (!pulls.every(p => p.state === "open" && p.base?.repo?.id === repo &&
      Number.isInteger(p.number) && p.head?.ref && p.head.sha && p.base.ref))
    throw new Error("incomplete GitHub PR data");
  return pulls;
}

function isPreview(d) {
  const git = d.gitSource;
  return d.projectId === project && d.ownerId === team && d.target === null &&
    !d.customEnvironmentId && !d.customEnvironment && finished.has(d.readyState) &&
    git?.type === "github" && (git.repoId === repo || git.repoId === String(repo)) && typeof git.ref === "string" &&
    git.ref && git.ref !== "main" && /^[a-f0-9]{40}$/.test(git.sha) &&
    d.meta?.githubCommitRepoId === String(repo) && d.meta.githubCommitRef === git.ref &&
    d.meta.githubCommitSha === git.sha;
}

function inUse(d, pulls) {
  const { ref, sha, prId } = d.gitSource;
  return pulls.some(p => p.head.ref === ref || p.base.ref === ref || p.head.sha === sha ||
    String(p.number) === String(d.meta.githubPrId) || String(p.number) === String(prId));
}

export function listPreviews() {
  const deployments = [];
  let until = null;
  do {
    const page = vercel(`/v6/deployments?projectId=${project}&target=preview&limit=100` +
      (until ? `&until=${until}` : ""));
    const next = page.pagination?.next;
    if (next !== null && (!Number.isSafeInteger(next) || next <= 0 || (until !== null && next >= until)))
      throw new Error("invalid Vercel pagination");
    deployments.push(...page.deployments);
    until = next;
  } while (until);
  return deployments;
}

export function cleanupPreviews(dryRun = true) {
  const candidates = listPreviews().filter(d => isPreview(d) && d.isRollbackCandidate === false &&
    /^dpl_[a-zA-Z0-9]+$/.test(d.id) && Number.isSafeInteger(d.createdAt) &&
    // Git pushes can deploy before their PR exists.
    ([d.meta.githubPrId, d.gitSource.prId].some(id => /^[1-9]\d*$/.test(id)) || Date.now() - d.createdAt >= hour));
  if (!candidates.length) return;
  const pulls = openPulls();
  for (const d of candidates) {
    if (inUse(d, pulls)) continue;
    const endpoint = `/v13/deployments/${d.id}`;
    // Details expose the actual environment and aliases. Rollback eligibility
    // is only present on the list response.
    const current = vercel(`${endpoint}?withGitRepoInfo=true`);
    if (!isPreview(current) || current.id !== d.id || current.isRollbackCandidate ||
        current.oidcTokenClaims?.environment !== "preview" ||
        current.gitSource.sha !== d.gitSource.sha || current.gitSource.ref !== d.gitSource.ref ||
        !Array.isArray(current.alias) || current.alias.some(alias =>
          alias !== current.meta.branchAlias || !alias.endsWith("-kaku10.vercel.app"))) {
      console.log(`keep ${d.id}: unable to verify an ordinary Preview`);
      continue;
    }
    if (inUse(current, pulls)) continue;
    // The deployment's alias field only describes aliases at creation time.
    const { aliases, pagination } = vercel(`/v2/deployments/${d.id}/aliases`);
    if (!Array.isArray(aliases) || pagination?.next) throw new Error("incomplete Vercel alias list");
    if (aliases.some(({ alias }) => alias !== current.meta.branchAlias ||
        !current.automaticAliases?.includes(alias) || !alias.endsWith("-kaku10.vercel.app"))) {
      console.log(`keep ${d.id}: additional domain in use`);
      continue;
    }
    if (!dryRun) {
      const latest = openPulls();
      if (inUse(d, latest) || inUse(current, latest)) continue;
      const removed = vercel(endpoint, true);
      if (removed.state !== "DELETED" || removed.uid !== d.id)
        throw new Error(`unconfirmed deletion of ${d.id}`);
    }
    console.log(`${dryRun ? "[dry-run] " : ""}delete Vercel Preview ${d.id} (${d.gitSource.ref})`);
  }
}
