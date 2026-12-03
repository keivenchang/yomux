# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Classify recorded failures for developer log and fixture diagnostics.

Browser soak and gate retirement treat warning/error records as release blockers.
Expected caller outcomes use info while retaining their identity and correlation.
Only recognized typed outcomes may be downgraded: missing paths and denied access
are outcomes, while conflicts and size limits need a producer-specific contract.
A stats browser-upload upgrade rejection must name its caller_outcome_owner;
protocol upgrades between services still require operator action. Unknown or
malformed failures remain faults. Native server logging owns production records.
"""

from __future__ import annotations

from collections.abc import Mapping
from http import HTTPStatus
from typing import Any


EXPECTED_CALLER_OUTCOME_CODES = frozenset({
    "path_not_found",
    "permission_denied",
    "upgrade_required",
})

CALLER_OUTCOME_OWNER_FIELD = "caller_outcome_owner"
BROWSER_UPLOAD_OUTCOME_OWNER = "statsd.browser_upload"

EXPECTED_OUTCOME_LOG_LEVEL = "info"
FAULT_LOG_LEVEL = "error"


def expected_caller_outcome(error: Any, *, status: int = 0) -> bool:
    """Return whether one typed failure record is an ordinary outcome for its caller.

    ``status`` is the HTTP status the caller is being told, when the writer knows it.  When it is
    not supplied the record's own ``details.status`` decides, because that is where
    ``typed_filesystem_operation_failed_result`` records the status the worker produced.  A record
    with neither is not identifiable and stays a fault.
    """

    if not isinstance(error, Mapping):
        return False
    code = error.get("code")
    if not isinstance(code, str) or code not in EXPECTED_CALLER_OUTCOME_CODES:
        return False
    if not _typed_failure_record_is_well_formed(error):
        return False
    resolved = int(status) if isinstance(status, int) and not isinstance(status, bool) and status > 0 else 0
    if resolved <= 0:
        details = error.get("details")
        recorded = details.get("status") if isinstance(details, Mapping) else None
        if isinstance(recorded, bool) or not isinstance(recorded, int):
            return False
        resolved = recorded
    if code == "upgrade_required":
        # Fail closed: 426 is also the daemon-wide protocol fence an operator must act on, so
        # only the named producer of a stale-payload rejection buys the downgrade.
        details = error["details"]
        return (
            resolved == HTTPStatus.UPGRADE_REQUIRED
            and details.get(CALLER_OUTCOME_OWNER_FIELD) == BROWSER_UPLOAD_OUTCOME_OWNER
        )
    return 400 <= resolved < 500


def failure_record_level(error: Any, *, status: int = 0) -> str:
    """Return the operator-log level one failure record must be written at."""

    return EXPECTED_OUTCOME_LOG_LEVEL if expected_caller_outcome(error, status=status) else FAULT_LOG_LEVEL


def _typed_failure_record_is_well_formed(error: Mapping[str, Any]) -> bool:
    """Reject anything that is not the full typed failure contract.

    A producer that emitted a half-built record is itself the fault being reported, so a
    recognized code inside a malformed envelope must not buy a downgrade.
    """

    message = error.get("message")
    stack = error.get("stack")
    if (
        not isinstance(error.get("origin"), str)
        or not error["origin"]
        or not isinstance(error.get("retryable"), bool)
        or not isinstance(error.get("details"), Mapping)
        or not isinstance(message, Mapping)
        or not isinstance(message.get("key"), str)
        or not message["key"]
        or not isinstance(message.get("fallback"), str)
        or not isinstance(message.get("params"), Mapping)
        or not isinstance(stack, list)
        or not stack
    ):
        return False
    return all(
        isinstance(frame, Mapping)
        and isinstance(frame.get("component"), str)
        and bool(frame["component"])
        and isinstance(frame.get("operation"), str)
        and bool(frame["operation"])
        and isinstance(frame.get("code"), str)
        and bool(frame["code"])
        for frame in stack
    )
