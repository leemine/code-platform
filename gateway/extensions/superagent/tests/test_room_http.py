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
        read.assert_awaited_once_with("bob", "alice", "worker-b", grant_id="grant-1", cursor=None, limit=2, runtime_project=None)
        assert api._owner.await_count == 2
        for call in api._call.await_args_list:
            assert call.args == ("workbench_room_resolve", "bob")
            assert call.kwargs == {"expected_version": "grant-1", "room_id": "pilot", "receipt_id": "b"}

        scoped = {**binding, "runtimeProject": "confirmed-worker-workspace"}
        api._call.return_value = scoped
        assert (await client.get(path, params={"limit": 2})).is_success
        read.assert_awaited_with("bob", "alice", "worker-b", grant_id="grant-1", cursor=None, limit=2,
                                 runtime_project=None)
        settings["execution_template_rooms"] = ["pilot"]
        assert (await client.get(path, params={"limit": 2})).is_success
        read.assert_awaited_with("bob", "alice", "worker-b", grant_id="grant-1", cursor=None, limit=2,
                                 runtime_project="confirmed-worker-workspace")
        assert (await client.get(path, params={"runtimeProject": "other"})).status_code == 400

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


@pytest.mark.asyncio
async def test_expert_attribution_rollout_preserves_receipts_outside_template_rooms():
    settings = {"worker_receipt_rooms": ["pilot", "existing"], "execution_template_rooms": ["pilot"]}
    api = TicketAPI(SimpleNamespace(settings=settings), "http://testserver")
    api._owner = AsyncMock(return_value="member")
    api._call = AsyncMock(side_effect=lambda *a, **kw: {
        "receipts": [{"summary": "delivered", "executor": {"id": "review", "version": "v1"}}],
    })
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        for room in ("pilot", "existing"):
            response = await client.get(f"/api/superagent/v1/workbench/projects/{room}/receipts")
            assert response.is_success
            receipt, = response.json()["receipts"]
            assert receipt["summary"] == "delivered"
            assert ("executor" in receipt) == (room == "pilot")


def test_expert_directory_exposes_display_version_matching_worker_profile(workbench_catalog_assets):
    api = TicketAPI(SimpleNamespace(settings={"expert_skills": {"w-review": ["qa"]}}), "http://testserver")
    directory = api.workbench.catalog.directory()
    reviewer = next(expert for expert in directory["experts"] if expert["id"] == "w-review")
    selected = api.workbench.expert_execution("w-review")["expert"]
    assert reviewer["name"] == "岩评"
    assert reviewer["profileVersion"] == selected["version"] == "wb-review-v1"
    assert "procedure" not in reviewer and "instructions" not in reviewer


