#!/usr/bin/env python3
"""Reddit profile lookup using session cookies + curl_cffi Chrome impersonation.

Input:  argv[1] = Reddit username
Env:    REDDIT_SESSIONS = base64(JSON array of reddit_session values), raw JSON array,
                         or newline-separated session values.
Output: one JSON object on stdout:
        {"status":"ok",...} | {"status":"missing","reason":...} | {"status":"unavailable","reason":...}
"""

import base64
import json
import os
import random
import sys
from urllib.parse import quote

from curl_cffi import requests as creq

MAX_ATTEMPTS_PER_SESSION = 1
TIMEOUT_SECONDS = 8


def load_sessions():
    raw = (os.environ.get("REDDIT_SESSIONS") or "").strip()
    if not raw:
        return []
    sessions = []
    try:
        if raw.startswith("["):
            data = json.loads(raw)
        else:
            try:
                data = json.loads(base64.b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"))
            except Exception:
                data = raw.splitlines()
        if isinstance(data, list):
            for item in data:
                if isinstance(item, str) and item.strip():
                    sessions.append(item.strip())
    except Exception:
        pass
    return [s for s in sessions if s]


def parse_about(payload):
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict) or not data.get("name") or data.get("is_suspended") is True:
        return {"status": "missing", "reason": "suspended or missing"}
    created_utc = int(float(data.get("created_utc") or 0))
    link_karma = int(data.get("link_karma") or 0)
    comment_karma = int(data.get("comment_karma") or 0)
    total_karma = data.get("total_karma")
    total_karma = int(total_karma) if total_karma is not None else link_karma + comment_karma
    return {
        "status": "ok",
        "username": data["name"],
        "createdUtc": created_utc,
        "linkKarma": link_karma,
        "commentKarma": comment_karma,
        "totalKarma": total_karma,
    }


def lookup(username, sessions):
    if not username:
        return {"status": "missing", "reason": "empty username"}
    if not sessions:
        return {"status": "unavailable", "reason": "no sessions configured"}

    url = f"https://www.reddit.com/user/{quote(username, safe='')}/about.json?raw_json=1"
    order = list(sessions)
    random.shuffle(order)
    last_reason = "unknown"

    for session in order:
        for _ in range(MAX_ATTEMPTS_PER_SESSION):
            try:
                resp = creq.get(
                    url,
                    cookies={"reddit_session": session},
                    impersonate="chrome",
                    timeout=TIMEOUT_SECONDS,
                    allow_redirects=True,
                )
            except Exception as exc:
                last_reason = f"{type(exc).__name__}: timeout" if "timeout" in str(exc).lower() or "timed out" in str(exc).lower() else f"{type(exc).__name__}"
                continue

            if resp.status_code == 404:
                return {"status": "missing", "reason": "not found"}
            if resp.status_code == 200:
                try:
                    payload = resp.json()
                except Exception:
                    last_reason = "http 200 non-json"
                    continue
                if not isinstance(payload, dict) or "data" not in payload:
                    last_reason = "http 200 unexpected json"
                    continue
                return parse_about(payload)
            if resp.status_code in (401, 403, 429) or resp.status_code >= 500:
                last_reason = f"http {resp.status_code}"
                continue
            last_reason = f"http {resp.status_code}"
            break

    return {"status": "unavailable", "reason": last_reason}


def main():
    username = sys.argv[1].strip() if len(sys.argv) > 1 else ""
    result = lookup(username, load_sessions())
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # keep helper failures non-fatal for the bot
        sys.stdout.write(json.dumps({"status": "unavailable", "reason": f"helper {type(exc).__name__}"}) + "\n")
