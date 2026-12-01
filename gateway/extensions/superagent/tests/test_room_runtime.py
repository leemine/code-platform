"""Regression coverage for monthly room publication and Worker configuration delivery."""
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import HTTPException
import pytest

from gateway.common.workbench_configuration import CHANNEL, digest, document_bytes
from gateway.extensions.superagent import room_runtime
from jiuwenswarm.server.runtime.gateway_adapter import workbench_configuration as worker


@pytest.fixture
def room():
    return {"id": "a" * 32, "owner": "alice", "project": "proj_loan", "title": "一月联调",
            "month": "2027-01", "productLineId": "credit", "configurationVersion": "d" * 32,
            "configuration": {"experts": [], "members": [{"id": "bob", "role": "decider"}],
                              "assets": [{"assetId": "UC-LCP-037", "revisionId": "1"}]}}


@pytest.fixture
def runtime(tmp_path, room, monkeypatch):
    monkeypatch.setenv("CODE_PLATFORM_ROLE", "account-instance")
    state = {"environment_id": "env-loan", "epoch": 1, "instance_id": "sandbox-1", "account_id": "alice",
             "authority": "workbench", "state": "ALLOCATED"}
    principal = SimpleNamespace(user_id="alice", authority="workbench",
                                check=AsyncMock(return_value={"user_id": "alice", "authority": "workbench"}))
    monkeypatch.setattr(room_runtime, "current_account", lambda: principal)
    environments = SimpleNamespace(ensure=AsyncMock(side_effect=lambda _: {**state, "state": "READY"}),
                                   store=SimpleNamespace(get=lambda _: dict(state)))
    plugin = SimpleNamespace(executor=SimpleNamespace(client=object()), settings={"project_id": room["project"]},
                             service=SimpleNamespace(sidecar=SimpleNamespace(call=AsyncMock())),
                             registry=SimpleNamespace(get_application_plugin=lambda _: SimpleNamespace(environments=environments)))
    auth = SimpleNamespace(public_binding=lambda: {"owner": {"actor_id": "alice"}, "epoch": state["epoch"],
                                                   "environment_id": state["environment_id"]})
    monkeypatch.setattr(worker, "configured_service_auth", lambda: auth)
    monkeypatch.setattr(worker, "get_agent_workspace_dir", lambda: tmp_path)
    p = SimpleNamespace(hidden=False, work_mode="code", project_dir=str(tmp_path))
    monkeypatch.setattr(worker, "get_project_by_id", lambda i, cache_bust: p if i == room["project"] else None)
    monkeypatch.setattr("jiuwenswarm.server.runtime.session.lifecycle.guard", lambda **kwargs: None)
    actions = []

    async def rpc(**kwargs):
        params = kwargs["params"]
        actions.append(params["action"])
        request = SimpleNamespace(channel_id=kwargs["channel_id"], user_id=kwargs["user_id"], params=params,
                                  session_id=None, is_stream=False)
        try:
            return True, await worker.room_configuration(request)
        except FileNotFoundError:
            return False, {"code": "ROOM_REVISION_MISSING"}

    monkeypatch.setattr(room_runtime, "fetch_agent_unary", rpc)
    return plugin, actions, state


@pytest.mark.asyncio
async def test_worker_readback_and_generation_reconciliation(runtime, room):
    plugin, actions, state = runtime
    receipt = await room_runtime.prepare_room_runtime(plugin, "alice", room)
    path = Path(receipt["path"])
    assert path.read_bytes() == document_bytes(room)
    assert receipt["digest"] == digest(path.read_bytes())
    assert actions == ["apply", "read"]
    assert await room_runtime.verify_room_runtime(plugin, "alice", room, receipt) == receipt
    assert actions[-1] == "read"
    plugin.service.sidecar.call.assert_not_awaited()

    state.update(epoch=2, instance_id="sandbox-2")
    path.unlink()
    await room_runtime.verify_room_runtime(plugin, "alice", room, receipt)
    assert path.read_bytes() == document_bytes(room)
    method, params = plugin.service.sidecar.call.await_args.args
    assert actions[-3:] == ["read", "apply", "read"]
    assert method == "workbench_room_runtime_refresh"
    assert params["previous_receipt"] == receipt and params["receipt"]["epoch"] == 2
    assert params["receipt"]["environmentId"] == receipt["environmentId"]


@pytest.mark.asyncio
async def test_room_preparation_rejects_wrong_actor_or_worker_readback(runtime, room, monkeypatch):
    plugin, actions, _ = runtime
    with pytest.raises(HTTPException, match="OWNER_REQUIRED"):
        await room_runtime.prepare_room_runtime(plugin, "bob", room)
    assert not actions
    good_rpc = room_runtime.fetch_agent_unary

    async def wrong_read(**kwargs):
        ok, result = await good_rpc(**kwargs)
        if kwargs["params"]["action"] == "read":
            result.update(digest="0" * 64)
        return ok, result

    monkeypatch.setattr(room_runtime, "fetch_agent_unary", wrong_read)
    with pytest.raises(HTTPException, match="READBACK_FAILED"):
        await room_runtime.prepare_room_runtime(plugin, "alice", room)
    plugin.service.sidecar.call.assert_not_awaited()


