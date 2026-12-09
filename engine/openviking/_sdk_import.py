# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

from importlib import import_module


def import_openviking_sdk():
    return import_module("openviking_sdk")
