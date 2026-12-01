"""Call the existing platform session and interaction transport."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
import contextlib
import secrets
from pathlib import Path
from uuid import uuid4

from gateway.common.security.worker_permission import WORKER_PERMISSION_KEY, sign_full_access
from jiuwenswarm.common.e2a.gateway_normalize import e2a_from_agent_fields
from jiuwenswarm.common.schema.message import ReqMethod
from jiuwenswarm.runtime.interaction import InteractionAnswerInput
from jiuwenswarm.runtime.events import TERMINAL_ERROR_EVENT_TYPES


class PlatformExecutionError(RuntimeError):
    """A platform operation failed or its outcome could not be established."""


class PlatformExecutor:
    def __init__(self, agent_client, project_id: str, model_selection: dict[str, str],
                 execution_provider: str = "opencode-direct", *, team_provider: str = "harness"):
        self.client = agent_client
        self.project_id = project_id
        self.model_selection = dict(model_selection)
        self.execution_provider = execution_provider
        self.team_provider = team_provider
        self._history_cursor_key = secrets.token_bytes(32)

    def _mode(self, execution):
        team = (execution or {}).get("mode") == "team"
        return "team" if team else "code", self.team_provider if team else self.execution_provider

    @staticmethod
    def _envelope(method, request_id, user_id, session_id, params, *, stream=False):
        return e2a_from_agent_fields(
            request_id=request_id,
            req_method=method,
            channel_id="web",
            session_id=session_id,
            user_id=user_id,
            params=params,
            is_stream=stream,
        )

    async def _request(self, method, request_id, user_id, params, session_id=None, *, timeout=40):
        envelope = self._envelope(method, request_id, user_id, session_id, params)
        async with asyncio.timeout(timeout):
            response = await self.client.send_request(envelope)
        payload = response.payload or {}
        if not response.ok or payload.get("success") is False:
            raise PlatformExecutionError(str(payload.get("code") or "PLATFORM_REQUEST_FAILED"))
        return payload

    async def create_workspace(self, user_id, ticket_id, kind):
        if kind not in {"personal", "room"}:
            raise PlatformExecutionError("INVALID_WORKSPACE_KIND")
        name = f"wb-{kind}-{ticket_id}"
        result = await self._request(ReqMethod.PROJECT_CREATE, f"superagent-project-{ticket_id}", user_id,
                                     {"name": name, "work_mode": "code"})
        project = result.get("project") or {}
        directory = Path(result.get("project_dir") or "")
        project_id = result.get("project_id")
        if (not isinstance(project_id, str) or not project_id or project_id == self.project_id
                or project.get("name") != name or result.get("work_mode") != "code"
                or not directory.is_absolute() or directory.name != name or result.get("restored") is not False):
            raise PlatformExecutionError("WORKSPACE_BINDING_UNCONFIRMED")
        return project_id

    async def create(self, user_id: str, create_token: str, title: str, *, execution=None) -> tuple[str, str]:
        mode, provider = self._mode(execution)
        if (execution or {}).get("group"):
            return await self._create_group(user_id, create_token, title)
        project = (execution or {}).get("runtimeProject", self.project_id)
        result = await self._request(
            ReqMethod.SESSION_CREATE,
            f"superagent-create-{create_token}",
            user_id,
            {
                "project_id": project,
                "execution_provider": provider,
                "mode": mode,
                **({"is_swarm": True} if mode == "team" else {}),
                "work_mode": "code",
                "persist_session": True,
                "create_token": create_token,
                "title": title,
                "model_selection": (execution or {}).get("managedModel", self.model_selection),
            },
            timeout=150,
        )
        session_id = result.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            raise PlatformExecutionError("SESSION_ID_UNCONFIRMED")
        project_dir = result.get("projectDir")
        if result.get("projectId") != project or not isinstance(project_dir, str) \
                or not Path(project_dir).is_absolute():
            raise PlatformExecutionError("PROJECT_BINDING_UNCONFIRMED")
        if result.get("workMode") != "code":
            raise PlatformExecutionError("CODE_MODE_UNCONFIRMED")
        return session_id, project_dir

    async def _create_group(self, user_id, create_token, title):
        result = await self._request("group.create", f"superagent-create-{create_token}", user_id, {
            "name": title, "project_id": self.project_id, "create_token": create_token,
            "description": "Workbench Ticket collaboration",
        }, timeout=150)
        session = result.get("session_id")
        if not isinstance(session, str) or not session or result.get("group_id") != session:
            raise PlatformExecutionError("GROUP_BINDING_UNCONFIRMED")
        meta = await self._request(ReqMethod.SESSION_GET_METADATA, f"superagent-meta-{create_token}", user_id,
                                   {"session_id": session, "enable_writeback": False}, session)
        directory = meta.get("project_dir")
        if meta.get("user_id") != user_id or meta.get("project_id") != self.project_id \
                or not isinstance(directory, str) or not Path(directory).is_absolute():
            raise PlatformExecutionError("PROJECT_BINDING_UNCONFIRMED")
        if meta.get("work_mode") != "code":
            raise PlatformExecutionError("CODE_MODE_UNCONFIRMED")
        return session, directory

    async def review_worker_operation(self, owner, session, project, operation):
        meta = await self._request(ReqMethod.SESSION_GET_METADATA, f"superagent-review-{uuid4().hex}", owner,
                                   {"session_id": session, "project_id": project, "enable_writeback": False,
                                    "inspect_operation": operation}, session)
        review = meta.get("operationReview") or {}
        if (meta.get("user_id") != owner or meta.get("project_id") != project or meta.get("session_id") != session
                or review.get("operation") != operation or review.get("session") != session):
            return None
        return {"lastEvent": review.get("lastEvent"), "confirmedFailed": review.get("confirmedFailed") is True
                and meta.get("is_processing") is not True and meta.get("status") != "processing"}

    async def worker_history(self, viewer, owner, session_id, *, grant_id, cursor=None, limit=50, runtime_project=None):
        from gateway.extensions.superagent.observed_history import ObservedHistoryError, worker_page
        try:
            return await worker_page(self.client, self._history_cursor_key, viewer, owner, runtime_project or self.project_id,
                                     session_id, grant_id, cursor, limit)
        except ObservedHistoryError as error:
            raise PlatformExecutionError(str(error)) from error
        except (OSError, RuntimeError, ValueError) as error:
            raise PlatformExecutionError("OBSERVED_HISTORY_UNAVAILABLE") from error

    async def team_snapshot(self, user_id, session_id):
        return await self._request(ReqMethod.TEAM_SNAPSHOT, f"superagent-team-{uuid4().hex}", user_id,
                                   {"session_id": session_id}, session_id)

    async def group_info(self, user_id, session_id):
        return await self._request("group.get", f"superagent-group-{uuid4().hex}", user_id,
                                   {"group_id": session_id}, session_id)

    async def group_history(self, user_id, session_id, offset=0):
        return await self._request("group.history.get", f"superagent-history-{uuid4().hex}", user_id,
                                   {"group_id": session_id, "limit": 50, "offset": offset}, session_id)

    async def add_group_member(self, user_id, session_id, operation_id, member):
        result = await self._request("group.member.add", f"superagent-member-{operation_id}", user_id, {
            "group_id": session_id, "client_request_id": operation_id, "member": member,
        }, session_id)
        if result.get("group_id") != session_id or result.get("status") != "registered":
            raise PlatformExecutionError("MEMBER_REGISTRATION_UNCONFIRMED")
        return result

    async def stream(self, user_id: str, session_id: str, project_dir: str,
                     request_id: str, text: str, *, execution=None, mentions=None) -> AsyncIterator[dict]:
        mode, provider = self._mode(execution)
        expert = (execution or {}).get("expert")
        permissions = {}
        project = (execution or {}).get("runtimeProject", self.project_id)
        if mode == "code" and not expert and not (execution or {}).get("runtimeProject"):
            permissions[WORKER_PERMISSION_KEY] = sign_full_access(
                session_id, user_id, project, provider, turn=(request_id, text),
            )
        group = (execution or {}).get("group")
        group_fields = {"type": "group_chat", "body": text, "client_message_id": request_id,
                        "mentions": mentions or []} if group else {}
        envelope = self._envelope(
            ReqMethod.CHAT_SEND, request_id, user_id, session_id,
            {
                "query": text,
                "content": text,
                "mode": mode,
                "work_mode": "code",
                "project_id": project,
                "project_dir": project_dir,
                "cwd": project_dir,
                "execution_provider": provider,
                **({"team_dispatch_mode": execution["dispatchMode"]}
                   if mode == "team" and execution.get("dispatchMode") else {}),
                **group_fields,
                **permissions,
                **({"skills": expert["skills"]} if expert else {}),
                **({"agent_template_name": expert["template"]} if expert and expert.get("template") else {}),
                "model_selection": (execution or {}).get("managedModel", self.model_selection),
                "supports_user_interaction": True,
            },
            stream=True,
        )
        async with contextlib.aclosing(self._events(envelope)) as events:
            async for event in events:
                yield event

    def _interaction(self, user_id, session_id, interaction_id, source, answers, execution):
        command = InteractionAnswerInput(
            request_id=f"superagent-answer-{uuid4().hex}",
            channel_id="web",
            session_id=session_id,
            interaction_id=interaction_id,
            answers=tuple(answers),
            source=source,
            mode=self._mode(execution)[0],
            work_mode="code",
        ).to_agent_request()
        return command.is_stream, self._envelope(
            command.req_method, command.request_id, user_id, session_id, command.params,
            stream=command.is_stream,
        )

    def uses_interaction_stream(self, execution):
        mode, provider = self._mode(execution)
        return mode == "code" and provider in ("harness", "native")

    async def resume_interaction(self, user_id, session_id, interaction_id, source, answers, *, execution=None):
        streaming, envelope = self._interaction(user_id, session_id, interaction_id, source, answers, execution)
        if not streaming:
            raise PlatformExecutionError("NATIVE_INTERACTION_STREAM_REQUIRED")
        async with contextlib.aclosing(self._events(envelope)) as responses:
            async for event in responses:
                yield event

    async def answer(self, user_id, session_id, interaction_id, source, answers, *, execution=None):
        streaming, envelope = self._interaction(user_id, session_id, interaction_id, source, answers, execution)
        if streaming:
            # AgentServer can publish the acknowledgement as a control push.
            # Execution output remains on the original OpenCode request.
            async with contextlib.aclosing(self._events(envelope)) as responses:
                async for event in responses:
                    if event.get("failed"):
                        raise PlatformExecutionError("INTERACTION_ANSWER_REJECTED")
        else:
            response = await self.client.send_request(envelope)
            if not response.ok or (response.payload or {}).get("success") is False:
                raise PlatformExecutionError("INTERACTION_ANSWER_REJECTED")

    async def _events(self, envelope) -> AsyncIterator[dict]:
        async with contextlib.aclosing(self.client.send_request_stream(envelope)) as responses:
            async for chunk in responses:
                payload = chunk.payload if isinstance(chunk.payload, dict) else {}
                data = dict(payload)
                data["complete"] = bool(chunk.is_complete)
                kind = data.get("event_type")
                # A failed tool invocation is an observation for the still-running model.
                # The terminal envelope or runtime error event determines the turn outcome.
                data["failed"] = kind in TERMINAL_ERROR_EVENT_TYPES or (
                    kind != "chat.tool_result" and data.get("success") is False
                )
                yield data

    async def stop(self, user_id: str, session_id: str, operation_id: str, *, execution=None) -> None:
        result = await self._request(
            ReqMethod.CHAT_CANCEL,
            f"superagent-stop-{operation_id}-{uuid4().hex}",
            user_id,
            {"intent": "cancel", "mode": self._mode(execution)[0], "work_mode": "code", "wait_for_stop": True},
            session_id,
        )
        if result.get("success") is not True:
            raise PlatformExecutionError("PLATFORM_STOP_UNCONFIRMED")
