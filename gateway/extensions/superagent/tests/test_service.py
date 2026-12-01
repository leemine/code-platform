from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from gateway.extensions.superagent.service import PendingInteraction, TicketService
from gateway.extensions.superagent.sidecar import SidecarError
from gateway.extensions.superagent.router_adapter import _SCHEMA
from jiuwenswarm.channels.process_cli.machine_policy import parse_structured_output


def test_report_requires_worker_result_not_just_chat_final():
    assert TicketService._report({"content": "Done"})["state"] == "blocked"
    assert TicketService._report({"content": '{"state":"ready","summary":"wrote test file"}'}) == {
        "state": "ready", "summary": "wrote test file",
    }


def test_worker_clarification_keeps_question_and_choices_for_the_decider():
    report = {"state": "blocked", "summary": "等待裁定", "question": {"text": "何时通知？", "options": [
        {"id": "A", "label": "每笔", "detail": "累计1/1/2"}, {"id": "B", "label": "整单", "detail": "累计0/0/1"},
    ], "private_notes": "不公开"}}
    assert TicketService._report({"content": json.dumps(report)})["question"] == "何时通知？\nA 每笔 累计1/1/2\nB 整单 累计0/0/1"


def test_router_accept_requires_a_title_before_the_result_reaches_core():
    decision = {"action": "accept", "reason": "new task", "instruction": "write the requested file"}
    with pytest.raises(ValueError, match="output_schema"):
        parse_structured_output(json.dumps(decision), _SCHEMA)
    assert parse_structured_output(json.dumps({**decision, "title": "Fixture"}), _SCHEMA)["title"] == "Fixture"


@pytest.mark.asyncio
async def test_approval_scope_and_replay():
    service = TicketService(None, None, None)
    answer = asyncio.get_running_loop().create_future()
    event = {"request_id": "native-permission", "source": "permission_interrupt",
             "questions": [{"question": "write?", "options": [
                 {"value": "allow_once", "label": "允许一次"}]}]}
    service.interactions["ticket"] = PendingInteraction("owner", "session", "operation", event, answer)
    reply = [{"question": "write?", "selected_options": ["allow_once"], "custom_input": ""}]
    assert service.interaction("ticket", "other") is None
    with pytest.raises(SidecarError, match="STALE_INTERACTION"):
        service.answer("ticket", "other", "native-permission", reply)
    with pytest.raises(SidecarError, match="STALE_INTERACTION"):
        service.answer("ticket", "owner", "different-permission", reply)
    with pytest.raises(SidecarError, match="INVALID_ANSWER"):
        service.answer("ticket", "owner", "native-permission", [
            {"question": "write?", "selected_options": ["allow_always"]},
        ])
    service.answer("ticket", "owner", "native-permission", reply)
    assert answer.result() == reply
    with pytest.raises(SidecarError, match="STALE_INTERACTION"):
        service.answer("ticket", "owner", "native-permission", reply)


@pytest.mark.asyncio
async def test_approval_keeps_the_original_worker_stream():
    continued = asyncio.Event()

    class Executor:
        async def answer(self, user, session, interaction, source, replies):
            assert (user, session, interaction, source) == ("owner", "session", "approval", "permission_interrupt")
            assert replies[0]["selected_options"] == ["allow_once"]
            continued.set()
            await asyncio.Event().wait()  # The control acknowledgement goes to the Gateway push handler.

    async def stream():
        yield {"event_type": "chat.ask_user_question", "request_id": "approval",
               "source": "permission_interrupt", "questions": [{"question": "Write file?"}]}
        await continued.wait()
        yield {"event_type": "chat.final", "complete": True,
               "content": '{"state":"ready","summary":"Wrote the file"}'}

    service = TicketService(None, None, Executor())
    service._wait_for_interaction = AsyncMock(return_value=[{"selected_options": ["allow_once"]}])
    service._operation = AsyncMock()
    operation = {"owner": "owner", "kind": "start"}
    async with asyncio.timeout(1):
        await service._consume(stream(), operation, "session")
    service._operation.assert_awaited_once_with(
        "report", operation, report={"state": "ready", "summary": "Wrote the file"},
    )


@pytest.mark.asyncio
async def test_worker_stream_without_a_terminal_event_requires_reconciliation():
    async def stream():
        yield {"event_type": "chat.delta", "content": "Work may have started"}

    service = TicketService(None, None, None)
    service._operation = AsyncMock()
    operation = {"kind": "start"}
    await service._consume(stream(), operation, "session")
    service._operation.assert_awaited_once_with("uncertain", operation)


