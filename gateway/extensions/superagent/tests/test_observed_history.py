"""Cross-account read contract against the native persisted Code history."""
import asyncio
import json

import pytest

from gateway.common.security import history_observer as observer
from gateway.common.security import service_auth
from gateway.extensions.superagent.observed_history import ObservedHistoryError, worker_page
from gateway.routing.agent_client import WebSocketAgentServerClient
from jiuwenswarm.common.e2a.agent_compat import e2a_to_agent_request
from jiuwenswarm.common.e2a.gateway_normalize import e2a_from_agent_fields
from jiuwenswarm.server.control import worker_history
from jiuwenswarm.server.front.protocol import parse_raw_message


class LocalHistoryClient(WebSocketAgentServerClient):
    async def send_request(self, envelope):
        parsed = parse_raw_message(json.dumps(envelope.to_dict()))
        return await worker_history.handle(parsed)


def wire(viewer="member", owner="owner", *, cloud=False):
    read = observer.HistoryRead("test-observation", viewer, owner, "project", "worker", None, 3)
    return e2a_from_agent_fields(request_id=read.request_id, req_method="history.get", channel_id=observer.CHANNEL,
                                 session_id=read.session, user_id=owner if cloud else viewer, params=read.params(),
                                 is_stream=False)


def page(client=None, *, cursor=None, viewer="member", owner="owner", grant="one", limit=2, project="project"):
    return asyncio.run(worker_page(client or LocalHistoryClient(), b"a" * 32, viewer, owner, project, "worker",
                                   grant, cursor, limit))


@pytest.fixture
def session(tmp_path, monkeypatch):
    key = tmp_path / "app.key"
    key.write_bytes(b"b" * 32)
    key.chmod(0o600)
    monkeypatch.setenv("JIUWENSWARM_APPLICATION_WORKER_KEY_FILE", str(key))
    monkeypatch.delenv("JIUWENSWARM_INSTANCE_AUTH_FILE", raising=False)
    root = tmp_path / "sessions"
    for module in (worker_history.lifecycle, worker_history.history):
        monkeypatch.setattr(module, "get_agent_sessions_dir", lambda: root)
    path = root / "worker"
    path.mkdir(parents=True)
    (path / "metadata.json").write_text(json.dumps({"session_id": "worker", "project_id": "project",
                                                    "user_id": "owner", "work_mode": "code"}))
    return path


def record(event, **values):
    return {"role": "assistant", "event_type": event, **values}


@pytest.mark.parametrize("format", ["jsonl", "json"])
def test_complete_source_paging_and_public_projection(session, format):
    long = "跨页文字+" * 1500
    rows = [{"role": "user", "content": "initial turn"}, {"role": "system", "content": "INTERNAL_SENTINEL"},
            record("chat.final", content=long),
            record("chat.tool_call", event_payload={"tool_call": {"name": "weather", "arguments":
                   {"location": "Beijing", "api_key": "CREDENTIAL_SENTINEL"}}}),
            record("chat.tool_result", tool_result={"name": "weather", "result": {"forecast": "sunny"}}),
            record("chat.tool_result", tool_result={"name": "ReadFile", "result": "PRIVATE_FILE_SENTINEL"}),
            record("chat.ask_user_question", questions=[{"question": "where?"}]),
            record("chat.ask_user_answer", answers=[{"answer": "here"}]),
            record("chat.ask_user_answer", source="permission_interrupt", answers=[{"choice": "denied"}]),
            record("chat.final", output_suppressed=True, content="HIDDEN_SENTINEL"),
            record("chat.final", content="final turn")]
    p = session / ("history." + format)
    def write():
        p.write_text(json.dumps(rows) if format == "json" else "".join(json.dumps(x) + "\n" for x in rows))
    write()
    response = page(limit=2)
    assert response["hasMore"]
    rows.append(record("chat.final", content="after snapshot"))
    write()
    all_rows = list(response["records"])
    while response["hasMore"]:
        response = page(cursor=response["nextCursor"], limit=2)
        all_rows = response["records"] + all_rows
    ids = [r["seq"] for r in all_rows]
    assert sorted(set(ids)) == ids
    assert "".join(r["text"] for r in all_rows if "part" in r) == long
    text = " ".join(r["text"] for r in all_rows)
    assert all(word in text for word in ("initial turn", "final turn", "Beijing", "sunny", "where?", "here", "denied"))
    assert "after snapshot" not in text and "SENTINEL" not in text
    assert sum(r["kind"] == "approval" for r in all_rows) == 1
    assert page()["records"][-1]["text"] == "after snapshot"
    assert {x.name for x in session.iterdir()} == {"metadata.json", p.name}


