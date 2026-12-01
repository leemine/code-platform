"""Wire identity and deterministic content digest of a Workbench room revision."""
from __future__ import annotations

import hashlib
import json

CHANNEL = "workbench-room-runtime"
MAX_BYTES = 512 * 1024


def document_bytes(document: dict) -> bytes:
    content = json.dumps(document, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    if len(content) > MAX_BYTES:
        raise ValueError("Room configuration exceeds the delivery limit")
    return content


def digest(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()
