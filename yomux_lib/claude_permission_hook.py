"""Persisted Claude hook entrypoint for :mod:`tools.approval.claude_permission_hook`."""

from tools.approval import claude_permission_hook as _implementation
import sys

sys.modules[__name__] = _implementation

if __name__ == "__main__":
    raise SystemExit(_implementation.main())
