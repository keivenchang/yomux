# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Run the repository-root install.sh against a local release server."""

from __future__ import annotations

import hashlib
import http.server
import gzip
import io
import json
import os
import platform
import shutil
import socket
import subprocess
import tarfile
import threading
from pathlib import Path
from typing import Iterator

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
INSTALLER = REPO_ROOT / "install.sh"
TARGET = ("macos" if platform.system() == "Darwin" else "linux") + "-" + (
    "aarch64" if platform.machine() in {"aarch64", "arm64"} else "x86_64")
REAL_TOOLS = ("sh", "curl", "tar", "gzip", "awk", "sed", "bash", "sha256sum", "shasum", "openssl", "grep", "head", "tail",
              "cat", "cut", "df", "dirname", "mkdir", "mktemp", "mv", "rm", "ln", "chmod", "uname", "tr")


def fake_server_script(version: str) -> str:
    return f"#!/bin/sh\ncase \"$1\" in --version) echo 'yomux-go {version}' ;; *) exit 0 ;; esac\n"


def bundle_bytes(version: str, *, binary: str | None = None, extra: dict[str, tuple[str, int]] | None = None) -> bytes:
    top = f"yomux-{version}-{TARGET}"
    files = {**(extra or {}),
        "yomux-go": (binary if binary is not None else fake_server_script(version), 0o755),
        "version.yaml": (f'version: "{version}"\n', 0o644),
        "release.json": (json.dumps({"schema": 1, "version": version, "target": TARGET}), 0o644),
        "static/yomux.js": ("// fixture\n", 0o644),
    }
    buffer = io.BytesIO()
    # A fixed gzip header mtime keeps the bundle bytes (and their sha256) identical across calls.
    with gzip.GzipFile(fileobj=buffer, mode="wb", mtime=0) as compressed, \
            tarfile.open(fileobj=compressed, mode="w") as archive:
        directory = tarfile.TarInfo(top)
        directory.type, directory.mode = tarfile.DIRTYPE, 0o755
        archive.addfile(directory)
        for name, (body, mode) in files.items():
            data = body.encode()
            info = tarfile.TarInfo(f"{top}/{name}")
            info.size, info.mode = len(data), mode
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


class ReleaseServer:
    """Serve latest.json and bundles from memory; tests swap them between runs."""

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        files = self.files

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802 - http.server API
                body = files.get(self.path.lstrip("/"))
                if body is None:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                return

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def publish(self, version: str, bundle: bytes, *, sha256: str | None = None) -> None:
        name = f"yomux-{version}-{TARGET}.tar.gz"
        self.files[name] = bundle
        digest = sha256 or hashlib.sha256(bundle).hexdigest()
        # Same one-target-per-line layout tools/release_bundle.sh writes.
        manifest = ('{\n  "schema": 1,\n  "version": "%s",\n  "assets": {\n    "%s": {"name": "%s", "url": "%s", '
                    '"sha256": "%s", "size": %d}\n  }\n}\n') % (version, TARGET, name, name, digest, len(bundle))
        self.files["latest.json"] = manifest.encode()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()


@pytest.fixture
def release_server() -> Iterator[ReleaseServer]:
    server = ReleaseServer()
    yield server
    server.close()


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@pytest.fixture
def sandbox(tmp_path: Path) -> dict[str, Path]:
    """A HOME, an install prefix, and a PATH of real tools plus a fake tmux 3.4."""

    tools = tmp_path / "tools"
    tools.mkdir()
    for name in REAL_TOOLS:
        found = shutil.which(name)
        if found:
            (tools / name).symlink_to(found)
    for required in ("curl", "tar", "gzip", "awk", "sed", "bash"):
        assert (tools / required).exists(), f"test host lacks {required}"
    fake_tmux = tools / "tmux"
    fake_tmux.write_text("#!/bin/sh\necho 'tmux 3.4'\n")
    fake_tmux.chmod(0o755)
    home = tmp_path / "home"
    home.mkdir()
    return {"tools": tools, "home": home, "prefix": home / ".local"}


def run_installer(sandbox: dict[str, Path], server: ReleaseServer | None, *args: str,
                  path_prefix: Path | None = None, env_extra: dict[str, str] | None = None,
                  ) -> subprocess.CompletedProcess[str]:
    env = {"HOME": str(sandbox["home"]), "PATH": str(sandbox["tools"]), "LC_ALL": "C"}
    if path_prefix is not None:
        env["PATH"] = f"{path_prefix}:{env['PATH']}"
    if server is not None:
        env["YOMUX_MANIFEST_URL"] = server.url + "/latest.json"
        # The local release server is plain http; production URLs must be https.
        env["YOMUX_INSTALL_ALLOW_INSECURE"] = "1"
    env.update(env_extra or {})
    # stdin is closed so no prompt can block; the installer must read /dev/tty instead.
    return subprocess.run(["sh", str(INSTALLER), *args], env=env, stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=120, check=False)


