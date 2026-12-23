"""Disconnects cancel retrieval before ASGI returns or a queued query can run."""

import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, Request

from openviking.server.auth import get_request_context
from openviking.server.routers import search
from tests.server.search_embedding_server import LoopbackServer, embedding_app


@pytest.mark.asyncio
@pytest.mark.parametrize(("route", "options"), [
    ("find", {}), ("search", {}), ("search", {"mode": "context"}), ("recall", {}),
    ("find", {"read_content": True}), ("search", {"read_content": True}),
])
async def test_disconnect_waits_for_retrieval_cleanup(route, options, monkeypatch, request_context):
    body = json.dumps({"query": "cancel me", **options}).encode()
    incoming = asyncio.Queue()
    incoming.put_nowait({"type": "http.request", "body": body})
    entered = asyncio.Event()
    cancelled = asyncio.Event()
    allow_exit = asyncio.Event()
    exited = asyncio.Event()
    sent = []

    async def blocked(*args, **kwargs):
        entered.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            cancelled.set()
            await allow_exit.wait()
            exited.set()
            raise

    retrieve = blocked
    if options.get("read_content"):
        retrieve = AsyncMock(return_value={"memories": [{"uri": "viking://user/doc"}]})
    service = SimpleNamespace(
        search=SimpleNamespace(find=retrieve, search=retrieve),
        fs=SimpleNamespace(read_visible=blocked),
    )
    monkeypatch.setattr(search, "get_service", lambda: service)
    monkeypatch.setattr(search, "assemble_context", blocked)
    app = FastAPI()
    app.include_router(search.router)
    app.dependency_overrides[get_request_context] = lambda: request_context
    scope = {"type": "http", "method": "POST", "path": f"/api/v1/search/{route}",
             "headers": [(b"content-type", b"application/json")], "query_string": b""}

    async def send(message):
        assert exited.is_set()
        sent.append(message)

    call = asyncio.create_task(app(scope, incoming.get, send))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        incoming.put_nowait({"type": "http.disconnect"})
        await asyncio.wait_for(cancelled.wait(), 5)
        assert not call.done()
        allow_exit.set()
        await asyncio.wait_for(call, 5)
        assert [m["status"] for m in sent if m["type"] == "http.response.start"] == [499]
    finally:
        allow_exit.set()
        call.cancel()
        await asyncio.gather(call, return_exceptions=True)


@pytest.mark.asyncio
async def test_already_disconnected_starts_no_work():
    request = SimpleNamespace(is_disconnected=AsyncMock(return_value=True), receive=AsyncMock())
    work = AsyncMock()
    response = await search._run_until_disconnect(request, work)
    assert response.status_code == 499
    work.assert_not_called()
    request.receive.assert_not_called()


@pytest.mark.asyncio
async def test_outer_cancellation_joins_both_children():
    entered, watching = asyncio.Event(), asyncio.Event()
    exited = []

    async def block(event):
        event.set()
        try:
            await asyncio.Future()
        finally:
            await asyncio.sleep(0)
            exited.append(event)

    request = SimpleNamespace(
        is_disconnected=AsyncMock(return_value=False), receive=lambda: block(watching)
    )
    call = asyncio.create_task(search._run_until_disconnect(request, lambda: block(entered)))
    try:
        await asyncio.wait_for(asyncio.gather(entered.wait(), watching.wait()), 5)
    finally:
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
    assert set(exited) == {entered, watching}


@asynccontextmanager
async def serve(app):
    server = LoopbackServer(app)
    task = asyncio.create_task(server.serve())
    try:
        async def wait_until_started():
            while not server.started:
                if task.done():
                    task.result()
                    raise RuntimeError("Uvicorn exited during startup")
                await asyncio.sleep(0.01)
        await asyncio.wait_for(wait_until_started(), 5)
        yield server.url
    finally:
        server.should_exit = True
        await task


@pytest.mark.asyncio
async def test_tcp_disconnect_closes_embedding_and_removes_semaphore_waiter(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    upstream = FastAPI()
    received = []
    arrivals = asyncio.Queue()
    closed = asyncio.Event()
    release = asyncio.Event()

    @upstream.post("/v1/embeddings")
    async def embed(request: Request):
        body = await request.json()
        assert body["input_type"] == "query"
        query = body["input"]
        received.append(query)
        arrivals.put_nowait(query)
        if query == "abort":
            assert (await request.receive())["type"] == "http.disconnect"
            closed.set()
        else:
            await release.wait()
        return {"data": [{"index": 0, "embedding": [0.25]}],
                "model": "bge-m3", "usage": {"prompt_tokens": 1, "total_tokens": 1}}

    async with serve(upstream) as upstream_url:
        with embedding_app(upstream_url + "/v1", "test") as app:
            async with serve(app) as url, httpx.AsyncClient(base_url=url, trust_env=False) as client:
                tasks = []

                def query(text):
                    task = asyncio.create_task(
                        client.post("/api/v1/search/find", json={"query": text})
                    )
                    tasks.append(task)
                    return task

                async def wait_slots(available, waiting):
                    expected = {"available": available, "waiting": waiting}
                    while (await client.get("/test/query-slots")).json() != expected:
                        await asyncio.sleep(0.01)

                try:
                    active = query("abort")
                    assert await asyncio.wait_for(arrivals.get(), 5) == "abort"
                    active.cancel()
                    await asyncio.wait_for(closed.wait(), 2)
                    await asyncio.wait_for(wait_slots(2, 0), 2)

                    first, second = query("first"), query("second")
                    started = {await asyncio.wait_for(arrivals.get(), 5) for _ in range(2)}
                    assert started == {"first", "second"}
                    queued = query("queued")
                    await asyncio.wait_for(wait_slots(0, 1), 2)
                    queued.cancel()
                    await asyncio.wait_for(wait_slots(0, 0), 2)
                    release.set()
                    for response in await asyncio.gather(first, second):
                        assert response.status_code == 200, response.text
                    await asyncio.wait_for(wait_slots(2, 0), 2)
                    assert sorted(received) == ["abort", "first", "second"]
                finally:
                    release.set()
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
