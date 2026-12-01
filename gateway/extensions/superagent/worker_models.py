"""Serve the selected Gateway model only while a scoped Worker operation is active."""
from contextlib import asynccontextmanager
import hmac
import secrets
import json
import logging
import os
from pathlib import Path
import socket
import stat
from urllib.parse import urlsplit

from aiohttp import ClientSession, ClientTimeout, web

from gateway.common.model_catalog import ModelCatalog
from gateway.common.worker_model_reference import PREFIX, reference, socket_name


class WorkerModels:
    def __init__(self, policy, account_store, sidecar, project):
        self.rooms = set(policy["rooms"])
        self.canary_actors = set(policy["canary_actors"]) if "canary_actors" in policy else None
        self.model_id = policy["model_id"]
        self.catalog_file = Path(policy["catalog_file"]) if "catalog_file" in policy else None
        if self.catalog_file and not self.catalog_file.is_absolute():
            raise ValueError("Worker model catalog must use an absolute operator path")
        self.grant_file = Path(policy["grants_file"])
        if not self.grant_file.is_absolute():
            raise ValueError("Worker model grants must use an absolute operator path")
        self.account_store = account_store
        self.sidecar = sidecar
        self.project = project
        model = self._model()
        self.selection = {"type": "model", "id": PREFIX + model["model_name"]}
        reference(self.selection)

    def _catalog(self):
        if self.catalog_file is None:
            return ModelCatalog()
        fd = os.open(self.catalog_file, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid())
                    or info.st_mode & 0o027 or info.st_size > 65536):
                raise PermissionError("Worker model catalog must be operator-controlled")
            return ModelCatalog(json.load(stream))

    def _model(self):
        cfg = self._catalog().get_model(self.model_id)["entry"]["model_client_config"]
        url = urlsplit(cfg["api_base"])
        if (cfg["client_provider"].lower() != "openai" or url.scheme != "https" or not url.hostname
                or url.username or url.password or url.query or url.fragment or not cfg.get("api_key")
                or cfg.get("verify_ssl") is False):
            raise ValueError("Invalid Gateway Worker model configuration")
        return cfg

    def eligible(self, actor, room):
        return room in self.rooms and (self.canary_actors is None or actor in self.canary_actors)

    def granted(self, actor, room):
        try:
            grants = json.loads(self.grant_file.read_bytes())
            entries = grants.get(room)
            return self.eligible(actor, room) and isinstance(entries, list) and actor in entries
        except (OSError, ValueError, AttributeError):
            return False

    @asynccontextmanager
    async def serve(self, operation, sid, principal):
        room, actor = operation["modelRoom"], operation["owner"]
        if not principal or principal.user_id != actor or not self.granted(actor, room):
            raise PermissionError("Worker model grant unavailable")
        identity = {"user_id": actor, "authority": principal.authority}
        store = self.account_store()
        binding = store.get(identity)
        if binding["state"] != "ALLOCATED":
            raise PermissionError("Worker instance unavailable")
        folder = Path(binding["auth_file"]).parent
        fd = os.open(folder, os.O_DIRECTORY | os.O_NOFOLLOW)
        name = socket_name(sid)
        endpoint = f"/proc/self/fd/{fd}/{name}"
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        owned = None
        import fcntl
        lock = None
        locked = False
        try:
            lock = os.open(name + ".lease", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=fd)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
            if os.path.lexists(endpoint):
                if not stat.S_ISSOCK(os.lstat(endpoint).st_mode):
                    raise PermissionError("Unexpected Worker model endpoint")
                os.unlink(name, dir_fd=fd)
            token = secrets.token_hex(32)
            os.ftruncate(lock, 0)
            os.write(lock, token.encode())
            sock.bind(endpoint)
            owned = os.stat(name, dir_fd=fd, follow_symlinks=False).st_ino
            os.chmod(endpoint, 0o600)
            sock.setblocking(False)
            app = web.Application(client_max_size=8 * 1024 * 1024)
            async with ClientSession(trust_env=False, timeout=ClientTimeout(total=230)) as upstream:
                async def forward(request):
                    if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), ("Bearer " + token).encode()):
                        raise web.HTTPForbidden()
                    data = await request.read()
                    try:
                        body = json.loads(data)
                    except ValueError:
                        raise web.HTTPBadRequest() from None
                    if not isinstance(body, dict) or body.get("model") != self.selection["id"][len(PREFIX):]:
                        raise web.HTTPForbidden()
                    try:
                        await principal.check()
                        if not self.granted(actor, room):
                            raise PermissionError()
                        with store.guard_binding(identity, binding):
                            pass
                        if not await self.sidecar.call("worker_model_allowed", {
                            "operation_id": operation["id"], "session_id": sid, "room_id": room, "owner": actor,
                            "project_scope": self.project,
                        }):
                            raise PermissionError()
                        cfg = self._model()
                        if cfg["model_name"] != body["model"]:
                            raise PermissionError()
                    except Exception:
                        raise web.HTTPForbidden() from None
                    if request.path == "/v1/recovery-binding":
                        if (operation.get("execution") or {}).get("managedTeam") and body.get("operation_id") != operation["id"]:
                            raise web.HTTPForbidden()
                        from gateway.common.model_selection import ModelSelection
                        from gateway.common.model_routing_registry import ModelSelectionResolver
                        from gateway.common.opencode_model_policy import resolved_model_binding

                        resolver = ModelSelectionResolver(self._catalog()) if self.catalog_file else ModelSelectionResolver()
                        selected = resolver.resolve(ModelSelection(type="model", id=self.model_id))
                        if selected.model_name != body["model"]:
                            raise web.HTTPForbidden()
                        return web.json_response(resolved_model_binding(selected))
                    endpoint_url = cfg["api_base"].rstrip("/") + "/chat/completions"
                    async with upstream.post(endpoint_url, data=data, allow_redirects=False, headers={
                        "Authorization": "Bearer " + cfg["api_key"], "Content-Type": "application/json",
                    }) as answer:
                        if answer.status != 200:
                            raise web.HTTPBadGateway()
                        response = web.StreamResponse(headers={"Content-Type": answer.content_type})
                        await response.prepare(request)
                        async for chunk in answer.content.iter_any():
                            await response.write(chunk)
                        await response.write_eof()
                        if (operation.get("execution") or {}).get("managedTeam"):
                            logging.getLogger(__name__).info(
                                "Native Team model response completed ticket=%s operation=%s session=%s model=%s",
                                operation["ticketId"], operation["id"], sid, body["model"],
                            )
                        return response
                app.router.add_post("/v1/chat/completions", forward)
                app.router.add_post("/v1/recovery-binding", forward)
                runner = web.AppRunner(app, access_log=None, shutdown_timeout=1)
                await runner.setup()
                await web.SockSite(runner, sock).start()
                try:
                    yield
                finally:
                    await runner.cleanup()
        finally:
            sock.close()
            try:
                if owned is not None:
                    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    if info.st_ino == owned and stat.S_ISSOCK(info.st_mode):
                        os.unlink(name, dir_fd=fd)
            except FileNotFoundError:
                pass
            finally:
                if locked:
                    os.ftruncate(lock, 0)
                if lock is not None:
                    os.close(lock)
                os.close(fd)
