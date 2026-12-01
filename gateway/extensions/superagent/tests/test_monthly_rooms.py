"""Contract tests for the monthly room catalog and two-stage room creation."""

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi import FastAPI, HTTPException
import httpx
import pytest

from gateway.extensions.superagent.api import TicketAPI


@pytest.mark.asyncio
async def test_monthly_wizard_uses_project_catalog_and_only_publishes_on_receipt(monkeypatch, workbench_catalog_assets):
    settings = {"project_id": "registered-loan-project", "members": ["owner", "approver", "reader"],
                "expert_skills": {"w-pm": ["aet-req-analysis"], "w-proto": ["prototype-skill"]},
                "room_product_lines": [{"id": "credit", "name": "信贷"}]}
    plugin = SimpleNamespace(settings=settings)
    api = TicketAPI(plugin, "http://testserver")
    api._owner = AsyncMock(return_value="owner")
    principal = SimpleNamespace(user_id="owner", token="session",
                                accounts=SimpleNamespace(members=lambda _: [
                                    {"user_id": "owner", "username": "林悦"},
                                    {"user_id": "approver", "username": "陈宁"},
                                    {"user_id": "reader", "username": "赵岚"},
                                    {"user_id": "outside", "username": "其他项目成员"},
                                ]))
    monkeypatch.setattr("gateway.extensions.superagent.workbench.current_account", lambda: principal)
    calls = []

    async def call(method, owner, **fields):
        assert owner == "owner"
        calls.append((method, fields))
        if method == "workbench_room_reserve":
            return {"completed": False, "room": {**fields, "id": "demo", "project": settings["project_id"],
                                                 "owner": owner, "configurationVersion": "revision"}}
        assert method == "workbench_room_apply"
        return {"id": fields["room_id"], "configurationVersion": "revision"}

    api._call = call
    prepare = AsyncMock(side_effect=HTTPException(503, detail="ROOM_RUNTIME_UNAVAILABLE"))
    monkeypatch.setattr("gateway.extensions.superagent.workbench.prepare_room_runtime", prepare)
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    path = "/api/superagent/v1/workbench/projects"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        setup = (await client.get(path, params={"view": "setup"})).json()
        assert setup["projectId"] == settings["project_id"] and setup["productLines"] == settings["room_product_lines"]
        assert setup["actorName"] == "林悦"
        assert setup["members"] == [{"id": "approver", "name": "陈宁"}, {"id": "reader", "name": "赵岚"}]
        pm = next(x for x in setup["experts"] if x["id"] == "w-pm")
        assert pm["available"] and pm["template"] == "product-decision-expert"
        assert {x["id"] for x in pm["skills"] if x["builtin"]} == {"product-decision-agent"}
        pins = [{key: a[key] for key in ("assetId", "revisionId", "sectionId")}
                for a in setup["assets"] if a["assetId"] in {"UC-LCP-037", "loan-callback-samples"}]
        assert len(pins) == 2
        config = {"members": [{"id": "approver", "role": "decider"}],
                  "experts": [{"id": "w-pm", "skills": ["aet-req-analysis"]}], "assets": pins}
        body = {"title": "  联合贷  ", "id": str(uuid4()), "productLineId": "credit",
                "month": "2027-01", "configuration": config}
        for change in ({"productLineId": "wrong"}, {"month": "2027-13"},
                       {"configuration": {**config, "assets": [{**pins[0], "revisionId": "invented"}]}},
                       {"configuration": {**config, "experts": [{"id": "w-pm", "skills": ["unknown"]}]}},
                       {"configuration": {**config, "members": [{"id": "intruder", "role": "member"}]}}):
            assert (await client.post(path, json={**body, **change})).status_code == 400
        assert calls == []
        assert (await client.post(path, json=body)).status_code == 503
        assert [m for m, _ in calls] == ["workbench_room_reserve"]
        prepare.side_effect = None
        prepare.return_value = {"test": "receipt"}
        assert (await client.post(path, json=body)).json()["id"] == "demo"
        assert calls[0] == calls[1] and calls[-1][0] == "workbench_room_apply"
        reserved = calls[0][1]["configuration"]
        assert reserved["experts"][0]["skills"] == ["aet-req-analysis", "product-decision-agent"]
        assert all(a["body"] and a["source"] for a in reserved["assets"])
