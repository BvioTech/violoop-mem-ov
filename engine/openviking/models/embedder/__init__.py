# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Embedding interfaces and OpenAI-compatible implementations."""

from openviking.models.embedder.base import (
    AllCredentialsFailedError,
    CompositeHybridEmbedder,
    DenseEmbedderBase,
    EmbedderBase,
    EmbedResult,
    FailoverEmbedder,
    HybridEmbedderBase,
    SparseEmbedderBase,
)
from openviking.models.embedder.openai_embedders import OpenAIDenseEmbedder

__all__ = [
    "EmbedResult",
    "EmbedderBase",
    "DenseEmbedderBase",
    "SparseEmbedderBase",
    "HybridEmbedderBase",
    "CompositeHybridEmbedder",
    "FailoverEmbedder",
    "AllCredentialsFailedError",
    "OpenAIDenseEmbedder",
]
