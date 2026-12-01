#!/usr/bin/env python3
"""Unit tests for scripts/release/ios-testflight-notes.py."""

from __future__ import annotations

import importlib.util
import os
import unittest

_SCRIPT_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "ios-testflight-notes.py"
)
_SPEC = importlib.util.spec_from_file_location("ios_testflight_notes", _SCRIPT_PATH)
assert _SPEC and _SPEC.loader
notes_mod = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(notes_mod)


class ExtractWhatsNewTests(unittest.TestCase):
    def test_empty_or_none_returns_default(self) -> None:
        self.assertEqual(notes_mod.extract_whats_new(None), notes_mod.DEFAULT_WHATS_NEW)
        self.assertEqual(notes_mod.extract_whats_new(""), notes_mod.DEFAULT_WHATS_NEW)
        self.assertEqual(notes_mod.extract_whats_new("   \n\n"), notes_mod.DEFAULT_WHATS_NEW)

    def test_pr_without_testflight_section_returns_default(self) -> None:
        body = (
            "## Summary\n"
            "- Refactored internal API client\n\n"
            "## Testing\n"
            "- Ran unit tests\n"
        )
        self.assertEqual(notes_mod.extract_whats_new(body), notes_mod.DEFAULT_WHATS_NEW)

    def test_extracts_testflight_section_and_stops_at_next_heading(self) -> None:
        body = (
            "## Summary\n"
            "Internal refactor + new feature.\n\n"
            "## TestFlight\n"
            "- Added voice input in chat\n"
            "- Improved PDF attachment previews\n\n"
            "### Known Issues\n"
            "- Landscape layout is still being refined\n\n"
            "## Verification\n"
            "- npm test\n"
        )
        expected = (
            "- Added voice input in chat\n"
            "- Improved PDF attachment previews\n\n"
            "### Known Issues\n"
            "- Landscape layout is still being refined"
        )
        self.assertEqual(notes_mod.extract_whats_new(body), expected)

    def test_accepts_heading_variants_and_colon(self) -> None:
        for heading in (
            "## What to Test:",
            "### TestFlight Notes",
            "## 测试内容：",
        ):
            body = f"{heading}\nTry out the new whiteboard export.\n"
            self.assertEqual(
                notes_mod.extract_whats_new(body),
                "Try out the new whiteboard export.",
            )

    def test_ignores_generic_release_notes_and_prefers_testflight(self) -> None:
        generic_only = "## Release Notes\nInternal refactors.\n"
        self.assertEqual(
            notes_mod.extract_whats_new(generic_only), notes_mod.DEFAULT_WHATS_NEW
        )
        both = (
            "## Release Notes\nInternal refactors.\n\n"
            "## TestFlight\nTry the updated dark mode.\n"
        )
        self.assertEqual(notes_mod.extract_whats_new(both), "Try the updated dark mode.")

    def test_ignores_commented_out_testflight_heading(self) -> None:
        body = (
            "<!--\n"
            "## TestFlight\n"
            "Template placeholder that should never be published.\n"
            "-->\n\n"
            "## TestFlight\n"
            "Real user-facing update.\n"
        )
        self.assertEqual(notes_mod.extract_whats_new(body), "Real user-facing update.")

        commented_only = "<!--\n## TestFlight\nHidden template text.\n-->\n"
        self.assertEqual(
            notes_mod.extract_whats_new(commented_only), notes_mod.DEFAULT_WHATS_NEW
        )

    def test_sanitizes_emoji_and_angle_brackets(self) -> None:
        body = "## TestFlight\n- 🚀 Fast <sync> fixed!\n"
        self.assertEqual(notes_mod.extract_whats_new(body), "- Fast sync fixed!")

    def test_sanitizes_bmp_pictographic_symbols(self) -> None:
        # App Store Connect refused build 20's notes for "✓" (HTTP 409 INVALID_TEXT).
        body = "## TestFlight\n- The old ∧ ∨ ✓ bar is gone ★ ⚠ ⌘K\n- © 2026 NoteFable™ at 20°\n"
        self.assertEqual(
            notes_mod.extract_whats_new(body),
            "- The old ∧ ∨ bar is gone Cmd+K\n- © 2026 NoteFable™ at 20°",
        )

    def test_meaningful_symbols_become_words(self) -> None:
        body = "## TestFlight\n- Press ⇧⌘N for a new note.\n- Settings ▸ Account ➜ Sign out\n- Works at 25℃\n"
        self.assertEqual(
            notes_mod.extract_whats_new(body),
            "- Press Shift+Cmd+N for a new note.\n- Settings / Account / Sign out\n- Works at 25°C",
        )

    def test_a_dropped_leading_symbol_leaves_no_leading_space(self) -> None:
        body = "## TestFlight\n- First\n✓ Fixed sync\n  - nested item\n"
        self.assertEqual(notes_mod.extract_whats_new(body), "- First\nFixed sync\n  - nested item")

    def test_ignores_headings_inside_fenced_code_blocks(self) -> None:
        body = (
            "## Summary\n"
            "```markdown\n"
            "## TestFlight\n"
            "Not a real section\n"
            "```\n\n"
            "## What to Test\n"
            "Real beta notes here.\n"
            "```\n"
            "## Verification\n"
            "still inside code block\n"
            "```\n"
            "## Verification\n"
            "Should not be included.\n"
        )
        expected = (
            "Real beta notes here.\n"
            "```\n"
            "## Verification\n"
            "still inside code block\n"
            "```"
        )
        self.assertEqual(notes_mod.extract_whats_new(body), expected)

    def test_strips_html_comments_and_handles_placeholders(self) -> None:
        for placeholder in ("None", "N/A", "default", "-", "无", "<!-- comment only -->"):
            body = f"## TestFlight\n{placeholder}\n"
            self.assertEqual(
                notes_mod.extract_whats_new(body), notes_mod.DEFAULT_WHATS_NEW
            )

    def test_truncates_to_4000_chars(self) -> None:
        long_text = "A" * 4500
        result = notes_mod.extract_whats_new(f"## TestFlight\n{long_text}\n")
        self.assertEqual(len(result), 4000)
        self.assertTrue(result.endswith("..."))


if __name__ == "__main__":
    unittest.main()
