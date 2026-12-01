"""A Gateway restart must not turn a receipt read into an account lifecycle action."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import pytest_asyncio

from gateway.auth.accounts import AccountError
from gateway.common.security.history_observer import CHANNEL, HistoryRead
from gateway.common.security.service_auth import SERVICE_AUTH_HEADER, ServiceAuthenticator
from gateway.services.cloud_environments import EnvironmentUnavailable
from jiuwenswarm.common.schema.agent import AgentResponse
from jiuwenswarm.server.front.protocol import CONNECTION_ROLE_HEADER, CONNECTION_ROLE_RPC
from tests.unit_tests.cloud_workspace.test_cloud_workspace import (
    Infrastructure, Ws, config, isolated_scope, registered, service,
)


@pytest_asyncio.fixture
async def cold(config, monkeypatch):
    infra = Infrastructure()
    infra.agent_namespace = "qa-private"
    accounts, first = service(config, infra)
    owner = await registered(first, "owner-first")
    viewer = await registered(first, "room-member")
    tokens = {a["user_id"]: accounts.login(a["username"], "long-test-password")["token"] for a in (owner, viewer)}
    await first.instances.connect("")
    try:
        row = await first.ensure(owner)
        await first.ensure(viewer)
    finally:
        await first.instances.disconnect()
    owner_id, viewer_id, instance = owner["user_id"], viewer["user_id"], row["instance_id"]
    accounts, app = service(config, infra)
    await app.instances.connect("")
    router = app.instances
    info = infra.allocations[instance]
    info.pop("name")  # The real YuanRong per-instance GET may omit the name.
    infra.get_agent_info = AsyncMock(wraps=infra.get_agent_info)
    clients = []
    observations = []
    arrived = asyncio.Event()
    resume = asyncio.Event()
    resume.set()
    ws_verifier = ServiceAuthenticator(app.store.by_user(owner_id)["auth_file"])

    class ObserverWs(Ws):
        server_ready = True
        agent_ready = False  # Front's read-only handler does not need an active executor.

        async def connect(self, uri, *, extra_headers):
            assert extra_headers[CONNECTION_ROLE_HEADER] == CONNECTION_ROLE_RPC
            assert SERVICE_AUTH_HEADER in self.transport["headers"]()
            assert uri == router._agent_ws_url(instance, 18092) and "tenant_id=qa-private" in uri
            await super().connect(uri)

        async def send_request(self, envelope, *, timeout=None):
            assert self.push_handler is None and timeout == 20
            assert envelope.channel == CHANNEL and envelope.method == "history.get" and envelope.is_stream is False
            signed = await self.transport["sign"](envelope.to_dict())
            actor = ws_verifier.verify_wire(signed)["actor_id"]
            assert actor == envelope.params["viewer"]
            observations.append((envelope.request_id, actor))
            arrived.set()
            await resume.wait()
            return AgentResponse(request_id=envelope.request_id, channel_id=CHANNEL, ok=True, payload={"read": True})

    def client_factory():
        client = ObserverWs(infra)
        clients.append(client)
        return client

    monkeypatch.setattr(router, "_ws_client_factory", client_factory)
    monkeypatch.setattr(app.store, "prepare", Mock(side_effect=AssertionError("history must not prepare an instance")))
    monkeypatch.setattr(infra, "list_agent_instances", AsyncMock(side_effect=AssertionError("history must not discover instances")))

    async def read_as(actor, request_id="receipt"):
        verified = await router.authenticate_http(path="/ws", headers={"Cookie": "jiuwenswarm_organization=" + tokens[actor]},
                                                  channel="web")
        assert verified.success
        read = HistoryRead(request_id, actor, owner_id, "project", "worker", None, 2)
        return await router.send_worker_history(read)

    try:
        yield SimpleNamespace(read=read_as, info=info, router=router, app=app, owner=owner_id, viewer=viewer_id,
                              clients=clients, infra=infra, instance=instance, tokens=tokens, accounts=accounts,
                              observations=observations, arrived=arrived, resume=resume, ws=ObserverWs)
    finally:
        try:
            assert infra.create_calls == 2 and not infra.delete_calls
            assert not router._ws_clients and not router._pending_cleanups
            assert await router._agent_manager.get_agent(owner_id, "jiuwenswarm") is None
            assert all(client.disconnected for client in clients)
            app.store.prepare.assert_not_called()
            infra.list_agent_instances.assert_not_called()
        finally:
            await router.disconnect()


@pytest.mark.asyncio
async def test_cold_concurrent_observers_preserve_individual_identity_and_only_read(cold):
    owner, viewer = await asyncio.gather(cold.read(cold.owner, "owner-page"), cold.read(cold.viewer, "member-page"))
    assert owner.ok and viewer.ok
    assert set(cold.observations) == {("owner-page", cold.owner), ("member-page", cold.viewer)}
    assert len(cold.clients) == 2
    assert [c.args for c in cold.infra.get_agent_info.await_args_list] == [(cold.instance,)] * 2


@pytest.mark.asyncio
@pytest.mark.parametrize("mismatch", ["stopped", "missing", "instance", "name", "workspace", "image", "user", "identity", "duplicate", "writable"])
async def test_cold_observer_declines_unconfirmed_instance_without_connecting(cold, mismatch):
    root = cold.info["rootfs"]
    if mismatch == "missing":
        cold.infra.get_agent_info.return_value = {}
    elif mismatch == "stopped":
        cold.info["status"] = "stopped"
    elif mismatch == "instance":
        cold.info["instance_id"] = "different"
    elif mismatch == "name":
        cold.info["name"] = "different"
    elif mismatch in {"workspace", "image", "user"}:
        root[{"workspace": "workspace", "image": "imageurl", "user": "user"}[mismatch]] = "different"
    elif mismatch == "identity":
        root["mounts"][0]["source"] = "/different"
    elif mismatch == "duplicate":
        root["mounts"].append(dict(root["mounts"][0]))
    else:
        root["mounts"][0]["readonly"] = False
    with pytest.raises(RuntimeError, match="unavailable"):
        await cold.read(cold.viewer)
    assert not cold.clients


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["epoch", "instance", "deleting", "logout", "cancel"])
async def test_cold_observer_discards_pending_response_on_change(cold, change):
    cold.resume.clear()
    task = asyncio.create_task(cold.read(cold.viewer))
    try:
        await asyncio.wait_for(cold.arrived.wait(), 3)
        if change == "cancel":
            task.cancel()
        elif change == "logout":
            cold.accounts.logout(cold.tokens[cold.viewer])
        else:
            update = {"epoch": "epoch=epoch+1", "instance": "instance_id='replacement'", "deleting": "state='DELETING'"}[change]
            with cold.app.store.connect() as db:
                db.execute("UPDATE environment_bindings SET " + update + " WHERE account_id=?", (cold.owner,))
        cold.resume.set()
        with pytest.raises((asyncio.CancelledError, EnvironmentUnavailable, AccountError, PermissionError)):
            await task
    finally:
        cold.resume.set()
        await asyncio.gather(task, return_exceptions=True)
    assert len(cold.observations) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["no-role-support", "unavailable", "unacknowledged"])
async def test_cold_observer_closes_failed_handshakes_without_fallback(cold, monkeypatch, failure):
    if failure == "unacknowledged":
        monkeypatch.setattr(cold.ws, "server_ready", False)
    elif failure == "unavailable":
        monkeypatch.setattr(cold.ws, "connect", AsyncMock(side_effect=OSError("unavailable")))
    else:
        # A client that cannot request the RPC-only role must not retry a default handshake.
        monkeypatch.setattr(cold.ws, "connect", Ws.connect)
    with pytest.raises((RuntimeError, OSError)):
        await cold.read(cold.viewer)
    assert len(cold.clients) == 1 and not cold.observations


@pytest.mark.asyncio
async def test_cold_observer_rechecks_binding_before_signing(cold, monkeypatch):
    connect = cold.ws.connect

    async def rebound(ws, uri, *, extra_headers):
        await connect(ws, uri, extra_headers=extra_headers)
        with cold.app.store.connect() as db:
            db.execute("UPDATE environment_bindings SET epoch=epoch+1 WHERE account_id=?", (cold.owner,))

    monkeypatch.setattr(cold.ws, "connect", rebound)
    with pytest.raises(EnvironmentUnavailable, match="changed"):
        await cold.read(cold.viewer)
    assert not cold.observations


@pytest.mark.asyncio
async def test_normal_existing_request_still_requires_original_live_route(cold):
    from jiuwenswarm.common.e2a.gateway_normalize import e2a_from_agent_fields
    envelope = e2a_from_agent_fields(request_id="ordinary", req_method="history.get", channel_id="web",
                                     session_id="worker", user_id=cold.owner, params={}, is_stream=False)
    response = await cold.router.send_existing_request(envelope, expected_instance_id=cold.instance)
    assert not response.ok
    cold.infra.get_agent_info.assert_not_awaited()
    assert not cold.clients
