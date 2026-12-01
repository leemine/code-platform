"""Deliver one authorized room revision to the account Worker's persistent volume."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import re
import secrets
import stat

from gateway.common.security.service_auth import configured_service_auth
from gateway.common.workbench_configuration import CHANNEL, MAX_BYTES, digest, document_bytes
from jiuwenswarm.common.utils import get_agent_workspace_dir
from jiuwenswarm.server.runtime.gateway_adapter.workspace_file_io import _directory
from jiuwenswarm.server.runtime.session.project_store import get_project_by_id


class RoomEquipmentUnavailable(ValueError):
    """An expert profile references an asset missing from this account."""


def _storage(root: Path, room: str, sha: str, content: bytes | None) -> tuple[str, bytes]:
    parts = (*root.parts[1:], ".workbench", "rooms", room)
    filename = sha + ".json"
    with _directory(parts, create=content is not None, mode=0o700) as folder:
        if content is not None:
            pending = ".pending-" + secrets.token_hex(16)
            fd = os.open(pending, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=folder)
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(content)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(pending, filename, src_dir_fd=folder, dst_dir_fd=folder)
                os.fsync(folder)
            finally:
                try:
                    os.unlink(pending, dir_fd=folder)
                except FileNotFoundError:
                    pass
            return str(root.joinpath(".workbench", "rooms", room, filename)), content
        fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_BYTES:
                raise PermissionError("Invalid room revision file")
            actual = stream.read(MAX_BYTES + 1)
    return str(root.joinpath(".workbench", "rooms", room, filename)), actual


async def _equipment(experts: list, project_dir: Path, provider: str) -> None:
    from jiuwenswarm.server.runtime.agent_adapter.equipment import resolve_assets
    from jiuwenswarm.server.runtime.agent_adapter.providers.opencode_equipment import convert_equipment
    from jiuwenswarm.server.runtime import extension_package_manager as packages

    for expert in experts:
        template = expert.get("template")
        skills = set(expert["skills"])
        builtin = set(expert["builtinSkills"])
        if not template and not skills and not builtin:
            continue
        try:
            assets = await resolve_assets({"agent_template_name": template or "", "skills": sorted(skills - builtin)},
                                          include_global_skills=False)
            card = packages.show_agent_template(template) if template else None
            if template and (not card or expert["profileVersion"] != template + "@" + card["version"]):
                raise ValueError("Template revision differs")
            if provider == "opencode-direct":
                prepared = convert_equipment(assets, directory=project_dir)
                if not (skills | builtin).issubset(prepared.skills):
                    raise ValueError("Selected skill is unavailable")
                if builtin:
                    package = packages.resolve_agent_template_dir(template).resolve()
                    if any(not prepared.skills[name].is_relative_to(package) for name in builtin):
                        raise ValueError("Template skill source differs")
            else:
                installed = {metadata["name"] for _, metadata in assets.skills}
                packaged = {item["id"] for item in (card or {}).get("skills", [])}
                if not (skills - builtin <= installed and builtin <= packaged) or builtin & assets.disabled_skills:
                    raise ValueError("Selected skill is unavailable")
        except (KeyError, ValueError, OSError, RuntimeError) as exc:
            raise RoomEquipmentUnavailable(expert["id"]) from exc


def _failed_first_turn(candidate: dict, owner: str, project_id: str) -> bool:
    from jiuwenswarm.server.runtime.session.session_history import get_read_history_path, project_completed_session_prefix
    from jiuwenswarm.server.runtime.agent_adapter.providers import session_recovery
    from jiuwenswarm.server.runtime.session.session_metadata import get_session_metadata

    if not isinstance(candidate, dict) or set(candidate) != {"session", "operation"}:
        return False
    sid, operation = candidate["session"], candidate["operation"]
    if not isinstance(sid, str) or not re.fullmatch(r"web_[a-zA-Z0-9_]{1,100}", sid):
        return False
    if not isinstance(operation, str) or not re.fullmatch(r"[0-9a-f]{32}", operation):
        return False
    meta = get_session_metadata(sid, cache_bust=True, enable_writeback=False) or {}
    if any(meta.get(k) != v for k, v in {"session_id": sid, "user_id": owner, "project_id": project_id,
                                          "execution_provider": "opencode-direct", "work_mode": "code"}.items()):
        return False
    if session_recovery.load("opencode", sid, Path(meta["project_dir"])) is not None:
        return False
    # The normal UI history reader skips damaged rows. Reconciliation must reject them.
    path = get_read_history_path(sid)
    if path.suffix != ".jsonl" or path.resolve() != path:
        return False
    with path.open("rb") as stream:
        raw = stream.read(256 * 1024 + 1)
    if len(raw) > 256 * 1024 or not raw.endswith(b"\n"):
        return False
    records = [json.loads(line) for line in raw.split(b"\n") if line]
    if not all(isinstance(row, dict) for row in records) or len(records) != 2 or any(row.get("request_id") != operation for row in records):
        return False
    first, last = records
    return (first.get("role") == "user" and first.get("id") == operation + ":user"
            and last.get("event_type") == "chat.request_completed" and last.get("status") == "error"
            and project_completed_session_prefix(sid, records) is not None)


async def room_configuration(request) -> dict:
    """Require an authenticated account Worker and the original visible Code project."""
    p = request.params
    auth = configured_service_auth()
    if (os.environ.get("CODE_PLATFORM_ROLE") != "account-instance" or not auth or request.channel_id != CHANNEL
            or request.is_stream or request.session_id or not isinstance(p, dict)):
        raise PermissionError("Account execution environment required")
    binding = auth.public_binding()
    if (request.user_id != binding["owner"]["actor_id"] or binding["epoch"] != p.get("epoch")
            or binding["environment_id"] != p.get("environmentId")):
        raise PermissionError("Room environment changed")
    if p.get("action") not in {"apply", "read"}:
        raise ValueError("Invalid room configuration operation")
    sha, room = p.get("digest"), p.get("roomId")
    if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha):
        raise ValueError("Invalid content digest")
    if not isinstance(room, str) or not re.fullmatch(r"[a-f0-9]{32}", room):
        raise ValueError("Invalid room ID")
    project_id = p.get("projectId")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("Invalid project")
    project = await asyncio.to_thread(get_project_by_id, project_id, cache_bust=True)
    if (not project or project.hidden or project.work_mode != "code" or not Path(project.project_dir).is_absolute()
            or not Path(project.project_dir).is_dir()):
        raise PermissionError("Active Code project required")
    from jiuwenswarm.server.runtime.session.lifecycle import guard
    await asyncio.to_thread(guard, project_id=project_id)
    content = None
    if p["action"] == "apply":
        document = p.get("document")
        if (not isinstance(document, dict) or document.get("project") != project_id
                or document.get("owner") != request.user_id or document.get("id") != room):
            raise ValueError("Wrong room revision")
        content = document_bytes(document)
        if digest(content) != sha:
            raise ValueError("Room revision digest differs")
        await _equipment(document["configuration"]["experts"], Path(project.project_dir), p.get("provider", ""))
    root = get_agent_workspace_dir()
    if not root.is_absolute():
        raise PermissionError("Missing account workspace")
    path, data = await asyncio.to_thread(_storage, root, room, sha, content)
    actual = digest(data)
    if p["action"] == "read" and p.get("verifyEquipment") is True and actual == sha:
        saved = json.loads(data)
        await _equipment(saved["configuration"]["experts"], Path(project.project_dir), p.get("provider", ""))
    proof = {}
    if "inspectFailedStart" in p and p["action"] == "read" and actual == sha:
        candidate = p["inspectFailedStart"]
        if await asyncio.to_thread(_failed_first_turn, candidate, request.user_id, project_id):
            proof["failedStart"] = candidate
    return {**proof, "roomId": room, "projectId": project_id, "environmentId": binding["environment_id"],
            "epoch": binding["epoch"], "ownerId": request.user_id, "digest": actual, "path": path}
