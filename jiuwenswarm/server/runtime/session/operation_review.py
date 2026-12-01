"""Read a bounded, owner-scoped execution boundary from the original Code session."""
from __future__ import annotations

import json
import re

from jiuwenswarm.server.runtime.session.session_history import get_read_history_path, project_completed_session_prefix


def inspect_operation(meta, owner, session, project, operation):
    if (not isinstance(operation, str) or not re.fullmatch(r"[0-9a-f]{32}", operation)
            or not isinstance(session, str) or not re.fullmatch(r"web_[a-zA-Z0-9_]{1,100}", session)
            or not owner or not project or any(meta.get(k) != v for k, v in {
                "session_id": session, "user_id": owner, "project_id": project,
                "execution_provider": "opencode-direct", "work_mode": "code"}.items())):
        return None
    path = get_read_history_path(session)
    if path.suffix != ".jsonl" or path.resolve() != path:
        return None
    try:
        with path.open("rb") as stream:
            raw = stream.read(4 * 1024 * 1024 + 1)
        if len(raw) > 4 * 1024 * 1024 or not raw.endswith(b"\n"):
            return None
        rows = [json.loads(line) for line in raw.splitlines()]
    except (OSError, ValueError, RecursionError):
        return None
    if not all(isinstance(row, dict) for row in rows):
        return None
    attempt = [row for row in rows if row.get("request_id") == operation]
    if not attempt:
        return None
    last = attempt[-1]
    kind = last.get("event_type")
    if not isinstance(kind, str) or not re.fullmatch(r"[\w.-]{1,80}", kind, re.ASCII):
        kind = "user" if last.get("role") == "user" else "activity"
    prefix = project_completed_session_prefix(session, rows)
    failed = bool(len(attempt) == 2 and rows[-2:] == attempt and attempt[0].get("role") == "user"
                  and attempt[0].get("id") == operation + ":user" and prefix
                  and prefix.boundary.request_id == operation and prefix.boundary.ordinal == len(rows) - 1
                  and prefix.boundary.status == "error")
    return {"session": session, "operation": operation, "lastEvent": kind, "confirmedFailed": failed}
