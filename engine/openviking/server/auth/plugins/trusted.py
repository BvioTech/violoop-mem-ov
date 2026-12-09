# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Trusted mode authentication plugin."""

from __future__ import annotations

import hmac
import sys
from typing import Optional

from fastapi import Request

from openviking.core.identifiers import validate_account_id, validate_user_id
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.identity import ResolvedIdentity, Role
from openviking_cli.exceptions import InvalidArgumentError, UnauthenticatedError
from openviking_cli.utils import get_logger

_LOCALHOST_HOSTS = {"127.0.0.1", "localhost", "::1"}
_TRUSTED_ROLE_HEADER = "X-OpenViking-Role"
_TRUSTED_ASSERTABLE_ROLES = {
    Role.USER: Role.USER,
    Role.ADMIN: Role.ADMIN,
}

logger = get_logger(__name__)


def _is_localhost(host: str) -> bool:
    return host in _LOCALHOST_HOSTS


def _configured_root_api_key(request: Request) -> Optional[str]:
    config = getattr(request.app.state, "config", None)
    key = getattr(config, "root_api_key", None)
    return key if key != "" else None


def _normalize_request_value(value: object) -> Optional[str]:
    if isinstance(value, str):
        normalized = value.strip()
        return normalized or None
    return None


def _explicit_identity_from_request(request: Request) -> tuple[Optional[str], Optional[str]]:
    path_params = getattr(request, "path_params", {}) or {}
    query_params = request.query_params

    account_id = _normalize_request_value(path_params.get("account_id"))
    if account_id is None:
        account_id = _normalize_request_value(query_params.get("account_id"))

    user_id = _normalize_request_value(path_params.get("user_id"))
    if user_id is None:
        user_id = _normalize_request_value(query_params.get("user_id"))

    return account_id, user_id


def _trusted_request_requires_explicit_identity(path: str) -> bool:
    return not _is_trusted_admin_path(path)


def _validate_trusted_identity(account_id: str, user_id: str) -> None:
    """Reject invalid identity path components before registry lookup or enqueueing."""
    account_error = validate_account_id(account_id)
    if account_error:
        raise InvalidArgumentError(account_error)
    user_error = validate_user_id(user_id)
    if user_error:
        raise InvalidArgumentError(user_error)


def _is_trusted_admin_path(path: str) -> bool:
    return path == "/api/v1/admin" or path.startswith("/api/v1/admin/")


def _asserted_role_from_header(request: Request, *, allow_assertion: bool) -> Optional[Role]:
    raw_role = request.headers.get(_TRUSTED_ROLE_HEADER)
    normalized_role = _normalize_request_value(raw_role)
    if normalized_role is None:
        return None
    if not allow_assertion:
        raise InvalidArgumentError(
            f"{_TRUSTED_ROLE_HEADER} requires trusted mode with Root API Key enabled."
        )

    role = normalized_role.lower()
    if role not in _TRUSTED_ASSERTABLE_ROLES:
        raise InvalidArgumentError(f"{_TRUSTED_ROLE_HEADER} must be one of: user, admin.")
    return _TRUSTED_ASSERTABLE_ROLES[role]


