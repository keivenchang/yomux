# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Shared environment and host-local artifacts for Python developer tools."""

from pathlib import Path as _Path
import os as _os
import sys as _sys


# Configure the host-local prefix before any imported tool can write package bytecode.
_sys.dont_write_bytecode = True
from tools.instance_isolation import expose_yomux_legacy_aliases as _expose_yomux_legacy_aliases
from tools.instance_isolation import validate_product_root_environment as _validate_product_root_environment

_expose_yomux_legacy_aliases(_os.environ)
from .worktree_writer import configure_host_local_artifacts as _configure_host_local_artifacts

_validate_product_root_environment(_os.environ)
_configure_host_local_artifacts(_Path(__file__).resolve().parents[2])

del _Path
del _os
del _configure_host_local_artifacts
del _expose_yomux_legacy_aliases
del _validate_product_root_environment
del _sys
