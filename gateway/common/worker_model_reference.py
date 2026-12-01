"""Public descriptor for a host-owned, operation-scoped OpenAI-compatible model."""
import hashlib
import re

from gateway.common.model_selection import ResolvedModel

PREFIX = "workbench-managed:"
REFERENCE_URL = "https://workbench-model.invalid/v1"


def reference(selection):
    if not isinstance(selection, dict) or selection.get("type") != "model":
        return None
    identifier = selection.get("id")
    if not isinstance(identifier, str) or not identifier.startswith(PREFIX):
        return None
    name = identifier[len(PREFIX):]
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}", name):
        raise ValueError("Invalid managed Worker model reference")
    return ResolvedModel(model_id=identifier, model_name=name, source="defaults", provider="OpenAI",
                         api_base=REFERENCE_URL, api_key="managed-reference")


def socket_name(session_id):
    if not isinstance(session_id, str) or not session_id:
        raise ValueError("A bound Worker session is required")
    return "wb-model-" + hashlib.sha256(session_id.encode()).hexdigest()[:32] + ".sock"
