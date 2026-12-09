# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OpenViking HTTP Server routers."""

from openviking.server.routers.admin import router as admin_router
from openviking.server.routers.agent_evolution import router as agent_evolution_router
from openviking.server.routers.compile import router as compile_router
from openviking.server.routers.content import router as content_router
from openviking.server.routers.filesystem import router as filesystem_router
from openviking.server.routers.metrics import router as metrics_router
from openviking.server.routers.pack import router as pack_router
from openviking.server.routers.search import router as search_router
from openviking.server.routers.sessions import router as sessions_router
from openviking.server.routers.snapshot import router as snapshot_router
from openviking.server.routers.stats import router as stats_router
from openviking.server.routers.system import router as system_router
from openviking.server.routers.tasks import router as tasks_router

__all__ = [
    "admin_router",
    "agent_evolution_router",
    "compile_router",
    "system_router",
    "filesystem_router",
    "content_router",
    "search_router",
    "sessions_router",
    "snapshot_router",
    "stats_router",
    "pack_router",
    "metrics_router",
    "tasks_router",
]
