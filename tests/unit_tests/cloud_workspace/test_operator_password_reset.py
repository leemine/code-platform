from concurrent.futures import ThreadPoolExecutor
import json
import subprocess
import sys
from threading import Event

import pytest

from gateway.auth.accounts import AccountError, AccountStore
from gateway.auth.reset_test_password import reset_test_password


@pytest.fixture
def pilot(tmp_path):
    store = AccountStore(tmp_path / "accounts.db", "pilot")
    target = store.register("qa-member", "before-reset")["user_id"]
    peer = store.register("qa-owner", "peer-password")["user_id"]
    cfg = tmp_path / "accounts.json"
    cfg.write_text(json.dumps({"database": str(store.path), "authority": "pilot",
                               "resettable_test_user_ids": [target]}))
    cfg.chmod(0o600)
    return store, target, peer, cfg


def test_operator_cli_preserves_actor_and_peer_and_revokes_all_logins(pilot):
    store, target, peer, cfg = pilot
    sessions = [store.login("qa-member", "before-reset")["token"] for _ in range(2)]
    peer_login = store.login("qa-owner", "peer-password")["token"]
    result = subprocess.run([sys.executable, "-m", "gateway.auth.reset_test_password", "--account-auth-file",
                             str(cfg), "--authority", "pilot", "--user-id", target, "--password-stdin"],
                            input="new-test-pass\n", text=True, capture_output=True, check=True)
    assert json.loads(result.stdout) == {"authority": "pilot", "user_id": target, "username": "qa-member", "revoked_sessions": 2}
    assert "new-test-pass" not in result.stdout + result.stderr
    for token in sessions:
        with pytest.raises(PermissionError):
            store.session(token)
    with pytest.raises(AccountError, match="invalid username or password"):
        store.login("qa-member", "before-reset")
    assert store.login("qa-member", "new-test-pass")["user_id"] == target
    assert store.session(peer_login)["user_id"] == peer


def test_reset_refuses_unlisted_target_wrong_authority_and_invalid_password(pilot):
    store, target, peer, cfg = pilot
    session = store.login("qa-member", "before-reset")["token"]
    for authority, uid in [("other", target), ("pilot", peer)]:
        with pytest.raises(PermissionError):
            reset_test_password(cfg, authority, uid, "dummy-password")
    for invalid in ["short", "before-reset"]:
        with pytest.raises(AccountError):
            reset_test_password(cfg, "pilot", target, invalid)
    values = json.loads(cfg.read_text())
    del values["resettable_test_user_ids"]
    cfg.write_text(json.dumps(values))
    with pytest.raises(PermissionError):
        reset_test_password(cfg, "pilot", target, "dummy-password")
    assert store.session(session)["user_id"] == target


def test_old_login_in_progress_cannot_issue_after_reset(pilot, monkeypatch):
    store, target, _, cfg = pilot
    checked, resume = Event(), Event()
    verify = store.check_password

    def pause_after_check(password, encoded):
        valid = verify(password, encoded)
        checked.set()
        assert resume.wait(10)
        return valid

    monkeypatch.setattr(store, "check_password", pause_after_check)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(store.login, "qa-member", "before-reset")
        try:
            assert checked.wait(10)
            reset_test_password(cfg, "pilot", target, "after-reset")
        finally:
            resume.set()
        with pytest.raises(AccountError, match="invalid username or password"):
            pending.result()
    with store.connect() as db:
        assert db.execute("SELECT count(*) FROM login_sessions WHERE user_id=?", (target,)).fetchone()[0] == 0
