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
async def test_bound_model_revocation_and_wrong_model(tmp_path, monkeypatch):
    authority = tmp_path / 'instance-auth.json'
    monkeypatch.setenv(SERVICE_AUTH_ENV, str(authority))
    grant = tmp_path / 'grants.json'
    grant.write_text(json.dumps({'room': ['member']}))
    store = SimpleNamespace(get=lambda _: {'state': 'ALLOCATED', 'auth_file': authority},
                            guard_binding=lambda *_: nullcontext())
    monkeypatch.setattr(WorkerModels, '_model', lambda _: {'model_name': 'fixture', 'api_key': 'upstream-only',
                                                           'api_base': 'https://fixture.invalid/v1'})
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
        async with issuer.serve({'owner':'member','modelRoom':'room','id':'op'},'session',principal), ClientSession() as client:
            async def ask(model='fixture'):
                async with client.post(bridge.url + '/chat/completions', json={'model':model},
                                       headers={'Authorization':'Bearer '+bridge.password}) as r:
                    return r.status, await r.read()
            assert await ask() == (200,b'data: model reply\n\n')
            assert (await ask('another'))[0] == 403
            sidecar.call.return_value = False
            assert (await ask())[0] == 403
            sidecar.call.return_value = True
            grant.write_text('{}')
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
