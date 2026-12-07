# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for OpenAI embedder HTTP connection ownership."""

from __future__ import annotations

import asyncio
import json
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Iterator

import openai
import pytest
from pydantic import ValidationError

from openviking.models.embedder import OpenAIDenseEmbedder
from openviking_cli.utils.config.embedding_config import EmbeddingConfig


@pytest.fixture(autouse=True)
def direct_loopback(monkeypatch):
    # Match the managed runtime: the test server owns the connections being counted.
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")


class _EmbeddingServer(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False

    def __init__(self, handler=None) -> None:
        super().__init__(("127.0.0.1", 0), handler or _EmbeddingHandler)
        self.connection_count = 0

    def get_request(self):
        request, address = super().get_request()
        self.connection_count += 1
        return request, address


class _EmbeddingHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self) -> None:
        content_length = int(self.headers.get("Content-Length", "0"))
        self.rfile.read(content_length)
        self.send_embedding()

    def send_embedding(self):
        payload = json.dumps(
            {
                "object": "list",
                "data": [
                    {
                        "object": "embedding",
                        "index": 0,
                        "embedding": [0.1, 0.2, 0.3],
                    }
                ],
                "model": "test-embedding",
                "usage": {"prompt_tokens": 1, "total_tokens": 1},
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format: str, *args: object) -> None:
        return


@contextmanager
def _embedding_server(handler=None) -> Iterator[_EmbeddingServer]:
    server = _EmbeddingServer(handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _pool(client):
    return client._client._transport._pool


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["openai", "azure"])
async def test_openai_embedder_bounds_sync_and_async_connection_pools(provider: str) -> None:
    provider_kwargs = {}
    if provider == "azure":
        provider_kwargs = {
            "api_base": "https://test-resource.openai.azure.com",
            "api_version": "2025-01-01-preview",
        }

    embedder = OpenAIDenseEmbedder(
        model_name="test-embedding",
        api_key="test-key",
        dimension=3,
        config={"max_concurrent": 3},
        provider=provider,
        **provider_kwargs,
    )
    async_client = embedder._get_async_client()

    try:
        for client in (embedder.client, async_client):
            pool = _pool(client)
            assert pool._max_connections == 3
            assert pool._max_keepalive_connections == 3
            assert pool._keepalive_expiry == 5.0
            assert client._client.timeout == openai.DEFAULT_TIMEOUT
    finally:
        embedder.client.close()
        await async_client.close()


@pytest.mark.asyncio
async def test_openai_embedder_reuses_and_closes_local_connection() -> None:
    with _embedding_server() as server:
        embedder = OpenAIDenseEmbedder(
            model_name="test-embedding",
            api_key="test-key",
            api_base=f"http://127.0.0.1:{server.server_port}/v1",
            dimension=3,
            encoding_format="float",
        )
        async_client = embedder._get_async_client()

        try:
            first = await embedder.embed_async("first")
            second = await embedder.embed_async("second")

            assert first.dense_vector == pytest.approx([0.1, 0.2, 0.3])
            assert second.dense_vector == pytest.approx([0.1, 0.2, 0.3])
            assert server.connection_count == 1

            embedder.close()
            await asyncio.sleep(0)

            assert embedder.client.is_closed()
            assert async_client.is_closed()
        finally:
            if not embedder.client.is_closed():
                embedder.client.close()
            if not async_client.is_closed():
                await async_client.close()


@pytest.mark.parametrize("max_concurrent", [0, -1])
def test_embedding_config_rejects_non_positive_concurrency(max_concurrent: int) -> None:
    with pytest.raises(ValidationError, match="max_concurrent"):
        EmbeddingConfig(max_concurrent=max_concurrent)


@pytest.mark.parametrize("max_concurrent", [0, -1])
def test_direct_embedder_normalizes_non_positive_pool_limit(max_concurrent: int) -> None:
    embedder = OpenAIDenseEmbedder(
        model_name="test-embedding",
        api_key="test-key",
        dimension=3,
        config={"max_concurrent": max_concurrent},
    )

    try:
        pool = _pool(embedder.client)
        assert pool._max_connections == 1
        assert pool._max_keepalive_connections == 1
    finally:
        embedder.close()


@pytest.mark.asyncio
async def test_account_query_reaches_http_while_four_documents_hold_connections():
    from openviking.concurrency import AsyncSemaphore
    from openviking.config.embedding import _bind_account_state
    from openviking.models.vlm.token_usage import TokenUsageTracker

    release = threading.Event()
    entered = threading.Barrier(5)

    class Handler(_EmbeddingHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if body["input_type"] == "document":
                entered.wait(timeout=5)
                release.wait(timeout=5)
            self.send_embedding()

    with _embedding_server(Handler) as server:
        embedder = OpenAIDenseEmbedder(
            model_name="bge-m3",
            api_base=f"http://127.0.0.1:{server.server_port}/v1",
            api_key="test",
            dimension=3,
            config={"max_concurrent": 4, "max_retries": 0},
            query_param="query",
            document_param="document",
            encoding_format="float",
        )
        _bind_account_state(embedder, AsyncSemaphore(4), AsyncSemaphore(2), TokenUsageTracker(), "test")
        documents = [asyncio.create_task(embedder.embed_async("document")) for _ in range(4)]
        try:
            await asyncio.to_thread(entered.wait, 5)
            query = await asyncio.wait_for(embedder.embed_async("query", is_query=True), timeout=1)
            assert query.dense_vector == pytest.approx([0.1, 0.2, 0.3])
            assert all(not document.done() for document in documents)
        finally:
            release.set()
            await asyncio.gather(*documents)
            embedder.close()