@pytest.mark.asyncio
async def test_stop_drains_only_after_runtime_receives_dispatch():
    transport_ready = asyncio.Event()
    runtime_ready = asyncio.Event()

    async def stream(*args):
        transport_ready.set()
        yield {"event_type": "keepalive"}
        await runtime_ready.wait()
        yield {"event_type": "chat.delta"}

    executor = SimpleNamespace(stream=stream, stop=AsyncMock())
    service = TicketService(None, None, executor)
    service._operation = AsyncMock(return_value=True)
    operation = {"kind": "deliver", "owner": "owner", "ticketId": "ticket", "id": "work",
                 "session_id": "session", "project_dir": "/workspace"}
    async with asyncio.timeout(1):
        worker = asyncio.create_task(service._worker(operation))
        await transport_ready.wait()
        cancel = asyncio.create_task(service._stop({**operation, "id": "cancel"}))
        await asyncio.sleep(0)
        executor.stop.assert_not_awaited()
        runtime_ready.set()
        await asyncio.gather(worker, cancel)
    executor.stop.assert_awaited_once_with("owner", "session", "cancel")


@pytest.mark.asyncio
async def test_team_result_uses_leader_report_and_native_idle_boundary():
    service = TicketService(None, None, SimpleNamespace(team_snapshot=AsyncMock(return_value={
        "tasks": [{"task_id": "task", "assignee": "reviewer", "status": "completed"}],
    })))
    service._operation = AsyncMock()
    operation = {"id": "op", "owner": "owner", "kind": "start", "execution": {"mode": "team"}}

    async def stream():
        yield {"event_type": "chat.final", "role": "leader", "content": '{"state":"ready","summary":"Reviewed"}'}
        yield {"event_type": "chat.final", "role": "teammate", "content": '{"state":"ready","summary":"Member"}'}
        yield {"event_type": "chat.processing_status", "is_processing": False, "is_complete": True, "member_count": 2}

    await service._consume(stream(), operation, "native")
    service.executor.team_snapshot.assert_awaited_once_with("owner", "native")
    assert [item.args[0] for item in service._operation.await_args_list] == ["team_task", "report"]
    assert service._operation.await_args.kwargs["report"]["summary"] == "Reviewed"


@pytest.mark.asyncio
async def test_group_post_requires_matching_native_acknowledgment():
    service = TicketService(None, None, None)
    service._operation = AsyncMock()
    operation = {"id": "group-op", "kind": "start", "execution": {"mode": "team", "group": True}}

    async def stream(client_message_id):
        yield {"event_type": "team.group_message.accepted", "client_message_id": client_message_id}
        yield {"complete": True}

    await service._consume(stream("other"), operation, "group")
    service._operation.assert_awaited_once_with("uncertain", operation)
    service._operation.reset_mock()
    await service._consume(stream("group-op"), operation, "group")
    assert service._operation.await_args.args[0] == "report"
    assert service._operation.await_args.kwargs["report"]["state"] == "ready"


@pytest.mark.asyncio
async def test_native_approval_drains_the_resumed_turn():
    async def interrupted():
        yield {"event_type": "chat.ask_user_question", "request_id": "approval", "source": "permission_interrupt"}

    async def resumed(*args, **kwargs):
        assert args[:4] == ("owner", "native", "approval", "permission_interrupt")
        yield {"event_type": "chat.final", "content": '{"state":"ready","summary":"After approval"}'}
        yield {"complete": True}

    executor = SimpleNamespace(uses_interaction_stream=lambda _: True, resume_interaction=resumed)
    service = TicketService(None, None, executor)
    service._operation = AsyncMock()
    service._wait_for_interaction = AsyncMock(return_value=[{"selected_options": ["allow_once"]}])
    operation = {"id": "op", "owner": "owner", "kind": "assist", "execution": {"mode": "single"}}
    await service._consume(interrupted(), operation, "native")
    service._operation.assert_awaited_once_with("report", operation, report={"state": "ready", "summary": "After approval"})


