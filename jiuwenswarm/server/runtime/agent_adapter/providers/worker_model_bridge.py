"""Translate one owned CLI's authenticated loopback calls to its instance-control socket."""
from contextlib import AsyncExitStack
import hmac
import os
from pathlib import Path
import secrets

from aiohttp import ClientSession, ClientTimeout, UnixConnector, web

from gateway.common.security.service_auth import SERVICE_AUTH_ENV
from gateway.common.worker_model_reference import socket_name


class WorkerModelBridge:
    def __init__(self, session_id):
        authority = os.environ.get(SERVICE_AUTH_ENV)
        if not authority or not Path(authority).is_absolute():
            raise PermissionError("Managed model requires a bound cloud Worker")
        self.path = Path(authority).parent / socket_name(session_id)
        self.password = secrets.token_hex(32)
        self.stack = AsyncExitStack()
        self.url = None

    async def recovery_binding(self, model_name, *, operation_id=None):
        """Ask the current operation's Gateway before migrating a saved native binding."""
        await self.start()
        body = {"model": model_name}
        if operation_id is not None:
            body["operation_id"] = operation_id
        async with self.client.post("http://localhost/v1/recovery-binding", json=body,
                                    headers=self._lease_headers(), allow_redirects=False) as response:
            if response.status != 200:
                raise PermissionError("Gateway refused the saved Worker model")
            return await response.json()

    def _lease_headers(self):
        try:
            token = self.path.with_suffix(".sock.lease").read_bytes()
        except OSError:
            raise web.HTTPForbidden() from None
        if len(token) != 64:
            raise web.HTTPForbidden()
        return {"Authorization": "Bearer " + token.decode("ascii"), "Content-Type": "application/json"}

    async def start(self):
        if self.url:
            return
        try:
            directory = os.open(self.path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
            self.stack.callback(os.close, directory)
            client = await self.stack.enter_async_context(ClientSession(
                connector=UnixConnector(path=f"/proc/self/fd/{directory}/{self.path.name}", force_close=True),
                timeout=ClientTimeout(total=230), trust_env=False,
            ))

            self.client = client

            async def forward(request):
                if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), ("Bearer " + self.password).encode()):
                    raise web.HTTPForbidden()
                body = await request.read()
                async with client.post("http://localhost/v1/chat/completions", data=body, allow_redirects=False,
                                       headers=self._lease_headers()) as answer:
                    response = web.StreamResponse(status=answer.status, headers={"Content-Type": answer.content_type})
                    await response.prepare(request)
                    async for chunk in answer.content.iter_any():
                        await response.write(chunk)
                    await response.write_eof()
                    return response

            app = web.Application(client_max_size=8 * 1024 * 1024)
            app.router.add_post("/v1/chat/completions", forward)
            runner = web.AppRunner(app, access_log=None, shutdown_timeout=1)
            await runner.setup()
            self.stack.push_async_callback(runner.cleanup)
            await web.TCPSite(runner, "127.0.0.1", 0).start()
            self.url = f"http://127.0.0.1:{runner.addresses[0][1]}/v1"
        except BaseException:
            await self.stack.aclose()
            raise

    async def close(self):
        await self.stack.aclose()
        self.url = None
