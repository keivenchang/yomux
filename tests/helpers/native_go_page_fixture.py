"""Shared lazy fixture for tests that boot the native Go browser shell."""

from pathlib import Path

import pytest

from tests import isolated_dev_server as native_dev_server
from tests.gate_harness import run_fixture_cleanup_phases
from tests.tmux_runtime import start_isolated_tmux_runtime
from tests.tmux_runtime import stop_isolated_tmux_runtime


@pytest.fixture(scope="session")
def native_go_page_server(tmp_path_factory: pytest.TempPathFactory):
    """One private native Go server per worker supplies the real browser shell."""
    root: Path = tmp_path_factory.mktemp("native-go-page")
    paths = native_dev_server.build_paths(root)
    environment = pytest.MonkeyPatch()
    tmux_runtime = start_isolated_tmux_runtime(environment, root, session_count=1)
    server = None
    try:
        server = native_dev_server.start_isolated_dev_server(
            "native Go browser page", native_dev_server.REPO_ROOT, paths, tmux_runtime, auth_bypass=True,
        )
        yield server
    finally:
        cleanup = []
        if server is not None:
            cleanup.append(("native Go page server", server.stop))
        cleanup.extend((
            ("private tmux", lambda: stop_isolated_tmux_runtime(tmux_runtime)),
            ("fixture environment", environment.undo),
        ))
        run_fixture_cleanup_phases("native Go browser page fixture", cleanup)