@pytest.mark.asyncio
async def test_group_creation_uses_the_native_binding_before_the_first_turn():
    executor = SimpleNamespace(project_id="project", create=AsyncMock(return_value=("native-group", "/approved/project")))
    service = TicketService(None, None, executor)
    service._operation = AsyncMock(return_value=True)
    operation = {"id": "open-group", "kind": "start", "owner": "owner", "ticketId": "ticket",
                 "title": "Loan", "execution": {"mode": "team", "group": True}}
    assert await service._prepare_worker(operation) is None
    executor.create.assert_awaited_once_with("owner", "open-group", "[ticket] Loan", execution=operation["execution"])
    assert service._operation.await_args_list[0].kwargs == {
        "session_id": "native-group", "project_dir": "/approved/project", "project_scope": "project",
    }
    assert service._operation.await_args.args[:2] == ("report", operation)
    assert service._operation.await_args.kwargs["report"]["state"] == "ready"


@pytest.mark.asyncio
async def test_executor_confirms_the_platform_code_mode():
    from gateway.extensions.superagent.platform_executor import PlatformExecutionError, PlatformExecutor

    payload = {"session_id": "code", "projectId": "project", "projectDir": "/approved/code", "workMode": "work"}
    client = SimpleNamespace(send_request=AsyncMock(return_value=SimpleNamespace(payload=payload, ok=True)))
    executor = PlatformExecutor(client, "project", {})
    with pytest.raises(PlatformExecutionError, match="CODE_MODE_UNCONFIRMED"):
        await executor.create("owner", "create", "Ticket")
    payload["workMode"] = "code"
    assert await executor.create("owner", "create-code", "Ticket") == ("code", "/approved/code")


@pytest.mark.asyncio
async def test_background_cloud_dispatch_revalidates_the_authenticated_owner():
    from gateway.auth.request_scope import current_scope

    calls = []
    dispatched = asyncio.Event()
    operation = {"id": "op", "owner": "owner"}
    principal = SimpleNamespace(user_id="owner", check=AsyncMock(side_effect=PermissionError("expired")))
    refreshed = SimpleNamespace(user_id="owner", check=AsyncMock())

    async def call(method, params):
        calls.append((method, params))
        if method == "claim" and params["authorized_owners"]:
            return operation
        if method == "defer":
            service.remember_account(refreshed)
        return None

    async def worker(claimed):
        assert claimed == operation
        assert current_scope.get() is refreshed
        dispatched.set()
        await asyncio.Future()

    service = TicketService(SimpleNamespace(call=call), None, None, account_authority=lambda: True)
    service.remember_account(principal)
    service._worker = worker
    task = asyncio.create_task(service._loop("worker"))
    try:
        async with asyncio.timeout(2):
            await dispatched.wait()
        assert calls == [("claim", {"kind": "worker", "authorized_owners": ["owner"]}),
                         ("defer", {"operation_id": "op"}),
                         ("claim", {"kind": "worker", "authorized_owners": ["owner"]})]
        principal.check.assert_awaited_once()
        refreshed.check.assert_awaited_once()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_targeted_reply_reads_the_correlated_native_public_message():
    history = AsyncMock(side_effect=[
        {"group_id": "group", "messages": [
            {"session_id": "group", "sender": "reviewer", "client_message_id": "native-post", "message_id": "old", "content": "old"},
            {"session_id": "group", "sender": "user", "client_message_id": "op", "mentions": ["reviewer"]},
        ], "next_offset": 2},
        {"group_id": "group", "messages": [
            {"session_id": "group", "sender": "reviewer", "client_message_id": "unrelated", "message_id": "other", "content": "unrelated"},
            {"session_id": "group", "sender": "reviewer", "client_message_id": "native-post", "message_id": "stored", "content": "actual public reply"},
        ], "next_offset": None},
    ])
    service = TicketService(None, None, SimpleNamespace(group_history=history))
    service._operation = AsyncMock()
    op = {"id": "op", "owner": "owner", "kind": "deliver", "execution": {"mode": "team", "group": True},
          "inputs": [{"mention": "reviewer"}]}

    async def stream():
        yield {"event_type": "chat.processing_status", "is_processing": False, "is_complete": True, "member_count": 2}
        yield {"event_type": "chat.final", "member_name": "reviewer", "content": "posted"}
        yield {"event_type": "chat.tool_call", "member_name": "reviewer", "tool_call": {
            "name": "group_send_message", "tool_call_id": "tool", "arguments": '{"client_message_id":"native-post"}',
        }}
        yield {"event_type": "chat.tool_result", "member_name": "reviewer", "tool_name": "group_send_message",
               "tool_call_id": "tool", "success": False}
        yield {"event_type": "chat.tool_result", "member_name": "reviewer", "tool_name": "group_send_message",
               "tool_call_id": "tool", "success": True}

    await service._consume(stream(), op, "group")
    assert [item.args for item in history.await_args_list] == [("owner", "group", 0), ("owner", "group", 2)]
    assert [item.args[0] for item in service._operation.await_args_list] == ["delivered", "report"]
    assert service._operation.await_args.kwargs == {"report": {"state": "ready", "summary": "actual public reply"},
                                                    "group_reply": {"messageId": "stored", "sender": "reviewer"}}


