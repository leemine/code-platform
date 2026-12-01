"""HTTP contract shared by the Workbench and the native room entry points."""
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi import FastAPI
import httpx
import pytest

from gateway.extensions.superagent.api import TicketAPI


@pytest.mark.asyncio
async def test_room_history_and_read_use_authenticated_actor():
    api = TicketAPI(SimpleNamespace(), "http://testserver")
    api._owner = AsyncMock(return_value="alice")
    api._call = AsyncMock(return_value={})
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    room = "/api/superagent/v1/workbench/projects/shared"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        assert (await client.get(room + "/history?after=5&limit=2")).is_success
        api._call.assert_awaited_with("workbench_room_history", "alice", room_id="shared", after=5, limit=2)
        assert (await client.post(room + "/read", json={"seq": 7})).is_success
        api._call.assert_awaited_with("workbench_room_read", "alice", room_id="shared", seq=7)
        mid = str(uuid4())
        assert (await client.post(room + "/message", json={"id": mid, "text": "hello", "mentions": ["bob"]})).is_success
        api._call.assert_awaited_with("workbench_room_message", "alice", room_id="shared", operation_id=mid,
                                      text="hello", mentions=["bob"])
        api._call.reset_mock()
        assert (await client.get(room + "/history?limit=101")).status_code == 400
        assert (await client.get(room + "/history?after=-1")).status_code == 400
        assert (await client.get(room + "/history?owner=bob")).status_code == 400
        assert (await client.post(room + "/read", json={"seq": True})).status_code == 400
        assert (await client.post(room + "/read", json={"seq": 7, "owner": "bob"})).status_code == 400
        changed = await client.post(room + "/message", headers={"x-workbench-actor": "bob"},
                                    json={"id": mid, "text": "draft for another login"})
        assert changed.status_code == 403 and changed.json()["detail"] == "ACCOUNT_CHANGED"
        api._call.assert_not_awaited()


@pytest.mark.asyncio
async def test_worker_page_revalidates_before_delivery_and_gates_each_room():
    """A grant lost while an owner-container read is pending must discard the reply."""
    from fastapi import HTTPException

    binding = {"sessionId": "worker-b", "projectId": "project", "owner": "alice",
               "ticketId": "ticket", "operationId": "assist", "authorizationVersion": "grant-1"}
    records = [{"seq": 3, "kind": "assistant", "text": "answer from the assistant Worker"}]
    page = {"records": records, "hasMore": False, "nextCursor": None}
    read = AsyncMock(return_value=page)
    settings = {"project_id": "project", "members": ["alice", "bob"], "worker_receipt_rooms": ["pilot"]}
    api = TicketAPI(SimpleNamespace(settings=settings, executor=SimpleNamespace(worker_history=read)), "http://testserver")
    api._owner = AsyncMock(return_value="bob")
    api._call = AsyncMock(return_value=binding)
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    base = "/api/superagent/v1/workbench/projects/"
    path = base + "pilot/receipts/b/history"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        ok = await client.get(path, params={"grantVersion": "grant-1", "limit": "2"})
        assert ok.json() == {**page, "grantVersion": "grant-1"}
        assert "no-store" in ok.headers["cache-control"]
        read.assert_awaited_once_with("bob", "alice", "worker-b", grant_id="grant-1", cursor=None, limit=2)
        assert api._owner.await_count == 2
        for call in api._call.await_args_list:
            assert call.args == ("workbench_room_resolve", "bob")
            assert call.kwargs == {"expected_version": "grant-1", "room_id": "pilot", "receipt_id": "b"}

        api._call.side_effect = [binding, HTTPException(403, "FORBIDDEN")]
        denied = await client.get(path)
        assert denied.status_code == 403 and denied.json() == {"detail": "FORBIDDEN"}
        assert "no-store" in denied.headers["cache-control"]

        api._call.side_effect = None
        api._call.reset_mock()
        read.reset_mock()
        assert (await client.get(path, params={"sessionId": "arbitrary"})).status_code == 400
        assert (await client.get(path, params={"limit": "51"})).status_code == 400
        assert (await client.post(path, json={"text": "reply"})).status_code == 405
        assert (await client.get(base + "ordinary/receipts/b/history")).status_code == 404
        api._call.assert_not_awaited()
        read.assert_not_awaited()
        assert (await client.get(base + "ordinary/receipts")).json()["enabled"] is False
        api._call.assert_awaited_once_with("workbench_room", "bob", room_id="ordinary", include_messages=False)

        api._call.return_value = {**binding, "projectId": "wrong"}
        assert (await client.get(path)).status_code == 403
        read.assert_not_awaited()

        api._call.return_value = binding
        def disable_room(*args, **kwargs):
            settings["worker_receipt_rooms"] = []
            return page
        read.side_effect = disable_room
        assert (await client.get(path)).status_code == 403


