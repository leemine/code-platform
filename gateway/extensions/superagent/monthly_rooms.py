"""Authenticated configuration catalog for product-line monthly Workbench rooms."""

from __future__ import annotations

from copy import deepcopy
from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

Key = Annotated[str, Field(min_length=1, max_length=160)]
Month = Annotated[str, Field(pattern=r"^[0-9]{4}-(0[1-9]|1[0-2])$")]
PM_EXPERT = {
    "id": "w-pm", "key": "product-decision-expert@1.0.0", "name": "中文产品决策专家", "title": "产品经理",
    "short": "产", "color": "#386750", "desc": "澄清业务口径，并按验收条件拆解工单。", "readsAsset": True,
    "procedure": "使用产品决策模板及绑定的需求分析技能，区分已知事实、待裁定问题和验收标准。",
}
PM_TEMPLATE = "product-decision-expert"
PM_BUILTIN = "product-decision-agent"
PM_ANALYSIS = "aet-req-analysis"


ARCH_TEMPLATE = "loan-solution-architect"
ARCH_EXPERT = {
    "id": "w-architect", "key": ARCH_TEMPLATE + "@1.0.0", "name": "架构师", "title": "架构师",
    "short": "架", "color": "#355b85", "desc": "编写与业务裁定及用例一致的概要设计。",
    "readsAsset": True, "procedure": "根据前置用例和正式裁定，交付去重键、事务边界、通知条件与异常处理的概要设计。",
}


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AssetPin(StrictModel):
    assetId: Key
    revisionId: Key
    sectionId: Key


class Member(StrictModel):
    id: Key
    role: Literal["decider", "member"]


class ExpertSelection(StrictModel):
    id: Key
    skills: list[Key] = Field(max_length=32)


class Configuration(StrictModel):
    members: list[Member] = Field(max_length=40)
    experts: list[ExpertSelection] = Field(max_length=40)
    assets: list[AssetPin] = Field(max_length=80)


class Update(StrictModel):
    id: UUID
    expectedVersion: Key
    configuration: Configuration


class RoomList(StrictModel):
    productLineId: Key | None = None
    month: Month | None = None
    status: Literal["all", "active", "archived"] = "all"


def product_lines(settings: dict) -> list[dict]:
    return settings.get("room_product_lines", [{"id": "pl-credit", "name": "零售信贷产品线"}])


def loan_assets(scenario: str) -> list[dict]:
    entries = [
        ("UC-LCP-037", "联合贷放款与通知用例", "UC-LCP-037@1", "acceptance", scenario),
        ("loan-callback-samples", "三步回调样例", "1.0", "events",
         "三步回调样例 v1.0。A/CB-A-001 首次成功入账 60000 元，A/CB-A-001 重放不新增入账，"
         "B/CB-B-001 首次成功入账 60000 元。三步累计到账为 60000、60000、120000 元。"),
    ]
    return [
        {"id": ident, "name": title, "projectId": "pj-order", "demo": True, "simulation": True,
         "description": title, "revisions": [{"id": revision, "source": {"label": "联合贷演练资产", "ref": revision},
                                             "sections": [{"id": section, "title": title, "body": body}]}]}
        for ident, title, revision, section, body in entries
    ]


def setup_catalog(catalog, settings: dict, actor: str, names: dict | None = None) -> dict:
    configured = settings.get("expert_skills", {})
    experts = []
    for item in catalog.experts:
        ident = item["id"]
        external = sorted(set(configured.get(ident, [])))
        is_pm = ident == "w-pm"
        builtin = [PM_BUILTIN] if is_pm else []
        experts.append({
            "id": ident, "name": item["name"] if is_pm else item["title"],
            "template": PM_TEMPLATE if is_pm else ARCH_TEMPLATE if ident == "w-architect" else None, "profileVersion": item["key"],
            "skills": [{"id": name, "builtin": True} for name in builtin] +
                      [{"id": name, "builtin": False} for name in external if name not in builtin],
            "available": PM_ANALYSIS in external if is_pm else bool(external),
        })
    assets = []
    for asset in catalog.assets.values():
        if asset.get("projectId") not in {None, "pj-order", settings["project_id"]}:
            continue
        for revision in asset["revisions"]:
            for section in revision["sections"]:
                assets.append({"assetId": asset["id"], "revisionId": revision["id"], "sectionId": section["id"],
                               "title": section["title"], "assetName": asset["name"]})
    members = [{"id": member, "name": names[member] if names is not None else member}
               for member in settings["members"] if member != actor and (names is None or member in names)]
    return {"actor": actor, "actorName": (names or {}).get(actor, actor), "projectId": settings["project_id"],
            "productLines": product_lines(settings), "members": members,
            "experts": experts, "assets": assets}


def unique(values, key):
    result = {}
    for value in values:
        ident = key(value)
        if ident in result:
            raise HTTPException(400, detail="DUPLICATE_ROOM_SELECTION")
        result[ident] = value
    return result


def normalize_configuration(catalog, settings: dict, actor: str, selection: Configuration,
                            names: dict | None = None) -> dict:
    directory = setup_catalog(catalog, settings, actor, names)
    allowed_members = {item["id"] for item in directory["members"]}
    members = unique(selection.members, lambda item: item.id)
    if not members.keys() <= allowed_members:
        raise HTTPException(400, detail="MEMBER_NOT_IN_PROJECT")
    profiles = {item["id"]: item for item in directory["experts"]}
    raw = {item["id"]: item for item in catalog.experts}
    experts = []
    chosen = unique(selection.experts, lambda item: item.id)
    for ident, item in sorted(chosen.items()):
        profile = profiles.get(ident)
        if not profile or not profile["available"]:
            raise HTTPException(400, detail="EXPERT_NOT_CONFIGURED")
        allowed = {s["id"] for s in profile["skills"]}
        builtin = {s["id"] for s in profile["skills"] if s["builtin"]}
        skills = set(item.skills) | builtin
        if len(set(item.skills)) != len(item.skills) or not skills <= allowed:
            raise HTTPException(400, detail="EXPERT_SKILL_NOT_CONFIGURED")
        experts.append({"id": ident, "name": profile["name"], "template": profile["template"],
                        "profileVersion": profile["profileVersion"], "instructions": raw[ident]["procedure"],
                        "skills": sorted(skills), "builtinSkills": sorted(builtin)})
    allowed_assets = {(a["assetId"], a["revisionId"], a["sectionId"]) for a in directory["assets"]}
    pins = unique(selection.assets, lambda a: (a.assetId, a.revisionId, a.sectionId))
    if not pins.keys() <= allowed_assets:
        raise HTTPException(400, detail="ASSET_VERSION_NOT_FOUND")
    assets = [deepcopy(catalog.section(pins[key].model_dump())) for key in sorted(pins)]
    return {"members": [members[k].model_dump() for k in sorted(members)], "experts": experts, "assets": assets}