def test_dry_run_reports_checks_and_changes_nothing(sandbox: dict[str, Path], release_server: ReleaseServer) -> None:
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    port = free_port()
    result = run_installer(sandbox, release_server, "--dry-run", "--port", str(port))
    assert result.returncode == 0, result.stderr
    for line in (f"ok    platform {TARGET}", "ok    tmux 3.4", f"ok    port {port} is free",
                 f"ok    release 0.0.1 for {TARGET}", "[dry-run] would download", "[dry-run] would write",
                 "[dry-run] would create the first admin account"):
        assert line in result.stdout, result.stdout
    assert list(sandbox["home"].iterdir()) == []


def test_install_then_upgrade_keeps_old_version_and_saved_port(sandbox: dict[str, Path],
                                                               release_server: ReleaseServer) -> None:
    prefix = sandbox["prefix"]
    lib = prefix / "lib" / "yomux"
    port = free_port()
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    first = run_installer(sandbox, release_server, "--no-start", "--port", str(port))
    assert first.returncode == 0, first.stderr
    assert os.readlink(lib / "current") == "0.0.1"
    assert (lib / "0.0.1" / ".bundle-sha256").read_text().strip() == hashlib.sha256(bundle_bytes("0.0.1")).hexdigest()
    assert f"port={port}\n" in (lib / "launcher.conf").read_text()
    assert f"manifest_url={release_server.url}/latest.json\n" in (lib / "launcher.conf").read_text()
    wrapper = prefix / "bin" / "yomux"
    assert os.access(wrapper, os.X_OK)
    assert f"lib_dir='{lib}'" in wrapper.read_text()
    # The prefix bin folder is not on the sandbox PATH, so the exact export line is printed.
    assert f'export PATH="{prefix / "bin"}:$PATH"' in first.stderr
    version = subprocess.run([str(wrapper), "version"], env={"HOME": str(sandbox["home"]), "PATH": str(sandbox["tools"])},
                             capture_output=True, text=True, timeout=30, check=True)
    assert version.stdout.strip() == "yomux-go 0.0.1"

    release_server.publish("0.0.2", bundle_bytes("0.0.2"))
    second = run_installer(sandbox, release_server, "--no-start", path_prefix=prefix / "bin")
    assert second.returncode == 0, second.stderr
    assert "existing install: version 0.0.1" in second.stdout
    assert os.readlink(lib / "current") == "0.0.2"
    assert (lib / "0.0.1" / "yomux-go").is_file()
    assert f"port={port}\n" in (lib / "launcher.conf").read_text()
    assert "is not on your PATH" not in second.stderr
    assert sorted(entry.name for entry in lib.iterdir()) == ["0.0.1", "0.0.2", "current", "launcher.conf"]


def test_sha256_mismatch_is_refused_without_changes(sandbox: dict[str, Path], release_server: ReleaseServer) -> None:
    lib = sandbox["prefix"] / "lib" / "yomux"
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    assert run_installer(sandbox, release_server, "--no-start", "--port", str(free_port())).returncode == 0
    release_server.publish("0.0.2", bundle_bytes("0.0.2"), sha256="0" * 64)
    result = run_installer(sandbox, release_server, "--no-start")
    assert result.returncode != 0
    assert "SHA-256 mismatch" in result.stderr and "Nothing was installed" in result.stderr
    assert os.readlink(lib / "current") == "0.0.1"
    assert sorted(entry.name for entry in lib.iterdir()) == ["0.0.1", "current", "launcher.conf"]


def test_bundle_that_cannot_run_here_is_refused(sandbox: dict[str, Path], release_server: ReleaseServer) -> None:
    release_server.publish("0.0.1", bundle_bytes("0.0.1", binary="#!/bin/sh\necho 'cannot execute binary file'\nexit 126\n"))
    result = run_installer(sandbox, release_server, "--no-start", "--port", str(free_port()))
    assert result.returncode != 0
    assert "does not run on this machine" in result.stderr
    assert not (sandbox["prefix"] / "lib" / "yomux" / "current").exists()