@pytest.mark.asyncio
async def test_publishing_and_revocation_use_exact_actor_and_command():
    api = TicketAPI(SimpleNamespace(settings={"worker_receipt_rooms": ["pilot"]}), "http://testserver")
    api._owner = AsyncMock(return_value="alice")
    api._call = AsyncMock(return_value={"receipt": {}})
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    path = "/api/superagent/v1/workbench/projects/pilot/receipts"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        assert (await client.post(path, json={"ticketId": "ticket", "operationId": "assist"})).is_success
        api._call.assert_awaited_with("workbench_room_publish", "alice", room_id="pilot",
                                      ticket_id="ticket", operation_id="assist")
        command = str(uuid4())
        access = {"memberId": "bob", "granted": False, "commandId": command, "expectedVersion": "old"}
        result = await client.post(path + "/r/access", json=access)
        assert result.is_success and "no-store" in result.headers["cache-control"]
        api._call.assert_awaited_with("workbench_room_access", "alice", room_id="pilot", receipt_id="r",
                                      viewer_id="bob", enabled=False, command_id=command, expected_version="old")
        api._call.reset_mock()
        assert (await client.post(path + "/r/access", json={**access, "owner": "someone"})).status_code == 400
        assert (await client.post(path + "/r/access", json={**access, "granted": "false"})).status_code == 400
        api._call.assert_not_awaited()


@pytest.mark.asyncio
async def test_rollout_requires_an_explicit_room_id():
    from gateway.extensions.superagent.extension import SuperAgentPlugin

    plugin = SuperAgentPlugin(None)
    config = {"enabled": True, "project_id": "project", "members": ["owner"], "public_origin": "https://test.local"}
    room = "a" * 32
    async def initialize(**options):
        await plugin.initialize(SimpleNamespace(config={"superagent": {**config, **options}}))
    await initialize()
    assert not plugin.api.workbench._receipts_enabled(room)
    await initialize(worker_receipt_rooms=[room])
    assert plugin.api.workbench._receipts_enabled(room)
    assert not plugin.api.workbench._receipts_enabled("b" * 32)
    for invalid in (["*"], room, [room, room], [None]):
        with pytest.raises(ValueError, match="worker_receipt_rooms"):
            await initialize(worker_receipt_rooms=invalid)


@pytest.mark.asyncio
async def test_trial_and_summary_endpoints_bind_authenticated_actor_and_room():
    plugin = SimpleNamespace(settings={"worker_receipt_rooms": ["pilot", "receipt-only"], "scoped_trial_rooms": ["pilot"], "expert_skills": {"w-review": ["qa"]}})
    api = TicketAPI(plugin, "http://testserver")
    api._owner = AsyncMock(return_value="member")
    api._call = AsyncMock(return_value={})
    api.workbench.catalog = SimpleNamespace(experts=[{"id": "w-review", "key": "v1", "procedure": "review"}])
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    base = "/api/superagent/v1/workbench/projects/"
    trial = {"id": str(uuid4()), "receiptId": "receipt", "excerpt": "shared", "version": "v",
             "text": "calculate", "expertId": "w-review"}
    summary = {"operationId": "own-result", "version": "v", "summary": "selected"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        for action, payload, method in [
            ("personal-trials", trial, "workbench_room_personal_trial"),
            ("personal-result-shares", summary, "workbench_room_share_summary"),
            ("route", {"id": str(uuid4()), "text": "dispatch"}, "workbench_room_route"),
        ]:
            assert (await client.post(base + "pilot/" + action, json=payload)).status_code == 200
            assert api._call.await_args.args == (method, "member")
            assert api._call.await_args.kwargs["room_id"] == "pilot"
            api._call.reset_mock()
            assert (await client.post(base + "pilot/" + action, json={**payload, "owner": "someone"})).status_code == 400
            assert (await client.post(base + "other/" + action, json=payload)).status_code == 404
            assert (await client.post(base + "receipt-only/" + action, json=payload)).status_code == 404
            api._call.assert_not_awaited()