@pytest.mark.asyncio
async def test_product_manager_binding_and_versioned_dispatch(workbench_catalog_assets):
    from gateway.extensions.superagent.workbench import PM_ANALYSIS_SKILL, PM_TEMPLATE

    settings = {"expert_skills": {"w-pm": [PM_ANALYSIS_SKILL], "w-data": ["design"]}}
    api = TicketAPI(SimpleNamespace(settings=settings), "http://testserver")
    api._owner = AsyncMock(return_value="owner")
    api._call = AsyncMock()
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    base = "/api/superagent/v1/workbench/projects/room/"
    turn = {"id": str(uuid4()), "text": "先澄清联合贷通知时点"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        api._call.return_value = {"owner": "owner", "state": "pending"}
        assert (await client.post(base + "pm-start", json=turn)).is_success
        call = api._call.await_args
        assert call.args == ("workbench_room_pm_start", "owner")
        profile = call.kwargs["execution"]["expert"]
        assert (profile["template"], profile["skills"]) == (PM_TEMPLATE, [PM_ANALYSIS_SKILL])
        assert "CB-A-001" in call.kwargs["evidence"]["content"]
        assert call.kwargs["text"] == turn["text"]
        settings["expert_skills"]["w-pm"] = ["product-decision-agent"]
        assert (await client.post(base + "pm-start", json=turn)).status_code == 400
        assert (await client.post(base + "pm-followup", json={**turn, "decision": "partial_notice"})).status_code == 400
        assert (await client.post(base + "pm-followup", json=turn)).is_success
        api._call.assert_awaited_with("workbench_room_pm_followup", "owner", room_id="room",
                                      operation_id=turn["id"], text=turn["text"])

        room = {"owner": "owner", "pm": {"plan": {"items": [{"expertId": "w-data"}]}},
                "decision": {"choice": "final_notice_only"}}
        api._call.return_value = room
        assert (await client.post(base + "split")).status_code == 409
        assert (await client.post(base + "split", json={"pmVersion": "v", "items": []})).status_code == 400
        api._call.side_effect = [room, [{"ticketId": "created"}]]
        result = await client.post(base + "split", json={"pmVersion": "v"})
        assert result.json() == [{"ticketId": "created"}]
        call = api._call.await_args
        assert call.args == ("workbench_room_split", "owner")
        assert set(call.kwargs["executions"]) == {"w-data"}
        assert "0、0、1" in call.kwargs["evidence"]["content"]
        assert "drafts" not in call.kwargs

        del settings["expert_skills"]["w-data"]
        api._call.side_effect = [{**room, "tickets": result.json(), "pmPlanVersion": "v"}, result.json()]
        repeated = await client.post(base + "split", json={"pmVersion": "v"})
        assert repeated.json() == result.json()
        api._call.assert_awaited_with("workbench_room_split", "owner", room_id="room", pm_version="v")


@pytest.mark.asyncio
async def test_signed_deliverable_route_binds_actor_and_archived_section_keeps_version():
    api = TicketAPI(SimpleNamespace(settings={}), "http://testserver")
    api._owner = AsyncMock(return_value="reviewer")
    api._call = AsyncMock(return_value={"version": "a" * 64})
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    room = "/api/superagent/v1/workbench/projects/loan"
    version = "a" * 64
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        response = await client.get(f"{room}/tickets/ticket/deliverables/{version}")
        assert response.status_code == 200 and "no-store" in response.headers["cache-control"]
        api._call.assert_awaited_with("workbench_room_deliverable", "reviewer", room_id="loan", ticket_id="ticket", version=version)
        assert (await client.get(f"{room}/tickets/ticket/deliverables/{version}",
                                 headers={"x-workbench-actor": "another"})).status_code == 403
        response = await client.post(room + "/accept", json={"ticketId": "ticket", "version": "report", "artifactVersion": version})
        assert response.status_code == 200
        api._call.assert_awaited_with("workbench_room_accept", "reviewer", room_id="loan", ticket_id="ticket",
                                      version="report", artifact_version=version)
    api._call.return_value = [{"id": "loan", "owner": "owner", "title": "Loan", "archived": {"at": "accepted"},
        "sections": [{"title": "WB-104", "ticketId": "ticket", "sourceVersion": "report", "artifactVersion": version,
                      "signedBy": "reviewer", "signedAt": "accepted", "body": "summary", "prerequisites": []}]}]
    section = await api.workbench._asset_section("reviewer", {"assetId": "room-archive-loan", "revisionId": "archive-v1",
                                                             "sectionId": "ticket"})
    assert (section["artifactVersion"], section["signedBy"], section["source"]["ref"]) == (version, "reviewer", "report")

@pytest.mark.asyncio
async def test_room_checklist_api_scopes_actor_room_and_rechecks_ai_sources():
    plugin = SimpleNamespace(settings={"project_id":"p","checklist_rooms":["pilot"]}, service=SimpleNamespace(
        router=SimpleNamespace(suggest_checklist=AsyncMock(return_value={"title":"候选"}))))
    api = TicketAPI(plugin,"http://testserver")
    api._owner = AsyncMock(return_value="member")
    api._call = AsyncMock(return_value={"excerpt":"published excerpt"})
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path,route.endpoint,methods=list(route.methods))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url="http://testserver") as client:
        def path(room):
            return "/api/superagent/v1/workbench/projects/" + room + "/checklists"
        template_request = {"action": "list_templates", "data": {}}
        assert (await client.post(path("pilot"), json=template_request)).status_code == 404
        api._call.assert_not_awaited()
        plugin.settings["execution_template_rooms"] = ["pilot"]
        assert (await client.post(path("pilot"), json=template_request)).status_code == 200
        api._call.assert_awaited_once_with("workbench_room_checklist", "member", room_id="pilot",
                                           action="list_templates", data={})
        api._call.reset_mock()
        payload={"action":"suggest","data":{"source":{"kind":"receipt","id":"r","version":"v","excerpt":"published excerpt"}}}
        assert (await client.post(path("other"),json=payload)).status_code == 404
        api._call.assert_not_awaited()
        result=await client.post(path("pilot"),json=payload,headers={"x-workbench-actor":"member"})
        assert result.status_code == 200 and result.headers["cache-control"] == "private, no-store"
        assert api._call.await_count == 2
        assert all(call.args == ("workbench_room_checklist","member") and call.kwargs["room_id"] == "pilot"
                   for call in api._call.await_args_list)
        api._call.reset_mock()
        assert (await client.post(path("pilot"),json=payload,headers={"x-workbench-actor":"another"})).status_code == 403
        assert (await client.post(path("pilot"),json={**payload,"owner":"another"})).status_code == 400
        api._call.assert_not_awaited()


