# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.expr import And, Eq, In, Or, PathScope, RawDSL
from openviking.storage.viking_vector_index_backend import (
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking_cli.session.user_id import UserIdentifier


def _ctx(*, role: Role = Role.USER, actor_peer_id: str | None = None) -> RequestContext:
    return RequestContext(
        user=UserIdentifier("acct", "alice"),
        role=role,
        actor_peer_id=actor_peer_id,
    )


def _build(
    ctx: RequestContext,
    targets: list[str] | None,
    *,
    context_type: str | None = "resource",
    extra_filter=None,
    level: list[int] | None = None,
    acl_enabled: bool = False,
):
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    return backend._build_scope_filter(
        ctx=ctx,
        context_type=context_type,
        target_directories=targets,
        extra_filter=extra_filter,
        level=level,
        acl_enabled=acl_enabled,
    )


def _tenant_filter(ctx: RequestContext, *, acl_enabled: bool = False):
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    return backend._tenant_filter(ctx, acl_enabled=acl_enabled)


class _FailingAsyncAdapter:
    async def call(self, method_name, **kwargs):
        raise RuntimeError(f"{method_name} failed")


class _RecordingAsyncAdapter:
    def __init__(self):
        self.calls = []

    async def call(self, method_name, **kwargs):
        self.calls.append((method_name, kwargs))
        return []


def _single_account_backend(async_adapter, account_id: str | None):
    backend = object.__new__(_SingleAccountBackend)
    backend._bound_account_id = account_id
    backend._operation_condition = threading.Condition()
    backend._operations = {}
    backend._retired = False
    backend._async_adapter = async_adapter
    return backend


def test_descendant_target_elides_only_visible_root_path_filter():
    ctx = _ctx()
    target = "viking://resources/wiki/physics"

    result = _build(
        ctx,
        [target],
        extra_filter=Eq("status", "ready"),
        level=[2],
    )

    assert result == And(
        [
            Eq("context_type", "resource"),
            Eq("account_id", "acct"),
            Or([PathScope("uri", target, depth=-1)]),
            Eq("status", "ready"),
            In("level", [2]),
        ]
    )


def test_equal_visible_root_elides_only_visible_root_path_filter():
    ctx = _ctx()

    result = _build(ctx, ["viking://resources"])

    assert result == And(
        [
            Eq("context_type", "resource"),
            Eq("account_id", "acct"),
            Or([PathScope("uri", "viking://resources", depth=-1)]),
        ]
    )


def test_all_targets_may_be_under_different_visible_roots():
    ctx = _ctx()
    targets = [
        "viking://resources/wiki/physics",
        "viking://user/alice/resources/private-notes",
        "viking://agent/tools/search",
    ]

    result = _build(ctx, targets)

    assert result == And(
        [
            Eq("context_type", "resource"),
            Eq("account_id", "acct"),
            Or(
                [
                    PathScope("uri", "viking://resources/wiki/physics", depth=-1),
                    PathScope("uri", "viking://user/alice/resources/private-notes", depth=-1),
                    PathScope("uri", "viking://agent/tools/search", depth=-1),
                ]
            ),
        ]
    )


def test_mixed_visible_and_outside_targets_keep_original_tenant_filter():
    ctx = _ctx()
    targets = ["viking://resources/wiki", "viking://upload/staged"]

    result = _build(ctx, targets)

    assert result == And(
        [
            Eq("context_type", "resource"),
            _tenant_filter(ctx),
            Or([PathScope("uri", target, depth=-1) for target in targets]),
        ]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("acl_enabled", [False, True])
async def test_keywords_tenant_search_reuses_scope_filter_and_sets_bm25_fields(acl_enabled):
    ctx = _ctx()
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    backend._acl_enabled = AsyncMock(return_value=acl_enabled)
    tenant_backend = SimpleNamespace(search_by_keywords=AsyncMock(return_value=[]))
    backend._get_backend_for_context = AsyncMock(return_value=tenant_backend)

    await backend.search_by_keywords_in_tenant(
        ctx=ctx,
        query="OAuth token",
        context_type="resource",
        target_directories=["viking://resources/docs"],
        extra_filter=Eq("status", "ready"),
        level=[2],
        limit=5,
    )

    kwargs = tenant_backend.search_by_keywords.await_args.kwargs
    assert kwargs["query"] == "OAuth token"
    assert kwargs["mode"] == "bm25"
    assert kwargs["fields"] == ["content"]
    assert kwargs["filter"] == _build(
        ctx,
        ["viking://resources/docs"],
        extra_filter=Eq("status", "ready"),
        level=[2],
        acl_enabled=acl_enabled,
    )
    backend._acl_enabled.assert_awaited_once_with(ctx)
    backend._get_backend_for_context.assert_awaited_once_with(ctx)


def test_segment_prefix_and_visible_root_ancestor_do_not_elide_tenant_filter():
    ctx = _ctx()

    segment_prefix = _build(ctx, ["viking://resources-other/wiki"])
    ancestor = _build(ctx, ["viking://user"])

    assert segment_prefix == And(
        [
            Eq("context_type", "resource"),
            _tenant_filter(ctx),
            Or([PathScope("uri", "viking://resources-other/wiki", depth=-1)]),
        ]
    )
    assert ancestor == And(
        [
            Eq("context_type", "resource"),
            _tenant_filter(ctx),
            Or([PathScope("uri", "viking://user", depth=-1)]),
        ]
    )


def test_no_target_keeps_original_tenant_filter():
    ctx = _ctx()

    assert _build(ctx, None) == And(
        [
            Eq("context_type", "resource"),
            _tenant_filter(ctx),
        ]
    )


@pytest.mark.asyncio
async def test_tenant_search_preserves_raw_scope_across_decay_routes():
    backend = object.__new__(VikingVectorIndexBackend)
    backend.acl_manager = None
    backend.search = AsyncMock(return_value=[])
    ctx = _ctx()
    raw_filter = {"op": "must", "field": "search_tags", "conds": ["team=search"]}
    options = {
        "ctx": ctx,
        "query_vector": [1.0],
        "context_type": "resource",
        "level": [0, 1],
        "target_directories": ["viking://resources/wiki"],
        "extra_filter": raw_filter,
        "limit": 1,
        "offset": 1,
    }
    scope = And(
        [
            Eq("context_type", "resource"),
            Eq("account_id", "acct"),
            Or([PathScope("uri", "viking://resources/wiki", depth=-1)]),
            RawDSL(raw_filter),
            In("level", [0, 1]),
        ]
    )
    await backend.search_in_tenant(**options)
    call = backend.search.await_args.kwargs
    assert backend.search.await_count == 1
    assert call["filter"] == scope
    assert (call["limit"], call["offset"]) == (1, 1)
    assert "advance" not in call

    backend.search.reset_mock()
    event = {"id": "event", "_score": 0.4, "_origin_score": 0.8, "_time_score": 0.5}

    async def recall(**kwargs):
        return [event] if kwargs.get("advance") else [{"id": "ordinary", "_score": 0.7}]

    backend.search.side_effect = recall
    result = await backend.search_in_tenant(**options, events_time_decay_protection="0")
    calls = [call.kwargs for call in backend.search.await_args_list]
    assert len(calls) == 2
    other = next(call for call in calls if "advance" not in call)
    events = next(call for call in calls if "advance" in call)
    assert other["filter"] == And(
        [scope, RawDSL({"op": "must_not", "field": "search_tags", "conds": ["memory_type=events"]})]
    )
    assert events["filter"] == And([scope, Eq("search_tags", "memory_type=events")])
    assert (other["limit"], events["limit"], other["offset"], events["offset"]) == (2, 2, 0, 0)
    assert result == [event]


def test_root_role_keeps_existing_target_only_behavior():
    ctx = _ctx(role=Role.ROOT)
    target = "viking://resources/wiki"

    assert _build(ctx, [target]) == And(
        [
            Eq("context_type", "resource"),
            Or([PathScope("uri", target, depth=-1)]),
        ]
    )


def test_actor_peer_target_retains_account_and_exact_target_scope():
    ctx = _ctx(actor_peer_id="visitor-a")
    target = "viking://user/alice/peers/visitor-a/resources/cases"

    result = _build(ctx, [target])

    assert result == And(
        [
            Eq("context_type", "resource"),
            Eq("account_id", "acct"),
            Or([PathScope("uri", target, depth=-1)]),
        ]
    )


@pytest.mark.asyncio
async def test_search_by_random_propagates_adapter_errors():
    backend = _single_account_backend(_FailingAsyncAdapter(), None)

    with pytest.raises(RuntimeError, match="search_by_random failed"):
        await backend.search_by_random(filter=Eq("uri", "viking://resources/a.md"))


@pytest.mark.asyncio
async def test_search_by_random_reuses_account_filter_for_raw_dsl():
    backend = _single_account_backend(_RecordingAsyncAdapter(), "acct")
    raw_filter = {"op": "must", "field": "uri", "conds": ["viking://resources"]}

    await backend.search_by_random(filter=raw_filter)

    assert backend._async_adapter.calls == [
        (
            "search_by_random",
            {
                "filter": And([Eq("account_id", "acct"), RawDSL(raw_filter)]),
                "limit": 10,
                "offset": 0,
                "output_fields": None,
                "advance": None,
            },
        )
    ]
