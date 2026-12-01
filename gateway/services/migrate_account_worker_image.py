"""Offline image rotation for one physically reclaimed WorkSwarm account Worker."""
import argparse
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from uuid import UUID

from gateway.extensions.cloud_workspace.config import CloudConfig
from gateway.services.cloud_environments import EnvironmentStore, EnvironmentUnavailable


def migrate(config: CloudConfig, account_id: str, environment_id: str, epoch: int,
            expected_image: str, target_image: str, request_id: UUID) -> dict:
    if epoch < 1 or expected_image == target_image or not all(
        re.fullmatch(r"sha256:[0-9a-f]{64}", value) for value in (expected_image, target_image)
    ):
        raise ValueError("Specify a positive reclaimed epoch and two different immutable image digests")
    database = config.state_root / "environments.db"
    if not database.is_file() or database.is_symlink():
        raise ValueError("Mount the existing account environment database")
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as check:
        try:
            authority = check.execute("SELECT value FROM control_settings WHERE key='authority'").fetchone()
            check.execute("SELECT account_id, profile_json FROM environment_bindings LIMIT 0")
        except sqlite3.DatabaseError as exc:
            raise ValueError("Mount an existing account environment ledger") from exc
        if authority != (config.authority,):
            raise PermissionError("environment authority differs")
    store = EnvironmentStore(database, config.authority, config.workspace_root,
                             config.state_root / "instance-auth", config.runtime_profile())
    receipt = dict(request_id=str(request_id), account_id=account_id, environment_id=environment_id,
                   reclaimed_epoch=epoch, previous_image=expected_image, target_image=target_image)
    try:
        store.acquire_writer()
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""CREATE TABLE IF NOT EXISTS account_image_migrations (
                request_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, environment_id TEXT NOT NULL,
                reclaimed_epoch INTEGER NOT NULL, previous_image TEXT NOT NULL, target_image TEXT NOT NULL
            )""")
            previous = db.execute("SELECT * FROM account_image_migrations WHERE request_id=?",
                                  (str(request_id),)).fetchone()
            if previous is not None:
                if dict(previous) != receipt:
                    raise EnvironmentUnavailable("Migration request ID already belongs to a different change")
                return receipt
            row = db.execute("""SELECT * FROM environment_bindings
                WHERE account_id=? AND environment_id=? AND epoch=?""", (account_id, environment_id, epoch)).fetchone()
            if row is None or row["state"] != "DELETED" or not row["instance_id"]:
                raise EnvironmentUnavailable("The specified account and epoch must have completed physical reclaim")
            profile = json.loads(row["profile_json"])
            store._check_placement(profile)
            if profile.get("physical_verification") is not True or profile.get("image_digest") != expected_image:
                raise EnvironmentUnavailable("Physical verification or the expected image does not match")
            profile["image_digest"] = target_image
            db.execute("UPDATE environment_bindings SET profile_json=? WHERE account_id=?",
                       (json.dumps(profile, sort_keys=True), account_id))
            db.execute("""INSERT INTO account_image_migrations
                (request_id, account_id, environment_id, reclaimed_epoch, previous_image, target_image)
                VALUES (:request_id, :account_id, :environment_id, :reclaimed_epoch, :previous_image, :target_image)""",
                       receipt)
        return receipt
    finally:
        store.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--account-id", required=True)
    parser.add_argument("--environment-id", required=True)
    parser.add_argument("--epoch", required=True, type=int)
    parser.add_argument("--expected-image", required=True)
    parser.add_argument("--target-image", required=True)
    parser.add_argument("--request-id", required=True, type=UUID, help="Reuse this UUID when retrying the same change")
    args = parser.parse_args()
    print(json.dumps(migrate(CloudConfig.load(args.config), args.account_id, args.environment_id, args.epoch,
                             args.expected_image, args.target_image, args.request_id), sort_keys=True))


if __name__ == "__main__":
    main()
