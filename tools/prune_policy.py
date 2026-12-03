# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""The offered nightly-prune times, owned by a module that imports nothing.

These three values are leaf data: a default, a step, and the list of choices
derived from them.  They live outside ``stats_current`` because both
``workspace.settings`` and ``stats_current.prune_schedule`` need them, and an
edge between those two packages closes an import cycle.

The cycle, measured on 2026-08-08, was
``approvald -> yolo_rules -> settings -> workspace.settings ->
stats_current.prune_schedule -> stats_current -> storage -> filesystem.io_ops ->
filesystem -> search -> settings (partially initialised)``.  Every leg except the
``workspace.settings -> prune_schedule`` one predates July; that last edge closed
the ring.  This is historical context: the old standalone Python service entry
point was ``python3 -m yomux_lib.approvald``.  That import failure prevented each
local service launched in its own process from starting, while the in-process
test suite stayed green because it imported the whole package once in dependency
order and never spawned a module alone.

This module must not import settings, filesystem, or stats packages. Such an
import can rebuild the ring and remain invisible to tests that do not spawn a
real child process.
"""

from __future__ import annotations

from typing import Final

DEFAULT_PRUNE_LOCAL_TIME: Final[str] = "02:30"
PRUNE_LOCAL_TIME_STEP_MINUTES: Final[int] = 30
# The offered choices, in clock order.  One owner: settings validates against
# this tuple and the Preferences dropdown renders it.
PRUNE_LOCAL_TIME_CHOICES: Final[tuple[str, ...]] = tuple(
    f"{hour:02d}:{minute:02d}"
    for hour in range(24)
    for minute in range(0, 60, PRUNE_LOCAL_TIME_STEP_MINUTES)
)
