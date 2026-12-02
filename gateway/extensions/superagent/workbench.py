"""WorkSwarm transport for the retained SuperAgent Workbench."""

from __future__ import annotations

import asyncio
from copy import deepcopy
from functools import cached_property
import json
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import unquote
from uuid import UUID

from gateway.auth.account_authenticator import current_account
from gateway.extensions.superagent import monthly_rooms as monthly
from gateway.extensions.superagent.loan_callback_delivery import LoanCallbackDelivery
from gateway.extensions.superagent.platform_executor import PlatformExecutionError
from gateway.extensions.superagent.room_runtime import prepare_room_runtime, verify_room_runtime

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from gateway.extensions.sdk.application_plugin import HTTPRouteContribution


PROJECT = "pj-order"
ASSETS = Path(__file__).parent / "frontend" / "dist"
DEMO_ID = "poc-interest-allocation"
ARCHIVE_PREFIX = "room-archive-"


class CatalogReference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    assetId: str = Field(max_length=160)
    revisionId: str = Field(max_length=160)
    sectionId: str = Field(max_length=160)


class WorkbenchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    projectId: str
    text: str = Field(min_length=1, max_length=12000)
    threadId: UUID | None = None
    asset: CatalogReference | None = None
    useCaseId: str | None = Field(default=None, max_length=160)
    expertId: str | None = Field(default=None, min_length=1, max_length=160)
    delivery: Literal["coordinated", "group"] | None = None
    mention: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,64}$")


