import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from gateway.extensions.superagent.api import TicketAPI
from jiuwenswarm.server.runtime.session import operation_review


def test_worker_review_requires_current_unambiguous_durable_failure(tmp_path, monkeypatch):
    sid, op = "web_test", "a" * 32
    meta = dict(session_id=sid, project_id="private-code", user_id="alice",
                execution_provider="opencode-direct", work_mode="code")
    path = tmp_path / "original.jsonl"
    monkeypatch.setattr(operation_review, "get_read_history_path", lambda _: path)
    first = {"role": "user", "request_id": op, "id": op + ":user"}
    end = {"role": "assistant", "request_id": op, "id": op + ":request_completed",
           "event_type": "chat.request_completed", "status": "error", "timestamp": 1, "feedback_only": True}

    def read(rows, **args):
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        return operation_review.inspect_operation(meta, args.get("owner", "alice"), sid,
                                                  args.get("project", "private-code"), op)

    assert read([first, end]) == {"operation": op, "session": sid, "lastEvent": "chat.request_completed",
                                  "confirmedFailed": True}
    assert read([first])["lastEvent"] == "user"
    for rows in ([first], [first, {**end, "status": "completed"}], [first, {**end, "feedback_only": False}],
                 [first, {"request_id": op, "event_type": "chat.tool_call"}, end],
                 [first, end, {"role": "user", "request_id": "other"}],
                 [{"role": "user", "request_id": "prior-unfinished"}, first, end]):
        assert read(rows)["confirmedFailed"] is False
    assert read([{**first, "request_id": "prior"}]) is None
    assert read([first, end], owner="bob") is None
    assert read([first, end], project="different") is None
    path.write_text("{broken}\n")
    assert operation_review.inspect_operation(meta, "alice", sid, "private-code", op) is None


@pytest.mark.asyncio
async def test_review_rechecks_worker_before_submit_and_rejects_client_proof():
    read = AsyncMock(return_value={"lastEvent": "chat.request_completed", "confirmedFailed": True})
    api = TicketAPI(SimpleNamespace(settings={"project_id": "p"}, executor=SimpleNamespace(review_worker_operation=read)),
                    "http://testserver")
    api._owner = AsyncMock(return_value="alice")
    info = {"pending": [{"id": "lost", "kind": "deliver"}], "session": "web_one", "project": "scoped",
            "previous": {"kind": "start", "state": "failed"}, "eligible": True}
    api._call = AsyncMock(return_value=info)
    app = FastAPI()
    for route in api.routes():
        if route.path.endswith("/review"):
            app.add_api_route(route.path, route.endpoint, methods=list(route.methods))
    path = "/api/superagent/v1/tickets/t/review"
    command = {"operation_id": "cmd", "attempt_id": "lost", "text": "Inspect totals"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
        result = await client.get(path)
        assert result.json()["canContinue"] and result.headers["cache-control"] == "no-store"
        read.assert_awaited_once_with("alice", "web_one", "scoped", "lost")
        assert (await client.post(path, json={**command, "confirmedFailed": True})).status_code == 400
        read.return_value = None
        assert (await client.post(path, json=command)).status_code == 409
        assert not any(c.args[0] == "review_continue" for c in api._call.await_args_list)
        api._owner.side_effect = ["alice", "bob"]
        assert (await client.get(path)).status_code == 403
