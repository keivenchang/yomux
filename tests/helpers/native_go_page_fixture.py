"""Shared lazy fixtures for tests that boot the native Go browser shell, one server per xdist worker."""

from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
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


# The server keeps one watch-client slot (internal/finder/watcher.go: 64 in all) for every page that
# still had a document open when it disconnected, for the whole 300 second lease
# (internal/finder/service.go watchLeaseDuration), and answers a 65th client with 429 Too Many Requests.
# A picture test is a few seconds long, so one worker's server shared by every picture test it runs would
# fill that table. Each test leaves one slot (a few at most); a server therefore serves this many tests
# before the worker starts a new one, which keeps the table at a quarter of its capacity or less.
PICTURE_SERVER_TESTS = 16


class PictureServers:
    """The worker's picture server, replaced by a new one after PICTURE_SERVER_TESTS tests."""

    def __init__(self, tmp_path_factory: pytest.TempPathFactory) -> None:
        self._tmp_path_factory = tmp_path_factory
        self._current: ExitStack | None = None
        self._server: native_dev_server.IsolatedDevServer | None = None
        self.tests_on_current = 0

    def next_server(self) -> native_dev_server.IsolatedDevServer:
        if self._server is not None and self.tests_on_current >= PICTURE_SERVER_TESTS:
            self.retire()
        if self._server is None:
            self._current = ExitStack()
            self._server = self._current.enter_context(
                worker_go_server(self._tmp_path_factory, "picture-page", "picture browser page"))
            self.tests_on_current = 0
        self.tests_on_current += 1
        return self._server

    def retire(self) -> None:
        current, self._current, self._server = self._current, None, None
        if current is not None:
            current.close()


@pytest.fixture(scope="session")
def picture_servers(tmp_path_factory: pytest.TempPathFactory):
    """One private native Go server at a time per worker for the picture browser tests.

    Those tests keep their own documents in their own tmp_path and use the default server options, so
    they only need a running shell. They get servers of their own, not native_go_page_server, so the
    tests that boot that one through a fixture proxy cannot see a picture test's state or the reverse.
    """
    servers = PictureServers(tmp_path_factory)
    try:
        yield servers
    finally:
        servers.retire()


@pytest.fixture
def picture_server(picture_servers):
    """The worker's picture server for one test, which must leave its saved configuration as it found it.

    A page's own state lives in the browser and is reset with it; what a test could leave behind for the
    next one is the server's saved settings and auth files, so a test that changes them fails here
    instead of leaking. Such a test needs its own server from isolated_dev_server_factory.
    """
    server = picture_servers.next_server()
    config = [server.paths.config_dir / name for name in ("settings.yaml", "auth.yaml")]

    def saved():
        return [path.read_bytes() if path.exists() else None for path in config]

    before = saved()
    yield server
    assert saved() == before, (
        f"{server.label} saved configuration changed during the test; a later test on this "
        "worker would start from it, so give this test its own isolated_dev_server_factory server"
    )
