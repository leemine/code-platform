"""Bind monthly rooms to the owner's existing account/project execution environment."""
from __future__ import annotations

import asyncio

from fastapi import HTTPException

from gateway.auth.account_authenticator import current_account
from gateway.common.workbench_configuration import CHANNEL, digest, document_bytes
from gateway.routing.e2a_proxy import fetch_agent_unary
from gateway.services.cloud_environments import EnvironmentUnavailable
from jiuwenswarm.common.schema.message import ReqMethod


async def _ensure(plugin, owner: str, room: dict):
    principal = current_account()
    if not principal or principal.user_id != owner or room["owner"] != owner:
        raise HTTPException(403, "ROOM_RUNTIME_OWNER_REQUIRED")
    if plugin.settings["project_id"] != room["project"]:
        raise HTTPException(403, "ROOM_RUNTIME_PROJECT_MISMATCH")
    identity = await principal.check()
    cloud = plugin.registry.get_application_plugin("cloud_workspace")
    environments = getattr(cloud, "environments", None)
    if not environments or not plugin.executor:
        raise HTTPException(503, "ROOM_RUNTIME_UNAVAILABLE")
    try:
        row = await environments.ensure(identity)
    except (EnvironmentUnavailable, TimeoutError, ConnectionError, OSError) as exc:
        raise HTTPException(503, "ROOM_RUNTIME_PREPARATION_FAILED") from exc
    if (row["state"] != "READY" or row["account_id"] != owner or not row["instance_id"]
            or row["authority"] != principal.authority):
        raise HTTPException(503, "ROOM_RUNTIME_UNCONFIRMED")
    await principal.check()
    return principal, environments, row


async def _materialize(plugin, owner: str, room: dict, previous: dict | None) -> dict:
    principal, environments, row = await _ensure(plugin, owner, room)
    document = {key: room[key] for key in ("id", "project", "owner", "title", "month", "productLineId",
                                           "configurationVersion", "configuration")}
    sha = digest(document_bytes(document))
    binding = {"ownerId": owner, "roomId": room["id"], "projectId": room["project"],
               "environmentId": row["environment_id"], "epoch": row["epoch"]}
    if previous and (previous["environmentId"] != binding["environmentId"] or previous["digest"] != sha
                     or previous["configurationVersion"] != room["configurationVersion"]):
        raise HTTPException(409, "ROOM_RUNTIME_BINDING_CHANGED")

    async def call(action: str):
        params = {**binding, "digest": sha, "action": action, "verifyEquipment": previous is not None,
                  "provider": plugin.settings.get("execution_provider", "opencode-direct")}
        if action == "apply":
            params["document"] = document
        ok, result = await fetch_agent_unary(
            agent_client=plugin.executor.client, req_method=ReqMethod.PROJECT_ROOM_CONFIGURATION, params=params,
            session_id=None, user_id=owner, channel_id=CHANNEL, label="workbench-room-configuration", timeout_seconds=90,
        )
        if not ok:
            if action == "read" and result.get("code") == "ROOM_REVISION_MISSING":
                return None
            if result.get("code") == "ROOM_EQUIPMENT_UNAVAILABLE":
                expert = result.get("error", "")
                selected = {item["id"] for item in room["configuration"]["experts"]}
                detail = f"ROOM_EQUIPMENT_UNAVAILABLE:{expert}" if expert in selected else "ROOM_EQUIPMENT_UNAVAILABLE"
                raise HTTPException(409, detail)
            raise HTTPException(503, "ROOM_WORKER_UNAVAILABLE")
        if any(result.get(key) != value for key, value in binding.items()):
            raise HTTPException(503, "ROOM_RUNTIME_UNCONFIRMED")
        return result

    installed = await call("read") if previous else None
    if not installed or installed.get("digest") != sha or previous["epoch"] != row["epoch"]:
        await call("apply")
        installed = await call("read")
    if not installed or installed.get("digest") != sha or not installed.get("path"):
        raise HTTPException(503, "ROOM_RUNTIME_READBACK_FAILED")
    # An in-flight request must not commit across an account or generation change.
    identity = await principal.check()
    current = await asyncio.to_thread(environments.store.get, identity)
    if current.get("state") != "ALLOCATED" or any(row[k] != current.get(k) for k in ("environment_id", "instance_id", "epoch")):
        raise HTTPException(409, "ROOM_RUNTIME_BINDING_CHANGED")
    return {**binding, "instanceId": row["instance_id"], "configurationVersion": room["configurationVersion"],
            "digest": sha, "path": installed["path"]}


async def prepare_room_runtime(plugin, owner: str, reserved: dict) -> dict:
    """Reserve/prepare/apply callers publish only after the Worker confirms its own file."""
    return await _materialize(plugin, owner, reserved, None)


async def verify_room_runtime(plugin, owner: str, room: dict, receipt: dict) -> dict:
    """Reconcile the same logical environment, including a fresh Worker generation."""
    updated = await _materialize(plugin, owner, room, receipt)
    if updated != receipt:
        return await plugin.service.sidecar.call("workbench_room_runtime_refresh", {
            "owner": owner, "project_scope": room["project"], "room_id": room["id"],
            "configuration_version": room["configurationVersion"], "previous_receipt": receipt, "receipt": updated,
        })
    return updated


async def verify_ticket_runtime(plugin, operation: dict) -> None:
    owner = operation["owner"]
    data = await plugin.service.sidecar.call("workbench_room_ticket_runtime", {
        "owner": owner, "project_scope": plugin.settings["project_id"], "ticket_id": operation["ticketId"],
    })
    if not data or data["room"]["id"] != operation["monthlyRoomId"]:
        raise HTTPException(409, "ROOM_RUNTIME_BINDING_CHANGED")
    await verify_room_runtime(plugin, owner, data["room"], data["receipt"])


async def confirm_failed_pm_start(plugin, owner: str, room_id: str, pm: dict) -> dict:
    """Trust only the assigned account Worker and the current room revision."""
    data = await plugin.service.sidecar.call("workbench_room_runtime", {
        "owner": owner, "project_scope": plugin.settings["project_id"], "room_id": room_id,
    })
    room, receipt = data["room"], data["receipt"]
    principal, environments, row = await _ensure(plugin, owner, room)
    proof = {"operation": pm["failedStartCandidate"], "session": pm["sessionId"]}
    # Workspace data persists across a verified Worker rotation.
    if row["environment_id"] != receipt["environmentId"] or room["configurationVersion"] != receipt["configurationVersion"]:
        raise HTTPException(409, "ROOM_RUNTIME_BINDING_CHANGED")
    ok, result = await fetch_agent_unary(
        agent_client=plugin.executor.client, req_method=ReqMethod.PROJECT_ROOM_CONFIGURATION,
        params={**receipt, "epoch": row["epoch"], "action": "read", "inspectFailedStart": proof},
        session_id=None, user_id=owner, channel_id=CHANNEL, label="workbench-pm-start-check", timeout_seconds=30,
    )
    if not ok or result.get("digest") != receipt["digest"] or result.get("failedStart") != proof:
        raise HTTPException(409, "EXECUTION_UNCERTAIN")
    identity = await principal.check()
    current = await asyncio.to_thread(environments.store.get, identity)
    if current.get("state") != "ALLOCATED" or any(current.get(k) != row[k] for k in ("epoch", "instance_id", "environment_id")):
        raise HTTPException(409, "ROOM_RUNTIME_BINDING_CHANGED")
    return proof
