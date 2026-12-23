# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""VLM (Vision-Language Model) module"""

from .backends.openai_vlm import OpenAIVLM
from .base import (
    AllCredentialsFailedError,
    FailoverVLM,
    MultiCredentialVLM,
    VLMBase,
    VLMFactory,
)
from .registry import get_all_provider_names, is_valid_provider

__all__ = [
    "VLMBase",
    "VLMFactory",
    "FailoverVLM",
    "MultiCredentialVLM",
    "AllCredentialsFailedError",
    "OpenAIVLM",
    "get_all_provider_names",
    "is_valid_provider",
]
