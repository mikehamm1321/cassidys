"""Give one person their own dashboard login (so the audit log shows who did what).

    .venv/bin/python scripts/staff_login.py add maria            staff login for Maria
    .venv/bin/python scripts/staff_login.py add owner --admin    admin login
    .venv/bin/python scripts/staff_login.py remove maria         revoke Maria's login
    .venv/bin/python scripts/staff_login.py list

Updates .env.hosting (private, never committed) and the Vercel project, then tells you to redeploy.
The new token is written to .env.hosting only; it is not printed.
"""

import argparse
import re
import secrets
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV = ROOT / ".env.hosting"


def read() -> list[str]:
    return ENV.read_text().splitlines() if ENV.exists() else []


def entries(lines: list[str], var: str) -> list[str]:
    for line in lines:
        if line.startswith(var + "="):
            return [p for p in line.split("=", 1)[1].split(",") if p]
    return []


def write(lines: list[str], var: str, pairs: list[str]) -> list[str]:
    new = f"{var}={','.join(pairs)}"
    out, done = [], False
    for line in lines:
        if line.startswith(var + "="):
            out.append(new)
            done = True
        else:
            out.append(line)
    if not done:
        out.append(new)
    ENV.write_text("\n".join(out) + "\n")
    return out


def push(var: str, pairs: list[str]) -> None:
    subprocess.run(["vercel", "env", "add", var, "production", "--force"], input=",".join(pairs),
                   text=True, cwd=ROOT, check=True, capture_output=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["add", "remove", "list"])
    ap.add_argument("name", nargs="?")
    ap.add_argument("--admin", action="store_true")
    args = ap.parse_args()
    var = "ADMIN_API_TOKENS" if args.admin else "STAFF_API_TOKENS"
    lines = read()
    if args.action == "list":
        for v in ("STAFF_API_TOKENS", "ADMIN_API_TOKENS"):
            print(v, [p.split(":", 1)[0] for p in entries(lines, v)])
        return 0
    if not args.name or not re.fullmatch(r"[a-z0-9_-]{2,30}", args.name):
        print("name: 2-30 lowercase letters, digits, - or _")
        return 1
    pairs = [p for p in entries(lines, var) if p.split(":", 1)[0] != args.name]
    if args.action == "add":
        pairs.append(f"{args.name}:{secrets.token_urlsafe(24)}")
    write(lines, var, pairs)
    push(var, pairs)
    verb = "added" if args.action == "add" else "removed"
    print(f"{verb} {args.name} ({var}). Their token is in .env.hosting. Redeploy: scripts/deploy_vercel.sh")
    return 0


if __name__ == "__main__":
    sys.exit(main())