class Ruling(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    threadId: UUID
    ticketId: str = Field(min_length=1, max_length=160)
    attentionId: str = Field(min_length=1, max_length=160)
    choice: str


class ProjectRoomInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    title: str = Field(min_length=1, max_length=160)
    productLineId: monthly.Key | None = None
    month: monthly.Month | None = None
    configuration: monthly.Configuration | None = None


class ProjectRoomMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    text: str = Field(min_length=1, max_length=12000)
    mentions: list[Annotated[str, Field(min_length=1, max_length=160)]] = Field(default_factory=list, max_length=41)


class ProductManagerTurn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    id: UUID
    text: str = Field(min_length=1, max_length=11000)


class StartManagerTurn(ProductManagerTurn):
    requestId: str | None = Field(default=None, min_length=1, max_length=160)


class RoomSplit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    pmVersion: str | None = Field(default=None, min_length=1, max_length=160)


class ProjectRoomHistory(BaseModel):
    model_config = ConfigDict(extra="forbid")
    after: int = Field(default=0, ge=0, le=2**53 - 1)
    limit: int = Field(default=100, ge=1, le=100)


class ProjectRoomRead(BaseModel):
    model_config = ConfigDict(extra="forbid")
    seq: int = Field(strict=True, ge=0, le=2**53 - 1)


class ProjectRoomDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    choice: Literal["partial_notice", "final_notice_only"]


class ProjectRoomMember(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=160)
    role: Literal["member", "decider"] | None = None


class ProjectRoomAcceptance(BaseModel):
    artifactVersion: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    model_config = ConfigDict(extra="forbid")
    ticketId: str = Field(min_length=1, max_length=160)
    version: str = Field(min_length=1, max_length=160)


class ReceiptSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ticketId: str = Field(min_length=1, max_length=160)
    operationId: str = Field(min_length=1, max_length=160)


class PersonalSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operationId: str = Field(min_length=1, max_length=160)
    version: str = Field(min_length=1, max_length=160)
    summary: str = Field(min_length=1, max_length=4000)


class PersonalTrial(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    receiptId: str = Field(min_length=1, max_length=160)
    version: str = Field(min_length=1, max_length=160)
    excerpt: str = Field(min_length=1, max_length=8000)
    text: str = Field(min_length=1, max_length=12000)
    expertId: str = Field(min_length=1, max_length=160)


class RoomRoute(BaseModel):
    expertId: str | None = Field(default=None, min_length=1, max_length=160)
    model_config = ConfigDict(extra="forbid")
    id: UUID
    text: str = Field(min_length=1, max_length=12000)


class ReceiptAccess(BaseModel):
    model_config = ConfigDict(extra="forbid")
    memberId: str = Field(min_length=1, max_length=160)
    granted: bool = Field(strict=True)
    commandId: UUID
    expectedVersion: str = Field(min_length=1, max_length=160)


class ChecklistCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["list", "suggest", "create", "submit", "review", "return", "publish", "disable", "adopt", "discard", "send", "feedback",
                    "define_template", "list_templates", "preview_template", "confirm_template", "resume_template",
                    "stage_approve", "stage_return", "stage_continue"]
    data: dict = Field(default_factory=dict)


class ReceiptListPage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    before: int | None = Field(default=None, ge=1, le=2**53 - 1)


class ReceiptHistoryPage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cursor: str | None = Field(default=None, min_length=1, max_length=4096)
    limit: int = Field(default=50, ge=1, le=50)
    grantVersion: str | None = Field(default=None, min_length=1, max_length=160)


class GroupInvitation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    expertId: str = Field(min_length=1, max_length=160)


LOAN_RULE_VERSION = "UC-LCP-037@1"
PM_ID = "w-pm"
PM_TEMPLATE = monthly.PM_TEMPLATE
PM_ANALYSIS_SKILL = monthly.PM_ANALYSIS
PM_LOAN_CONTRACT = (
    "本次为联合贷需求澄清与拆单。读取并使用 product-decision-agent 与 aet-req-analysis。"
    "需求方要求复演三次回调后展示金额与实际送达通知数。目前业务方尚未确定通知时点，可裁定的选项是每笔首次成功时通知、整单全部完成时通知。"
    "只使用演练数据，无真实放款或通知。尚未收到协作室正式裁定时，列明已知事实和需要决定的问题，"
    "以 blocked 回执的 question 字符串写出问题和两种口径对复演结果的影响，等待业务方在协作室作答。"
    "收到协作室裁定后，根据当事人的输入自主确定工单数量、标题、依赖和可验证的交付物。"
    "可派给 w-usecase（用例）、w-proto（原型）、w-architect（概要设计；历史房间也可选 w-data）、w-review（验收）。"
    "输出单个 JSON 回执。ready 回执的 summary 必须是序列化为字符串的 JSON 对象，"
    "对象含 items 数组。每项含 code（WB- 加至少三位数字）、title（不要重复编号）、expertId、"
    "deliverable（文本）、acceptance（可验证条件的字符串数组）、dependsOn（依赖的 code 数组，无依赖用空数组）。"
)
LOAN_FACTS = (
    "联合贷回调演练，金额单位为元。申请总额120000，A、B各60000。"
    "按A首次成功、A重复成功、B首次成功顺序处理，累计成功金额分别为60000、60000、120000。"
    "三次事件的唯一键依次为 A/CB-A-001、A/CB-A-001、B/CB-B-001；去重键为资金方加回调ID。"
    "重复事件返回已处理回执，不改变金额或通知次数。通知数指 MockSender 已确认送达次数，发送成功发生于该演练步骤内。"
    "本版本仅覆盖这三次成功回调。失败、超额、对账和通知重试不进入该版本验收。"
)
LOAN_SCENARIO = LOAN_FACTS + (
    "仅用演练数据，禁止接入真实放款或通知接口，不执行命令或读写文件。报告使用明确给定的口径。"
)
LOAN_DRAFTS = (
    ("WB-101 · 放款回调用例", "w-usecase", "交付三条 Given/When/Then 验收用例，逐步给出金额、通知数和是否去重。"),
    ("WB-102 · 放款回调原型", "w-proto",
     "为内置复演交付三步页面规格，逐步追溯已验收的用例。页面只包含回调按钮、汇总、通知数和回执表。"),
    ("WB-103 · 幂等与通知设计", "w-data",
     "交付这三步的状态、固定去重键、事务边界和 MockSender 通知设计，保持题设口径。"),
    ("WB-104 · 业务验收", "w-review",
     "核对两个前置版本是否都符合题设，只评审三步核心金额、通知和去重。若符合则交付待人工签字的验收清单并报告 ready，否则列出具体冲突。"),
)


class Catalog:
    def __init__(self):
        snapshot = json.loads((ASSETS / "business-catalog.json").read_text())
        fixtures = json.loads((ASSETS / "workbench-fixtures.json").read_text())
        source = {"label": "Workbench PoC 测试资料", "ref": "workbench/fixtures.js"}
        rule = fixtures["asset"]
        self.assets = {
            item["id"]: dict(item, demo=False, simulation=snapshot["mode"] == "simulation")
            for item in snapshot["assets"]
        }
        self.assets[DEMO_ID] = {
            "id": DEMO_ID, "name": rule["title"], "projectId": PROJECT,
            "description": "用于验证口径冲突、人工裁定及版本引用。", "demo": True,
            "revisions": [{"id": rule["revisionId"], "source": source, "sections": [{
                "id": rule["sectionId"], "title": "还款尾差归属", "body": rule["body"],
            }]}],
        }
        self.assets.update({asset["id"]: asset for asset in monthly.loan_assets(LOAN_SCENARIO)})
        self.cases = {item["id"]: item for item in snapshot["useCases"]}
        demo_case = fixtures["useCase"]
        self.cases[demo_case["id"]] = dict(demo_case, assetId=DEMO_ID, source=source)
        self.experts = [*json.loads((ASSETS / "experts.json").read_text()), monthly.PM_EXPERT, monthly.ARCH_EXPERT]

    def directory(self):
        assets = deepcopy(list(self.assets.values()))
        for asset in assets:
            asset["revisions"].sort(key=lambda item: (item.get("publishedAt", ""), item["id"]), reverse=True)
            for revision in asset["revisions"]:
                for section in revision["sections"]:
                    section.pop("body")
        return {
            "assets": assets,
            "useCases": [{key: value for key, value in item.items() if key != "body"}
                         for item in self.cases.values()],
            "experts": [{**{key: value for key, value in item.items() if key not in {"procedure", "key"}},
                         "profileVersion": item["key"], "skill": item["title"]} for item in self.experts],
        }

    def section(self, reference):
        asset = self.assets.get(reference["assetId"])
        revision = next((item for item in (asset or {}).get("revisions", [])
                         if item["id"] == reference["revisionId"]), None)
        section = next((item for item in (revision or {}).get("sections", [])
                        if item["id"] == reference["sectionId"]), None)
        if section is None:
            raise HTTPException(404, detail="ASSET_VERSION_NOT_FOUND")
        return {**reference, "assetName": asset["name"], "title": section["title"],
                "body": section["body"], "source": revision["source"]}

    def use_case(self, item_id):
        item = self.cases.get(item_id)
        if not item:
            raise HTTPException(404, detail="USE_CASE_NOT_FOUND")
        return item

    def evidence(self, data: WorkbenchInput, section=None):
        if section is None and data.asset:
            section = self.section(data.asset.model_dump())
        case = self.use_case(data.useCaseId) if data.useCaseId else None
        if not section and not case:
            return {}
        if section and case and case.get("assetId") not in {None, section["assetId"]}:
            raise HTTPException(400, detail="USE_CASE_ASSET_MISMATCH")
        citation = {key: value for key, value in (section or {}).items() if key != "body"}
        if case:
            citation["useCaseId"] = case["id"]
        content = json.dumps({"asset_version": section, "use_case": case}, ensure_ascii=False)
        if len(content) > 8000:
            raise HTTPException(400, detail="ASSET_EVIDENCE_TOO_LARGE")
        return {"evidence": {"citation": citation, "content": content}}


class WorkbenchAPI:
    def __init__(self, tickets):
        self.tickets = tickets
        self.loan_callbacks = LoanCallbackDelivery(self)

    @cached_property
    def catalog(self):
        return Catalog()

    def team_execution(self, *, group=False, room_id=None):
        settings = self.tickets.plugin.settings
        if room_id in settings.get("native_team_rooms", ()):
            return {"mode": "team", "managedTeam": True, "dispatchMode": settings.get("team_dispatch_mode") or "scheduled"}
        if not settings.get("native_team", False):
            raise HTTPException(400, detail="TEAM_DISPATCH_NOT_AVAILABLE")
        if group:
            if not settings.get("group_experts"):
                raise HTTPException(400, detail="GROUP_DISPATCH_NOT_AVAILABLE")
            return {"mode": "team", "group": True}
        if settings.get("team_dispatch_mode"):
            return {"mode": "team", "dispatchMode": settings["team_dispatch_mode"]}
        return {"mode": "team"}

    def execution(self, data: WorkbenchInput):
        if data.delivery in {"coordinated", "group"}:
            if data.threadId or data.expertId:
                raise HTTPException(400, detail="TEAM_DISPATCH_NOT_AVAILABLE")
            return {"execution": self.team_execution(group=data.delivery == "group")}
        if not data.expertId:
            return {}
        return {"execution": self.expert_execution(data.expertId)}

    def expert_execution(self, expert_id):
        entry = next((item for item in self.catalog.experts if item["id"] == expert_id), None)
        skills = self.tickets.plugin.settings.get("expert_skills", {}).get(expert_id)
        if not entry or not skills or (expert_id == PM_ID and PM_ANALYSIS_SKILL not in skills):
            raise HTTPException(400, detail="EXPERT_NOT_CONFIGURED")
        expert = {"id": entry["id"], "version": entry["key"], "instructions": entry["procedure"], "skills": skills}
        if expert_id == PM_ID:
            expert["template"] = PM_TEMPLATE
        elif expert_id == "w-architect":
            expert["template"] = monthly.ARCH_TEMPLATE
        return {"mode": "single", "expert": expert}

    def room_execution(self, room, expert_id):
        if not room.get("configurationVersion"):
            return self.expert_execution(expert_id)
        profile = next((e for e in room["configuration"]["experts"] if e["id"] == expert_id), None)
        if not profile or not profile["skills"] or (expert_id == PM_ID and PM_ANALYSIS_SKILL not in profile["skills"]):
            raise HTTPException(409, detail="ROOM_EXPERT_SKILL_NOT_BOUND")
        expert = {"id": expert_id, "version": profile["profileVersion"], "instructions": profile["instructions"],
                  "skills": [skill for skill in profile["skills"] if skill not in profile["builtinSkills"]]}
        if profile.get("template"):
            expert["template"] = profile["template"]
        return {"mode": "single", "expert": expert}

    @staticmethod
    def loan_evidence(room):
        citation = {"useCaseId": "UC-LCP-037", "revisionId": LOAN_RULE_VERSION}
        if not room.get("configurationVersion"):
            return {"citation": citation, "content": LOAN_FACTS}
        required = {("UC-LCP-037", LOAN_RULE_VERSION, "acceptance"), ("loan-callback-samples", "1.0", "events")}
        pins = {(a["assetId"], a["revisionId"], a["sectionId"]): a for a in room["configuration"]["assets"]}
        if not required <= pins.keys():
            raise HTTPException(409, detail="ROOM_ASSET_NOT_BOUND")
        selected = [pins[k] for k in sorted(required)]
        citation["configurationVersion"] = room["configurationVersion"]
        citation["assets"] = [{k: a[k] for k in ("assetId", "revisionId", "sectionId")} for a in selected]
        return {"citation": citation, "content": "\n".join(a["body"] for a in selected)}

    def routes(self):
        projects = "/api/superagent/v1/workbench/projects/{room_id}"
        return (
            HTTPRouteContribution("/workbench/room", self.room),
            HTTPRouteContribution("/workbench/messages", self.message, ("POST",)),
            HTTPRouteContribution("/workbench/decisions", self.ruling, ("POST",)),
            HTTPRouteContribution("/api/superagent/v1/workbench/projects", self.project_rooms, ("GET", "POST")),
            HTTPRouteContribution("/api/superagent/v1/workbench/projects/{room_id}", self.project_room),
            HTTPRouteContribution("/api/superagent/v1/workbench/projects/{room_id}/history", self.project_room_history),
            HTTPRouteContribution(projects + "/tickets/{ticket_id}/deliverables/{version}", self.deliverable),
            *self.loan_callbacks.routes(projects + "/tickets/{ticket_id}/deliverables/{version}"),
            HTTPRouteContribution(projects + "/checklists", self.checklists, ("POST",)),
            HTTPRouteContribution(projects + "/receipts", self._receipt_route(self.receipts), ("GET", "POST")),
            HTTPRouteContribution(projects + "/personal-trials", self._receipt_route(self.personal_trial), ("POST",)),
            HTTPRouteContribution(projects + "/personal-result-shares", self._receipt_route(self.share_summary), ("POST",)),
            HTTPRouteContribution(projects + "/route", self._receipt_route(self.room_route), ("POST",)),
            HTTPRouteContribution(projects + "/receipt-candidates", self._receipt_route(self.receipt_candidates)),
            HTTPRouteContribution(projects + "/receipts/{receipt_id}/access", self._receipt_route(self.receipt_access), ("POST",)),
            HTTPRouteContribution(projects + "/receipts/{receipt_id}/history", self._receipt_route(self.receipt_history)),
            HTTPRouteContribution("/api/superagent/v1/workbench/projects/{room_id}/{action}", self.project_room_action, ("POST",)),
            HTTPRouteContribution("/api/superagent/v1/workbench/topics/{topic_id}/group", self.group, ("GET", "POST")),
            HTTPRouteContribution("/api/superagent/v1/workbench/topics/{topic_id}/team", self.team),
        )

    def snapshot(self, entry, owner):
        ticket = entry.get("ticket") or {}
        report = ticket.get("report") or {}
        attention = ticket.get("attention")
        if attention and report.get("at"):
            ticket["attention"] = {**attention, "at": report["at"]}
        approval = self.tickets.plugin.service.interaction(ticket.get("id"), owner)
        messages = [dict(message, kind="human", by="human") for message in entry["messages"]]
        messages.sort(key=lambda message: message["at"])
        ruling_open = bool(attention and not approval and report.get("state") == "blocked"
                           and (entry.get("citation") or {}).get("assetId")
                           and not entry.get("ruling") and not ticket.get("ended"))
        status = entry["status"]
        if ticket.get("uncertain") or status == "uncertain":
            phase = "failed"
        elif ticket.get("ended", {}).get("by") == "human":
            phase = "ended"
        elif ruling_open:
            phase = "awaiting_decision"
        elif approval or (ticket.get("session_id") and ticket.get("stage", {}).get("stage") == "working"
                          and report.get("state") in (None, "waiting", "progress")):
            phase = "working"
        else:
            phase = {"ready": "ready", "blocked": "failed", "failed": "failed"}.get(
                report.get("state"), "ended" if status == "ignore" else "routing",
            )
        dispatch = {}
        if entry.get("roomId"):
            own_reports = entry.get("reports", [])
            latest = max(own_reports, key=lambda item: item["at"], default={})
            dispatch["groupDispatch"] = {
                "roomId": entry["roomId"], "actor": owner, "action": status,
                "state": latest.get("state"), "summary": latest.get("summary"),
            }
        artifact = None
        reports = entry.get("reports", [])
        if not reports and report.get("summary") and report.get("at") and report.get("state") != "progress":
            reports = [{"id": f"{ticket['id']}:{report['at']}", **report}]
        for index, item in enumerate(reports):
            text = item["summary"]
            if index == len(reports) - 1:
                url = f"/workbench/#{entry['id']}"
                artifact = {"url": url, "text": text, "citation": entry.get("citation")}
                if ticket.get("trialRoom") and item.get("state") == "ready" and item in entry.get("reports", []):
                    artifact["share"] = {"roomId": ticket["trialRoom"], "operationId": item["id"],
                                         "version": item["at"], "actor": owner}
                text = f"{text}\n{url}"
            messages.append({"id": item["id"], "text": text, "at": item["at"], "kind": "reply", "by": "小需",
                             "expertId": item.get("expertId"), **({"groupReply": item["groupReply"]} if item.get("groupReply") else {})})
        if status == "ignore" and entry.get("route"):
            messages.append({"id": f"{entry['id']}:ignore", "text": entry["route"]["reason"],
                             "at": messages[-1]["at"], "kind": "reply", "by": "小需"})
        messages = [messages[0], *sorted(messages[1:], key=lambda message: message["at"])]
        return {
            "id": entry["id"], "phase": phase, "messages": messages,
            "ticket": ticket or None, "sessionId": ticket.get("session_id"),
            "uncertain": ticket.get("uncertain", False), "pendingApproval": bool(approval),
            "stopped": ticket.get("ended", {}).get("by") == "human",
            "reads": [entry["citation"]] if entry.get("citation") else [],
            "artifact": artifact, "citation": entry.get("citation"),
            "businessDecision": ruling_open, **dispatch,
            "direct": bool(ticket.get("expertId") or ticket.get("executionMode") == "team"),
        }

    async def _archive_assets(self, owner, room_id=None):
        arguments = {"room_id": room_id} if room_id else {}
        archives = await self.tickets._call("workbench_room_archives", owner, **arguments)
        return [
            {"id": ARCHIVE_PREFIX + room["id"], "name": room["title"] + " · 验收归档",
             "projectId": PROJECT, "owner": room["owner"],
             "description": f"联合贷演练的 {len(room['sections'])} 张已验收工单。",
             "simulation": True, "revisions": [{
                 "id": "archive-v1", "publishedAt": room["archived"]["at"],
                 "source": {"label": "协作室验收版本", "roomId": room["id"]},
                 "sections": [{**section, "id": section["ticketId"]} for section in room["sections"]],
             }]}
            for room in archives
        ]

    async def _asset_section(self, owner, reference):
        asset_id = reference.get("assetId")
        if not asset_id or not asset_id.startswith(ARCHIVE_PREFIX):
            return self.catalog.section(reference)
        archives = await self._archive_assets(owner, asset_id.removeprefix(ARCHIVE_PREFIX))
        if not archives or reference.get("revisionId") != "archive-v1":
            raise HTTPException(404, detail="ASSET_VERSION_NOT_FOUND")
        revision = archives[0]["revisions"][0]
        section = next((item for item in revision["sections"] if reference.get("sectionId") == item["id"]), None)
        if not section:
            raise HTTPException(404, detail="ASSET_VERSION_NOT_FOUND")
        accepted = {key: section[key] for key in ("ticketId", "artifactVersion", "signedBy", "signedAt", "rule", "prerequisites")
                    if key in section}
        return {**reference, **accepted, "assetName": archives[0]["name"], "title": section["title"],
                "body": section["body"], "source": {**revision["source"], "ref": section["sourceVersion"]}}

    async def room(self, request: Request):
        owner = await self._room_actor(request)
        query = request.query_params
        view = query.get("view")
        if view == "catalog":
            directory = self.catalog.directory()
            archives = await self._archive_assets(owner)
            for asset in archives:
                for section in asset["revisions"][0]["sections"]:
                    section.pop("body")
            directory["assets"].extend(archives)
            configured = self.tickets.plugin.settings.get("expert_skills", {})
            for expert in directory["experts"]:
                expert_id = expert["id"]
                skills = configured.get(expert_id, ())
                expert["executable"] = bool(skills) and (expert_id != PM_ID or PM_ANALYSIS_SKILL in skills)
            directory["nativeTeam"] = self.tickets.plugin.settings.get("native_team", False)
            directory["nativeGroup"] = bool(directory["nativeTeam"] and self.tickets.plugin.settings.get("group_experts"))
            for expert in directory["experts"]:
                expert["groupEligible"] = expert["id"] in self.tickets.plugin.settings.get("group_experts", {})
            return directory
        if view == "asset":
            return await self._asset_section(owner, {"assetId": query.get("asset"), "revisionId": query.get("revision"),
                                                     "sectionId": query.get("section")})
        if view == "use-case":
            return self.catalog.use_case(query.get("case"))
        if query.get("project", PROJECT) != PROJECT:
            return []
        topic = query.get("id")
        entries = await self.tickets._call("workbench_topics", owner, topic_id=topic) if topic \
            else await self.tickets._call("workbench_topics", owner)
        if topic and not entries:
            raise HTTPException(404, detail="NOT_FOUND")
        items = [self.snapshot(item, owner) for item in entries]
        return items[0] if topic else items

    async def message(self, request: Request):
        owner = await self.tickets._owner(request)
        data = await self.tickets._body(request, WorkbenchInput)
        if data.projectId != PROJECT:
            raise HTTPException(400, detail="PROJECT_NOT_ALLOWED")
        topic = str(data.threadId or data.id)
        if data.mention:
            if not data.threadId or data.expertId or data.delivery:
                raise HTTPException(400, detail="INVALID_GROUP_MENTION")
            group = await self._team_session(owner, topic, group=True, write=True)
            info = await self._platform(self.tickets.plugin.executor.group_info(owner, group))
            if not any(member["member_name"] == data.mention for member in info.get("members", [])):
                raise HTTPException(400, detail="GROUP_MEMBER_NOT_FOUND")
        section = await self._asset_section(owner, data.asset.model_dump()) if data.asset else None
        return await self.tickets._call("workbench_message", owner, operation_id=str(data.id),
                                        topic_id=topic, is_follow=data.threadId is not None,
                                        text=data.text, **({"mention": data.mention} if data.mention else {}),
                                        **self.execution(data), **self.catalog.evidence(data, section))

    async def _team_session(self, owner, topic, *, group=False, write=False):
        entries = await self.tickets._call("workbench_topics", owner, topic_id=topic)
        ticket = (entries[0].get("ticket") or {}) if entries else {}
        if ticket.get("executionMode") != "team" or not ticket.get("session_id") or (group and not ticket.get("group")):
            raise HTTPException(404, detail="GROUP_NOT_FOUND")
        if write and (ticket.get("uncertain") or (ticket.get("ended") or {}).get("by") == "human"):
            raise HTTPException(409, detail="GROUP_EXECUTION_UNAVAILABLE")
        return ticket["session_id"]

    @staticmethod
    async def _platform(coroutine):
        try:
            return await coroutine
        except PlatformExecutionError as error:
            status = {"NOT_FOUND": 404, "FORBIDDEN": 403, "BAD_REQUEST": 400, "CONFLICT": 409,
                      "ALREADY_EXISTS": 409, "GROUP_RESTART_REQUIRED": 409,
                      "OBSERVED_CURSOR_EXPIRED": 409, "OBSERVED_HISTORY_UNAVAILABLE": 503}.get(str(error), 502)
            raise HTTPException(status, detail=str(error)) from None
        except TimeoutError:
            raise HTTPException(504, detail="PLATFORM_TIMEOUT") from None

    async def team(self, request: Request):
        owner = await self.tickets._owner(request)
        session = await self._team_session(owner, request.path_params["topic_id"])
        return await self._platform(self.tickets.plugin.executor.team_snapshot(owner, session))

    async def group(self, request: Request):
        owner = await self.tickets._owner(request)
        try:
            topic = str(UUID(request.path_params["topic_id"]))
        except ValueError:
            raise HTTPException(400, detail="BAD_REQUEST") from None
        session = await self._team_session(owner, topic, group=True, write=request.method != "GET")
        executor = self.tickets.plugin.executor
        if request.method == "GET":
            if request.query_params.get("view") == "history":
                try:
                    offset = int(request.query_params.get("offset", "0"))
                except ValueError:
                    raise HTTPException(400, detail="BAD_REQUEST") from None
                if not 0 <= offset <= 1_000_000:
                    raise HTTPException(400, detail="BAD_REQUEST")
                return await self._platform(executor.group_history(owner, session, offset))
            return await self._platform(executor.group_info(owner, session))
        data = await self.tickets._body(request, GroupInvitation)
        member = self.tickets.plugin.settings.get("group_experts", {}).get(data.expertId)
        if not member:
            raise HTTPException(400, detail="EXPERT_NOT_CONFIGURED")
        return await self._platform(executor.add_group_member(owner, session, str(data.id), member))

    async def _room_actor(self, request: Request):
        owner = await self.tickets._owner(request)
        expected = request.headers.get("x-workbench-actor")
        if expected is not None and unquote(expected) != owner:
            raise HTTPException(403, detail="ACCOUNT_CHANGED")
        return owner

    async def _monthly_member_names(self, owner):
        principal = current_account()
        if principal is None or principal.user_id != owner:
            return None
        lookup = getattr(principal.accounts, "members", None)
        if not callable(lookup):
            return None
        try:
            accounts = await asyncio.to_thread(lookup, principal.token)
        except PermissionError:
            raise HTTPException(401, detail="AUTHENTICATION_REQUIRED") from None
        except (OSError, RuntimeError):
            raise HTTPException(503, detail="MEMBER_DIRECTORY_UNAVAILABLE") from None
        allowed = set(self.tickets.plugin.settings["members"])
        return {entry["user_id"]: entry["username"] for entry in accounts if entry["user_id"] in allowed}

    async def project_rooms(self, request: Request):
        owner = await self._room_actor(request)
        settings = self.tickets.plugin.settings
        if request.method == "GET":
            if request.query_params.get("view") == "setup":
                return monthly.setup_catalog(self.catalog, settings, owner, await self._monthly_member_names(owner))
            try:
                query = monthly.RoomList.model_validate(dict(request.query_params))
            except ValidationError:
                raise HTTPException(400, detail="BAD_REQUEST") from None
            rooms = await self.tickets._call("workbench_rooms", owner, **query.model_dump(exclude_defaults=True))
            for room in rooms:
                if self._checklists_enabled(room["id"]):
                    room["checklistsEnabled"] = True
                    room["executionTemplatesEnabled"] = room["id"] in self.tickets.plugin.settings.get("execution_template_rooms", ())
            return rooms
        data = await self.tickets._body(request, ProjectRoomInput)
        title = data.title.strip()
        if not title:
            raise HTTPException(400, detail="ROOM_TITLE_REQUIRED")
        if data.productLineId is None and data.month is None and data.configuration is None:
            return await self.tickets._call("workbench_room_create", owner, operation_id=str(data.id),
                                            project=settings["project_id"], title=title)
        if not data.configuration or not data.month or data.productLineId not in {
                line["id"] for line in monthly.product_lines(settings)}:
            raise HTTPException(400, detail="INVALID_MONTHLY_ROOM")
        return await self._configure_monthly(request, owner, data.id, data.configuration, title=title,
                                             productLineId=data.productLineId, month=data.month)

    async def _configure_monthly(self, request, owner, operation, selection, **fields):
        settings = self.tickets.plugin.settings
        configuration = monthly.normalize_configuration(self.catalog, settings, owner, selection,
                                                        await self._monthly_member_names(owner))
        proposed = await self.tickets._call("workbench_room_reserve", owner, operation_id=str(operation),
                                            configuration=configuration, **fields)
        if proposed["completed"]:
            return proposed["room"]
        room = proposed["room"]
        receipt = await prepare_room_runtime(self.tickets.plugin, owner, room)
        if await self._room_actor(request) != owner:
            raise HTTPException(403, detail="ACCOUNT_CHANGED")
        return await self.tickets._call("workbench_room_apply", owner, room_id=room["id"],
                                        operation_id=str(operation), receipt=receipt)

    def _checklists_enabled(self, room_id):
        return room_id in self.tickets.plugin.settings.get("checklist_rooms", ())

    async def checklists(self, request: Request):
        actor = await self._room_actor(request)
        room_id = request.path_params["room_id"]
        if not self._checklists_enabled(room_id):
            raise HTTPException(404, detail="NOT_FOUND")
        body = await self.tickets._body(request, ChecklistCommand)
        if body.action in {"define_template", "list_templates", "preview_template", "confirm_template", "resume_template"}:
            if room_id not in self.tickets.plugin.settings.get("execution_template_rooms", ()):
                raise HTTPException(404, detail="NOT_FOUND")

        async def call(action, data):
            return await self.tickets._call("workbench_room_checklist", actor, room_id=room_id, action=action, data=data)

        if body.action == "define_template":
            definition = body.data.get("definition")
            steps = definition.get("steps") if isinstance(definition, dict) else None
            if isinstance(steps, list) and any(isinstance(step, dict) for step in steps):
                if room_id not in self.tickets.plugin.settings.get("native_team_rooms", ()):
                    raise HTTPException(400, detail="TEAM_DISPATCH_NOT_AVAILABLE")
        if body.action in {"stage_approve", "stage_return", "stage_continue"}:
            if room_id not in self.tickets.plugin.settings.get("native_team_rooms", ()):
                raise HTTPException(404, detail="NOT_FOUND")

        if body.action in {"confirm_template", "resume_template"}:
            fields = await call("prepare_template", body.data) if body.action == "confirm_template" else body.data
            draft = {"id": fields.get("id")}
            intent = await call("template_launch_context", draft)
            if "execution" in intent:
                target = intent["execution"]
                binding = {}
                if target["mode"] == "team":
                    execution = self.team_execution(room_id=room_id)
                elif target.get("expertId"):
                    room = await self.tickets._call("workbench_room", actor, room_id=room_id, include_messages=False)
                    execution = self.room_execution(room, target["expertId"])
                    if not execution["expert"]["skills"]:
                        raise HTTPException(409, detail="ROOM_EXPERT_SKILL_NOT_BOUND")
                    if room.get("configurationVersion"):
                        binding["configuration_version"] = room["configurationVersion"]
                else:
                    execution = {"mode": "single"}
                if await self._room_actor(request) != actor:
                    raise HTTPException(403, detail="ACCOUNT_CHANGED")
                if not self._checklists_enabled(room_id) or room_id not in self.tickets.plugin.settings.get("execution_template_rooms", ()):
                    raise HTTPException(404, detail="NOT_FOUND")
                result = await self.tickets._call("workbench_room_checklist", actor, room_id=room_id,
                                                  action="send_template", data=draft, execution=execution, **binding)
            else:
                result = intent
        elif body.action == "suggest":
            source = await call("source", body.data)
            router = self.tickets.plugin.service.router
            if not hasattr(router, "suggest_checklist"):
                raise HTTPException(503, detail="CHECKLIST_MODEL_UNAVAILABLE")
            try:
                result = await router.suggest_checklist(source["excerpt"])
            except (RuntimeError, ValueError, TimeoutError) as exc:
                raise HTTPException(503, detail="CHECKLIST_MODEL_UNAVAILABLE") from exc
            if await self._room_actor(request) != actor or not self._checklists_enabled(room_id):
                raise HTTPException(404, detail="NOT_FOUND")
            await call("source", body.data)
        else:
            data = body.data
            if body.action == "list" and room_id not in self.tickets.plugin.settings.get("checklist_recommendation_rooms", ()):
                data = {}
            result = await call(body.action, data)
            if body.action == "list" and room_id not in self.tickets.plugin.settings.get("execution_template_rooms", ()):
                for draft in result.get("drafts", ()):
                    if draft.get("reviewReport"):
                        draft["reviewReport"].pop("executor", None)
        return JSONResponse(result, headers={"Cache-Control": "private, no-store", "Vary": "Cookie"})

    async def project_room(self, request: Request):
        owner = await self._room_actor(request)
        include_messages = request.query_params.get("includeMessages", "true")
        if include_messages not in {"true", "false"}:
            raise HTTPException(400, detail="BAD_REQUEST")
        room_id = request.path_params["room_id"]
        result = await self.tickets._call("workbench_room", owner, room_id=room_id, include_messages=include_messages == "true")
        if self._checklists_enabled(room_id):
            result["checklistsEnabled"] = True
            result["nativeTeamEnabled"] = room_id in self.tickets.plugin.settings.get("native_team_rooms", ())
            result["executionTemplatesEnabled"] = room_id in self.tickets.plugin.settings.get("execution_template_rooms", ())
        return result

    async def deliverable(self, request: Request):
        owner = await self._room_actor(request)
        document = await self.tickets._call("workbench_room_deliverable", owner, room_id=request.path_params["room_id"],
                                            ticket_id=request.path_params["ticket_id"], version=request.path_params["version"])
        return JSONResponse(document, headers={"Cache-Control": "private, no-store", "Vary": "Cookie"})

    async def project_room_history(self, request: Request):
        owner = await self._room_actor(request)
        try:
            page = ProjectRoomHistory.model_validate(dict(request.query_params))
        except ValidationError:
            raise HTTPException(400, detail="BAD_REQUEST") from None
        return await self.tickets._call("workbench_room_history", owner, room_id=request.path_params["room_id"],
                                        after=page.after, limit=page.limit)

    def _receipts_enabled(self, room_id):
        return room_id in self.tickets.plugin.settings.get("worker_receipt_rooms", ())

    def _trial_enabled(self, room_id):
        return room_id in self.tickets.plugin.settings.get("scoped_trial_rooms", ())

    def _receipt_route(self, handler):
        async def endpoint(request: Request):
            headers = {"Cache-Control": "private, no-store"}
            try:
                actor = await self._room_actor(request)
                room_id = request.path_params["room_id"]
                if handler in (self.personal_trial, self.room_route, self.share_summary) and not self._trial_enabled(room_id):
                    raise HTTPException(404, detail="NOT_FOUND")
                if not self._receipts_enabled(room_id):
                    if handler != self.receipts or request.method != "GET":
                        raise HTTPException(404, detail="NOT_FOUND")
                    await self.tickets._call("workbench_room", actor, room_id=room_id, include_messages=False)
                    result = {"enabled": False, "canPublish": False, "receipts": [], "nextCursor": None}
                else:
                    result = await handler(request, actor, room_id)
                    if room_id not in self.tickets.plugin.settings.get("execution_template_rooms", ()):
                        for receipt in result.get("receipts", ()):
                            receipt.pop("executor", None)
                        if result.get("receipt"):
                            result["receipt"].pop("executor", None)
            except HTTPException as error:
                error.headers = {**(error.headers or {}), **headers}
                raise
            return JSONResponse(result, headers=headers)
        return endpoint

    @staticmethod
    def _receipt_query(request, schema):
        try:
            return schema.model_validate(dict(request.query_params))
        except ValidationError:
            raise HTTPException(400, detail="BAD_REQUEST") from None

    async def receipts(self, request, actor, room_id):
        if request.method == "POST":
            data = await self.tickets._body(request, ReceiptSelection)
            return await self.tickets._call("workbench_room_publish", actor, room_id=room_id,
                                            ticket_id=data.ticketId, operation_id=data.operationId)
        page = self._receipt_query(request, ReceiptListPage)
        result = await self.tickets._call("workbench_room_receipts", actor, room_id=room_id,
                                          **page.model_dump(exclude_none=True))
        return {**result, "enabled": True, "trialEnabled": self._trial_enabled(room_id)}

    async def personal_trial(self, request, actor, room_id):
        data = await self.tickets._body(request, PersonalTrial)
        execution = self.execution(WorkbenchInput(id=data.id, projectId=PROJECT, text=data.text, expertId=data.expertId))
        return await self.tickets._call("workbench_room_personal_trial", actor, room_id=room_id,
                                        operation_id=str(data.id), receipt_id=data.receiptId, version=data.version,
                                        excerpt=data.excerpt, text=data.text, **execution)

    async def share_summary(self, request, actor, room_id):
        data = await self.tickets._body(request, PersonalSummary)
        return await self.tickets._call("workbench_room_share_summary", actor, room_id=room_id,
                                        operation_id=data.operationId, version=data.version, summary=data.summary)

    async def room_route(self, request, actor, room_id):
        data = await self.tickets._body(request, RoomRoute)
        return await self.tickets._call("workbench_room_route", actor, room_id=room_id,
                                        operation_id=str(data.id), text=data.text,
                                        **({"scoped_workspace": True} if self._checklists_enabled(room_id) else {}),
                                        **self.execution(WorkbenchInput(id=data.id, projectId=PROJECT,
                                                                       text=data.text, expertId=data.expertId)))

    async def receipt_candidates(self, request, actor, room_id):
        page = self._receipt_query(request, ReceiptListPage)
        return await self.tickets._call("workbench_room_receipt_candidates", actor, room_id=room_id,
                                        **page.model_dump(exclude_none=True))

    async def receipt_access(self, request, actor, room_id):
        data = await self.tickets._body(request, ReceiptAccess)
        return await self.tickets._call("workbench_room_access", actor, room_id=room_id,
                                        receipt_id=request.path_params["receipt_id"], viewer_id=data.memberId,
                                        enabled=data.granted, command_id=str(data.commandId),
                                        expected_version=data.expectedVersion)

    async def receipt_history(self, request, viewer, room_id):
        page = self._receipt_query(request, ReceiptHistoryPage)
        locator = {"room_id": room_id, "receipt_id": request.path_params["receipt_id"]}
        expected = {"expected_version": page.grantVersion} if page.grantVersion is not None else {}
        binding = await self.tickets._call("workbench_room_resolve", viewer, **locator, **expected)
        settings = self.tickets.plugin.settings
        if binding["projectId"] != settings["project_id"] or binding["owner"] not in settings["members"]:
            raise HTTPException(403, detail="FORBIDDEN")
        runtime_project = binding.get("runtimeProject") if room_id in settings.get("execution_template_rooms", ()) else None
        result = await self._platform(self.tickets.plugin.executor.worker_history(
            viewer, binding["owner"], binding["sessionId"], grant_id=binding["authorizationVersion"],
            cursor=page.cursor, limit=page.limit, runtime_project=runtime_project,
        ))
        if await self._room_actor(request) != viewer or not self._receipts_enabled(room_id):
            raise HTTPException(403, detail="FORBIDDEN")
        verified = await self.tickets._call("workbench_room_resolve", viewer, **locator,
                                            expected_version=binding["authorizationVersion"])
        current_settings = self.tickets.plugin.settings
        if (binding != verified or verified["projectId"] != current_settings["project_id"]
                or verified["owner"] not in current_settings["members"]):
            raise HTTPException(403, detail="FORBIDDEN")
        return {"records": result["records"], "nextCursor": result["nextCursor"], "hasMore": result["hasMore"],
                "grantVersion": verified["authorizationVersion"]}

    async def project_room_action(self, request: Request):
        owner = await self._room_actor(request)
        room_id = request.path_params["room_id"]
        action = request.path_params["action"]
        if action == "configuration":
            update = await self.tickets._body(request, monthly.Update)
            return await self._configure_monthly(request, owner, update.id, update.configuration,
                                                 room_id=room_id, expected_version=update.expectedVersion)
        if action == "message":
            data = await self.tickets._body(request, ProjectRoomMessage)
            return await self.tickets._call("workbench_room_message", owner, room_id=room_id,
                                            operation_id=str(data.id), text=data.text, mentions=data.mentions)
        if action == "read":
            data = await self.tickets._body(request, ProjectRoomRead)
            return await self.tickets._call("workbench_room_read", owner, room_id=room_id, seq=data.seq)
        if action == "members":
            data = await self.tickets._body(request, ProjectRoomMember)
            return await self.tickets._call("workbench_room_members", owner, room_id=room_id,
                                            member=data.model_dump(exclude_none=True))
        if action == "decide":
            data = await self.tickets._body(request, ProjectRoomDecision)
            return await self.tickets._call("workbench_room_decide", owner, room_id=room_id, choice=data.choice)
        if action == "accept":
            data = await self.tickets._body(request, ProjectRoomAcceptance)
            return await self.tickets._call("workbench_room_accept", owner, room_id=room_id,
                                            ticket_id=data.ticketId, version=data.version,
                                            **({"artifact_version": data.artifactVersion} if data.artifactVersion else {}))
        if action == "pm-request":
            data = await self.tickets._body(request, ProductManagerTurn)
            return await self.tickets._call("workbench_room_pm_request", owner, room_id=room_id,
                                            operation_id=str(data.id), text=data.text)
        if action in {"pm-start", "pm-followup"}:
            start = action == "pm-start"
            data = await self.tickets._body(request, StartManagerTurn if start else ProductManagerTurn)
            room = await self.tickets._call("workbench_room", owner, room_id=room_id)
            if room["owner"] != owner:
                raise HTTPException(403, detail="FORBIDDEN")
            options = {}
            if room.get("configurationVersion"):
                options["configuration_version"] = room["configurationVersion"]
            pm = room.get("pm") or {}
            if not start and pm.get("state") == "uncertain" and pm.get("failedStartCandidate"):
                from gateway.extensions.superagent.room_runtime import confirm_failed_pm_start
                models = getattr(self.tickets.plugin.service, "worker_models", None)
                if not models or not models.granted(owner, room_id):
                    raise HTTPException(409, "EXECUTION_UNCERTAIN")
                options["failed_start"] = await confirm_failed_pm_start(self.tickets.plugin, owner, room_id, pm)
            if start:
                options["execution"] = self.room_execution(room, PM_ID)
                facts = self.loan_evidence(room)
                facts["content"] += PM_LOAN_CONTRACT
                if room.get("configurationVersion"):
                    facts["content"] += " 本房间可分派的专家：" + "、".join(
                        e["id"] for e in room["configuration"]["experts"] if e["id"] != PM_ID and e["skills"]
                    )
                options["evidence"] = facts
                if data.requestId:
                    options["request_id"] = data.requestId
            method = "workbench_room_pm_start" if start else "workbench_room_pm_followup"
            return await self.tickets._call(method, owner, room_id=room_id, operation_id=str(data.id),
                                            text=data.text, **options)
        if action == "pm-plan":
            return await self.tickets._call("workbench_room_pm_plan", owner, room_id=room_id)
        if action == "split":
            data = await self.tickets._body(request, RoomSplit, allow_empty=True)
            room = await self.tickets._call("workbench_room", owner, room_id=room_id)
            if room["owner"] != owner:
                raise HTTPException(403, detail="FORBIDDEN")
            pm_plan = room.get("pm")
            if pm_plan and not data.pmVersion:
                raise HTTPException(409, detail="PM_PLAN_VERSION_REQUIRED")
            decision = room.get("decision")
            if not decision:
                raise HTTPException(409, detail="ROOM_DECISION_REQUIRED")
            notice = "通知次数依次为1、1、2。" if decision["choice"] == "partial_notice" else "通知次数依次为0、0、1。"
            options = {}
            if self._checklists_enabled(room_id):
                options["checklists_enabled"] = True
            if room.get("configurationVersion"):
                options["configuration_version"] = room["configurationVersion"]
            if room.get("tickets"):
                if data.pmVersion:
                    return await self.tickets._call("workbench_room_split", owner, room_id=room_id,
                                                    pm_version=data.pmVersion, **options)
                return room["tickets"]
            evidence = self.loan_evidence(room)
            if not room.get("configurationVersion"):
                evidence["content"] = LOAN_SCENARIO
            evidence["content"] += notice
            if options:
                runtime = await self.tickets._call("workbench_room_runtime", owner, room_id=room_id)
                await verify_room_runtime(self.tickets.plugin, owner, runtime["room"], runtime["receipt"])
                if runtime["room"]["configurationVersion"] != room["configurationVersion"]:
                    raise HTTPException(409, detail="STALE_INTERACTION")
            if data.pmVersion:
                items = ((pm_plan or {}).get("plan") or {}).get("items", [])
                executions = {item["expertId"]: self.room_execution(room, item["expertId"]) for item in items}
                return await self.tickets._call("workbench_room_split", owner, room_id=room_id,
                                                pm_version=data.pmVersion, executions=executions, evidence=evidence, **options)
            drafts = [{"title": title, "text": work, "evidence": evidence,
                       "execution": self.room_execution(room, expert)} for title, expert, work in LOAN_DRAFTS]
            return await self.tickets._call("workbench_room_split", owner, room_id=room_id, drafts=drafts, **options)
        raise HTTPException(404, detail="NOT_FOUND")

    async def ruling(self, request: Request):
        owner = await self.tickets._owner(request)
        data = await self.tickets._body(request, Ruling)
        choices = {"published": "采纳已发布规则", "exception": "保留项目例外"}
        if data.choice not in choices:
            raise HTTPException(400, detail="INVALID_RULING")
        return await self.tickets._call(
            "workbench_ruling", owner, operation_id=str(data.id), topic_id=str(data.threadId),
            ticket_id=data.ticketId, attention_id=data.attentionId,
            choice=data.choice, text=f"用户人工裁定：{choices[data.choice]}。沿用本话题的证据继续完成任务。",
        )
