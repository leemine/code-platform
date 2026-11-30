"""Transport a single room grant to a scoped, read-only history projection."""
from __future__ import annotations

import asyncio
import base64
import json
import os
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from gateway.auth.account_authenticator import current_account
from gateway.common.security.history_observer import CHANNEL, HistoryRead, local_proof, valid_params
from gateway.routing.agent_client import WebSocketAgentServerClient
from jiuwenswarm.common.e2a.gateway_normalize import e2a_from_agent_fields


class ObservedHistoryError(ValueError):
    pass


def _cursor_scope(scope):
    return json.dumps(["workbench-history-v1", *scope], ensure_ascii=True, separators=(",", ":")).encode()


def _seal(key, scope, raw):
    nonce = os.urandom(12)
    encrypted = AESGCM(key).encrypt(nonce, raw.encode("ascii"), _cursor_scope(scope))
    return base64.urlsafe_b64encode(nonce + encrypted).decode("ascii")


def _open(key, scope, cursor):
    if cursor is None:
        return None
    try:
        if not isinstance(cursor, str) or not 0 < len(cursor) <= 4096:
            raise ValueError
        decoded = base64.b64decode(cursor, altchars=b"-_", validate=True)
        if len(decoded) <= 28 or base64.urlsafe_b64encode(decoded).decode("ascii") != cursor:
            raise ValueError
        raw = AESGCM(key).decrypt(decoded[:12], decoded[12:], _cursor_scope(scope)).decode("ascii")
        if not 0 < len(raw) <= 2048:
            raise ValueError
        return raw
    except (ValueError, UnicodeError, InvalidTag) as exc:
        raise ObservedHistoryError("OBSERVED_CURSOR_EXPIRED") from exc


async def worker_page(client, key, viewer, owner, project, session, grant_id, cursor, limit):
    if type(grant_id) not in (str, int) or not str(grant_id) or len(str(grant_id)) > 256:
        raise ObservedHistoryError("OBSERVED_HISTORY_UNAVAILABLE")
    scope = [viewer, owner, project, session, grant_id]
    read = HistoryRead("superagent-observe-" + uuid4().hex, viewer, owner, project, session,
                       _open(key, scope, cursor), limit)
    if not valid_params(read.params()):
        raise ObservedHistoryError("OBSERVED_HISTORY_UNAVAILABLE")
    principal = current_account()
    if principal is not None:
        if principal.user_id != viewer:
            raise PermissionError("history observer changed")
        await principal.check()
    async with asyncio.timeout(25):
        if hasattr(client, "send_worker_history"):
            response = await client.send_worker_history(read)
        elif isinstance(client, WebSocketAgentServerClient):
            # A directly attached shared host verifies the persisted owner/project binding itself.
            envelope = e2a_from_agent_fields(request_id=read.request_id, req_method="history.get", channel_id=CHANNEL,
                                             session_id=session, user_id=viewer, params=read.params(), is_stream=False)
            envelope.params["_observerProof"] = local_proof(envelope.to_dict())
            response = await client.send_request(envelope)
        else:
            raise ObservedHistoryError("OBSERVED_HISTORY_UNAVAILABLE")
    if principal is not None:
        await principal.check()
    data = response.payload if isinstance(response.payload, dict) else {}
    if not response.ok:
        code = "OBSERVED_CURSOR_EXPIRED" if data.get("code") == "OBSERVED_CURSOR_EXPIRED" else "OBSERVED_HISTORY_UNAVAILABLE"
        raise ObservedHistoryError(code)
    if (data.get("observerHistoryVersion") != 1 or data.get("owner") != owner or data.get("viewer") != viewer
            or data.get("sessionId") != session or data.get("projectId") != project):
        raise ObservedHistoryError("OBSERVED_HISTORY_UNAVAILABLE")
    rows, next_cursor, more = data.get("records"), data.get("nextCursor"), data.get("hasMore")
    if (not isinstance(rows, list) or len(rows) > limit or type(more) is not bool or more != (next_cursor is not None)
            or next_cursor is not None and (not isinstance(next_cursor, str) or not next_cursor.isascii()
                                            or not 0 < len(next_cursor) <= 2048)):
        raise ObservedHistoryError("OBSERVED_HISTORY_UNAVAILABLE")
    last = 0
    for row in rows:
        if (not isinstance(row, dict) or set(row) - {"seq", "kind", "text", "success", "part", "parts", "recordSeq"}
                or type(row.get("seq")) is not int or not last < row["seq"] <= 2**53-1
                or row.get("kind") not in ("user", "assistant", "tool_call", "tool_result", "question", "answer",
                                           "approval", "error", "activity", "attachment")
                or not isinstance(row.get("text"), str) or len(row["text"]) > 2048
                or "success" in row and type(row["success"]) is not bool):
            raise ObservedHistoryError("OBSERVED_HISTORY_UNAVAILABLE")
        fields = {"part", "parts", "recordSeq"} & set(row)
        if fields and (len(fields) != 3 or any(type(row[k]) is not int for k in fields)
                       or not 1 <= row["part"] <= row["parts"] or row["recordSeq"] + row["part"] - 1 != row["seq"]):
            raise ObservedHistoryError("OBSERVED_HISTORY_UNAVAILABLE")
        last = row["seq"]
    return {"records": rows, "hasMore": more, "nextCursor": _seal(key, scope, next_cursor) if more else None}
