"""Loopback search service shared by the Python and Node disconnect tests."""

import asyncio
import sys
from contextlib import contextmanager
from types import SimpleNamespace

import uvicorn

from openviking.concurrency import AsyncSemaphore
from openviking.models.embedder import OpenAIDenseEmbedder
from openviking.models.embedder.base import embed_compat, query_embed_cache_scope
from openviking.server.app import create_app
from openviking.server.auth.plugins import DevAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.dependencies import (
    get_server_config,
    get_service_or_none,
    set_server_config,
    set_service,
)


@contextmanager
def embedding_app(gateway_url, token):
    slots = AsyncSemaphore(2)
    embedder = OpenAIDenseEmbedder(
        model_name="bge-m3", api_base=gateway_url, api_key=token, dimension=1024,
        query_param="input_type=query", encoding_format="float", config={"max_retries": 0},
    )
    embedder._account_query_semaphore = slots

    async def retrieve(query, **kwargs):
        async with query_embed_cache_scope():
            result = await embed_compat(embedder, query, is_query=True)
        return {"total": 1, "dimensions": len(result.dense_vector)}

    service = SimpleNamespace(search=SimpleNamespace(find=retrieve, search=retrieve))
    previous_service, previous_config = get_service_or_none(), get_server_config()
    try:
        app = create_app(config=ServerConfig(), service=service)
        set_service(service)
        app.state.auth_plugin = DevAuthPlugin()

        @app.get("/test/query-slots")
        async def query_slots():
            return {"available": slots._value, "waiting": len(slots._waiters)}

        yield app
    finally:
        embedder.close()
        set_service(previous_service)
        set_server_config(previous_config)


class LoopbackServer(uvicorn.Server):
    def __init__(self, app):
        super().__init__(uvicorn.Config(
            app, host="127.0.0.1", port=0, lifespan="off", log_level="warning",
            timeout_graceful_shutdown=2,
        ))

    @property
    def url(self):
        port = self.servers[0].sockets[0].getsockname()[1]
        return f"http://127.0.0.1:{port}"


if __name__ == "__main__":
    class ChildServer(LoopbackServer):
        async def startup(self, sockets=None):
            await super().startup(sockets)
            print(f"READY {self.url}", flush=True)

    async def main():
        with embedding_app(*sys.argv[1:]) as app:
            await ChildServer(app).serve()

    asyncio.run(main())
