#!/usr/bin/env python3
"""Generate localized store screenshots (Android Play + iOS iPhone/iPad) from the English base frames.

Replaces only the solid #f7f6f2 caption banner above the device drop-shadow using local headless
Chrome (for crisp typography, RTL shaping, and script-matched system fonts) and Pillow compositing.
The bottom device bezel, drop-shadow, and real app screen pixels remain untouched.

Usage:
  python3 scripts/release/gen-localized-store-screenshots.py
  python3 scripts/release/gen-localized-store-screenshots.py --languages ja,zh-Hans,ar
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
from pathlib import Path

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[2]
CAPTIONS_PATH = Path(__file__).resolve().with_name("store-screenshot-captions.json")

CHROME_CANDIDATES = (
    os.environ.get("NF_CHROME", ""),
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    shutil.which("google-chrome") or "",
    shutil.which("chromium") or "",
)

# Each device spec: (width, full_height, banner_height, side_pad, eyebrow_top, eyebrow_size,
#                    title_top, title_size, safe_bottom)
DEVICE_SPECS = {
    "android": (1080, 1920, 460, 86, 132, 30, 196, 79, 440),
    "iphone": (1206, 2622, 495, 100, 160, 34, 236, 86, 475),
    "ipad": (2064, 2752, 605, 168, 176, 52, 270, 132, 585),
}

FONT_STACKS = {
    "latin": '"Segoe UI Variable Display", "Segoe UI", "Inter", sans-serif',
    "cyrillic": '"Segoe UI Variable Display", "Segoe UI", "Inter", sans-serif',
    "cjk-sc": '"Noto Sans SC", "Microsoft YaHei", sans-serif',
    "cjk-tc": '"Microsoft JhengHei", "Noto Sans TC", sans-serif',
    "cjk-jp": '"Noto Sans JP", "Meiryo", "Yu Gothic UI", sans-serif',
    "cjk-kr": '"Malgun Gothic", "Noto Sans KR", sans-serif',
    "thai": '"Leelawadee UI", "Noto Sans Thai", sans-serif',
    "devanagari": '"Nirmala UI", "Noto Sans Devanagari", sans-serif',
    "arabic": '"Segoe UI", "Tahoma", "Noto Sans Arabic", sans-serif',
}

BANNER_HTML = """<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body { width: 100vw; height: 100vh; overflow: hidden; background: #f7f6f2; }
body {
  position: relative;
  -webkit-font-smoothing: antialiased;
  text-rendering: geometricPrecision;
}
.eyebrow, .title {
  position: absolute;
  left: var(--side);
  right: var(--side);
}
.eyebrow {
  top: var(--eyebrow-top);
  color: #2383e2;
  font-size: var(--eyebrow-size);
  font-weight: 650;
  white-space: nowrap;
  width: max-content;
  max-width: calc(100vw - 2 * var(--side));
}
.title {
  top: var(--title-top);
  color: #0f172a;
  font-size: var(--title-size);
  font-weight: 750;
}
.title span {
  display: block;
  width: max-content;
  white-space: nowrap;
}
html[dir="rtl"] .eyebrow {
  left: auto;
  right: var(--side);
  text-align: right;
}
html[dir="rtl"] .title {
  text-align: right;
}
html[dir="rtl"] .title span {
  margin-left: auto;
}
body.script-latin .eyebrow, body.script-cyrillic .eyebrow {
  text-transform: uppercase;
  letter-spacing: 0.12em;
}
body.script-latin .title, body.script-cyrillic .title {
  letter-spacing: -0.03em;
  line-height: 1.08;
}
body.script-cjk .eyebrow {
  text-transform: none;
  letter-spacing: 0.06em;
}
body.script-cjk .title {
  letter-spacing: -0.01em;
  line-height: 1.18;
}
body.script-complex .eyebrow {
  text-transform: none;
  letter-spacing: 0;
}
body.script-complex .title {
  letter-spacing: 0;
  line-height: 1.26;
}
</style>
</head>
<body>
<p class="eyebrow" id="eyebrow"></p>
<h1 class="title" id="title"></h1>
<script>
const p = new URLSearchParams(location.search);
const lang = p.get("lang") || "en";
const script = p.get("script") || "latin";
const font = p.get("font") || "sans-serif";
const safeBottom = parseFloat(p.get("safeBottom") || "440");

document.documentElement.lang = lang;
if (script === "arabic") {
  document.documentElement.dir = "rtl";
}
const scriptClass = script.startsWith("cjk")
  ? "script-cjk"
  : (script === "arabic" || script === "thai" || script === "devanagari")
    ? "script-complex"
    : "script-" + script;
document.body.className = scriptClass;
document.body.style.fontFamily = font;
for (const k of ["side", "eyebrow-top", "eyebrow-size", "title-top", "title-size"]) {
  document.body.style.setProperty("--" + k, p.get(k) + "px");
}

const eyebrow = document.getElementById("eyebrow");
eyebrow.textContent = p.get("e") || "";

const title = document.getElementById("title");
for (const line of (p.get("t") || "").split("|")) {
  const span = document.createElement("span");
  span.textContent = line;
  title.appendChild(span);
}

document.fonts.ready.then(() => {
  const maxWidth = window.innerWidth - 2 * parseFloat(p.get("side") || "86");
  // Fit eyebrow horizontally
  const ew = eyebrow.scrollWidth;
  if (ew > maxWidth) {
    const cur = parseFloat(getComputedStyle(eyebrow).fontSize);
    eyebrow.style.fontSize = Math.floor(cur * maxWidth / ew) + "px";
  }
  // Fit title horizontally and vertically
  let curSize = parseFloat(getComputedStyle(title).fontSize);
  for (let i = 0; i < 6; i++) {
    const widest = Math.max(...Array.from(title.children, s => s.getBoundingClientRect().width));
    const bottom = title.getBoundingClientRect().bottom;
    let scale = 1;
    if (widest > maxWidth) scale = Math.min(scale, maxWidth / widest);
    if (bottom > safeBottom) {
      const avail = safeBottom - title.getBoundingClientRect().top;
      const actual = bottom - title.getBoundingClientRect().top;
      if (avail > 0 && actual > 0) scale = Math.min(scale, avail / actual);
    }
    if (scale >= 0.995) break;
    curSize = Math.max(24, Math.floor(curSize * scale));
    title.style.fontSize = curSize + "px";
  }
});
</script>
</body>
</html>
"""


def find_chrome() -> str:
    for candidate in CHROME_CANDIDATES:
        if candidate and Path(candidate).is_file():
            return candidate
    raise SystemExit("Chrome executable not found. Set NF_CHROME.")


def render_banner(chrome: str, html_path: Path, out_png: Path, device: str, lang_cfg: dict, caption: dict) -> None:
    width, _full_h, banner_h, side, e_top, e_size, t_top, t_size, safe_bottom = DEVICE_SPECS[device]
    script = lang_cfg["script"]
    query = urllib.parse.urlencode({
        "lang": lang_cfg["bcp47"],
        "script": script,
        "font": FONT_STACKS[script],
        "side": side,
        "eyebrow-top": e_top,
        "eyebrow-size": e_size,
        "title-top": t_top,
        "title-size": t_size,
        "safeBottom": safe_bottom,
        "e": caption["eyebrow"],
        "t": caption["title"],
    })
    url = html_path.resolve().as_uri() + "?" + query
    with tempfile.TemporaryDirectory(prefix="nf-chrome-") as user_dir:
        cmd = [
            chrome,
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--disable-extensions",
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            f"--user-data-dir={user_dir}",
            f"--window-size={width},{banner_h}",
            "--virtual-time-budget=5000",
            f"--screenshot={out_png}",
            url,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if res.returncode != 0 or not out_png.is_file() or out_png.stat().st_size == 0:
            raise RuntimeError(f"Chrome failed for {lang_cfg['bcp47']} {device}: {res.stderr[-400:]}")


def composite_task(
    chrome: str,
    html_path: Path,
    work_dir: Path,
    device: str,
    lang_key: str,
    lang_cfg: dict,
    slide_idx: int,
    slide: dict,
    repo_root: Path,
) -> Path:
    width, full_h, banner_h, *_ = DEVICE_SPECS[device]
    caption = lang_cfg["captions"][slide_idx]
    banner_png = work_dir / f"{lang_key}-{device}-{slide['id']}.png"
    render_banner(chrome, html_path, banner_png, device, lang_cfg, caption)

    if device == "android":
        base_path = repo_root / "mobile/android/play-store/screenshots" / slide["android"]
        out_path = repo_root / "mobile/android/play-store/screenshots" / lang_cfg["androidDir"] / slide["android"]
    else:
        base_path = repo_root / "mobile/ios/app-store/screenshots" / device / slide["ios"]
        out_path = repo_root / "mobile/ios/app-store/screenshots" / lang_cfg["iosDir"] / device / slide["ios"]

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(base_path) as base_im, Image.open(banner_png) as ban_im:
        base_rgb = base_im.convert("RGB")
        ban_rgb = ban_im.convert("RGB")
        assert base_rgb.size == (width, full_h), f"Unexpected base size {base_rgb.size} for {base_path}"
        assert ban_rgb.size == (width, banner_h), f"Unexpected banner size {ban_rgb.size}"
        base_rgb.paste(ban_rgb, (0, 0))
        if device == "android":
            base_rgb.save(out_path, format="PNG", optimize=True)
        else:
            base_rgb.save(out_path, format="JPEG", quality=82, optimize=True)
    return out_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate localized store screenshots.")
    parser.add_argument("--languages", help="Comma-separated language keys (default: all non-English)")
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--repo-root", type=Path, default=REPO_ROOT)
    args = parser.parse_args(argv)

    data = json.loads(CAPTIONS_PATH.read_text(encoding="utf-8"))
    slides = data["slides"]
    all_langs = data["languages"]

    if args.languages:
        target_langs = [k.strip() for k in args.languages.split(",") if k.strip()]
        valid = [k for k, v in all_langs.items() if v.get("androidDir") or v.get("iosDir")]
        bad = [k for k in target_langs if k not in valid]
        if bad:
            raise SystemExit(f"Unknown or non-localized language key(s): {', '.join(bad)}. Valid: {', '.join(valid)}")
    else:
        target_langs = [k for k, v in all_langs.items() if v.get("androidDir") or v.get("iosDir")]

    chrome = find_chrome()
    with tempfile.TemporaryDirectory(prefix="nf-store-gen-") as tmp:
        work_dir = Path(tmp)
        html_path = work_dir / "banner.html"
        html_path.write_text(BANNER_HTML, encoding="utf-8")

        jobs = []
        for lang_key in target_langs:
            lang_cfg = all_langs[lang_key]
            for idx, slide in enumerate(slides):
                if lang_cfg.get("androidDir"):
                    jobs.append(("android", lang_key, lang_cfg, idx, slide))
                if lang_cfg.get("iosDir"):
                    jobs.append(("iphone", lang_key, lang_cfg, idx, slide))
                    jobs.append(("ipad", lang_key, lang_cfg, idx, slide))

        print(f"Generating {len(jobs)} localized screenshots across {len(target_langs)} languages...")
        completed = 0
        total_bytes = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
            futures = [
                pool.submit(composite_task, chrome, html_path, work_dir, dev, lk, lcfg, idx, sl, args.repo_root)
                for dev, lk, lcfg, idx, sl in jobs
            ]
            for fut in concurrent.futures.as_completed(futures):
                out_path = fut.result()
                completed += 1
                total_bytes += out_path.stat().st_size
                if completed % 42 == 0 or completed == len(jobs):
                    print(f"  {completed}/{len(jobs)} done ({total_bytes / (1024 * 1024):.2f} MB)")

    print(f"Done: {completed} files, total {total_bytes / (1024 * 1024):.2f} MB.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
