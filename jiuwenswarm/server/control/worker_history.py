"""Read a bound Code session's original persisted history for a room observer."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import stat

from gateway.common.security.history_observer import CHANNEL, admitted_params, valid_params
from jiuwenswarm.agents.harness.common.rails.permissions.reviewer_redaction import redact_secret_values_preserve_format
from jiuwenswarm.common.schema.agent import AgentResponse
from jiuwenswarm.server.control.responses import build_error_response
from jiuwenswarm.server.runtime.session import lifecycle
from jiuwenswarm.server.runtime.session import session_history as history

_TOOL_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_.:-]{0,100}\Z")
_PRIVATE_TEXT = re.compile(r"-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|\Z)"
                           r"|<file-content\b[^>]*>[\s\S]*?(?:</file-content>|\Z)", re.I)
_INLINE_REFERENCE = re.compile(r"(?:file|sandbox|data|https?)://[^\s<>\]\)]+|data:[^\s<>]+", re.I)


_EVENTS = {
    "chat.final": "assistant", "chat.tool_call": "tool_call", "chat.tool_result": "tool_result",
    "chat.ask_user_question": "question", "chat.ask_user_answer": "answer", "chat.error": "error",
    "chat.file": "attachment", "chat.subtask_update": "activity", "chat.subagent_activity": "activity",
    "chat.usage_summary": "activity", "context.usage": "activity", "context.compact_boundary": "activity",
    "team.task": "activity", "team.member": "activity",
}
_CHUNK = 2048
_SENSITIVE_FIELD = re.compile(r"secret|passw|token|credential|authorization|cookie|api.?key|private.?key|"
                              r"headers?|^env(?:ironment)?$|^system(?:_prompt)?$|reasoning|signed.?url|"
                              r"file.?content|^attachments?$|^media$|^assets?$|^files?$|^output_files$|file_?path|file_?id|^base64$|^data_uri$|^download", re.I)
_PRIVATE_TOOL = re.compile(r"(?:^|[._-])(?:files?|filesystem|glob|ls|read|cat|grep|edit|write|patch|upload|download|shell|bash|"
                           r"terminal|exec(?:ute)?|command|credential)(?:$|[._-])", re.I)
_PRIVATE_TOOL_FIELD = re.compile(r"^(?:content|text|body|lines|result|stdout|stderr|patch|diff|old_string|new_string|"
                                 r"file_?path|path|directory|cwd|original|replacement|preview|command|cmd|script)$", re.I)

def _hidden(record):
    return (any(record.get(key) for key in ("output_suppressed", "private", "hidden", "cross_session",
                                             "subagent_id", "message_origin"))
            or record.get("visibility") not in (None, "public")
            or record.get("channel_id") not in (None, "", "web"))


def visible_record(record):
    if _hidden(record) or any(isinstance(record.get(key), dict) and _hidden(record[key])
                              for key in ("event_payload", "metadata")):
        return False
    event = record.get("event_type")
    role = record.get("role")
    return (role in ("user", "human") and event in (None, "", "chat.user")
            or role == "assistant" and (not event or event in _EVENTS)
            or role in ("tool", "tool_call", "tool_result") and event in ("chat.tool_call", "chat.tool_result"))


def public_text(value):
    if not isinstance(value, str):
        return ""
    text = _INLINE_REFERENCE.sub("[link omitted]", _PRIVATE_TEXT.sub("[content omitted]", value))
    return redact_secret_values_preserve_format(text, max_length=None)


def clean_value(value, private_tool=False):
    if isinstance(value, dict):
        if value.get("private") or value.get("hidden") or value.get("visibility") not in (None, "public"):
            return "[private data]"
        if any(key in value for key in ("file_path", "file_id", "mime_type", "mimeType", "attachment_id")):
            return "[attachment requires original permission]"
        result = {}
        for key, item in value.items():
            if not isinstance(key, str) or _SENSITIVE_FIELD.search(key):
                continue
            if private_tool and _PRIVATE_TOOL_FIELD.fullmatch(key):
                result[key] = "[private workspace data]"
            else:
                result[public_text(key)] = clean_value(item, private_tool)
        return result
    if isinstance(value, list):
        return [clean_value(item, private_tool) for item in value]
    if isinstance(value, str):
        if value.lstrip().startswith(("{", "[")):
            try:
                structured = json.loads(value)
            except (ValueError, RecursionError):
                pass
            else:
                return clean_value(structured, private_tool)
        return public_text(value)
    return value if value is None or type(value) in (int, float, bool) else None


def display(value):
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, separators=(", ", ": ")) if value is not None else ""


def project_record(seq, record):
    event = record.get("event_type")
    kind = _EVENTS.get(event, "user" if record["role"] in ("user", "human") else "assistant")
    payload = record.get("event_payload")
    if isinstance(payload, dict):
        record = {**record, **payload}
    content = record.get("content", record.get("text", record.get("body")))
    if kind in {"tool_call", "tool_result"}:
        nested = record.get(kind)
        nested = nested if isinstance(nested, dict) else {}
        name = record.get("tool_name") or nested.get("name") or nested.get("tool_name")
        name = name if isinstance(name, str) and _TOOL_NAME.fullmatch(name) else "tool"
        normalized = re.sub(r"(?<=[a-z])(?=[A-Z])", "_", name)
        private = name == "tool" or bool(_PRIVATE_TOOL.search(normalized))
        if kind == "tool_call":
            value = nested.get("arguments", record.get("arguments", record.get("tool_arguments")))
            if isinstance(value, str):
                try:
                    value = json.loads(value)
                except ValueError:
                    if private:
                        value = "[private workspace arguments]"
        else:
            fields = {**record, **nested}
            raw_output = fields.get("raw_output") or fields.get("rawOutput")
            raw_output = raw_output if isinstance(raw_output, dict) else {}
            data = fields.get("data")
            data = data if isinstance(data, dict) else {}
            value = next((item for item in (fields.get("rendered_result"), fields.get("result"), raw_output.get("result"),
                                             data.get("result"), data.get("message"), raw_output.get("output"),
                                             fields.get("error"), content) if item is not None), None)
            if private and value is not None:
                value = "[private workspace output]"
        text = display(clean_value(value, private))
        result = {"seq": seq, "kind": kind, "text": name + (" · " + text if text else "")}
        success = record.get("success", nested.get("success"))
        if kind == "tool_result" and type(success) is bool:
            result["success"] = success
        return result
    if kind in {"question", "answer"}:
        if record.get("source") == "permission_interrupt":
            kind = "approval"
        value = record.get("questions") if event == "chat.ask_user_question" else record.get("answers")
        text = display(clean_value(value, private_tool=kind == "approval")) if value else public_text(content)
    elif kind == "attachment":
        text = "[attachment requires original permission]"
    elif kind == "activity":
        fields = {k: record[k] for k in ("title", "status", "state", "action", "progress", "count",
                                          "usage", "total_tokens", "input_tokens", "output_tokens") if k in record}
        text = public_text(content) or display(clean_value(fields)) or event
    else:
        text = public_text(content) or (display(clean_value(record.get("error"))) if kind == "error" else "")
    return {"seq": seq, "kind": kind, "text": text}


def _legacy_page(path, cursor, limit):
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise PermissionError("unexpected history source")
        records = json.load(stream)
    if not isinstance(records, list):
        raise ValueError("invalid historical session")
    if cursor is None:
        end = pos = len(records)
    else:
        match = re.fullmatch(r"legacy:(\d{1,12}):(\d{1,12}):([0-9a-f]{64})", cursor)
        if not match:
            raise history.InvalidHistoryCursor("invalid legacy cursor")
        end, pos = map(int, match.groups()[:2])
        if not 0 <= pos <= end <= len(records):
            raise history.HistorySnapshotChanged("legacy history changed")
    digest = hashlib.sha256(json.dumps(records[:end], sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if cursor and digest != match.group(3):
        raise history.HistorySnapshotChanged("legacy history changed")
    page = []
    while pos and len(page) < limit:
        pos -= 1
        item = records[pos]
        if isinstance(item, dict) and visible_record(item):
            page.append({**item, "_observer_seq": (pos + 1) * 1000000,
                         "_observer_cursor": f"legacy:{end}:{pos+1}:{digest}"})
    more = any(isinstance(item, dict) and visible_record(item) for item in records[:pos])
    return page, f"legacy:{end}:{pos}:{digest}" if more else None


def page(params):
    if not valid_params(params):
        raise PermissionError("invalid observation")
    session = params["session_id"]
    directory = lifecycle.resolve_session(session)
    if directory.is_symlink() or (directory / "metadata.json").is_symlink():
        raise PermissionError("unexpected session path")
    expected = {"session_id": session, "user_id": params["owner"], "project_id": params["project_id"], "work_mode": "code"}
    if not expected.items() <= lifecycle.raw_metadata(session).items():
        raise PermissionError("session binding differs")
    path = history.get_read_history_path(session)
    if path.parent != directory or path.is_symlink():
        raise PermissionError("history binding differs")
    raw_cursor = params["cursor"]
    consumed = 0
    if raw_cursor and raw_cursor.startswith("part:"):
        match = re.fullmatch(r"part:(\d{1,8}):(.+)", raw_cursor)
        if not match:
            raise history.InvalidHistoryCursor("invalid part cursor")
        consumed, raw_cursor = int(match.group(1)), match.group(2)
    if path.suffix == ".json":
        source, cursor = _legacy_page(path, raw_cursor, params["limit"])
    else:
        if path.suffix != ".jsonl":
            raise PermissionError("unexpected history storage")
        data = history.read_history_cursor_page(session, cursor=raw_cursor, limit=params["limit"],
                                                 is_restorable=visible_record, observer_positions=True)
        source, cursor = data["messages"], data["next_cursor"]
    newest = []
    for item in source:
        row = project_record(item["_observer_seq"], item)
        size = max(1, (len(row["text"]) + _CHUNK - 1) // _CHUNK)
        if consumed >= size:
            raise history.InvalidHistoryCursor("invalid part position")
        parts = range(size - consumed - 1, -1, -1)
        for index in parts:
            if len(newest) >= params["limit"]:
                cursor = f"part:{size-index-1}:{item['_observer_cursor']}"
                break
            if size == 1:
                newest.append(row)
            else:
                newest.append({**row, "seq": row["seq"] + index, "recordSeq": row["seq"], "part": index + 1,
                               "parts": size, "text": row["text"][index*_CHUNK:(index+1)*_CHUNK]})
        else:
            consumed = 0
            continue
        break
    if (lifecycle.resolve_session(session) != directory or path.is_symlink() or (directory / "metadata.json").is_symlink()
            or not expected.items() <= lifecycle.raw_metadata(session).items()):
        raise PermissionError("session binding changed")
    records = list(reversed(newest))
    return {"observerHistoryVersion": 1, "owner": params["owner"], "viewer": params["viewer"],
            "sessionId": session, "projectId": params["project_id"], "records": records,
            "nextCursor": cursor, "hasMore": cursor is not None}


async def handle(request):
    try:
        params = admitted_params(request)
        if (request.channel_id != CHANNEL or getattr(request.req_method, "value", None) != "history.get" or request.is_stream
                or request.session_id != params["session_id"] or request.user_id != params["viewer"]):
            raise PermissionError("invalid observation")
        result = await asyncio.to_thread(page, params)
    except (history.HistorySnapshotChanged, history.InvalidHistoryCursor):
        return build_error_response(request, "history cursor expired", code="OBSERVED_CURSOR_EXPIRED")
    except (ValueError, KeyError, OSError, RuntimeError):
        return build_error_response(request, "history unavailable", code="OBSERVED_HISTORY_UNAVAILABLE")
    return AgentResponse(request_id=request.request_id, channel_id=request.channel_id, ok=True, payload=result)
