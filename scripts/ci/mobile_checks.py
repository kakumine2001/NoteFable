"""Reuse verified GitHub job results, never code or binaries from a PR."""
import argparse
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path


def git(*args):
    return subprocess.check_output(["git", *args])


def inputs(platform):
    # Android builds can consume files outside Gradle's directory. Require an exact tree.
    if platform == "android":
        return git("rev-parse", "HEAD^{tree}").decode().strip()
    # Both the app and its Core tests use the shared Android assets. Exclude only
    # release bookkeeping and store artwork. Never hash the runner's working files.
    tree = git("ls-tree", "-rz", "HEAD", "--", "mobile/ios",
               "mobile/android/app/src/main/assets", ".github/workflows/ios-pr.yml",
               "scripts/ci/mobile_checks.py", "scripts/release/ios-screenshot-config.py")
    files = bytearray()
    for row in tree.split(b"\0"):
        if not row:
            continue
        path = row.split(b"\t", 1)[1]
        if path == b"mobile/ios/project.yml" or path.startswith(
                (b"mobile/ios/testflight/", b"mobile/ios/app-store/screenshots/")):
            continue
        files.extend(row + b"\0")
    config = git("show", "HEAD:mobile/ios/project.yml")
    config = re.sub(rb'(?m)^([ \t]*CURRENT_PROJECT_VERSION:[ \t]*)"[1-9][0-9]*"([ \t]*\r?)$',
                    rb'\1"BUILD"\2', config)
    return hashlib.sha256(files + config).hexdigest()


def toolchain(platform):
    """Run on the actual test or release runner after SDK setup."""
    if platform == "ios":
        versions = [version_output("xcodebuild", "-version"), version_output("swift", "--version")]
        # The package has a version range. Resolve it once and fingerprint the actual pins.
        subprocess.run(["swift", "package", "resolve"], cwd="mobile/ios", check=True, timeout=150)
        versions.append(Path("mobile/ios/Package.resolved").read_bytes())
    else:
        sdk = Path(os.environ["ANDROID_HOME"])
        versions = [version_output("java", "-version"),
                    (sdk / "platforms/android-36/source.properties").read_bytes(),
                    (sdk / "build-tools/36.0.0/source.properties").read_bytes()]
    return hashlib.sha256(b"\0".join(versions)).hexdigest()


def version_output(*cmd):
    return subprocess.check_output(cmd, stderr=subprocess.STDOUT, timeout=30)


def api(endpoint):
    repo = os.environ["GITHUB_REPOSITORY"]
    data = subprocess.check_output(["gh", "api", f"repos/{repo}/actions/{endpoint}"], timeout=12)
    return json.loads(data)


def successful_steps(jobs, name):
    return {step["name"] for job in jobs if job["name"] == name and job["conclusion"] == "success"
            for step in job["steps"] if step["conclusion"] == "success"}


def tested_runtime(jobs, name, stamp):
    for step in successful_steps(jobs, name):
        prefix, _, digest = step.rpartition(" ")
        if prefix == stamp and re.fullmatch("[0-9a-f]{64}", digest):
            return digest
    return None


def find_result(platform, head, number, key, preview=None):
    """Only the latest attempt for this exact repository, workflow and head qualifies."""
    if not re.fullmatch("[0-9a-f]{40}", head) or not re.fullmatch("[1-9][0-9]*", number):
        return None
    workflow = f"{platform}-pr.yml"
    runs = api(f"workflows/{workflow}/runs?event=pull_request&head_sha={head}&per_page=1")["workflow_runs"]
    if not runs:
        return None
    run = runs[0]
    if (run["event"] != "pull_request" or run["head_sha"] != head
            or run["path"] != f".github/workflows/{workflow}"
            or (run.get("head_repository") or {}).get("full_name") != os.environ["GITHUB_REPOSITORY"]
            or run["conclusion"] not in ("success", None)):
        return None
    run_id, attempt = int(run["id"]), int(run["run_attempt"])
    jobs = api(f"runs/{run_id}/attempts/{attempt}/jobs?per_page=100")["jobs"]
    stamp = f"Unit tests PR {number} {key}"
    job_name = "iOS Core unit tests" if platform == "ios" else "android"
    runtime = tested_runtime(jobs, job_name, stamp)
    if not runtime and platform == "ios" and preview is None:
        runtime = tested_runtime(jobs, "Validate iOS version", f"Reused {stamp}")
    if not runtime:
        return None
    if preview is not None:
        # Unlike a release, skipping the PR build needs all selected simulator work.
        if (run["conclusion"] != "success" or attempt != 1
                or f"Simulator inputs {preview['hash']}" not in successful_steps(jobs, "iOS simulator build")):
            return None
        if preview["artifacts"]:
            artifacts = api(f"runs/{run_id}/artifacts?per_page=100")["artifacts"]
            available = {a["name"] for a in artifacts if not a["expired"] and a["size_in_bytes"] > 0}
            if not preview["artifacts"] <= available:
                return None
    return run_id, runtime


def preview_inputs(config):
    if config["screenshots"] == "true":
        artifacts = {f"ios-screenshots-{name}" for name in ("ios27", "ios26", "ios18", "ipad")}
    elif config["quick_screenshots"] == "true":
        artifacts = {"ios-screenshots-quick"}
    else:
        artifacts = set()
    digest = hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()
    return {"hash": digest, "artifacts": artifacts}


def emit(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
        print(f"{key}={value}", file=out)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("pr", "release", "runtime"))
    parser.add_argument("platform", choices=("ios", "android"))
    args = parser.parse_args()
    env = os.environ
    if args.mode == "runtime":
        try:
            emit("runtime", toolchain(args.platform))
        except (subprocess.SubprocessError, OSError, KeyError):
            print("::notice::Toolchain identity unavailable. Running tests normally.")
        return
    preview = None
    if args.mode == "pr":
        key = inputs(args.platform)
        emit("key", key)
        if args.platform == "android":
            return
        config = json.loads(env["CAPTURE_CONFIG"])
        preview = preview_inputs(config)
        emit("preview", preview["hash"])
        # Store shots also use the Web editor. Explicit UI suites, reruns and
        # invalid requests always take the normal path.
        if (env.get("PR_ACTION") != "synchronize" or env.get("GITHUB_RUN_ATTEMPT") != "1"
                or env.get("HEAD_REPO") != env.get("GITHUB_REPOSITORY")
                or any(config[k] != "false" for k in ("quick_invalid", "store_screenshots", "ui_tests"))):
            return
        head = env.get("PREVIOUS_HEAD", "")
    else:
        if env.get("GITHUB_EVENT_NAME") != "push" or env.get("GITHUB_RUN_ATTEMPT") != "1":
            return
        key = inputs(args.platform)
        head = git("rev-parse", "HEAD^2").decode().strip()

    try:
        prior = find_result(args.platform, head, env["PR_NUMBER"], key, preview)
    except (subprocess.SubprocessError, OSError, KeyError, ValueError, TypeError):
        print("::notice::Could not verify a prior result. Running checks normally.")
        return
    if prior:
        prior, runtime = prior
        emit("runtime", runtime)
        url = f"{env['GITHUB_SERVER_URL']}/{env['GITHUB_REPOSITORY']}/actions/runs/{prior}"
        with open(env["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as out:
            scope = "Reusing tests, simulator build and requested previews" if preview else "Found matching tests"
            print(f"{scope} from [run {prior}]({url}) with matching inputs.", file=out)
        if preview:
            emit("reuse", "true")


if __name__ == "__main__":
    main()
