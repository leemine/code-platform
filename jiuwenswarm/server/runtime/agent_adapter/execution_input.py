"""Host-owned facts for an existing Facade execution, never a wire payload.

Native keeps its existing input path. External adapters opt in with a policy;
their native protocol checks and session/resource ownership remain local.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from gateway.common.model_selection import ModelSelection, ResolvedModel
from gateway.common.security.worker_permission import WORKER_PERMISSION_KEY, sign_full_access, verifies_full_access
from jiuwenswarm.common.adapter_capabilities import AdapterCapabilities

from .main_agent_role import MainAgentRole


def require_capability(adapter, name: str, *, declared_only: bool = False) -> None:
    capabilities = getattr(adapter, "capabilities", None)
    if not isinstance(capabilities, AdapterCapabilities):
        if not declared_only:
            return
        capabilities = AdapterCapabilities()
    if not getattr(capabilities, name):
        raise ValueError(f"provider_capability_unsupported: {name}")


def admit_equipment(adapter, params) -> None:
    capabilities = getattr(adapter, "capabilities", None)
    if isinstance(capabilities, AdapterCapabilities):
        selected = {name for name in ("agent_template_name", "plugin_names", "skills", "mcp") if params.get(name)}
        if selected - capabilities.equipment:
            raise ValueError("Provider does not support this equipment yet")


@dataclass(frozen=True)
class ExecutionInputPolicy:
    require_model: bool = True
    include_model_catalog: bool = False
    strip_agentos_max_tokens: bool = False
    catalog_settings_key: str | None = None
    bound_directory: str | None = None


@dataclass(frozen=True)
class SessionFacts:
    storage_dir: Path
    has_assistant_history: bool
    worker_permission_profile: str | None = None


@dataclass(frozen=True)
class ExecutionInput:
    request_id: str
    session_id: str
    directory: str | None
    session: SessionFacts
    model: ResolvedModel | None = field(repr=False)
    models: tuple[ResolvedModel, ...] = field(default=(), repr=False)
    model_settings: dict = field(default_factory=dict, repr=False)
    main_agent_role: MainAgentRole | None = field(default=None, repr=False)


def _worker_permission_profile(session_id: str, saved: dict) -> str | None:
    if WORKER_PERMISSION_KEY not in saved:
        return None
    if not verifies_full_access(
        saved[WORKER_PERMISSION_KEY], session_id, saved.get("user_id", ""),
        saved.get("project_id", ""), saved.get("execution_provider", ""),
    ):
        raise ValueError("Invalid application Worker permission binding")
    return "full_access"


def session_facts(session_id: str, *, active: bool = False, metadata: dict | None = None) -> SessionFacts:
    from jiuwenswarm.common.utils import get_agent_sessions_dir
    from jiuwenswarm.server.runtime.session.session_history import read_session_history_records
    from jiuwenswarm.server.runtime.session.session_metadata import get_session_metadata

    saved = metadata if metadata is not None else get_session_metadata(session_id, enable_writeback=False)
    history = False if active else any(
        row.get("role") == "assistant" and row.get("event_type") != "chat.request_completed"
        for row in read_session_history_records(session_id)
    )
    return SessionFacts(get_agent_sessions_dir(), history, _worker_permission_profile(session_id, saved))


def _worker_metadata(adapter, request, directory: Path) -> dict:
    from jiuwenswarm.server.runtime.session.session_metadata import get_session_metadata, patch_session_metadata

    sid = request.session_id or "default"
    saved = get_session_metadata(sid, enable_writeback=False)
    params = request.params or {}
    if WORKER_PERMISSION_KEY not in params and WORKER_PERMISSION_KEY not in saved:
        return saved

    require_capability(adapter, "worker_permission_profile", declared_only=True)
    project_dir = saved.get("project_dir")
    if not project_dir or Path(project_dir).resolve() != directory:
        raise ValueError("Application Worker must use its bound project directory")
    owner = saved.get("user_id", "")
    project_id = saved.get("project_id", "")
    provider = saved.get("execution_provider", "")
    query = params.get("query")
    if owner != request.user_id or not isinstance(query, str) or params.get("content", query) != query:
        raise ValueError("Invalid application Worker permission grant")
    if not verifies_full_access(
        params.get(WORKER_PERMISSION_KEY), sid, owner, project_id, provider,
        turn=(request.request_id, query),
    ):
        raise ValueError("Invalid application Worker permission grant")
    binding = sign_full_access(sid, owner, project_id, provider)
    if saved.get(WORKER_PERMISSION_KEY) != binding:
        saved = patch_session_metadata(sid, {WORKER_PERMISSION_KEY: binding})
    return saved


def request_defaults(*, model_client_config, model_config_obj, model_name,
                     strip_agentos_max_tokens=False):
    from jiuwenswarm.common.reasoning_injector import inject_reasoning_params
    values = inject_reasoning_params(
        model_client_config={**model_client_config, "model_name": model_name},
        model_config_obj=model_config_obj,
    )
    if strip_agentos_max_tokens and values.get("_source") == "agentos":
        values.pop("max_tokens", None)
    for key in ("model", "model_name", "_source", "context_window"):
        values.pop(key, None)
    return values


def model_resolver(catalog=None, *, strip_agentos_max_tokens=False):
    from functools import partial
    from jiuwenswarm.common.model_routing_registry import ModelSelectionResolver
    return ModelSelectionResolver(catalog, request_config_builder=partial(
        request_defaults, strip_agentos_max_tokens=strip_agentos_max_tokens))


def resolve_model(request, *, strip_agentos_max_tokens=False, catalog=None):
    from jiuwenswarm.common.model_routing_registry import ModelExecutionContext
    from jiuwenswarm.server.runtime.session.session_metadata import get_session_metadata
    saved = get_session_metadata(request.session_id or "", enable_writeback=False)
    params = request.params or {}
    raw = params.get("model_selection") or saved.get("model_selection")
    return model_resolver(catalog, strip_agentos_max_tokens=strip_agentos_max_tokens).resolve(
        ModelSelection.model_validate(raw) if raw else None,
        ModelExecutionContext(legacy_model_name=params.get("model_name") or saved.get("model")),
    )


def resolve_turn_role(adapter, request) -> MainAgentRole | None:
    """Use the existing equipment selection, with the create-time role as a fallback."""
    from jiuwenswarm.server.runtime.session.session_metadata import get_session_metadata
    from .main_agent_role import resolve_main_agent_role

    sid = request.session_id
    if not sid:
        return None
    saved = get_session_metadata(sid, cache_bust=True, enable_writeback=False)
    binding = saved.get("main_agent_role")
    capabilities = getattr(adapter, "capabilities", None)
    if not isinstance(capabilities, AdapterCapabilities):
        capabilities = AdapterCapabilities()
    # Providers already mounting full templates keep that path outside P2 sessions.
    if "main_agent_role" not in saved and (
        not capabilities.main_instructions or "agent_template_name" in capabilities.equipment
    ):
        return None
    require_capability(adapter, "main_instructions", declared_only=True)
    params = request.params or {}
    if "agent_template_name" in params:
        ref = params["agent_template_name"]
    elif isinstance(binding, dict):
        ref = binding.get("template_ref")
    elif "main_agent_role" in saved:
        raise ValueError("Invalid Main Agent role binding")
    else:
        return None
    if ref == "":
        return MainAgentRole("", "")
    return resolve_main_agent_role(ref, saved.get("execution_provider") or "")


def prepare_execution_input(adapter, request, inputs, *, config=None,
                            role: MainAgentRole | None = None) -> ExecutionInput:
    from copy import deepcopy
    from jiuwenswarm.common.model_catalog import ModelCatalog

    policy = adapter.execution_input_policy(request)
    sid = request.session_id or "default"
    directory = inputs.get("workspace_dir") or inputs.get("project_dir") or inputs.get("cwd") or policy.bound_directory
    if not directory:
        from jiuwenswarm.common.utils import get_default_project_session_workspace_dir
        directory = get_default_project_session_workspace_dir()
    path = Path(directory).expanduser()
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("Execution requires an existing absolute project directory")
    path = path.resolve()
    saved = _worker_metadata(adapter, request, path)
    # One catalog instance pins resolution and the owned service's configuration.
    catalog = ModelCatalog(config) if policy.require_model or policy.include_model_catalog else None
    host_resolver = getattr(adapter, "resolve_host_model_reference", None)
    host_model = host_resolver((request.params or {}).get("model_selection") or saved.get("model_selection")) if host_resolver else None
    model = host_model or (resolve_model(request, catalog=catalog,
                          strip_agentos_max_tokens=policy.strip_agentos_max_tokens) if policy.require_model else None)
    models = ()
    settings = {}
    if host_model is not None:
        models = (host_model,)
    elif policy.include_model_catalog:
        resolver = model_resolver(catalog, strip_agentos_max_tokens=policy.strip_agentos_max_tokens)
        models = tuple(resolver.resolve(ModelSelection(type="model", id=item["model_id"]))
                       for item in catalog.list_public_models())
        settings = deepcopy(catalog.config.get(policy.catalog_settings_key, {})) if policy.catalog_settings_key else {}
    return ExecutionInput(
        request.request_id, sid,
        str(path),
        session_facts(sid, active=adapter.has_session_runtime(sid), metadata=saved),
        model.model_copy(deep=True) if isinstance(model, ResolvedModel) else model,
        tuple(item.model_copy(deep=True) for item in models), settings, role,
    )


def prepared_input(request, inputs) -> ExecutionInput | None:
    value = inputs.get("_host_execution")
    if value is None:  # Compatibility for direct AgentAdapter users.
        return None
    if (not isinstance(value, ExecutionInput) or value.request_id != request.request_id
            or value.session_id != (request.session_id or "default")):
        raise ValueError("Execution input does not belong to this request")
    return value
