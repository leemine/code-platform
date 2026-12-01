from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from gateway.extensions.superagent.api import TicketAPI


@pytest.mark.asyncio
async def test_supplement_run_pins_member_parent_and_preserves_deliveries(tmp_path, monkeypatch):
    from gateway.extensions.superagent import loan_callback_delivery as module

    monkeypatch.setattr(module, "get_root_dir", lambda: tmp_path)
    settings = {"loan_callback_sources": {"demo": "pin"}}
    api = TicketAPI(SimpleNamespace(settings=settings), "http://test")
    api._owner = AsyncMock(return_value="member")
    room = {"archived": {"by": "decider"}, "decision": {"choice": "partial_notice"}, "tickets": [
        {"ticketId": "102", "deliveryKind": "prototype", "accepted": {"artifactVersion": "pin"}},
    ]}
    api._call = AsyncMock(return_value=room)
    app = FastAPI()
    for route in api.workbench.routes():
        app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    base = "/api/superagent/v1/workbench/projects/demo/tickets/102/deliverables/pin/supplements"
    runs = base + "/loan-callback-v1/runs"
    run = str(uuid4())
    prefix = runs + "/" + run
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        assert (await c.get(base)).json()[0]["revision"] == "loan-callback-v1"
        for _ in range(2):
            assert (await c.post(runs, json={"id": run})).json()["runId"] == run
        assert (await c.get(prefix + "/state")).json()["total"] == 0
        assert (await c.post(prefix + "/callback", json={"party": "A", "failOnce": True})).json()["state"]["notices"] == 0
        assert (await c.post(prefix + "/callback", json={"party": "A"})).json()["duplicate"]
        assert (await c.post(prefix + "/retry", json={"party": "A"})).json()["state"]["notices"] == 1
        assert (await c.post(prefix + "/retry", json={"party":"B"})).status_code == 409
        assert (await c.post(prefix + "/callback", json={"party":"A", "amount":7})).status_code == 400
        api._owner.return_value = "other-member"
        assert (await c.get(prefix + "/state")).status_code == 404
        api._owner.return_value = "member"
        assert (await c.get(prefix + "/state", headers={"x-workbench-actor":"wrong"})).status_code == 403
        room["archived"] = None
        assert (await c.get(base)).json() == []
        assert (await c.post(prefix + "/retry", json={"party":"A"})).status_code == 404
        room["archived"] = {"by": "decider"}
        settings["loan_callback_sources"].clear()
        assert (await c.get(prefix + "/state")).status_code == 404
        assert (await c.get(base.replace("/pin/", "/other/"))).json() == []
    assert all(call.args[0] == "workbench_room" for call in api._call.await_args_list)