def test_bound_cursor_and_session_metadata(session):
    (session / "history.jsonl").write_text('{"role":"user","content":"one"}\n{"role":"user","content":"two"}\n')
    cursor = page(limit=1)["nextCursor"]
    for overrides in ({"viewer": "other"}, {"owner": "other"}, {"grant": "new"}, {"project": "other"}):
        with pytest.raises(ObservedHistoryError, match="OBSERVED_CURSOR_EXPIRED"):
            page(cursor=cursor, **overrides)
    with pytest.raises(ObservedHistoryError, match="OBSERVED_CURSOR_EXPIRED"):
        page(cursor=cursor + "$")
    for overrides in ({"owner": "another"}, {"project": "another"}):
        with pytest.raises(ObservedHistoryError, match="OBSERVED_HISTORY_UNAVAILABLE"):
            page(**overrides)


def test_shared_host_requires_verified_single_use_unary_read(session, monkeypatch):
    env = wire()
    with pytest.raises(PermissionError):
        parse_raw_message(json.dumps(env.to_dict()))
    unsigned = e2a_to_agent_request(env)
    assert not asyncio.run(worker_history.handle(unsigned)).ok
    data = env.to_dict()
    data["params"]["_observerProof"] = observer.local_proof(data)
    for change in ({"is_stream": True}, {"method": "chat.send"}, {"user_id": "other"}):
        with pytest.raises(PermissionError):
            parse_raw_message(json.dumps({**data, **change}))
    request = parse_raw_message(json.dumps(data))
    assert asyncio.run(worker_history.handle(request)).ok
    with pytest.raises(PermissionError):
        parse_raw_message(json.dumps(data))
    monkeypatch.delenv("JIUWENSWARM_APPLICATION_WORKER_KEY_FILE")
    with pytest.raises(PermissionError):
        observer.local_proof(wire().to_dict())


def test_cloud_purpose_and_viewer_bound_projection(session, tmp_path, monkeypatch):
    config = tmp_path / "instance.json"
    config.write_text(json.dumps({"mode": "user_instance", "instance_id": "physical-1", "epoch": 1,
                                  "workspace": str(session.parent), "login_owner": {"actor_id": "owner", "authority": "tenant"},
                                  "signing_key": "c" * 64}))
    config.chmod(0o600)
    auth = service_auth.ServiceAuthenticator(config)
    monkeypatch.setattr(service_auth, "configured_service_auth", lambda: auth)
    data = wire(cloud=True).to_dict()
    viewer = {"user_id": "member", "authority": "tenant"}
    for params in ({"principal": viewer, "token": "synthetic"},
                   {"principal": {**viewer, "authority": "other"}, "token": "synthetic", "observer": True},
                   {"service": True}):
        with pytest.raises(PermissionError):
            auth.sign_wire(data, **params)
    signed = auth.sign_wire(data, viewer, "synthetic", observer=True)
    for change in ({"is_stream": True}, {"method": "chat.send"}):
        with pytest.raises(PermissionError):
            parse_raw_message(json.dumps({**signed, **change}))
    req = parse_raw_message(json.dumps(signed))
    assert req.user_id == "member" and asyncio.run(worker_history.handle(req)).ok
    with pytest.raises(PermissionError):
        parse_raw_message(json.dumps(signed))
    assert not asyncio.run(worker_history.handle(e2a_to_agent_request(wire()))).ok
