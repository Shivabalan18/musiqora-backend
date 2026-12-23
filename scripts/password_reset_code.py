"""Make a one-time password reset code for a Musiqora account.

There's no email service, so a forgotten password is reset like this:

  1. The server owner runs one of:
       python scripts/password_reset_code.py someone@gmail.com
         (reads the database directly: the local SQLite file, or DATABASE_URL from .env)
       python scripts/password_reset_code.py someone@gmail.com --server https://musiqora-backend.onrender.com
         (asks the live server; needs MUSIQORA_ADMIN_TOKEN in .env and on the server)
  2. They pass the code on to the account's owner.
  3. In the app: Sign in -> "Forgot password?" -> enter email, code and a new password.

A code works once, and for about an hour.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load_env():
    path = os.path.join(ROOT, ".env")
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def from_server(server: str, identifier: str) -> dict:
    token = os.environ.get("MUSIQORA_ADMIN_TOKEN", "")
    if not token:
        sys.exit("MUSIQORA_ADMIN_TOKEN isn't set in .env (it must match the one set on the server).")
    req = urllib.request.Request(
        server.rstrip("/") + "/api/admin/password-reset-code",
        data=json.dumps({"identifier": identifier}).encode(),
        headers={"Content-Type": "application/json", "X-Admin-Token": token},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")
        sys.exit(f"Server said {e.code}: {detail}")


def from_database(identifier: str) -> dict:
    sys.path.insert(0, ROOT)
    import server  # noqa: E402  (loads .env and connects to the same database as the server)
    result = server.make_password_reset_code(identifier)
    if not result:
        sys.exit("No account with that username or email.")
    return result


def main():
    parser = argparse.ArgumentParser(description="Make a password reset code for a Musiqora account.")
    parser.add_argument("account", help="the account's email or username")
    parser.add_argument("--server", help="ask this server instead of reading the database directly")
    args = parser.parse_args()
    _load_env()
    result = from_server(args.server, args.account) if args.server else from_database(args.account)
    print(f"Reset code for {result['email']}: {result['code']}")
    print("In the app: Sign in -> Forgot password? It works once, for about an hour.")


if __name__ == "__main__":
    main()
