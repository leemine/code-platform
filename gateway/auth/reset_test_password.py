"""Local operator command for test accounts listed in the authority's private configuration."""
import argparse
from contextlib import closing
import getpass
import json
from pathlib import Path
import re
import sqlite3
import sys
import time

from gateway.auth.accounts import AccountError, AccountStore, private_config


def reset_test_password(config_path, authority, user_id, password):
    cfg = private_config(config_path)
    allowed = cfg.get("resettable_test_user_ids")
    if (cfg.get("authority") != authority or not isinstance(allowed, list)
            or not all(isinstance(uid, str) and re.fullmatch(r"u_[0-9a-f]{32}", uid) for uid in allowed)
            or user_id not in allowed):
        raise PermissionError("target outside configured test accounts")

    database = Path(cfg["database"])
    if not database.is_absolute() or database.is_symlink() or not database.is_file():
        raise ValueError("existing authority database required")
    # Verify the existing authority before AccountStore can initialize a new store.
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("SELECT value FROM settings WHERE key='authority'").fetchone() != (authority,):
            raise PermissionError("database authority mismatch")
    store = AccountStore(database, authority)
    with store.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        target = db.execute("SELECT username,password_hash FROM accounts WHERE user_id=?", (user_id,)).fetchone()
        if target is None:
            raise AccountError("UNKNOWN_ACCOUNT", "test account does not exist")
        store.validate(target["username"], password)
        if store.check_password(password, target["password_hash"]):
            raise AccountError("PASSWORD_UNCHANGED", "choose a new password")
        db.execute("UPDATE accounts SET password_hash=? WHERE user_id=?", (store.password_hash(password), user_id))
        now = time.time()
        revoked = db.execute("UPDATE login_sessions SET revoked=1 WHERE user_id=? AND revoked=0 AND expires>?",
                             (user_id, now)).rowcount
        db.execute("CREATE TABLE IF NOT EXISTS test_password_reset_log "
                   "(user_id TEXT NOT NULL REFERENCES accounts, changed REAL NOT NULL, revoked INTEGER NOT NULL)")
        db.execute("INSERT INTO test_password_reset_log VALUES (?,?,?)", (user_id, now, revoked))
    return {"authority": authority, "user_id": user_id, "username": target["username"], "revoked_sessions": revoked}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--account-auth-file", required=True)
    parser.add_argument("--authority", required=True)
    parser.add_argument("--user-id", required=True)
    parser.add_argument("--password-stdin", action="store_true", help="read one password from a protected pipe")
    args = parser.parse_args()
    try:
        if args.password_stdin:
            if sys.stdin.isatty():
                parser.error("pipe a password or use the hidden interactive prompt")
            data = sys.stdin.buffer.read(515)
            password = data.removesuffix(b"\n").removesuffix(b"\r").decode("utf-8")
            if len(data) == 515 or "\n" in password or "\r" in password:
                parser.error("a single password line is required")
        else:
            if not sys.stdin.isatty():
                parser.error("use --password-stdin for noninteractive input")
            password = getpass.getpass("New test account password: ")
            if password != getpass.getpass("Confirm new password: "):
                parser.error("passwords differ")
        receipt = reset_test_password(args.account_auth_file, args.authority, args.user_id, password)
    except (OSError, ValueError, sqlite3.Error, KeyError, EOFError) as exc:
        parser.exit(1, f"Reset refused ({getattr(exc, 'code', type(exc).__name__)}).\n")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
