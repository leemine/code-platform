import asyncio
from contextlib import nullcontext
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

from aiohttp import ClientSession
import pytest

from gateway.common.security.service_auth import SERVICE_AUTH_ENV
from gateway.extensions.superagent.worker_models import WorkerModels
from jiuwenswarm.server.runtime.agent_adapter.providers.worker_model_bridge import WorkerModelBridge


@pytest.mark.asyncio
@pytest.mark.parametrize("managed_team", [False, True])
async def test_bound_model_revocation_and_wrong_model(tmp_path, monkeypatch, managed_team):
    authority = tmp_path / 'instance-auth.json'
    monkeypatch.setenv(SERVICE_AUTH_ENV, str(authority))
    grant = tmp_path / 'grants.json'
    grant.write_text(json.dumps({'room': ['member']}))
    store = SimpleNamespace(get=lambda _: {'state': 'ALLOCATED', 'auth_file': authority},
                            guard_binding=lambda *_: nullcontext())
    monkeypatch.setattr(WorkerModels, '_model', lambda _: {'model_name': 'fixture', 'api_key': 'upstream-only',
                                                           'api_base': 'https://fixture.invalid/v1'})
    from gateway.common.model_routing_registry import ModelSelectionResolver
    from gateway.common.worker_model_reference import reference
    from gateway.common.opencode_model_policy import resolved_model_binding
    original = reference({"type": "model", "id": "workbench-managed:fixture"}).model_copy(
        update={"model_id": "mdl", "api_key": "upstream-only"})
    monkeypatch.setattr(ModelSelectionResolver, "__init__", lambda self: None)
    monkeypatch.setattr(ModelSelectionResolver, "resolve", lambda self, selection: original)
    calls = []
    class Reply:
        status = 200
        content_type = 'text/event-stream'
        def __init__(self):
            self.content = self
        async def iter_any(self):
            yield b'data: model reply\n\n'
        async def __aenter__(self):
            return self
        async def __aexit__(self, *_):
            return False
    class Provider:
        def __init__(self, **kwargs):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, *_):
            return False
        def post(self, url, **kwargs):
            calls.append((url, kwargs['headers']['Authorization']))
            return Reply()
    monkeypatch.setattr('gateway.extensions.superagent.worker_models.ClientSession', Provider)
    sidecar = SimpleNamespace(call=AsyncMock(return_value=True))
    issuer = WorkerModels({'rooms':['room'], 'grants_file':str(grant), 'model_id':'mdl'},lambda:store, sidecar,'project')
    principal = SimpleNamespace(user_id='member', authority='qa', check=AsyncMock())
    bridge = WorkerModelBridge('session')
    try:
        await bridge.start()
        operation = {"owner": "member", "modelRoom": "room", "id": "op", "ticketId": "ticket"}
        if managed_team:
            operation["execution"] = {"mode": "team", "managedTeam": True}
        async with issuer.serve(operation, 'session', principal), ClientSession() as client:
            async def ask(model='fixture'):
                async with client.post(bridge.url + '/chat/completions', json={'model':model},
                                       headers={'Authorization':'Bearer '+bridge.password}) as r:
                    return r.status, await r.read()
            assert await ask() == (200,b'data: model reply\n\n')
            if managed_team:
                for wrong in (None, "another-operation"):
                    with pytest.raises(PermissionError):
                        await bridge.recovery_binding("fixture", operation_id=wrong)
            assert await bridge.recovery_binding("fixture", operation_id="op" if managed_team else None) == resolved_model_binding(original)
            async with client.post(bridge.url + '/recovery-binding', json={'model': 'fixture'},
                                   headers={'Authorization': 'Bearer ' + bridge.password}) as r:
                assert r.status == 404
            assert (await ask('another'))[0] == 403
            sidecar.call.return_value = False
            assert (await ask())[0] == 403
            sidecar.call.return_value = True
            grant.write_text('{}')
            with pytest.raises(PermissionError):
                await bridge.recovery_binding('fixture')
            assert (await ask())[0] == 403
            assert calls == [('https://fixture.invalid/v1/chat/completions','Bearer upstream-only')]
    finally:
        await bridge.close()


@pytest.mark.skipif(sys.platform != 'linux', reason='Linux Worker kernel')
def test_scoped_process_can_access_only_its_own_project_and_runtime(tmp_path):
    import subprocess
    from jiuwenswarm.server.runtime.agent_adapter.providers import worker_filesystem
    roots = [tmp_path / kind for kind in ('room','personal')]
    for root in roots:
        root.mkdir()
        (root / 'marker').write_text('original')
    program = """
import pathlib,sys
own,peer=map(pathlib.Path,sys.argv[1:])
assert (own/'marker').read_text()=='original'
(own/'result').write_text('ok')
for op in [lambda:(peer/'marker').read_text(),lambda:(peer/'marker').open('r+')]:
    try: op()
    except PermissionError: continue
    raise SystemExit('peer access granted')
"""
    for i, root in enumerate(roots):
        runtime=tmp_path / ('runtime-'+root.name)
        runtime.mkdir()
        subprocess.run([sys.executable,'-I',worker_filesystem.__file__,str(root),str(runtime),'/usr/bin/python3',
                        '-I','-c',program,str(root),str(roots[1-i])],check=True)
    assert all((root/'result').read_text()=='ok' and (root/'marker').read_text()=='original' for root in roots)