def test_old_tmux_is_refused_with_install_hint(sandbox: dict[str, Path], release_server: ReleaseServer) -> None:
    (sandbox["tools"] / "tmux").write_text("#!/bin/sh\necho 'tmux 3.1c'\n")
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    result = run_installer(sandbox, release_server, "--dry-run")
    assert result.returncode != 0
    assert "tmux 3.1c is too old; YOmux needs tmux 3.2 or newer" in result.stderr


def test_busy_port_is_refused_with_alternative(sandbox: dict[str, Path], release_server: ReleaseServer) -> None:
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        # A raw listener never answers HTTP; curl times out instead of being refused.
        result = run_installer(sandbox, release_server, "--dry-run", "--port", str(port))
    assert result.returncode != 0
    assert f"port {port} is already in use" in result.stderr
    assert f"--port {port + 1}" in result.stderr


def test_windows_shell_is_sent_to_wsl(sandbox: dict[str, Path]) -> None:
    (sandbox["tools"] / "uname").unlink()
    fake_uname = sandbox["tools"] / "uname"
    fake_uname.write_text("#!/bin/sh\ncase \"$1\" in -m) echo x86_64 ;; *) echo MINGW64_NT-10.0 ;; esac\n")
    fake_uname.chmod(0o755)
    result = run_installer(sandbox, None, "--dry-run")
    assert result.returncode != 0
    assert "Install WSL" in result.stderr


def test_source_built_install_is_left_alone(sandbox: dict[str, Path], release_server: ReleaseServer) -> None:
    lib = sandbox["prefix"] / "lib" / "yomux"
    lib.mkdir(parents=True)
    (lib / "yomux-go").write_text("source build")
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    result = run_installer(sandbox, release_server, "--no-start")
    assert result.returncode != 0
    assert "make setup" in result.stderr
    assert sorted(entry.name for entry in lib.iterdir()) == ["yomux-go"]


def test_plain_http_manifest_is_refused_without_the_insecure_override(sandbox: dict[str, Path],
                                                                      release_server: ReleaseServer) -> None:
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    result = run_installer(sandbox, release_server, "--dry-run", "--port", str(free_port()),
                           env_extra={"YOMUX_INSTALL_ALLOW_INSECURE": "0"})
    assert result.returncode != 0
    assert "the release manifest URL must use https" in result.stderr
    ftp = run_installer(sandbox, None, "--dry-run", "--port", str(free_port()),
                        env_extra={"YOMUX_MANIFEST_URL": "ftp://example.com/latest.json"})
    assert ftp.returncode != 0 and "must use https" in ftp.stderr


def test_plain_http_bundle_in_a_local_manifest_is_refused(sandbox: dict[str, Path], tmp_path: Path) -> None:
    manifest = tmp_path / "latest.json"
    manifest.write_text('{\n  "schema": 1,\n  "version": "0.0.1",\n  "assets": {\n    "%s": {"name": "b.tar.gz", '
                        '"url": "http://example.com/b.tar.gz", "sha256": "%s", "size": 10}\n  }\n}\n' % (TARGET, "a" * 64))
    result = run_installer(sandbox, None, "--dry-run", "--port", str(free_port()),
                           env_extra={"YOMUX_MANIFEST_URL": manifest.as_uri()})
    assert result.returncode != 0
    assert "the release bundle URL must use https, got: http://example.com/b.tar.gz" in result.stderr


def _assert_current_switched_atomically(lib: Path) -> None:
    assert (lib / "current").is_symlink() and os.readlink(lib / "current") == "0.0.2"
    # A non-atomic or link-following rename would leave a link inside the old version.
    assert not os.path.lexists(lib / "0.0.1" / "0.0.2") and not os.path.lexists(lib / "0.0.1" / ".current.partial")
    assert sorted(entry.name for entry in lib.iterdir()) == ["0.0.1", "0.0.2", "current", "launcher.conf"]


def test_current_switch_renames_a_new_link_over_the_old_one(sandbox: dict[str, Path],
                                                             release_server: ReleaseServer) -> None:
    lib = sandbox["prefix"] / "lib" / "yomux"
    port = str(free_port())
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    assert run_installer(sandbox, release_server, "--no-start", "--port", port).returncode == 0
    release_server.publish("0.0.2", bundle_bytes("0.0.2"))
    result = run_installer(sandbox, release_server, "--no-start")
    assert result.returncode == 0, result.stderr
    _assert_current_switched_atomically(lib)