@pytest.mark.asyncio
async def test_targeted_reply_does_not_use_private_final_or_early_idle():
    service = TicketService(None, None, None)
    service._operation = AsyncMock()
    op = {"id": "op", "owner": "owner", "kind": "deliver", "execution": {"mode": "team", "group": True},
          "inputs": [{"mention": "reviewer"}]}

    async def stream():
        yield {"event_type": "chat.final", "member_name": "reviewer", "content": "private final"}
        yield {"event_type": "chat.processing_status", "is_processing": False, "is_complete": True, "member_count": 2}
        yield {"complete": True}

    await service._consume(stream(), op, "group")
    assert [item.args[0] for item in service._operation.await_args_list] == ["delivered", "uncertain"]


@pytest.mark.asyncio
async def test_personal_worker_uses_member_native_project_for_creation_and_chat():
    from gateway.extensions.superagent.platform_executor import PlatformExecutionError, PlatformExecutor

    executor = PlatformExecutor(None, "room-project", {"type": "model", "id": "m"})
    name = "wb-personal-ticket"
    path = "/workspace/" + name
    project = {"project_id": "member-project", "project_dir": path, "project": {"name": name},
               "work_mode": "code", "restored": False}
    executor._request = AsyncMock(side_effect=[project, {"projectId": "member-project", "projectDir": path,
                                                        "session_id": "new", "workMode": "code"}])
    runtime = await executor.create_workspace("member", "ticket", "personal")
    execution = {"runtimeProject": runtime, "mode": "single"}
    assert await executor.create("member", "start", "trial", execution=execution) == ("new", path)
    assert executor._request.await_args.args[3]["project_id"] == "member-project"
    envelopes = []

    async def events(envelope):
        envelopes.append(envelope)
        yield {"done": True}

    executor._events = events
    assert [event async for event in executor.stream("member", "new", path, "turn", "text", execution=execution)]
    payload = envelopes[0].params
    assert payload["project_id"] == runtime and payload["cwd"] == path
    executor._request = AsyncMock(return_value={**project, "project_id": "room-project"})
    with pytest.raises(PlatformExecutionError, match="WORKSPACE_BINDING_UNCONFIRMED"):
        await executor.create_workspace("member", "ticket", "personal")


def test_monthly_report_footer_requires_an_explicit_boundary():
    payload = '{"state":"ready","summary":"回调设计完成"}'
    marked = {"content": "业务说明\nWORKBENCH_REPORT\n" + payload}
    assert TicketService._report(marked, monthly=True)["state"] == "ready"
    assert TicketService._report(marked)["state"] == "blocked"
    assert TicketService._report({"content": "示例\n" + payload}, monthly=True)["state"] == "blocked"
    assert TicketService._report({"content": marked["content"] + "\n仅为示例"}, monthly=True)["state"] == "blocked"


@pytest.mark.asyncio
async def test_worker_can_recover_from_a_tool_error_and_submit_a_final_report():
    from gateway.extensions.superagent.platform_executor import PlatformExecutor

    async def stream(_request):
        for data, complete in [
            ({"event_type": "chat.tool_result", "success": False}, False),
            ({"event_type": "chat.final", "content": '{"state":"ready","summary":"verified"}'}, True),
            ({"success": False}, True),
        ]:
            yield SimpleNamespace(payload=data, is_complete=complete)

    executor = PlatformExecutor(SimpleNamespace(send_request_stream=stream), "project", {})
    tool, final, transport_error = [evt async for evt in executor._events(object())]
    assert tool["success"] is False and not tool["failed"] and not final["failed"]
    assert TicketService._report(final)["summary"] == "verified"
    assert transport_error["failed"]
