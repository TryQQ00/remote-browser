#!/usr/bin/env python3
"""Generate coturn short-lived credentials (TURN REST API / use-auth-secret).

Formula (coturn docs, RFC draft-uberti-behave-turn-rest):
    username   = "<unix-expiry>:<user>"
    credential = base64(HMAC-SHA1(static-auth-secret, username))

This is the mechanism app must use in production: the static secret stays in
the app/coturn only; the viewer and sidecar receive a short-lived username +
credential. The same script is used for the local follow-up test so the exact
production formula is exercised.

Examples:
    python3 turn_creds.py --secret "$SECRET" --user poc --ttl 900 --json
    python3 turn_creds.py --secret "$SECRET" --expires-at 1000 --json   # expired
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import sys
import time


def generate(secret: str, user: str, expires_at: int) -> dict[str, object]:
    username = f"{expires_at}:{user}" if user else str(expires_at)
    digest = hmac.new(secret.encode("utf-8"), username.encode("utf-8"), hashlib.sha1).digest()
    credential = base64.b64encode(digest).decode("ascii")
    now = int(time.time())
    return {
        "username": username,
        "credential": credential,
        "expiresAt": expires_at,
        "ttlSeconds": expires_at - now,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--secret", required=True, help="coturn static-auth-secret")
    parser.add_argument("--user", default="poc", help="user id embedded in the username")
    parser.add_argument("--ttl", type=int, default=900, help="seconds until expiry")
    parser.add_argument("--expires-at", type=int, default=0, help="explicit unix expiry (overrides --ttl)")
    parser.add_argument("--json", action="store_true", help="print JSON (default)")
    args = parser.parse_args()

    expiry = args.expires_at or int(time.time()) + args.ttl
    if expiry <= 0:
        print("expires-at must be positive", file=sys.stderr)
        return 2
    print(json.dumps(generate(args.secret, args.user, expiry), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
