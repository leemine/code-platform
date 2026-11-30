"""The single private, unary read shared by the Gateway and an account instance."""
from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass
import hmac
import json
import os
from threading import Lock
import time

from gateway.common.protocol_ids import is_valid_session_id

CHANNEL = "__workbench_observer__"
PURPOSE = "workbench_history_observer"
_AGENTSERVER_KEY = os.urandom(32)
_LOCAL_SEEN = {}
_SEEN_LOCK = Lock()
active_read = ContextVar("workbench_history_observer", default=None)


@dataclass(frozen=True)
class HistoryRead:
    request_id: str
    viewer: str
    owner: str
    project: str
    session: str
    cursor: str | None
    limit: int

    def params(self):
        return {"viewer": self.viewer, "owner": self.owner, "project_id": self.project,
                "session_id": self.session, "cursor": self.cursor, "limit": self.limit}

    def matches(self, wire):
        return (wire.get("request_id") == self.request_id and
                observer_wire(wire, self.owner, self.viewer) and wire["params"] == self.params())


def valid_params(params):
    if not isinstance(params, dict) or set(params) != {"viewer", "owner", "project_id", "session_id", "cursor", "limit"}:
        return False
    if not all(isinstance(params[k], str) and 0 < len(params[k]) <= 160 and params[k].strip() == params[k]
               for k in ("viewer", "owner", "project_id", "session_id")):
        return False
    return (is_valid_session_id(params["session_id"]) and type(params["limit"]) is int and 1 <= params["limit"] <= 50
            and (params["cursor"] is None or isinstance(params["cursor"], str) and 0 < len(params["cursor"]) <= 2048))


def observer_wire(wire, owner, viewer, *, routing_user=None):
    params = wire.get("params")
    context = wire.get("channel_context", {})
    return (wire.get("method") == "history.get" and wire.get("channel") == CHANNEL
            and wire.get("is_stream") is False and not wire.get("ext_method")
            and isinstance(context, dict) and not set(context) - {"agent_id", "agent_type", "sandbox_id"}
            and valid_params(params) and params["session_id"] == wire.get("session_id")
            and params["owner"] == owner and wire.get("user_id") == (routing_user or owner) and params["viewer"] == viewer)


def _local_body(wire, expires):
    return json.dumps([wire["request_id"], wire["user_id"], wire["session_id"], wire["params"], expires],
                      sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode()


def local_proof(wire):
    from gateway.common.security.worker_permission import observer_signature
    expires = int(time.time()) + 15
    return {"expires": expires, "mac": observer_signature(_local_body(wire, expires))}


def verify_local(wire):
    from gateway.common.security.worker_permission import observer_signature
    safe = dict(wire)
    params = dict(safe.get("params") or {})
    proof = params.pop("_observerProof", None)
    safe["params"] = params
    expires = proof.get("expires") if isinstance(proof, dict) else None
    viewer = params.get("viewer")
    if (not observer_wire(safe, params.get("owner"), viewer, routing_user=viewer)
            or type(expires) is not int or not time.time() < expires <= time.time() + 16
            or not isinstance(proof.get("mac"), str)
            or not hmac.compare_digest(observer_signature(_local_body(safe, expires)), proof["mac"])):
        raise PermissionError("invalid shared-host observer proof")
    with _SEEN_LOCK:
        now = time.time()
        for key in [key for key, expiry in _LOCAL_SEEN.items() if expiry <= now]:
            del _LOCAL_SEEN[key]
        if proof["mac"] in _LOCAL_SEEN or len(_LOCAL_SEEN) >= 10000:
            raise PermissionError("observer proof already used or busy")
        _LOCAL_SEEN[proof["mac"]] = expires
    return params


def _admission(request_id, actor, session_id, params):
    payload = json.dumps([request_id, actor, session_id, params], sort_keys=True, separators=(",", ":")).encode()
    return hmac.digest(_AGENTSERVER_KEY, payload, "sha256").hex()


def mark_verified(wire, params):
    # A legacy envelope cannot supply an AgentServer-local decoder attestation.
    wire["params"] = {**params, "_observerAdmission": _admission(
        wire["request_id"], wire["user_id"], wire["session_id"], params)}


def admitted_params(request):
    params = dict(request.params or {})
    proof = params.pop("_observerAdmission", None)
    if (not valid_params(params) or not isinstance(proof, str) or
            not hmac.compare_digest(_admission(request.request_id, request.user_id, request.session_id, params), proof)):
        raise PermissionError("observer requires verified ingress")
    return params