@pytest.mark.asyncio
async def test_template_confirmation_binds_saved_executor_and_rechecks_pilot_and_actor():
    from fastapi import HTTPException
    settings = {"checklist_rooms": ["pilot"], "execution_template_rooms": ["pilot"]}
    api = TicketAPI(SimpleNamespace(settings=settings), "http://testserver")
    api._owner = AsyncMock(return_value="member")
    api._call = AsyncMock()
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    path = "/api/superagent/v1/workbench/projects/pilot/checklists"
    resume = {"action": "resume_template", "data": {"id": "draft", "execution": {"mode": "single"}}}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        for name in ("prepare_template", "template_launch_context", "send_template"):
            assert (await client.post(path, json={**resume, "action": name})).status_code == 400
        api._call.assert_not_awaited()

        api._call.side_effect = [{"id": "draft"}, {"execution": {"mode": "team"}}]
        blocked = await client.post(path, json={**resume, "action": "confirm_template"})
        assert (blocked.status_code, blocked.json()["detail"]) == (400, "TEAM_DISPATCH_NOT_AVAILABLE")
        assert [call.kwargs["action"] for call in api._call.await_args_list] == ["prepare_template", "template_launch_context"]

        settings["native_team_rooms"] = ["pilot"]
        api._call.side_effect = [{"execution": {"mode": "team"}}, {"id": "scoped"}]
        assert (await client.post(path, json=resume)).json() == {"id": "scoped"}
        assert api._call.await_args.kwargs["execution"] == {"mode": "team", "managedTeam": True, "dispatchMode": "scheduled"}
        for other in (None, "elsewhere"):
            with pytest.raises(HTTPException, match="TEAM_DISPATCH_NOT_AVAILABLE"):
                api.workbench.team_execution(room_id=other)
        settings.pop("native_team_rooms")
        settings.update(native_team=True, team_dispatch_mode="scheduled")
        api._call.side_effect = [{"execution": {"mode": "team"}}, {"id": "trigger"}]
        assert (await client.post(path, json=resume)).json() == {"id": "trigger"}
        api._call.assert_awaited_with("workbench_room_checklist", "member", room_id="pilot",
                                      action="send_template", data={"id": "draft"},
                                      execution={"mode": "team", "dispatchMode": "scheduled"})
        api._call.reset_mock()
        api._call.side_effect = [{"id": "trigger"}]
        assert (await client.post(path, json=resume)).json() == {"id": "trigger"}
        assert api._call.await_count == 1

        expert = {"id": "x", "skills": ["math"], "builtinSkills": [], "instructions": "Verify", "profileVersion": "v1"}
        api._call.side_effect = [{"execution": {"mode": "code", "expertId": "x"}},
                                 {"configurationVersion": "room-v1", "configuration": {"experts": [expert]}}, {"id": "ticket"}]
        assert (await client.post(path, json=resume)).json() == {"id": "ticket"}
        binding = api._call.await_args.kwargs
        assert (binding["configuration_version"], binding["execution"]["expert"]["version"]) == ("room-v1", "v1")

        api._owner.side_effect = ["member", "other"]
        api._call.side_effect = [{"execution": {"mode": "code"}}]
        assert (await client.post(path, json=resume)).status_code == 403
        assert api._call.await_args.kwargs["action"] == "template_launch_context"
        api._owner.side_effect = None

        async def turn_off(*args, **kwargs):
            settings["execution_template_rooms"].clear()
            return {"execution": {"mode": "code"}}
        api._call.side_effect = turn_off
        assert (await client.post(path, json=resume)).status_code == 404
        assert api._call.await_args.kwargs["action"] == "template_launch_context"