class TrustedAuthPlugin(AuthPlugin):
    """Trusted mode: trust X-OpenViking-Account/User headers.

    Optionally validates a configured root_api_key. An authenticated gateway may assert the caller role.
    """

    auth_mode = "trusted"

    async def resolve_identity(
        self,
        request: Request,
        *,
        api_key: Optional[str] = None,
        x_openviking_account: Optional[str] = None,
        x_openviking_user: Optional[str] = None,
    ) -> ResolvedIdentity:
        configured_root_api_key = _configured_root_api_key(request)
        if configured_root_api_key:
            if not api_key:
                raise UnauthenticatedError(
                    "Missing API Key in trusted mode with Root API Key enabled."
                )
            if not hmac.compare_digest(api_key, configured_root_api_key):
                raise UnauthenticatedError(
                    "Invalid API Key in trusted mode with Root API Key enabled."
                )
        asserted_role = _asserted_role_from_header(
            request,
            allow_assertion=bool(configured_root_api_key),
        )

        explicit_account_id, explicit_user_id = _explicit_identity_from_request(request)
        if (
            x_openviking_account
            and explicit_account_id
            and x_openviking_account != explicit_account_id
        ):
            raise InvalidArgumentError(
                "Trusted mode X-OpenViking-Account must match explicit account_id in the URL."
            )
        if x_openviking_user and explicit_user_id and x_openviking_user != explicit_user_id:
            raise InvalidArgumentError(
                "Trusted mode X-OpenViking-User must match explicit user_id in the URL."
            )

        effective_account_id = explicit_account_id or x_openviking_account
        effective_user_id = explicit_user_id or x_openviking_user

        # A verified Root key is the caller identity for admin routes. Path
        # parameters such as ``account_id`` identify the managed resource, so
        # they must not be mistaken for a partial caller identity.
        is_admin_path = _is_trusted_admin_path(request.url.path)
        if is_admin_path:
            if configured_root_api_key:
                return ResolvedIdentity(
                    role=Role.ROOT,
                    account_id=effective_account_id or "trusted",
                    user_id=effective_user_id or "trusted",
                )
            if bool(effective_account_id) != bool(effective_user_id):
                raise InvalidArgumentError(
                    "Trusted mode requests must include "
                    "X-OpenViking-Account or explicit account_id in the URL and "
                    "X-OpenViking-User or explicit user_id in the URL."
                )
            if not effective_account_id and not effective_user_id:
                return ResolvedIdentity(
                    role=Role.ROOT,
                    account_id="trusted",
                    user_id="trusted",
                )

        if _trusted_request_requires_explicit_identity(request.url.path):
            missing_fields = []
            if not effective_account_id:
                missing_fields.append("X-OpenViking-Account or explicit account_id in the URL")
            if not effective_user_id:
                missing_fields.append("X-OpenViking-User or explicit user_id in the URL")
            if missing_fields:
                raise InvalidArgumentError(
                    "Trusted mode requests must include " + " and ".join(missing_fields) + "."
                )

        if effective_account_id and effective_user_id:
            _validate_trusted_identity(effective_account_id, effective_user_id)

        return ResolvedIdentity(
            role=asserted_role or Role.USER,
            account_id=effective_account_id or "trusted",
            user_id=effective_user_id or "trusted",
        )

    def validate_config(self, config) -> None:
        if config.root_api_key and config.root_api_key != "":
            return
        if _is_localhost(config.host):
            import logging

            logger = logging.getLogger(__name__)
            logger.warning(
                "Trusted mode without API key: authentication trusts "
                "X-OpenViking-Account/User headers. This is allowed because "
                "the server is bound to localhost (%s).",
                config.host,
            )
            return
        import logging

        logger = logging.getLogger(__name__)
        logger.error(
            "SECURITY: server.auth_mode='trusted' requires server.root_api_key when "
            "server.host is '%s' (non-localhost). Only localhost trusted mode may run "
            "without an API key.",
            config.host,
        )
        logger.error(
            "To fix, either:\n"
            "  1. Set server.root_api_key in ov.conf, or\n"
            '  2. Bind trusted mode to localhost (server.host = "127.0.0.1")'
        )
        sys.exit(1)

    async def initialize(self, app, service, config) -> None:
        app.state.api_key_manager = None

    def requires_api_key_manager(self) -> bool:
        return False

    def can_skip_api_key_for_bot_proxy(self) -> bool:
        return True

    def get_request_context_checks(
        self,
        path: str,
        identity: ResolvedIdentity,
    ) -> None:
        is_admin_path = _is_trusted_admin_path(path)
        if not is_admin_path:
            if not identity.account_id:
                raise InvalidArgumentError(
                    "Trusted mode requests must include X-OpenViking-Account."
                )
            if not identity.user_id:
                raise InvalidArgumentError("Trusted mode requests must include X-OpenViking-User.")
