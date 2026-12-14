import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import mobile_checks as checks


RUNTIME = "e" * 64


def job(name, step):
    return {"name": name, "conclusion": "success",
            "steps": [{"name": step, "conclusion": "success"}]}


@patch.object(os, "environ", {"GITHUB_REPOSITORY": "owner/repo"})
class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.sha = "b" * 40
        self.run_info = dict(id=123, run_attempt=1, event="pull_request", head_sha=self.sha,
                             path=".github/workflows/ios-pr.yml", conclusion="success",
                             head_repository={"full_name": "owner/repo"})
        self.jobs = [job("iOS Core unit tests", "Unit tests PR 7 abc " + RUNTIME),
                     job("iOS simulator build", "Simulator inputs ui")]
        self.artifact = dict(name="ios-screenshots-quick", expired=False, size_in_bytes=100)
        self.preview = {"hash": "ui", "artifacts": {self.artifact["name"]}}

    def lookup(self, preview=None, platform="ios"):
        with patch.object(checks, "api", side_effect=[
            {"workflow_runs": [self.run_info]}, {"jobs": self.jobs}, {"artifacts": [self.artifact]}
        ]):
            return checks.find_result(platform, self.sha, "7", "abc", preview)

    def test_release_accepts_only_matching_success(self):
        self.assertEqual(self.lookup(), (123, RUNTIME))
        for name, value in [("conclusion", "cancelled"), ("head_sha", "other"),
                            ("event", "push"), ("head_repository", None),
                            ("head_repository", {"full_name": "fork/repo"}), ("path", "other.yml")]:
            with self.subTest(name=name), patch.dict(self.run_info, {name: value}):
                self.assertIsNone(self.lookup())
        for name in ["Unit tests PR 8 abc " + RUNTIME, "Unit tests PR 7 def " + RUNTIME, "Unit tests PR 7 abc"]:
            with patch.dict(self.jobs[0]["steps"][0], name=name):
                self.assertIsNone(self.lookup())
        for state in ["failure", "skipped", "cancelled", None]:
            for item in [self.jobs[0], self.jobs[0]["steps"][0]]:
                with patch.dict(item, conclusion=state):
                    self.assertIsNone(self.lookup())

    def test_android_requires_its_own_job(self):
        self.run_info["path"] = ".github/workflows/android-pr.yml"
        self.assertIsNone(self.lookup(platform="android"))
        self.jobs[0]["name"] = "android"
        self.assertEqual(self.lookup(platform="android"), (123, RUNTIME))

    def test_unchanged_ios_build_must_have_verified_previews(self):
        self.assertEqual(self.lookup(self.preview), (123, RUNTIME))
        for data in [dict(expired=True), dict(size_in_bytes=0), dict(name="another")]:
            with patch.dict(self.artifact, data):
                self.assertIsNone(self.lookup(self.preview))
        for data in [dict(run_attempt=2), dict(conclusion=None)]:
            with patch.dict(self.run_info, data):
                self.assertIsNone(self.lookup(self.preview))
        self.preview["hash"] = "different"
        self.assertIsNone(self.lookup(self.preview))

    def test_metadata_only_update_carries_tests_but_cannot_chain_screenshots(self):
        self.jobs = [job("Validate iOS version", "Reused Unit tests PR 7 abc " + RUNTIME)]
        self.assertEqual(self.lookup(), (123, RUNTIME))
        self.assertIsNone(self.lookup(self.preview))

    def test_capture_options_and_full_matrix(self):
        cfg = dict(screenshots="false", quick_screenshots="true", quick_scenes="chat")
        changed = dict(cfg, quick_scenes="sources")
        self.assertNotEqual(checks.preview_inputs(cfg), checks.preview_inputs(changed))
        self.assertEqual(len(checks.preview_inputs(dict(cfg, screenshots="true"))["artifacts"]), 4)

    def test_api_failure_and_replay_do_not_skip(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "GITHUB_OUTPUT": str(Path(tmp, "out")), "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_EVENT_NAME": "push", "PR_NUMBER": "7",
        }), patch.object(sys, "argv", ["mobile_checks", "release", "ios"]), \
                patch.object(checks, "inputs", return_value="abc"), \
                patch.object(checks, "git", return_value=self.sha.encode()), \
                patch.object(checks, "api", side_effect=OSError) as api:
            checks.main()
            api.assert_called_once()
            for env in [dict(GITHUB_RUN_ATTEMPT="2"), dict(GITHUB_EVENT_NAME="workflow_dispatch")]:
                api.reset_mock()
                with patch.dict(os.environ, env):
                    checks.main()
                    api.assert_not_called()
            self.assertFalse(Path(tmp, "out").exists())


