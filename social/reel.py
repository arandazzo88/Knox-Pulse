#!/usr/bin/env python3
"""
social/reel.py — Knox Pulse Thursday reel generator (Package 5, item 2).

Builds a 15-second, 1080x1920, H.264 MP4 "Your Knoxville weekend": 6-8 upcoming
events, ~2s each, with kinetic (animated) text over photo backgrounds and no
music. The clip is written to social/out/<YYYY-MM-DD>/reel.mp4 and appended to
that day's manifest.json as a reel scheduled for 12:30 (America/New_York).

Rendering reuses the background/scrim/logo/caption helpers from render.py so the
reel looks like the day's cards. Frames are rasterized with Pillow and encoded
with the system ffmpeg (H.264 / yuv420p, faststart, no audio track).

Usage:
    python3 reel.py                     # today in America/New_York
    python3 reel.py --date 2026-12-17   # a specific Thursday
    python3 reel.py --out-dir /tmp/x    # tests
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import render as R  # noqa: E402  (shared helpers live in render.py)

from PIL import Image, ImageDraw  # noqa: E402

FPS = 24
TARGET_SECONDS = 15.0
SIZE = R.STORY_SIZE  # 1080x1920
REEL_TIME = "12:30"


def _select_events(listings, d: date, n_min=6, n_max=8):
    """6-8 upcoming events (next 7 days), distinct venues preferred."""
    cands = R.upcoming(listings, d, 0, 7)
    picks, seen_v = [], set()
    for l, o in cands:
        if len(picks) >= n_max:
            break
        v = l.get("venueName")
        if v and v in seen_v:
            continue
        picks.append((l, o))
        if v:
            seen_v.add(v)
    if len(picks) < n_min:  # relax venue distinctness if too few
        for l, o in cands:
            if len(picks) >= n_min:
                break
            if (l, o) not in picks:
                picks.append((l, o))
    return picks[:n_max]


def _base_frame(event, dt, today) -> Image.Image:
    """Static per-event background: photo (or gradient) + scrim + logo + kicker."""
    w, h = SIZE
    url, _ = R.choose_background_url(event, R._load_venues(), R._load_landmarks())
    canvas, _ = R._background(url, w, h)
    canvas = R._scrim(canvas)
    d = ImageDraw.Draw(canvas)
    d.text((56, 70), R.strip_emoji(R.TAGLINE), font=R.font("SemiBold", 30), fill=R.YELLOW)
    R._logo_badge(canvas)
    return canvas.convert("RGB")


def _draw_segment_frames(event, dt, today, n_frames, start_index, frame_dir: Path):
    """Write `n_frames` animated frames for one event. Kinetic = title + kicker
    slide up and fade in, then settle."""
    base = _base_frame(event, dt, today)
    w, h = SIZE
    title_font = R.font("Bold", 96)
    kicker_font = R.font("Bold", 44)
    meta_font = R.font("SemiBold", 40)

    kicker = f"{R.strip_emoji(R._day_label(dt, today)).upper()} \u00b7 {R._time_label(dt)}"
    # pre-wrap title
    tmp = ImageDraw.Draw(base)
    title_lines = R._wrap(tmp, R.strip_emoji(event.get("title", "")), title_font, w - 112)[:4]
    venue = R.strip_emoji(" \u00b7 ".join([b for b in (event.get("venueName"), event.get("neighborhood")) if b]))

    anchor_y = h - 560
    for i in range(n_frames):
        t = min(i / max(FPS * 0.5, 1), 1.0)       # 0->1 over ~0.5s
        ease = 1 - (1 - t) ** 3                     # ease-out cubic
        alpha = int(255 * ease)
        dy = int((1 - ease) * 60)                   # slide up 60px

        frame = base.copy()
        layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)

        ld.text((56, anchor_y + dy), kicker, font=kicker_font, fill=R.ORANGE + (alpha,))
        y = anchor_y + 64 + dy
        for ln in title_lines:
            ld.text((56, y), ln, font=title_font, fill=R.WHITE + (alpha,))
            y += int(96 * 1.05)
        if venue:
            ld.text((56, y + 8), venue, font=meta_font, fill=R.WHITE + (alpha,))

        out = Image.alpha_composite(frame.convert("RGBA"), layer).convert("RGB")
        out.save(frame_dir / f"frame_{start_index + i:05d}.png")
    return start_index + n_frames


def build_reel(listings, d: date, out_dir: Path) -> dict | None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        print("ERROR: ffmpeg not found on PATH; cannot build reel.", file=sys.stderr)
        return None

    events = _select_events(listings, d)
    if not events:
        print("No upcoming events for a reel; skipping.", file=sys.stderr)
        return None

    n = len(events)
    total_frames = int(round(TARGET_SECONDS * FPS))
    per = total_frames // n
    frames_per = [per] * n
    for i in range(total_frames - per * n):   # distribute remainder
        frames_per[i] += 1

    day_dir = out_dir / d.strftime("%Y-%m-%d")
    day_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        frame_dir = Path(tmp)
        idx = 0
        for (l, o), nf in zip(events, frames_per):
            idx = _draw_segment_frames(l, o, d, nf, idx, frame_dir)

        reel_path = day_dir / "reel.mp4"
        cmd = [
            ffmpeg, "-y", "-framerate", str(FPS),
            "-i", str(frame_dir / "frame_%05d.png"),
            "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
            "-r", str(FPS), "-movflags", "+faststart", "-an",
            str(reel_path),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            print("ffmpeg failed:\n" + res.stderr[-2000:], file=sys.stderr)
            return None

    occ = {l["id"]: o for l, o in events}
    item = {
        "date": d.strftime("%Y-%m-%d"),
        "time": REEL_TIME,
        "network_type": "reel",
        "image_url": f"{R.PUBLIC_BASE}/{d.strftime('%Y-%m-%d')}/reel.mp4",
        "caption": R.build_caption("roundup", [l for l, _ in events], occ, d, weekend=True),
        "title": "Your Knoxville weekend",
        "event_ids": [l["id"] for l, _ in events],
        "file": "reel.mp4",
    }
    # Append to the day's manifest (create if render.py hasn't run yet).
    mf = day_dir / "manifest.json"
    if mf.exists():
        manifest = json.loads(mf.read_text())
    else:
        manifest = {
            "generated_at": datetime.now(R.ET).isoformat() if R.ET else datetime.now().isoformat(),
            "date": d.strftime("%Y-%m-%d"),
            "timezone": "America/New_York",
            "day_type": R._day_type(d),
            "items": [],
        }
    manifest["items"] = [it for it in manifest.get("items", []) if it.get("network_type") != "reel"]
    manifest["items"].append(item)
    mf.write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    return item


def _today_et() -> date:
    now = datetime.now(R.ET) if R.ET else datetime.now()
    return now.date()


def main(argv=None):
    ap = argparse.ArgumentParser(description="Knox Pulse Thursday reel generator")
    ap.add_argument("--date", help="YYYY-MM-DD (default: today in America/New_York)")
    ap.add_argument("--out-dir", default=str(R.DEFAULT_OUT), help="output root (default social/out)")
    ap.add_argument("--force", action="store_true", help="build even if not a Thursday")
    args = ap.parse_args(argv)

    target = datetime.strptime(args.date, "%Y-%m-%d").date() if args.date else _today_et()
    if target.weekday() != 3 and not args.force:  # 3 = Thursday
        print(f"{target} is not a Thursday; skipping reel (use --force to override).")
        return 0

    listings = json.loads(R.DATA.read_text())
    item = build_reel(listings, target, Path(args.out_dir))
    if not item:
        return 1
    if R.FONT_FALLBACK:
        print("WARNING: real Poppins TTFs missing — used a fallback font.", file=sys.stderr)
    print(f"Reel: {item['image_url']} (scheduled {item['time']} {target})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
