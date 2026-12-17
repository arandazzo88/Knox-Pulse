#!/usr/bin/env python3
"""
Knox Pulse — Thursday email sender (Package 6).

Builds the "This Weekend in Knoxville" HTML (via newsletter/build.py) and
creates a scheduled Kit broadcast through the Kit v4 API.

Kit v4 reference (verified against the official OpenAPI at
https://developers.kit.com/api-reference/broadcasts/create-a-broadcast on
2026-12-17):
    POST https://api.kit.com/v4/broadcasts
    Header: X-Kit-Api-Key: <KIT_API_KEY>
    Body (JSON). Fields marked REQUIRED by the v4 schema:
        subject            (string, REQUIRED)
        preview_text       (string, REQUIRED)
        content            (string HTML, REQUIRED) — on a Classic template this
                           is the body; must contain {{ unsubscribe_url }} and
                           {{ address }} (build.py puts them in the footer)
        description        (string, REQUIRED) — internal label
        public             (boolean, REQUIRED) — true publishes to the web feed
        published_at       (string ISO8601, REQUIRED)
        subscriber_filter  (array, REQUIRED by schema, but the docs say "if
                           nothing is provided, will default to all of your
                           subscribers"; there is no explicit all-subscribers
                           filter type, so we OMIT it to reach everyone unless
                           KIT_SEGMENT_ID / KIT_TAG_ID narrows it)
        send_at            (string ISO8601, nullable) — schedule time; set to
                           the coming Thursday 07:00 America/New_York
        email_template_id  (integer, optional) — account default if omitted

Safety:
  * If KIT_API_KEY is missing, build the HTML and exit 0 WITHOUT any Kit call.
  * --dry-run builds the HTML and never calls Kit even if the key is set.
No real broadcast is created unless the key is present and --dry-run is absent.

Usage:
    python3 newsletter/send.py [--dry-run] [--date YYYY-MM-DD] [--out DIR]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import date, datetime, time, timedelta

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover - Python < 3.9
    ZoneInfo = None

import build as _build  # same directory

KIT_ENDPOINT = "https://api.kit.com/v4/broadcasts"
KIT_API_KEY_HEADER = "X-Kit-Api-Key"
NY_TZ = "America/New_York"


def coming_thursday_7am(today):
    """ISO8601 timestamp for the coming Thursday 07:00 America/New_York."""
    days_to_thu = (3 - today.weekday()) % 7  # Mon=0..Sun=6; Thu=3
    thu = today + timedelta(days=days_to_thu)
    naive = datetime.combine(thu, time(7, 0))
    if ZoneInfo is not None:
        return naive.replace(tzinfo=ZoneInfo(NY_TZ)).isoformat()
    # Fallback: assume EST (-05:00). (zoneinfo ships with CPython 3.9+.)
    return naive.isoformat() + "-05:00"


def build_broadcast_payload(result, send_at_iso):
    """Assemble the Kit v4 create-broadcast JSON body."""
    payload = {
        "subject": result["subject"],
        "preview_text": result["preview_text"],
        "content": result["html"],
        "description": "This Weekend in Knoxville \u2014 %s" % result["date_str"],
        "public": True,
        "published_at": send_at_iso,
        "send_at": send_at_iso,
    }

    tmpl = os.environ.get("KIT_EMAIL_TEMPLATE_ID")
    if tmpl and tmpl.strip().isdigit():
        payload["email_template_id"] = int(tmpl.strip())

    # subscriber_filter: default to ALL subscribers (omit). Narrow only if a
    # segment or tag id is explicitly configured.
    seg = os.environ.get("KIT_SEGMENT_ID")
    tag = os.environ.get("KIT_TAG_ID")
    ids_type, ids_val = (None, None)
    if seg and seg.strip().isdigit():
        ids_type, ids_val = "segment", int(seg.strip())
    elif tag and tag.strip().isdigit():
        ids_type, ids_val = "tag", int(tag.strip())
    if ids_type:
        payload["subscriber_filter"] = [
            {"all": [{"type": ids_type, "ids": [ids_val]}], "any": None, "none": None}
        ]

    return payload


def post_broadcast(payload, api_key):
    """POST to Kit v4. Uses requests if available, else urllib. Returns
    (status_code, parsed_json_or_text)."""
    body = json.dumps(payload).encode("utf-8")
    headers = {
        KIT_API_KEY_HEADER: api_key,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    try:
        import requests  # available per the environment
        resp = requests.post(KIT_ENDPOINT, data=body, headers=headers, timeout=30)
        try:
            return resp.status_code, resp.json()
        except Exception:
            return resp.status_code, resp.text
    except ImportError:
        import urllib.error
        import urllib.request
        req = urllib.request.Request(KIT_ENDPOINT, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read().decode("utf-8", "replace")
                try:
                    return r.status, json.loads(raw)
                except Exception:
                    return r.status, raw
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, raw


def main(argv=None):
    ap = argparse.ArgumentParser(description="Create a scheduled Kit broadcast for the Thursday email.")
    ap.add_argument("--dry-run", action="store_true",
                    help="Build the HTML and never call Kit, even if KIT_API_KEY is set.")
    ap.add_argument("--date", help="Override 'today' (YYYY-MM-DD) for the build.")
    ap.add_argument("--out", default=str(_build.DEFAULT_OUT), help="Output directory.")
    args = ap.parse_args(argv)

    today = date.today()
    if args.date:
        today = datetime.strptime(args.date, "%Y-%m-%d").date()

    result = _build.build_newsletter(today=today)
    path = _build.save_newsletter(result, args.out)
    send_at = coming_thursday_7am(today)

    print("Built newsletter: %s" % path)
    print("  subject:  %s" % result["subject"])
    print("  send_at:  %s (America/New_York)" % send_at)

    api_key = os.environ.get("KIT_API_KEY", "").strip()

    if args.dry_run:
        print("Dry run requested \u2014 not calling Kit. HTML is ready at %s" % path)
        return 0

    if not api_key:
        print("KIT_API_KEY not set \u2014 skipping Kit broadcast (build-only). "
              "HTML is ready at %s" % path)
        return 0

    payload = build_broadcast_payload(result, send_at)
    # Never log the API key or the full HTML; show the field names used.
    print("Creating Kit v4 broadcast: POST %s" % KIT_ENDPOINT)
    print("  fields: %s" % ", ".join(sorted(payload.keys())))

    status, data = post_broadcast(payload, api_key)
    if status in (200, 201):
        bid = None
        if isinstance(data, dict):
            bid = (data.get("broadcast") or {}).get("id")
        print("Kit broadcast created (HTTP %s). Broadcast id: %s" % (status, bid))
        return 0

    print("Kit broadcast FAILED (HTTP %s)." % status, file=sys.stderr)
    snippet = data if isinstance(data, str) else json.dumps(data)
    print("  response: %s" % snippet[:600], file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