class InputTests(unittest.TestCase):
    def test_sdk_versions_and_resolved_dependencies_are_not_interchangeable(self):
        with patch.object(checks, "version_output", return_value=b"v1") as version, \
                patch.object(checks.subprocess, "run"), patch.object(Path, "read_bytes", return_value=b"a") as pins, \
                patch.object(os, "environ", {"ANDROID_HOME": "/sdk"}):
            for platform in ("ios", "android"):
                version.return_value = b"v1"
                pins.return_value = b"a"
                original = checks.toolchain(platform)
                version.return_value = b"v2"
                self.assertNotEqual(original, checks.toolchain(platform))
                version.return_value = b"v1"
                pins.return_value = b"b"
                self.assertNotEqual(original, checks.toolchain(platform))

    def test_preview_reruns_and_special_requests_do_not_reuse(self):
        cfg = dict(screenshots="false", quick_screenshots="true", quick_invalid="false",
                   ui_tests="false", store_screenshots="false")
        with patch.object(checks, "inputs", return_value="abc"), patch.object(checks, "emit"), \
                patch.object(checks, "find_result", return_value=None) as lookup, \
                patch.object(sys, "argv", ["mobile_checks", "pr", "ios"]), \
                patch.object(os, "environ", dict(HEAD_REPO="repo", GITHUB_REPOSITORY="repo",
                    GITHUB_RUN_ATTEMPT="1", PR_ACTION="synchronize", PR_NUMBER="7",
                    CAPTURE_CONFIG=json.dumps(cfg))):
            checks.main()
            lookup.assert_called_once()
            lookup.reset_mock()
            for override in [{"HEAD_REPO": "fork"}, {"GITHUB_RUN_ATTEMPT": "2"}, {"PR_ACTION": "opened"}]:
                with patch.dict(os.environ, override):
                    checks.main()
            for key in ("quick_invalid", "ui_tests", "store_screenshots"):
                with patch.dict(os.environ, CAPTURE_CONFIG=json.dumps({**cfg, key: "true"})):
                    checks.main()
            lookup.assert_not_called()

    def test_actual_git_trees(self):
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", "-C", tmp, *args])

            def change(path, text):
                file = Path(tmp, path)
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(text, encoding="utf-8")
                git("add", ".")
                git("-c", "user.name=Test", "-c", "user.email=test@example.org",
                    "-c", "commit.gpgsign=false", "commit", "-qm", "test")
                with patch.object(checks, "git", git):
                    return checks.inputs("ios"), checks.inputs("android")

            git("init", "-q")
            project = "mobile/ios/project.yml"
            first, android = change(project, '  CURRENT_PROJECT_VERSION: "10"\n')
            updated, android2 = change(project, '  CURRENT_PROJECT_VERSION: "11"\n')
            self.assertEqual(first, updated)
            self.assertNotEqual(android, android2)
            self.assertEqual(first, change("mobile/ios/testflight/preview.md", "Changes")[0])
            for path in [project, "mobile/ios/NoteFable/App.swift",
                         "mobile/android/app/src/main/assets/strings.json", ".github/workflows/ios-pr.yml",
                         "mobile/ios/Tests/Tests.swift", "scripts/ci/mobile_checks.py"]:
                new, _ = change(path, "changed")
                self.assertNotEqual(updated, new, path)
                updated = new
