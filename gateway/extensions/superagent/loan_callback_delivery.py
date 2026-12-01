"""Member-scoped supplementary exercises for a pinned, archived prototype."""

import asyncio
import hashlib
import json
from html import escape
from pathlib import Path
from typing import Literal
from uuid import UUID

from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, StrictBool

from gateway.common.paths import get_root_dir
from gateway.extensions.sdk.application_plugin import HTTPRouteContribution
from gateway.extensions.superagent.loan_callback_store import LoanStore

REVISION = "loan-callback-v1"
HEADERS = {"Cache-Control": "private, no-store", "Vary": "Cookie"}


class NewRun(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID


class PartyInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    party: Literal["A", "B"]


class CallbackInput(PartyInput):
    failOnce: StrictBool = False


async def payload(request, schema):
    try:
        return schema.model_validate(await request.json())
    except ValueError:
        raise HTTPException(400, detail="INVALID_EXERCISE_INPUT") from None


class LoanCallbackDelivery:
    def __init__(self, workbench):
        self.workbench = workbench

    def routes(self, parent):
        collection = parent + "/supplements"
        runs = collection + "/" + REVISION + "/runs"
        run = runs + "/{run_id}"
        return (
            HTTPRouteContribution(collection, self.catalog),
            HTTPRouteContribution(runs, self.create, ("POST",)),
            HTTPRouteContribution(run + "/view", self.view),
            HTTPRouteContribution(run + "/state", self.state),
            HTTPRouteContribution(run + "/callback", self.callback, ("POST",)),
            HTTPRouteContribution(run + "/retry", self.retry, ("POST",)),
        )

    async def access(self, request):
        actor = await self.workbench._room_actor(request)
        tickets = self.workbench.tickets
        p = request.path_params
        room = await tickets._call("workbench_room", actor, room_id=p["room_id"], include_messages=False)
        pinned = tickets.plugin.settings.get("loan_callback_sources", {}).get(p["room_id"])
        enabled = pinned == p["version"] and room.get("archived") and any(
            t["ticketId"] == p["ticket_id"] and t.get("deliveryKind") == "prototype"
            and (t.get("accepted") or {}).get("artifactVersion") == pinned
            for t in room.get("tickets", ())
        ) and (room.get("decision") or {}).get("choice") == "partial_notice"
        return actor, bool(enabled)

    async def catalog(self, request: Request):
        _, enabled = await self.access(request)
        entries = [{"revision": REVISION, "title": "联合贷回调专项演练"}] if enabled else []
        return JSONResponse(entries, headers=HEADERS)

    async def directory(self, request):
        actor, enabled = await self.access(request)
        if not enabled:
            raise HTTPException(404, detail="SUPPLEMENT_NOT_FOUND")
        p = request.path_params
        namespace = hashlib.sha256("\x1f".join((actor, p["room_id"], p["ticket_id"], p["version"], REVISION)).encode()).hexdigest()
        return actor, get_root_dir() / "superagent" / "loan-exercises" / namespace

    async def create(self, request: Request):
        _, directory = await self.directory(request)
        data = await payload(request, NewRun)
        path = directory / (data.id.hex + ".sqlite")
        def initialize():
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            LoanStore(path)
        await asyncio.to_thread(initialize)
        return JSONResponse({"runId": str(data.id), "revision": REVISION}, headers=HEADERS)

    async def existing(self, request):
        actor, directory = await self.directory(request)
        try:
            run_id = UUID(request.path_params["run_id"])
        except ValueError:
            raise HTTPException(404, detail="RUN_NOT_FOUND") from None
        path = directory / (run_id.hex + ".sqlite")
        if not path.is_file():
            raise HTTPException(404, detail="RUN_NOT_FOUND")
        return actor, path

    async def view(self, request: Request):
        actor, _ = await self.existing(request)
        template = Path(__file__).parent / "frontend" / "dist" / (REVISION + ".html")
        return HTMLResponse(template.read_text(encoding="utf-8").replace("__ROOM_ACTOR__", escape(actor, quote=True)), headers=HEADERS)

    async def state(self, request: Request):
        _, path = await self.existing(request)
        result = await asyncio.to_thread(lambda: LoanStore(path).state())
        return JSONResponse(result, headers=HEADERS)

    async def callback(self, request: Request):
        _, path = await self.existing(request)
        data = await payload(request, CallbackInput)
        result = await asyncio.to_thread(lambda: LoanStore(path).callback(data.party, data.failOnce))
        return JSONResponse(result, headers=HEADERS)

    async def retry(self, request: Request):
        _, path = await self.existing(request)
        data = await payload(request, PartyInput)
        try:
            result = await asyncio.to_thread(lambda: LoanStore(path).retry(data.party))
        except ValueError:
            raise HTTPException(409, detail="NO_BOOKED_CALLBACK") from None
        return JSONResponse(result, headers=HEADERS)
