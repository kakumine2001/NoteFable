#!/usr/bin/env python3
"""Parse and validate lightweight iOS PR preview screenshot settings.

Reads a PR body (and optional `--force` flag when the `ios-screenshots-quick`
label is applied) and resolves whether lightweight iOS 26 preview screenshots
should run, along with validated `scenes`, `variants`, and `devices`.

Supported PR body section (any heading level <= 4, case-insensitive):

    ## iOS Screenshots
    scenes: drawer chat workspace
    variants: light dark
    devices: iphone ipad

If no section (or only a placeholder like `none`) is present without `--force`,
quick screenshots stay disabled. With `--force` (label `ios-screenshots-quick`)
or `default`, omitted fields fall back to the defaults (`chat drawer workspace`,
`light dark`, `iphone ipad`).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import re
import sys

DEFAULT_SCENES: tuple[str, ...] = ("chat", "drawer", "workspace")
DEFAULT_VARIANTS: tuple[str, ...] = ("light", "dark")
DEFAULT_DEVICES: tuple[str, ...] = ("iphone", "ipad")

# Non-store fixture scenes from mobile/ios/NoteFable/App/ScreenshotHooks.swift.
VALID_SCENES: tuple[str, ...] = (
    "chat-empty",
    "chat",
    "chat-scrolled",
    "emoji-picker",
    "chat-composer",
    "chat-keyboard",
    "toast",
    "model-sheet",
    "drawer",
    "drawer-guest",
    "sidebar-collapsed",
    "search",
    "search-scrolled",
    "settings",
    "settings-page",
    "settings-plan",
    "workspace",
    "workspace-scrolled",
    "editor",
    "editor-editbar",
    "editor-scrolled",
    "editor-locked",
    "editor-whiteboard",
    "editor-slides",
    "chat-streamed",
    "chat-regenerate",
    "chat-streaming",
    "sign-in",
)
VALID_VARIANTS: tuple[str, ...] = ("light", "dark", "ja", "ar", "ar-app", "rt", "hc")
VALID_DEVICES: tuple[str, ...] = ("iphone", "ipad")

_VALID_SCENES_SET = frozenset(VALID_SCENES)
_VALID_VARIANTS_SET = frozenset(VALID_VARIANTS)
_VALID_DEVICES_SET = frozenset(VALID_DEVICES)

ACCEPTED_HEADINGS = frozenset(
    {
        "ios screenshots",
        "ios screenshot",
        "quick screenshots",
        "ios quick screenshots",
        "ios 截图",
    }
)

PLACEHOLDER_VALUES = frozenset(
    {
        "",
        "none",
        "n/a",
        "na",
        "skip",
        "-",
        "—",
        "–",
        "无",
        "暂无",
    }
)

_ATX_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
_HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
_BULLET_PREFIX_RE = re.compile(r"^[-*]\s+")
_COLON_SPLIT_RE = re.compile(r"[:：]", re.ASCII)
_TOKEN_SPLIT_RE = re.compile(r"[\s,，]+")


@dataclass(frozen=True)
class QuickScreenshotConfig:
    enabled: bool
    scenes: tuple[str, ...]
    variants: tuple[str, ...]
    devices: tuple[str, ...]


def _normalize_heading(raw_title: str) -> str:
    cleaned = raw_title.strip().rstrip(":：").strip()
    return re.sub(r"\s+", " ", cleaned).lower()


def _is_placeholder(text: str) -> bool:
    normalized = re.sub(r"[\s.。!！]+", "", text).lower()
    return normalized in PLACEHOLDER_VALUES


def _strip_html_comments_outside_fences(text: str) -> str:
    """Remove HTML comments while preserving fenced code blocks intact."""
    lines = text.split("\n")
    segments: list[tuple[bool, list[str]]] = []
    in_fence = False
    fence_char = ""
    fence_len = 0

    for line in lines:
        fence_match = _FENCE_RE.match(line)
        is_fence_line = False
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
                is_fence_line = True
            elif marker[0] == fence_char and len(marker) >= fence_len:
                in_fence = False
                fence_char = ""
                fence_len = 0
                is_fence_line = True

        in_code = in_fence or is_fence_line
        if segments and segments[-1][0] == in_code:
            segments[-1][1].append(line)
        else:
            segments.append((in_code, [line]))

    out_parts: list[str] = []
    for is_code, seg_lines in segments:
        chunk = "\n".join(seg_lines)
        if not is_code:
            chunk = _HTML_COMMENT_RE.sub("", chunk)
        out_parts.append(chunk)
    return "\n".join(out_parts)


def _extract_section_lines(pr_body: str) -> list[str] | None:
    normalized = pr_body.replace("\r\n", "\n").replace("\r", "\n")
    without_comments = _strip_html_comments_outside_fences(normalized)
    lines = without_comments.split("\n")

    in_fence = False
    fence_char = ""
    fence_len = 0

    capturing = False
    capture_level = 0
    captured_lines: list[str] = []

    for line in lines:
        fence_match = _FENCE_RE.match(line)
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len:
                in_fence = False
                fence_char = ""
                fence_len = 0
            if capturing:
                captured_lines.append(line)
            continue

        if not in_fence:
            heading_match = _ATX_HEADING_RE.match(line)
            if heading_match:
                level = len(heading_match.group(1))
                title = _normalize_heading(heading_match.group(2))
                if capturing:
                    if level <= capture_level:
                        break
                    captured_lines.append(line)
                    continue
                if level <= 4 and title in ACCEPTED_HEADINGS:
                    capturing = True
                    capture_level = level
                    continue

        if capturing:
            captured_lines.append(line)

    return captured_lines if capturing else None


def _dedupe_tokens(
    tokens: list[str],
    valid_set: frozenset[str],
    kind_label: str,
    valid_list: tuple[str, ...],
) -> tuple[str, ...]:
    seen: set[str] = set()
    ordered: list[str] = []
    for tok in tokens:
        if tok not in valid_set:
            raise ValueError(
                f"Unknown iOS screenshot {kind_label}: {tok!r}. "
                f"Valid {kind_label}s: {', '.join(valid_list)}"
            )
        if tok not in seen:
            seen.add(tok)
            ordered.append(tok)
    return tuple(ordered)


def parse_quick_screenshot_config(
    pr_body: str | None,
    *,
    force: bool = False,
) -> QuickScreenshotConfig:
    """Resolve quick iOS screenshot config from PR body and/or label force flag."""
    defaults = QuickScreenshotConfig(
        enabled=True,
        scenes=DEFAULT_SCENES,
        variants=DEFAULT_VARIANTS,
        devices=DEFAULT_DEVICES,
    )
    disabled = QuickScreenshotConfig(
        enabled=False,
        scenes=(),
        variants=(),
        devices=(),
    )

    section_lines = _extract_section_lines(pr_body) if pr_body else None
    if section_lines is None:
        return defaults if force else disabled

    non_empty = [ln.strip() for ln in section_lines if ln.strip()]
    if not non_empty or (len(non_empty) == 1 and _is_placeholder(non_empty[0])):
        return defaults if force else disabled

    scenes: tuple[str, ...] | None = None
    variants: tuple[str, ...] | None = None
    devices: tuple[str, ...] | None = None

    for raw_line in non_empty:
        # Ignore standalone comment lines inside the section, if any.
        if raw_line.startswith("//"):
            continue
        cleaned = _BULLET_PREFIX_RE.sub("", raw_line).replace("`", "").strip()
        if not cleaned:
            continue
        if cleaned.lower() == "default":
            continue

        if ":" not in cleaned and "：" not in cleaned:
            raise ValueError(
                f"Invalid line in iOS Screenshots section: {raw_line!r}. "
                "Expected 'key: value' (keys: scenes, variants, devices) or 'default'."
            )

        raw_key, raw_val = re.split(r"[:：]", cleaned, maxsplit=1)
        key = raw_key.strip(" *").lower()
        tokens = [
            tok.strip(" *").lower()
            for tok in _TOKEN_SPLIT_RE.split(raw_val.strip())
            if tok.strip(" *")
        ]
        if not tokens:
            raise ValueError(f"Empty value for '{key}' in iOS Screenshots section.")

        if key in ("scenes", "scene"):
            if tokens == ["default"]:
                scenes = DEFAULT_SCENES
            else:
                deduped = list(
                    _dedupe_tokens(tokens, _VALID_SCENES_SET, "scene", VALID_SCENES)
                )
                # chat-streaming holds a stream open, so ci-screenshots.sh expects it last.
                if "chat-streaming" in deduped:
                    deduped = [s for s in deduped if s != "chat-streaming"] + [
                        "chat-streaming"
                    ]
                scenes = tuple(deduped)
        elif key in ("variants", "variant"):
            if tokens == ["default"]:
                variants = DEFAULT_VARIANTS
            else:
                variants = _dedupe_tokens(
                    tokens, _VALID_VARIANTS_SET, "variant", VALID_VARIANTS
                )
        elif key in ("devices", "device"):
            if tokens == ["default"]:
                devices = DEFAULT_DEVICES
            else:
                devices = _dedupe_tokens(
                    tokens, _VALID_DEVICES_SET, "device", VALID_DEVICES
                )
        else:
            raise ValueError(
                f"Unknown key {key!r} in iOS Screenshots section. "
                "Allowed keys: scenes, variants, devices."
            )

    return QuickScreenshotConfig(
        enabled=True,
        scenes=scenes if scenes is not None else DEFAULT_SCENES,
        variants=variants if variants is not None else DEFAULT_VARIANTS,
        devices=devices if devices is not None else DEFAULT_DEVICES,
    )


def format_github_output(config: QuickScreenshotConfig) -> str:
    lines = [
        f"quick_screenshots={'true' if config.enabled else 'false'}",
        f"quick_scenes={' '.join(config.scenes)}",
        f"quick_variants={' '.join(config.variants)}",
        f"quick_devices={' '.join(config.devices)}",
    ]
    return "\n".join(lines) + "\n"


def format_json_output(config: QuickScreenshotConfig) -> str:
    payload = {
        "enabled": config.enabled,
        "scenes": list(config.scenes),
        "variants": list(config.variants),
        "devices": list(config.devices),
    }
    return json.dumps(payload) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Parse lightweight iOS PR preview screenshot settings."
    )
    parser.add_argument(
        "--pr-body-file",
        help="Path to a UTF-8 file containing the PR body. Reads stdin if omitted.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Enable quick screenshots with defaults even without a PR body section.",
    )
    parser.add_argument(
        "--format",
        choices=("github-output", "json"),
        default="github-output",
        help="Output format (default: github-output).",
    )
    args = parser.parse_args(argv)

    if args.pr_body_file:
        with open(args.pr_body_file, "r", encoding="utf-8") as fh:
            pr_body = fh.read()
    else:
        pr_body = sys.stdin.read()

    try:
        config = parse_quick_screenshot_config(pr_body, force=args.force)
    except ValueError as exc:
        sys.stderr.write(f"::error::{exc}\n")
        return 1

    if args.format == "json":
        sys.stdout.write(format_json_output(config))
    else:
        sys.stdout.write(format_github_output(config))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
