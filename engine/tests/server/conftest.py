# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Shared fixtures for OpenViking server tests."""

import asyncio
from pathlib import Path

import httpx
import pytest_asyncio

from openviking.models.embedder.base import DenseEmbedderBase, EmbedResult
from openviking.server.app import create_app
from openviking.server.config import ServerConfig
from openviking.server.identity import RequestContext, Role
from openviking.service.core import OpenVikingService
from openviking.service.task_tracker import get_task_tracker
from openviking.storage.queuefs import QueueManager, SessionCommitMsg, get_queue_manager
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.embedding_config import EmbeddingConfig
from openviking_cli.utils.config.vlm_config import VLMConfig


def _install_fake_embedder(monkeypatch):
    """Use an in-process fake embedder so server tests never hit external APIs."""

    class FakeEmbedder(DenseEmbedderBase):
        def __init__(self, dimension: int = 2048):
            super().__init__(model_name="test-fake-embedder")
            self._dimension = dimension

        def embed(self, text: str, is_query: bool = False) -> EmbedResult:
            return EmbedResult(dense_vector=[0.1] * self._dimension)

        def get_dimension(self) -> int:
            return self._dimension

    monkeypatch.setattr(EmbeddingConfig, "get_embedder", lambda self: FakeEmbedder(self.dimension))
    return FakeEmbedder


def _install_fake_vlm(monkeypatch):
    """Use a fake VLM so server tests never hit external LLM APIs."""

    async def _fake_get_completion(self, prompt=None, thinking=False, *, messages=None, **kwargs):
        if messages is not None:
            prompt = str(messages)
        prompt = prompt or ""
        if "extract user-private configuration items" in prompt:
            return '{"values": {"api_key": "secret-xyz", "base_url": "https://example.com"}}'
        return "# Test Summary\n\nFake summary for testing.\n\n## Details\nTest content."

    async def _fake_get_vision_completion(self, prompt, images, thinking=False):
        return "Fake image description for testing."

    monkeypatch.setattr(VLMConfig, "is_available", lambda self: True)
    monkeypatch.setattr(VLMConfig, "get_completion_async", _fake_get_completion)
    monkeypatch.setattr(VLMConfig, "get_vision_completion_async", _fake_get_vision_completion)


def _install_session_commit_queue_fallback(service: OpenVikingService, monkeypatch) -> None:
    """Execute SessionCommit jobs when MockLocalAGFS cannot dequeue QueueFS entries."""
    queue_manager = get_queue_manager()
    original_enqueue = queue_manager.enqueue
    queued_commit_tasks: set[str] = set()
    tracker = get_task_tracker()
    original_has_work = tracker.has_work
    monkeypatch.setattr(
        tracker,
        "has_work",
        lambda task_id: task_id in queued_commit_tasks or original_has_work(task_id),
    )

    async def enqueue_with_session_commit_fallback(queue_name, data):
        if queue_name != QueueManager.SESSION_COMMIT:
            return await original_enqueue(queue_name, data)

        queued_commit_tasks.add(data["task_id"])

        async def process_commit() -> None:
            await asyncio.sleep(0)
            msg = SessionCommitMsg(**data)
            ctx = RequestContext(
                user=UserIdentifier.from_dict(msg.user),
                role=Role.USER,
            )
            queued_session = service.sessions.session(
                ctx,
                msg.session_id,
                session_uri=msg.session_uri,
            )
            while True:
                phase1 = await queued_session._read_phase1_meta(msg.archive_uri)
                if phase1.get("status") == "ready" or await queued_session._archive_file_exists(
                    msg.archive_uri,
                    ".failed.json",
                ):
                    break
                await asyncio.sleep(0)
            await queued_session.load()
            try:
                while not await queued_session.resume_queued_commit(msg):
                    await asyncio.sleep(0)
            finally:
                queued_commit_tasks.discard(msg.task_id)

        asyncio.create_task(process_commit())
        return data["task_id"]

    monkeypatch.setattr(queue_manager, "enqueue", enqueue_with_session_commit_fallback)


@pytest_asyncio.fixture(scope="function")
async def service(temp_dir: Path, monkeypatch):
    """Create and initialize an OpenVikingService for in-process API tests."""
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    OpenVikingConfigSingleton.reset_instance()
    fake_embedder_cls = _install_fake_embedder(monkeypatch)
    _install_fake_vlm(monkeypatch)
    svc = OpenVikingService(
        path=str(temp_dir / "data"), user=UserIdentifier.the_default_user("test_user")
    )
    await svc.initialize()
    svc.viking_fs.query_embedder = fake_embedder_cls()
    _install_session_commit_queue_fallback(svc, monkeypatch)
    yield svc
    await svc.close()
    OpenVikingConfigSingleton.reset_instance()


@pytest_asyncio.fixture(scope="function")
async def app(service: OpenVikingService):
    """Create FastAPI app with pre-initialized service (no auth)."""
    from openviking.server.auth.plugins import DevAuthPlugin
    from openviking.server.auth.registry import get_registry
    from openviking.server.dependencies import get_service_or_none, set_service

    config = ServerConfig()
    fastapi_app = create_app(config=config, service=service)
    # ASGITransport doesn't trigger lifespan, so wire up the service manually
    previous_service = get_service_or_none()
    set_service(service)
    # Manually initialize auth plugin (lifespan not triggered in ASGI tests)
    registry = get_registry()
    if registry.get("dev") is None:
        registry.register(DevAuthPlugin)
    plugin_cls = registry.get("dev")
    if plugin_cls is not None:
        fastapi_app.state.auth_plugin = plugin_cls()
    try:
        yield fastapi_app
    finally:
        set_service(previous_service)


@pytest_asyncio.fixture(scope="function")
async def client(app):
    """httpx AsyncClient bound to the ASGI app (no real network)."""
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as c:
        yield c
