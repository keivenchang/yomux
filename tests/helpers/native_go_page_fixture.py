"""Shared lazy fixtures for tests that boot the native Go browser shell, one server per xdist worker."""

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest

from tests import isolated_dev_server as native_dev_server
from tests.gate_harness import run_fixture_cleanup_phases
from tests.tmux_runtime import start_isolated_tmux_runtime
from tests.tmux_runtime import stop_isolated_tmux_runtime


@contextmanager
def worker_go_server(
    tmp_path_factory: pytest.TempPathFactory, directory: str, label: str,
) -> Iterator[native_dev_server.IsolatedDevServer]:
    """One private native Go server (own state directory and tmux runtime) for the whole worker."""
    root: Path = tmp_path_factory.mktemp(directory)
    paths = native_dev_server.build_paths(root)
    environment = pytest.MonkeyPatch()
    tmux_runtime = start_isolated_tmux_runtime(environment, root, session_count=1)
    server = None
    try:
        server = native_dev_server.start_isolated_dev_server(
            label, native_dev_server.REPO_ROOT, paths, tmux_runtime, auth_bypass=True,
        )
        yield server
    finally:
        cleanup = []
        if server is not None:
            cleanup.append((f"{label} server", server.stop))
        cleanup.extend((
            ("private tmux", lambda: stop_isolated_tmux_runtime(tmux_runtime)),
            ("fixture environment", environment.undo),
        ))
        run_fixture_cleanup_phases(f"{label} fixture", cleanup)


@pytest.fixture(scope="session")
def native_go_page_server(tmp_path_factory: pytest.TempPathFactory):
    """One private native Go server per worker supplies the real browser shell."""
    with worker_go_server(tmp_path_factory, "native-go-page", "native Go browser page") as server:
        yield server


@pytest.fixture(scope="session")
def picture_page_server(tmp_path_factory: pytest.TempPathFactory):
    """One private native Go server per worker for the picture browser tests.

    These tests keep documents under their own tmp_path. A separate server keeps their
    browser and watcher state independent of the native Go shell fixture.
    """
    with worker_go_server(tmp_path_factory, "picture-page", "picture browser page") as server:
        yield server


@pytest.fixture
def picture_server(picture_page_server):
    """The worker's picture server for one test, which must leave its saved configuration as it found it.

    A page's own state lives in the browser and is reset with it; what a test could leave behind for the
    next one is the server's saved settings and auth files, so a test that changes them fails here
    instead of leaking. Such a test needs its own server from isolated_dev_server_factory.
    """
    server = picture_page_server
    config = [server.paths.config_dir / name for name in ("settings.yaml", "auth.yaml")]

    def saved():
        return [path.read_bytes() if path.exists() else None for path in config]

    before = saved()
    yield server
    assert saved() == before, (
        f"{server.label} saved configuration changed during the test; a later test on this "
        "worker would start from it, so give this test its own isolated_dev_server_factory server"
    )
