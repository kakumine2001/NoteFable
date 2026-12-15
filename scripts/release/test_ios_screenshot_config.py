#!/usr/bin/env python3
"""Unit tests for scripts/release/ios-screenshot-config.py."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_REPO_ROOT = os.path.abspath(os.path.join(_SCRIPT_DIR, "..", ".."))
_SCRIPT_PATH = os.path.join(_SCRIPT_DIR, "ios-screenshot-config.py")
_HOOKS_PATH = os.path.join(
    _REPO_ROOT, "mobile", "ios", "NoteFable", "App", "ScreenshotHooks.swift"
)

_SPEC = importlib.util.spec_from_file_location("ios_screenshot_config", _SCRIPT_PATH)
assert _SPEC and _SPEC.loader
cfg_mod = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = cfg_mod
_SPEC.loader.exec_module(cfg_mod)


class ParseQuickScreenshotConfigTests(unittest.TestCase):
    def test_empty_or_missing_section_without_force_is_disabled(self) -> None:
        for body in (None, "", "   \n", "## Summary\n- Update copy\n"):
            cfg = cfg_mod.parse_quick_screenshot_config(body, force=False)
            self.assertFalse(cfg.enabled)
            self.assertEqual(cfg.scenes, ())
            self.assertEqual(cfg.variants, ())
            self.assertEqual(cfg.devices, ())

    def test_empty_or_missing_section_with_force_uses_defaults(self) -> None:
        for body in (None, "", "## Summary\n- Tweak padding\n"):
            cfg = cfg_mod.parse_quick_screenshot_config(body, force=True)
            self.assertTrue(cfg.enabled)
            self.assertEqual(cfg.scenes, cfg_mod.DEFAULT_SCENES)
            self.assertEqual(cfg.variants, cfg_mod.DEFAULT_VARIANTS)
            self.assertEqual(cfg.devices, cfg_mod.DEFAULT_DEVICES)

    def test_placeholders_and_html_comments_disable_without_force(self) -> None:
        commented_heading = (
            "## Summary\n- Internal\n\n"
            "<!--\n"
            "## iOS Screenshots\n"
            "```\n"
            "scenes: drawer\n"
            "```\n"
            "-->\n"
        )
        self.assertFalse(cfg_mod.parse_quick_screenshot_config(commented_heading).enabled)

        commented_body = (
            "## Summary\n- Internal\n\n"
            "## iOS Screenshots\n"
            "<!--\nscenes: drawer\n-->\n"
        )
        self.assertFalse(cfg_mod.parse_quick_screenshot_config(commented_body).enabled)
        self.assertTrue(
            cfg_mod.parse_quick_screenshot_config(commented_body, force=True).enabled
        )

        for placeholder in ("none", "N/A", "skip", "无", "暂无", "-"):
            body = f"## iOS Screenshots\n{placeholder}\n"
            cfg = cfg_mod.parse_quick_screenshot_config(body, force=False)
            self.assertFalse(cfg.enabled)
            forced = cfg_mod.parse_quick_screenshot_config(body, force=True)
            self.assertTrue(forced.enabled)
            self.assertEqual(forced.scenes, cfg_mod.DEFAULT_SCENES)

    def test_bare_heading_without_fields_enables_defaults(self) -> None:
        for body in (
            "## iOS Screenshots\n",
            "## Summary\n- Small tweak\n\n## iOS Screenshots\n\n## Verification\n- ok\n",
            "<!--\n## iOS Screenshots\nscenes: drawer\n-->\n\n## iOS Screenshots\n",
        ):
            cfg = cfg_mod.parse_quick_screenshot_config(body, force=False)
            self.assertTrue(cfg.enabled)
            self.assertEqual(cfg.scenes, cfg_mod.DEFAULT_SCENES)
            self.assertEqual(cfg.variants, cfg_mod.DEFAULT_VARIANTS)
            self.assertEqual(cfg.devices, cfg_mod.DEFAULT_DEVICES)

    def test_custom_fields_and_formatting_variations(self) -> None:
        body = (
            "## Summary\n- Refined sidebar spacing\n\n"
            "### iOS 截图：\n"
            "- `scenes`：`drawer`, `chat` `WORKSPACE`\n"
            "* **variants**：light, DARK\n"
            "- device: iPhone, ipad\n\n"
            "## Verification\n- npm test\n"
        )
        cfg = cfg_mod.parse_quick_screenshot_config(body)
        self.assertTrue(cfg.enabled)
        self.assertEqual(cfg.scenes, ("drawer", "chat", "workspace"))
        self.assertEqual(cfg.variants, ("light", "dark"))
        self.assertEqual(cfg.devices, ("iphone", "ipad"))

    def test_partial_override_keeps_defaults_for_omitted_fields(self) -> None:
        for scene in ("drawer-guest", "onboarding"):
            with self.subTest(scene=scene):
                body = f"## Quick Screenshots\nscene: {scene}\n"
                cfg = cfg_mod.parse_quick_screenshot_config(body)
                self.assertTrue(cfg.enabled)
                self.assertEqual(cfg.scenes, (scene,))
                self.assertEqual(cfg.variants, cfg_mod.DEFAULT_VARIANTS)
                self.assertEqual(cfg.devices, cfg_mod.DEFAULT_DEVICES)

    def test_bare_default_and_default_keyword_values(self) -> None:
        cfg_bare = cfg_mod.parse_quick_screenshot_config("## iOS Screenshots\ndefault\n")
        self.assertTrue(cfg_bare.enabled)
        self.assertEqual(cfg_bare.scenes, cfg_mod.DEFAULT_SCENES)
        self.assertEqual(cfg_bare.variants, cfg_mod.DEFAULT_VARIANTS)
        self.assertEqual(cfg_bare.devices, cfg_mod.DEFAULT_DEVICES)

        cfg_kw = cfg_mod.parse_quick_screenshot_config(
            "## iOS Screenshots\nscenes: default\nvariants: rt\ndevices: default\n"
        )
        self.assertTrue(cfg_kw.enabled)
        self.assertEqual(cfg_kw.scenes, cfg_mod.DEFAULT_SCENES)
        self.assertEqual(cfg_kw.variants, ("rt",))
        self.assertEqual(cfg_kw.devices, cfg_mod.DEFAULT_DEVICES)

    def test_dedupes_and_orders_dependent_scenes(self) -> None:
        body = (
            "## iOS Screenshots\n"
            "scenes: chat-streaming search-scrolled drawer search chat drawer chat-streamed\n"
            "variants: dark light dark\n"
            "devices: ipad iphone ipad\n"
        )
        cfg = cfg_mod.parse_quick_screenshot_config(body)
        self.assertEqual(
            cfg.scenes,
            ("search", "search-scrolled", "drawer", "chat", "chat-streamed", "chat-streaming"),
        )
        self.assertEqual(cfg.variants, ("dark", "light"))
        self.assertEqual(cfg.devices, ("ipad", "iphone"))

    def test_rejects_invalid_inputs(self) -> None:
        invalid_bodies = [
            "## iOS Screenshots\nscenes: store-answer\n",
            "## iOS Screenshots\nscenes: nonexistent-scene\n",
            "## iOS Screenshots\nvariants: sepia\n",
            "## iOS Screenshots\ndevices: mac\n",
            "## iOS Screenshots\nos: 26\n",
            "## iOS Screenshots\njust some prose\n",
            "## iOS Screenshots\nscenes:\n",
            "## iOS Screenshots\nscenes: default chat\n",
        ]
        for body in invalid_bodies:
            with self.subTest(body=body):
                with self.assertRaises(ValueError):
                    cfg_mod.parse_quick_screenshot_config(body)

    def test_cli_outputs_github_output_and_json_and_errors(self) -> None:
        body = "## iOS Screenshots\nscenes: drawer\nvariants: light\ndevices: iphone\n"
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", suffix=".md", delete=False
        ) as fh:
            fh.write(body)
            path = fh.name
        try:
            out = io.StringIO()
            with redirect_stdout(out):
                rc = cfg_mod.main(["--pr-body-file", path, "--format", "github-output"])
            self.assertEqual(rc, 0)
            self.assertEqual(
                out.getvalue(),
                "quick_screenshots=true\n"
                "quick_scenes=drawer\n"
                "quick_variants=light\n"
                "quick_devices=iphone\n",
            )

            out_json = io.StringIO()
            with redirect_stdout(out_json):
                rc = cfg_mod.main(["--pr-body-file", path, "--format", "json"])
            self.assertEqual(rc, 0)
            self.assertEqual(
                json.loads(out_json.getvalue()),
                {
                    "enabled": True,
                    "scenes": ["drawer"],
                    "variants": ["light"],
                    "devices": ["iphone"],
                },
            )
        finally:
            os.remove(path)

        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", suffix=".md", delete=False
        ) as bad_fh:
            bad_fh.write("## iOS Screenshots\nscenes: bad-scene\n")
            bad_path = bad_fh.name
        try:
            err = io.StringIO()
            with redirect_stderr(err):
                rc = cfg_mod.main(["--pr-body-file", bad_path])
            self.assertEqual(rc, 1)
            self.assertIn("::error::", err.getvalue())
        finally:
            os.remove(bad_path)

    def test_voice_preview_on_both_devices_in_light_and_dark(self) -> None:
        cfg = cfg_mod.parse_quick_screenshot_config(
            "## iOS Screenshots\nscenes: chat chat-composer chat-voice\n"
        )
        self.assertTrue(cfg.enabled)
        self.assertEqual(cfg.scenes, ("chat", "chat-composer", "chat-voice"))
        self.assertEqual(cfg.variants, ("light", "dark"))
        self.assertEqual(cfg.devices, ("iphone", "ipad"))

    def test_valid_scenes_match_screenshot_hooks_swift(self) -> None:
        with open(_HOOKS_PATH, "r", encoding="utf-8") as fh:
            swift_src = fh.read()
        enum_match = re.search(
            r"enum\s+ScreenshotScene\s*:[^{]*\{(?P<body>.*?)\}", swift_src, re.DOTALL
        )
        self.assertIsNotNone(enum_match, "Could not locate enum ScreenshotScene")
        assert enum_match is not None
        swift_scenes: set[str] = set()
        for line in enum_match.group("body").splitlines():
            stripped = line.strip()
            if not stripped.startswith("case "):
                continue
            explicit = re.match(r'^case\s+\w+\s*=\s*"([^"]+)"', stripped)
            implicit = re.match(r"^case\s+(\w+)\b", stripped)
            raw = explicit.group(1) if explicit else (implicit.group(1) if implicit else None)
            if raw and not raw.startswith("store-"):
                swift_scenes.add(raw)

        self.assertEqual(set(cfg_mod.VALID_SCENES), swift_scenes)


if __name__ == "__main__":
    unittest.main()