def test_recovered_session_keeps_model_and_sandbox_without_turn_input(tmp_path, monkeypatch):
    from gateway.common.worker_model_reference import reference
    from jiuwenswarm.common import utils
    from jiuwenswarm.server.runtime.agent_adapter.providers import session_recovery
    from jiuwenswarm.server.runtime.agent_adapter.providers.opencode import OpenCodeAdapter, _Session
    from jiuwenswarm.server.runtime.agent_adapter.providers.opencode_service import SessionService

    monkeypatch.setattr(utils, "get_agent_sessions_dir", lambda: tmp_path / "sessions")
    project = tmp_path / "project"
    project.mkdir()
    sid = "worker"
    selection = {"type": "model", "id": "workbench-managed:fixture"}
    session = _Session("native", str(project), swarm_id=sid, service=SessionService("opencode", str(project)))
    adapter = OpenCodeAdapter()
    execution = SimpleNamespace(model=reference(selection))
    adapter._set_service_models(session, execution)
    adapter._save_binding(session)
    binding = session_recovery.load("opencode", sid, str(project))
    recovered = _Session(binding["native_id"], str(project), swarm_id=sid, workbench_model=binding["workbench_model"],
                         service=SessionService("opencode", str(project), root=Path(binding["root"])))
    adapter._set_service_models(recovered, None)
    assert recovered.service.managed_session == sid
    assert recovered.service.model_config == session.service.model_config
    with pytest.raises(ValueError, match="keep its bound model"):
        adapter._set_service_models(recovered, SimpleNamespace(model=None))


def test_canary_routing_and_revocation_are_independent(tmp_path, monkeypatch):
    from gateway.extensions.superagent.service import TicketService

    monkeypatch.setattr(WorkerModels, "_model", lambda _: {"model_name": "fixture"})
    grants = tmp_path / "grants.json"
    grants.write_text(json.dumps({"room": ["owner", "member"]}))
    policy = {"rooms": ["room"], "canary_actors": ["member"], "grants_file": str(grants), "model_id": "catalog"}
    models = WorkerModels(policy, None, None, "project")
    service = SimpleNamespace(worker_models=models, executor=SimpleNamespace(execution_provider="opencode-direct"))
    member = {"owner": "member", "modelRoom": "room"}
    assert TicketService._uses_managed_model(service, member)
    assert not TicketService._uses_managed_model(service, {**member, "owner": "owner"})
    assert not models.granted("owner", "room")
    grants.write_text("{}")
    assert TicketService._uses_managed_model(service, member)
    assert not models.granted("member", "room")


@pytest.mark.asyncio
async def test_historical_native_session_requires_exact_gateway_model(monkeypatch):
    from gateway.common.opencode_model_policy import resolved_model_binding
    from gateway.common.worker_model_reference import reference
    from jiuwenswarm.server.runtime.agent_adapter.providers import session_recovery
    from jiuwenswarm.server.runtime.agent_adapter.providers.opencode import OpenCodeAdapter, _Session

    model = reference({"type": "model", "id": "workbench-managed:fixture"})
    old = resolved_model_binding(model.model_copy(update={"model_id": "catalog", "api_key": "previous"}))
    restore = OpenCodeAdapter._confirm_legacy_worker_model
    proof = AsyncMock(return_value=old)
    monkeypatch.setenv(SERVICE_AUTH_ENV, "/test/instance/auth.json")
    monkeypatch.setattr(WorkerModelBridge, "recovery_binding", proof)
    session = _Session("native-original", "/project", swarm_id="worker-original", restored=True,
                       service=SimpleNamespace(), model_revision=session_recovery.revision({"other": 1}))
    previous = session.model_revision
    execution = SimpleNamespace(model=model)
    with pytest.raises(ValueError, match="does not match"):
        await restore(session, execution)
    assert session.model_revision == previous and session.workbench_model is None
    session.model_revision = session_recovery.revision(old)
    session.active = True
    with pytest.raises(ValueError, match="active"):
        await restore(session, execution)
    session.active = False
    await restore(session, execution)
    assert session.workbench_model == model.model_id
    assert session.model_revision == session_recovery.revision(resolved_model_binding(model))
    assert session.native_id == "native-original" and session.swarm_id == "worker-original"


def test_private_catalog_is_scoped_and_protected(tmp_path):
    model = {"model_id":"fixture", "model_client_config":{"client_provider":"OpenAI",
             "model_name":"demo", "api_base":"https://example.invalid/v1", "api_key":"fixture-key"}}
    private = tmp_path / "catalog.json"
    private.write_text(json.dumps({"models":{"defaults":[model]}}))
    private.chmod(0o600)
    grant = tmp_path / "grants.json"
    grant.write_text(json.dumps({"loan":["owner"]}))
    policy = {"model_id":"fixture","rooms":["loan"],"canary_actors":["owner"],
              "grants_file":str(grant),"catalog_file":str(private)}
    issuer = WorkerModels(policy, None, None, "project")
    assert issuer.selection == {"type":"model","id":"workbench-managed:demo"}
    assert issuer.granted("owner","loan") and not issuer.granted("owner","elsewhere")
    assert not issuer.granted("member","loan")
    private.chmod(0o644)
    with pytest.raises(PermissionError):
        issuer._model()
