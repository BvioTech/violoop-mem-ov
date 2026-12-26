"""
Shared fixtures for `tests/metrics/`.

The metrics test suite is split into feature-aligned subdirectories. This `conftest.py`
provides small, reusable fixtures/helpers that are broadly useful across those areas.
"""

from __future__ import annotations

from collections.abc import Callable

import pytest

from openviking.metrics.core.registry import MetricRegistry
from openviking.metrics.exporters.prometheus import PrometheusExporter


@pytest.fixture()
def registry() -> MetricRegistry:
    """
    Return a fresh metric registry for a single test.

    This ensures tests do not share cross-test metric state.
    """

    return MetricRegistry()


@pytest.fixture()
def render_prometheus() -> Callable[[MetricRegistry], str]:
    """
    Return a callable that renders a registry into Prometheus exposition format text.

    This is a fixture (not a plain helper import) so tests across subdirectories can use it
    without importing from `conftest.py`.
    """

    def _render(reg: MetricRegistry) -> str:
        return PrometheusExporter(registry=reg).render()

    return _render
