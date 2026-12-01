"""Register the opt-in SuperAgent application with the existing Gateway."""

from __future__ import annotations

from functools import partial
from pathlib import Path
import re
import shutil

from filelock import FileLock

from gateway.common.config import get_config
from gateway.common.paths import get_root_dir
from gateway.common.work_mode import is_default_project_id
from gateway.extensions.sdk.application_plugin import (
    ApplicationPluginExtension,
    FrontendContribution,
)
from gateway.extensions.superagent.api import TicketAPI
from gateway.extensions.superagent.platform_executor import PlatformExecutor
from gateway.extensions.superagent.room_runtime import verify_ticket_runtime
from gateway.extensions.superagent.router_adapter import RouterAdapter
from gateway.extensions.superagent.service import TicketService
from gateway.extensions.superagent.sidecar import Sidecar


class SuperAgentPlugin(ApplicationPluginExtension):
    plugin_id = "superagent"

    def __init__(self, registry):
        self.registry = registry
        self.settings = {}
        self.executor = None
        self.service = None
        self.channel = None
        self.api = None
        self.lease = None

    async def initialize(self, config):
        settings = config.config.get("superagent")
        if settings is None:
            settings = get_config().get("superagent")
        self.settings = settings or {}
        if not self.is_enabled():
            return
        if is_default_project_id(self.settings.get("project_id")):
            raise ValueError("superagent.project_id must identify a registered Code project")
        members = self.settings.get("members")
        if not isinstance(members, list) or not members or not all(
            isinstance(member, str) and 0 < len(member) <= 160 and member.strip() == member
            for member in members
        ):
            raise ValueError("superagent.members must list authenticated project participants")
        lines = self.settings.get("room_product_lines", [{"id": "pl-credit", "name": "零售信贷产品线"}])
        if (not isinstance(lines, list) or not lines or len(lines) > 200 or not all(
                isinstance(line, dict) and set(line) == {"id", "name"}
                and all(isinstance(value, str) and 0 < len(value) <= 160 and value.strip() == value
                        for value in line.values()) for line in lines)
                or len({line["id"] for line in lines}) != len(lines)):
            raise ValueError("superagent.room_product_lines must list product lines with unique IDs and names")
        rooms = self.settings.get("worker_receipt_rooms", [])
        if not isinstance(rooms, list) or not all(
            isinstance(room, str) and re.fullmatch(r"[a-f0-9]{32}", room) for room in rooms
        ) or len(rooms) != len(set(rooms)):
            raise ValueError("superagent.worker_receipt_rooms must list unique room IDs")
        sources = self.settings.get("loan_callback_sources", {})
        if not isinstance(sources, dict) or not all(
            isinstance(room, str) and re.fullmatch(r"[a-f0-9]{32}", room)
            and isinstance(version, str) and re.fullmatch(r"[a-f0-9]{64}", version)
            for room, version in sources.items()
        ):
            raise ValueError("superagent.loan_callback_sources must map room IDs to signed prototype versions")
        review_rooms = self.settings.get("ticket_review_rooms", [])
        if (not isinstance(review_rooms, list) or not all(isinstance(room, str) and room in rooms for room in review_rooms)
                or len(set(review_rooms)) != len(review_rooms)):
            raise ValueError("superagent.ticket_review_rooms must list unique enabled receipt rooms")
        trial_rooms = self.settings.get("scoped_trial_rooms", [])
        if (not isinstance(trial_rooms, list) or not all(isinstance(room, str) and room in rooms for room in trial_rooms)
                or len(trial_rooms) != len(set(trial_rooms))):
            raise ValueError("superagent.scoped_trial_rooms must list unique enabled receipt rooms")
        checklists = self.settings.get("checklist_rooms", [])
        if (not isinstance(checklists, list) or not all(isinstance(room, str) and room in trial_rooms for room in checklists)
                or len(set(checklists)) != len(checklists)):
            raise ValueError("superagent.checklist_rooms must list unique enabled scoped trial rooms")
        templates = self.settings.get("execution_template_rooms", [])
        if (not isinstance(templates, list) or not all(isinstance(room, str) and room in checklists for room in templates)
                or len(set(templates)) != len(templates)):
            raise ValueError("superagent.execution_template_rooms must list unique enabled checklist rooms")
        team_rooms = self.settings.get("native_team_rooms", [])
        if (not isinstance(team_rooms, list) or not all(isinstance(room, str) and room in templates for room in team_rooms)
                or len(set(team_rooms)) != len(team_rooms)):
            raise ValueError("superagent.native_team_rooms must list unique execution template rooms")
        if team_rooms and (self.settings.get("team_provider", "harness") != "harness"
                           or not set(team_rooms).issubset((self.settings.get("worker_model") or {}).get("rooms", []))):
            raise ValueError("Native Team rooms require the harness provider and a scoped managed Worker model")
        recommendations = self.settings.get("checklist_recommendation_rooms", [])
        if (not isinstance(recommendations, list) or not all(isinstance(room, str) and room in checklists for room in recommendations)
                or len(set(recommendations)) != len(recommendations)):
            raise ValueError("superagent.checklist_recommendation_rooms must list unique checklist rooms")
        dispatch_mode = self.settings.get("team_dispatch_mode")
        if dispatch_mode not in (None, "autonomous", "scheduled"):
            raise ValueError("superagent.team_dispatch_mode must be autonomous or scheduled")
        skills = self.settings.get("expert_skills", {})
        if not isinstance(skills, dict) or not all(
            isinstance(names, list) and 0 < len(names) <= 16
            and all(isinstance(name, str) and 0 < len(name) <= 160 for name in names)
            for names in skills.values()
        ):
            raise ValueError("superagent.expert_skills must map expert IDs to installed skill names")
        group_experts = self.settings.get("group_experts", {})
        if not isinstance(group_experts, dict) or not all(
            isinstance(member, dict) and set(member) <= {"kind", "definition_id", "member_name", "display_name"}
            and member.get("kind") in {"expert", "expert_team"}
            and all(isinstance(member.get(key), str) and 0 < len(member[key]) <= 160
                    for key in ("definition_id", "member_name"))
            for member in group_experts.values()
        ):
            raise ValueError("superagent.group_experts must map expert IDs to native GroupService members")
        self.api = TicketAPI(self, self.settings.get("public_origin", ""))

    def is_enabled(self) -> bool:
        return self.settings.get("enabled") is True

    def account_authority(self):
        cloud = self.registry.get_application_plugin("cloud_workspace")
        return getattr(cloud, "authenticator", None)

    async def configure_services(self, services):
        if not self.is_enabled():
            return
        self.executor = PlatformExecutor(
            services.require_agent_client(), self.settings["project_id"], self.settings["model_selection"],
            self.settings.get("execution_provider", "opencode-direct"),
            team_provider=self.settings.get("team_provider", "harness"),
        )
        root = get_root_dir() / "superagent"
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        node = shutil.which(self.settings.get("node_executable", "node"))
        entry = self._get_extension_dir() / "orchestrator" / "dist" / "main.mjs"
        if not node or not entry.is_file():
            raise RuntimeError("Install the built SuperAgent plugin with Node.js 22.19+")
        self.lease = FileLock(root / "gateway.lock", timeout=0)
        self.lease.acquire()
        try:
            sidecar = Sidecar(entry, root / "tickets.sqlite", self.settings["members"], node,
                              review_rooms=tuple(self.settings.get("ticket_review_rooms", ())))
            router = RouterAdapter(root / "router", self.settings["router_model"])
            self.service = TicketService(sidecar, router, self.executor, account_authority=self.account_authority,
                                         room_guard=partial(verify_ticket_runtime, self))
            policy = self.settings.get("worker_model")
            if policy is not None:
                from gateway.extensions.superagent.worker_models import WorkerModels
                monthly = policy.get("monthly_rooms", [])
                if not isinstance(monthly, list) or not all(isinstance(room, str) and room for room in monthly):
                    raise ValueError("Invalid monthly Worker model rooms")
                allowed_rooms = set(self.settings.get("scoped_trial_rooms", [])) | set(monthly)
                if not isinstance(policy.get("rooms"), list) or not set(policy["rooms"]).issubset(allowed_rooms):
                    raise ValueError("Managed Worker models require scoped rooms")
                if "canary_actors" in policy:
                    actors = policy["canary_actors"]
                    if not isinstance(actors, list) or not all(actor in self.settings["members"] for actor in actors):
                        raise ValueError("Managed Worker canary actors must be project members")
                cloud = self.registry.get_application_plugin("cloud_workspace")
                self.service.worker_models = WorkerModels(policy, lambda: cloud.environments.store,
                                                         sidecar, self.settings["project_id"])
            self.service.native_team_rooms = frozenset(self.settings.get("native_team_rooms", ()))
            self.service.start()
        except BaseException:
            self.lease.release()
            self.lease = None
            raise

    def bind_web_channel(self, channel, services):
        del services
        self.channel = channel

    def http_routes(self):
        return self.api.routes() if self.api is not None else ()

    def frontend_contributions(self):
        pages = (
            FrontendContribution(id="superagent-panel", nav_key="app:superagent", title="SuperAgent",
                                 render_mode="iframe", entrypoint="panel.html", position=180),
            FrontendContribution(id="superagent-workbench", nav_key="app:superagent-workbench", title="Workbench",
                                 render_mode="iframe", entrypoint="workbench.html", position=181),
        )
        if self.settings.get("acceptance_page") is True:
            pages += (FrontendContribution(
                id="superagent-tickets", nav_key="app:superagent-acceptance", title="SuperAgent 验收",
                render_mode="iframe", entrypoint="index.html", position=182,
            ),)
        return pages

    async def shutdown(self):
        try:
            if self.service is not None:
                await self.service.close()
        finally:
            if self.lease is not None:
                self.lease.release()
            self.service = self.executor = self.lease = None


async def register_extensions(registry):
    plugin = SuperAgentPlugin(registry)
    registry.register_application_plugin(plugin)
    return [plugin]