@pytest.mark.asyncio
async def test_worker_rejects_wrong_scope_and_missing_equipment(runtime, room, monkeypatch):
    src = document_bytes(room)
    params = {"action": "apply", "projectId": room["project"], "roomId": room["id"],
              "environmentId": "env-loan", "epoch": 1, "document": room, "digest": digest(src)}
    req = SimpleNamespace(channel_id="web", user_id="alice", params=params, session_id=None, is_stream=False)
    with pytest.raises(PermissionError):
        await worker.room_configuration(req)
    req.channel_id = CHANNEL
    params["epoch"] = 2
    with pytest.raises(PermissionError):
        await worker.room_configuration(req)
    params["epoch"] = 1
    params["projectId"] = "proj_other"
    with pytest.raises(PermissionError):
        await worker.room_configuration(req)
    params["projectId"] = room["project"]
    monkeypatch.setattr(worker, "_equipment", AsyncMock(side_effect=worker.RoomEquipmentUnavailable("w-pm")))
    with pytest.raises(worker.RoomEquipmentUnavailable):
        await worker.room_configuration(req)
    assert not (worker.get_agent_workspace_dir() / ".workbench").exists()


@pytest.mark.asyncio
async def test_noncurrent_worker_binding_cannot_be_published(runtime, room, monkeypatch):
    plugin, _, state = runtime
    raw = room_runtime.fetch_agent_unary

    async def change_generation(**kwargs):
        result = await raw(**kwargs)
        if kwargs["params"]["action"] == "read":
            state["epoch"] += 1
        return result

    monkeypatch.setattr(room_runtime, "fetch_agent_unary", change_generation)
    with pytest.raises(HTTPException, match="BINDING_CHANGED"):
        await room_runtime.prepare_room_runtime(plugin, "alice", room)


@pytest.mark.asyncio
async def test_unready_room_leaves_intent_retryable_without_creating_session():
    from gateway.extensions.superagent.service import TicketService

    executor = SimpleNamespace(create=AsyncMock())
    sidecar = SimpleNamespace(call=AsyncMock())
    verify = AsyncMock(side_effect=HTTPException(503, "ROOM_RUNTIME_UNCONFIRMED"))
    service = TicketService(sidecar, None, executor, room_guard=verify)
    op = {"id": "pending", "monthlyRoomId": "room", "ticketId": "101", "owner": "alice", "kind": "start"}
    await service._worker(op)
    verify.assert_awaited_once_with(op)
    sidecar.call.assert_awaited_once_with("defer", {"operation_id": "pending", "wait_for_runtime": True})
    executor.create.assert_not_awaited()


@pytest.mark.asyncio
async def test_failed_pm_start_requires_exact_history_on_assigned_worker(runtime, room, tmp_path, monkeypatch):
    import json

    plugin, _, _ = runtime
    op, sid = "f" * 32, "web_a1_b2"
    proof = {"operation": op, "session": sid}
    pm = {"failedStartCandidate": op, "sessionId": sid}
    history = tmp_path / "history.jsonl"
    from jiuwenswarm.server.runtime.session import session_metadata, session_history
    from jiuwenswarm.server.runtime.agent_adapter.providers import session_recovery
    monkeypatch.setattr(session_history, "get_read_history_path", lambda _: history)
    binding = {"session_id": sid, "user_id": "alice", "project_id": room["project"], "work_mode": "code",
               "execution_provider": "opencode-direct", "project_dir": str(tmp_path)}
    monkeypatch.setattr(session_metadata, "get_session_metadata", lambda *args, **kwargs: binding)
    monkeypatch.setattr(session_recovery, "load", lambda *args: None)
    rows = [{"role":"user", "request_id":op, "id":op+":user"},
            {"role":"assistant", "request_id":op, "id":op+":request_completed", "feedback_only":True,
             "event_type":"chat.request_completed", "status":"error", "timestamp":1.0}]
    original = "".join(json.dumps(row) + "\n" for row in rows)
    history.write_text(original)
    receipt = await room_runtime.prepare_room_runtime(plugin, "alice", room)
    plugin.service.sidecar.call.return_value = {"room":room, "receipt":receipt}
    assert await room_runtime.confirm_failed_pm_start(plugin, "alice", room["id"], pm) == proof
    for body in [original.replace('"error"', '"success"'), original.replace(op, "a"*32),
                 original.splitlines()[0] + "\n", original + json.dumps({"event_type":"chat.tool_call"})+"\n"]:
        history.write_text(body)
        with pytest.raises(HTTPException) as err:
            await room_runtime.confirm_failed_pm_start(plugin, "alice", room["id"], pm)
        assert err.value.status_code == 409
    history.write_text(original)
    binding["user_id"] = "another"
    assert not worker._failed_first_turn(proof, "alice", room["project"])
    binding["user_id"] = "alice"
    monkeypatch.setattr(session_recovery, "load", lambda *args: {"native_id":"active"})
    assert not worker._failed_first_turn(proof, "alice", room["project"])
