# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Rerank models for OpenViking.

Provides rerank functionality for hierarchical retrieval with multiple provider support:
- cohere: Cohere Rerank v3.5 API
- openai: OpenAI-compatible rerank API
- jev: Jev (TypeSafe System One) rerank
"""

from openviking.models.rerank.base import RerankBase
from openviking.models.rerank.cohere_rerank import CohereRerankClient
from openviking.models.rerank.jev_rerank import JevRerankClient
from openviking.models.rerank.openai_rerank import OpenAIRerankClient

__all__ = [
    "RerankBase",
    "RerankClient",
    "CohereRerankClient",
    "JevRerankClient",
    "OpenAIRerankClient",
]


class RerankClient:
    """Select the configured reranking client for retrieval."""

    @staticmethod
    def from_config(config):
        if not config or not config.is_available():
            return None
        clients = {"openai": OpenAIRerankClient, "cohere": CohereRerankClient, "jev": JevRerankClient}
        return clients[config._effective_provider()].from_config(config)