def test_current_switch_uses_bsd_mv_h_when_mv_lacks_t(sandbox: dict[str, Path], release_server: ReleaseServer,
                                                      tmp_path: Path) -> None:
    """macOS mv has no -T; its -h form must replace the link, not move into its target."""

    lib = sandbox["prefix"] / "lib" / "yomux"
    real_mv = shutil.which("mv")
    assert real_mv
    shim = tmp_path / "bsd-mv"
    shim.mkdir()
    rejected_t = tmp_path / "mv-rejected-T"
    used_h = tmp_path / "mv-used-h"
    # Like BSD mv: reject -T; treat -h as "do not follow a link target" (GNU -T here).
    # Each branch leaves its own marker file so the test observes which forms ran.
    (shim / "mv").write_text(
        "#!/bin/sh\nfor a in \"$@\"; do case \"$a\" in -T) : > %s; exit 64 ;; esac; done\n"
        "if [ \"$1\" = -h ]; then shift; : > %s; exec %s -T \"$@\"; fi\nexec %s \"$@\"\n"
        % (rejected_t, used_h, real_mv, real_mv))
    (shim / "mv").chmod(0o755)
    port = str(free_port())
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    assert run_installer(sandbox, release_server, "--no-start", "--port", port, path_prefix=shim).returncode == 0
    release_server.publish("0.0.2", bundle_bytes("0.0.2"))
    result = run_installer(sandbox, release_server, "--no-start", path_prefix=shim)
    assert result.returncode == 0, result.stderr
    assert rejected_t.is_file() and used_h.is_file()
    _assert_current_switched_atomically(lib)


def test_existing_http_mode_yomux_on_the_port_is_recognized(sandbox: dict[str, Path],
                                                             release_server: ReleaseServer) -> None:
    class Health(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - http.server API
            body = b'{"ok":true}' if self.path == "/healthz" else b"YOmux"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: object) -> None:
            return

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Health)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        release_server.publish("0.0.1", bundle_bytes("0.0.1"))
        port = httpd.server_address[1]
        result = run_installer(sandbox, release_server, "--dry-run", "--port", str(port))
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join()
    assert result.returncode == 0, result.stderr
    assert f"port {port} already serves YOmux" in result.stdout


def test_wrapper_quotes_an_install_dir_with_a_single_quote(sandbox: dict[str, Path],
                                                           release_server: ReleaseServer) -> None:
    prefix = sandbox["home"] / "it's here"
    release_server.publish("0.0.1", bundle_bytes("0.0.1"))
    result = run_installer(sandbox, release_server, "--no-start", "--port", str(free_port()), "--prefix", str(prefix))
    assert result.returncode == 0, result.stderr
    wrapper = prefix / "bin" / "yomux"
    version = subprocess.run([str(wrapper), "version"], env={"HOME": str(sandbox["home"]), "PATH": str(sandbox["tools"])},
                             capture_output=True, text=True, timeout=30, check=False)
    assert version.returncode == 0, version.stderr
    assert version.stdout.strip() == "yomux-go 0.0.1"


def test_piped_installer_is_not_consumed_by_a_child_reading_stdin(sandbox: dict[str, Path],
                                                                  release_server: ReleaseServer) -> None:
    """`curl | sh` feeds the script on stdin; a child reading stdin would eat the rest of it."""

    seen = sandbox["home"] / "stdin-seen"
    greedy = f"#!/bin/sh\ncat > '{seen}'\nexit 0\n"
    binary = "#!/bin/sh\ncat >> '%s'\ncase \"$1\" in --version) echo 'yomux-go 0.0.1' ;; esac\nexit 0\n" % seen
    release_server.publish("0.0.1", bundle_bytes("0.0.1", binary=binary, extra={"boot.sh": (greedy, 0o755)}))
    env = {"HOME": str(sandbox["home"]), "PATH": str(sandbox["tools"]), "LC_ALL": "C",
           "YOMUX_MANIFEST_URL": release_server.url + "/latest.json", "YOMUX_INSTALL_ALLOW_INSECURE": "1"}
    # stdin is the script file itself (`sh < install.sh`): shells read it a line
    # at a time, so a child that reads stdin would swallow the rest of the script.
    # start_new_session drops the controlling terminal, as under a non-interactive pipe.
    for shell in ("sh", "bash"):
        seen.unlink(missing_ok=True)
        with INSTALLER.open("rb") as script:
            result = subprocess.run([shell, "-s", "--", "--port", str(free_port())], env=env, stdin=script,
                                    capture_output=True, text=True, timeout=120, check=False, start_new_session=True)
        assert result.returncode == 0, (shell, result.stderr)
        assert "Daily use: yomux (start)" in result.stdout, (shell, result.stdout)
        assert seen.exists() and seen.read_text() == "", shell
