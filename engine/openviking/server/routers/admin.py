# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Runtime configuration and Agent Evolution settings for the managed engine."""

from typing import Any

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from openviking.config.scope import ConfigScope
from openviking.config.validate import ConfigPatchError
from openviking.server.auth import get_request_context, require_auth_root, require_auth_root_or_admin
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext, Role
from openviking.server.models import Response
from openviking_cli.exceptions import FailedPreconditionError, InvalidArgumentError
from openviking_cli.utils.config import get_openviking_config

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])


class SetAgentEvolutionRequest(BaseModel):
    enabled: bool


class ConfigPatchRequest(BaseModel):
    """A three-state sparse PATCH over a config scope's ``RuntimeField`` surface.

    The body is an arbitrary nested object; structural validity (which paths may
    be touched, create-only gating) is enforced by the runtime config manager's
    ``validate_request`` hook, and semantic validity by re-parsing the merged
    config. ``extra`` is intentionally permissive here because the allowlist is
    the model surface, not this envelope.
    """

    settings: dict[str, Any] = Field(default_factory=dict)


def _agent_evolution_account_id(ctx: RequestContext) -> str:
    if ctx.role == Role.ROOT:
        return get_openviking_config().default_account
    return ctx.account_id


@router.get("/agent-evolution", deprecated=True)
@require_auth_root_or_admin
async def get_agent_evolution_status(
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Return the effective Agent Evolution switch for the caller's account."""
    account_id = _agent_evolution_account_id(ctx)
    enabled = await get_service().sessions.get_agent_evolution_enabled(account_id)
    return Response(
        status="ok",
        result={"enabled": enabled, "account_id": account_id},
    )


@router.put("/agent-evolution", deprecated=True)
@require_auth_root_or_admin
async def set_agent_evolution_status(
    body: SetAgentEvolutionRequest,
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Persist and hot-reload Agent Evolution for the caller's account."""
    account_id = _agent_evolution_account_id(ctx)
    service = get_service()
    if service.viking_fs is None:
        raise FailedPreconditionError("OpenViking service is not initialized.")
    runtime_config = _get_runtime_config_manager()
    try:
        await runtime_config.patch_account(
            account_id, {"agent_evolution": {"enabled": body.enabled}}
        )
    except (ConfigPatchError, ValueError) as exc:
        raise InvalidArgumentError(str(exc)) from exc
    enabled = await service.sessions.get_agent_evolution_enabled(account_id)
    return Response(
        status="ok",
        result={"enabled": enabled, "account_id": account_id},
    )


def _get_runtime_config_manager():
    """Return the live runtime config manager, or fail with a clear precondition."""
    service = get_service()
    manager = service.runtime_config_manager
    if manager is None:
        raise FailedPreconditionError("Runtime config manager is not initialized.")
    return manager


@router.get("/configuration")
@require_auth_root
async def get_cluster_configuration(
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Return the cluster layer's explicit runtime configuration."""
    runtime_config = _get_runtime_config_manager()
    settings = await runtime_config.get_settings(ConfigScope.cluster())
    return Response(status="ok", result={"settings": settings})


@router.patch("/configuration")
@require_auth_root
async def patch_cluster_configuration(
    body: ConfigPatchRequest,
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Apply a three-state PATCH to the cluster configuration layer."""
    runtime_config = _get_runtime_config_manager()
    try:
        await runtime_config.patch_cluster(body.settings)
    except (ConfigPatchError, ValueError) as exc:
        raise InvalidArgumentError(str(exc)) from exc
    settings = await runtime_config.get_settings(ConfigScope.cluster())
    return Response(status="ok", result={"settings": settings})
