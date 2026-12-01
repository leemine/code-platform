import json
import sqlite3
from dataclasses import replace
from uuid import uuid4

import pytest

from gateway.extensions.cloud_workspace.config import CloudConfig
from gateway.services.cloud_environments import EnvironmentStore, EnvironmentUnavailable
from gateway.services.migrate_account_worker_image import migrate


OLD = "sha256:" + "1" * 64
NEW = "sha256:" + "2" * 64


@pytest.fixture
def account(tmp_path):
    config = CloudConfig("qa", "https://localhost", tmp_path / "control", tmp_path / "workspaces",
                         OLD, "http://localhost", "qa", resource_reconciler_socket="/run/qa.sock")
    store = EnvironmentStore(config.state_root / "environments.db", "qa", config.workspace_root,
                             config.state_root / "instance-auth", config.runtime_profile())
    for name in ("member", "owner"):
        intent = store.registration(name, "synthetic-test-password")
        store.bind_registration(intent, dict(username=name, user_id=name, authority="qa"))
        row = store.prepare(name)
        store.transition(row, "ALLOCATED", instance_id="container-" + name, expected="NEW")
    yield config, store, store.by_user("member")
    store.close()


def reclaim(store, row):
    store.transition(row, "DELETING", expected="ALLOCATED")
    store.transition(row, "DELETED", expected="DELETING")


def test_rotation_and_rollback_use_one_ledger(account):
    cfg, store, old = account
    owner = store.by_user("owner")
    reclaim(store, old)
    change = (cfg, "member", old["environment_id"], old["epoch"], OLD, NEW, uuid4())
    receipt = migrate(*change)
    assert receipt["previous_image"] == OLD
    member = store.prepare("member")
    assert member["workspace"] == old["workspace"] and member["environment_id"] == old["environment_id"]
    assert member["epoch"] == old["epoch"] + 1 and member["profile"] == {**old["profile"], "image_digest": NEW}
    assert migrate(*change) == receipt  # A lost response may be retried after the next generation started.
    store.transition(member, "ALLOCATED", instance_id="new", expected="NEW")
    reclaim(store, member)
    migrate(cfg, "member", member["environment_id"], member["epoch"], NEW, OLD, uuid4())
    assert migrate(*change) == receipt
    assert store.prepare("member")["profile"] == old["profile"]
    assert store.by_user("owner") == owner
    with store.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM account_image_migrations").fetchone()[0] == 2


@pytest.mark.parametrize("reason", ["allocated", "deleting", "epoch", "environment", "account", "image", "unverified", "busy"])
def test_rejects_unconfirmed_or_mismatched_rotation(account, reason):
    cfg, store, row = account
    if reason == "deleting":
        store.transition(row, "DELETING")
    elif reason != "allocated":
        reclaim(store, row)
    if reason == "busy":
        store.acquire_writer()
    if reason == "unverified":
        cfg = replace(cfg, resource_reconciler_socket=None)
        with store.connect() as db:
            db.execute("UPDATE environment_bindings SET profile_json=? WHERE account_id='member'",
                       (json.dumps(cfg.runtime_profile()),))
    with pytest.raises(EnvironmentUnavailable):
        migrate(cfg, "owner" if reason == "account" else "member",
                "env_other" if reason == "environment" else row["environment_id"],
                row["epoch"] + (reason == "epoch"), "sha256:" + "3" * 64 if reason == "image" else OLD, NEW, uuid4())
    with store.connect() as db:
        for record in db.execute("SELECT profile_json FROM environment_bindings"):
            assert json.loads(record[0])["image_digest"] == OLD


def test_conflicting_request_and_audit_write_failure(account):
    cfg, store, row = account
    reclaim(store, row)
    request = uuid4()
    args = (cfg, "member", row["environment_id"], row["epoch"])
    migrate(*args, OLD, NEW, request)
    with pytest.raises(EnvironmentUnavailable, match="different change"):
        migrate(*args, NEW, OLD, request)
    with store.connect() as db:
        db.execute("""CREATE TRIGGER fail_audit BEFORE INSERT ON account_image_migrations
                      BEGIN SELECT RAISE(ABORT, 'audit failure'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="audit failure"):
        migrate(*args, NEW, OLD, uuid4())
    assert store.by_user("member")["profile"]["image_digest"] == NEW

def test_rejects_wrong_authority_and_unrelated_database(account, tmp_path):
    cfg, _, member = account
    args = ("member", member["environment_id"], 1, OLD, NEW, uuid4())
    with pytest.raises(PermissionError, match="authority"):
        migrate(replace(cfg, authority="other"), *args)
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    other = replace(cfg, state_root=unrelated)
    with pytest.raises(ValueError, match="existing"):
        migrate(other, *args)
    db = unrelated / "environments.db"
    db.touch(mode=0o600)
    with pytest.raises(ValueError, match="ledger"):
        migrate(other, *args)
    assert db.read_bytes() == b""
