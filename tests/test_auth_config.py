import hashlib
import json
import re
import subprocess
import threading
from pathlib import Path

import pytest

from tools.infra import common
from tools import web
from tools.workspace.locales import locale_registry_payload
from tools.workspace.locales import normalize_locale
from tools.workspace.locales import resolve_locale_preference
from tools.workspace.workdir import available_agent_commands
from tools import auth
from tools.infra.shared_config_lock import SharedConfigRevisionConflict
from tools.infra.shared_config_lock import read_shared_document

SOURCE_STATIC_DIR = Path(__file__).resolve().parents[1] / "static_src"


def active_auth_yaml() -> str:
    return """users:
  - username: "keivenc"
    password: "random-password"
    role: "admin"
  - username: "guest"
    password: "guest"
    role: "readonly"
"""


@pytest.mark.parametrize("stored", [
    "pbkdf2_sha256$0$salt$" + "00" * 32,
    "pbkdf2_sha256$-1$salt$" + "00" * 32,
    "pbkdf2_sha256$invalid$salt$" + "00" * 32,
    "pbkdf2_sha256$18446744073709551616$salt$" + "00" * 32,
    "pbkdf2_sha256$1$salt$\xe9",
])
def test_malformed_password_hash_denies_without_raising(stored):
    assert auth.auth_password_matches("incorrect", stored) is False


@pytest.mark.parametrize("hashed", [False, True])
def test_unicode_credentials_use_the_native_utf8_contract(monkeypatch, hashed):
    password = "p\xe4ssword"
    stored = password
    if hashed:
        salt = "s\xe4lt"
        digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 1).hex()
        stored = f"pbkdf2_sha256$1${salt}${digest}"
    monkeypatch.setattr(auth, "current_auth_users", lambda: (auth.AuthUser("\u7528\u6237", stored, "admin"),))
    identity = auth.auth_identity_for_credentials("\u7528\u6237", password)
    assert identity is not None and identity.username == "\u7528\u6237"
    assert auth.auth_identity_for_credentials("\u7528\u6237", "incorrect") is None
    assert auth.auth_identity_for_credentials("other", password) is None


def test_missing_auth_yaml_creates_commented_starter(monkeypatch, tmp_path):
    auth_path = tmp_path / "auth.yaml"
    monkeypatch.setattr(common, "AUTH_CONFIG_PATH", auth_path)
    monkeypatch.setattr(common, "login_username", lambda: "keivenc")
    monkeypatch.setattr(common, "random_auth_password", lambda: "random-password")

    assert common.initialize_auth_config(auth_path) == ()

    text = auth_path.read_text(encoding="utf-8")
    assert "\nusers:\n" in text
    assert '#   - username: "keivenc"' in text
    assert '#     password: "random-password"' in text
    assert "guest" not in text
    assert common.read_auth_users(auth_path) == ()
    assert common.auth_setup_required() is True
    assert auth_path.stat().st_mode & 0o777 == 0o600
    assert auth_path.parent.stat().st_mode & 0o777 == 0o700


def test_auth_reader_never_observes_partial_config_during_atomic_writes(tmp_path):
    path = tmp_path / "auth.yaml"
    first = active_auth_yaml()
    second = first.replace('role: "readonly"', 'role: "admin"')
    failures = []
    done = threading.Event()

    def writer():
        for index in range(40):
            auth.write_auth_config(path, first if index % 2 else second)
        done.set()

    def reader():
        while not done.is_set():
            try:
                auth.read_auth_users(path)
            except Exception as error:
                failures.append(error)

    writers = threading.Thread(target=writer)
    readers = threading.Thread(target=reader)
    readers.start()
    writers.start()
    writers.join()
    readers.join()

    assert failures == []
    assert len(auth.read_auth_users(path)) == 2


def test_auth_stale_document_write_is_refused(tmp_path):
    path = tmp_path / "auth.yaml"
    auth.write_auth_config(path, active_auth_yaml())
    _text, revision = read_shared_document(path)
    auth.write_auth_config(path, active_auth_yaml().replace('role: "readonly"', 'role: "admin"'))

    with pytest.raises(SharedConfigRevisionConflict):
        auth.write_auth_config(path, "# stale document\n", expected_revision=revision)


def test_test_auth_bypass_disables_setup_requirement(monkeypatch, tmp_path):
    auth_path = tmp_path / "auth.yaml"
    monkeypatch.setattr(common, "AUTH_CONFIG_PATH", auth_path)
    monkeypatch.setenv(common.TEST_AUTH_BYPASS_ENV, "1")

    assert common.auth_setup_required() is False
    assert auth_path.exists() is False


def test_legacy_placeholder_auth_yaml_is_replaced_with_commented_starter(monkeypatch, tmp_path):
    auth_path = tmp_path / "auth.yaml"
    auth_path.write_text(
        """users:
  - username: "user"
    password: "password"
    role: "admin"
""",
        encoding="utf-8",
    )
    monkeypatch.setattr(common, "AUTH_CONFIG_PATH", auth_path)
    monkeypatch.setattr(common, "login_username", lambda: "keivenc")
    monkeypatch.setattr(common, "random_auth_password", lambda: "random-password")

    assert common.initialize_auth_config(auth_path) == ()

    text = auth_path.read_text(encoding="utf-8")
    assert "\nusers:\n" in text
    assert '#   - username: "keivenc"' in text
    assert '#     password: "random-password"' in text
    assert "guest" not in text
    assert common.auth_setup_required() is True
    assert auth_path.stat().st_mode & 0o777 == 0o600


def test_uncommented_auth_yaml_is_active(monkeypatch, tmp_path):
    auth_path = tmp_path / "auth.yaml"
    auth_path.write_text(active_auth_yaml(), encoding="utf-8")
    auth_path.chmod(0o644)
    auth_path.parent.chmod(0o755)
    monkeypatch.setattr(common, "AUTH_CONFIG_PATH", auth_path)

    users = common.initialize_auth_config(auth_path)
    assert len(users) == 2
    assert users[0].username == "keivenc"
    assert users[0].role == "admin"
    assert common.auth_password_is_hash(users[0].password)
    assert common.auth_password_matches("random-password", users[0].password)
    assert users[1].username == "guest"
    assert users[1].role == "readonly"
    assert common.auth_password_is_hash(users[1].password)
    assert common.auth_password_matches("guest", users[1].password)
    rewritten = auth_path.read_text(encoding="utf-8")
    assert "password_hash:" in rewritten
    assert 'password: "random-password"' not in rewritten
    assert 'password: "guest"' not in rewritten
    assert common.auth_setup_required() is False
    assert auth_path.stat().st_mode & 0o777 == 0o600
    assert auth_path.parent.stat().st_mode & 0o777 == 0o700


def test_read_only_bridge_auth_config_does_not_rewrite_plaintext(monkeypatch, tmp_path):
    auth_path = tmp_path / "auth.yaml"
    original = active_auth_yaml()
    auth_path.write_text(original, encoding="utf-8")
    monkeypatch.setenv(auth.AUTH_CONFIG_READ_ONLY_ENV, "1")

    users = auth.initialize_auth_config(auth_path)

    assert [user.username for user in users] == ["keivenc", "guest"]
    assert [user.password for user in users] == ["random-password", "guest"]
    assert auth_path.read_text(encoding="utf-8") == original


def test_auth_cookie_secret_persists(tmp_path):
    secret_path = tmp_path / "auth-cookie-secret"

    first = common.load_auth_cookie_secret(secret_path)
    second = common.load_auth_cookie_secret(secret_path)

    assert len(first) == 32
    assert second == first
    assert secret_path.stat().st_mode & 0o777 == 0o600
    assert secret_path.parent.stat().st_mode & 0o777 == 0o700


def test_auth_cookie_secret_reuses_a_native_peer_published_during_generation(monkeypatch, tmp_path):
    secret_path = tmp_path / "auth-cookie-secret"
    peer_secret = b"p" * 32

    def publish_peer_secret(size):
        assert size == 32
        secret_path.write_text(peer_secret.hex() + "\n", encoding="utf-8")
        return b"l" * size

    monkeypatch.setattr(auth.os, "urandom", publish_peer_secret)
    assert auth.load_auth_cookie_secret(secret_path) == peer_secret
    assert bytes.fromhex(secret_path.read_text().strip()) == peer_secret


def test_auth_cookie_value_survives_secret_reload(monkeypatch, tmp_path):
    secret_path = tmp_path / "auth-cookie-secret"

    monkeypatch.setattr(common, "AUTH_COOKIE_SECRET", common.load_auth_cookie_secret(secret_path))
    first = common.auth_cookie_value("keivenc", "random-password")
    monkeypatch.setattr(common, "AUTH_COOKIE_SECRET", common.load_auth_cookie_secret(secret_path))

    assert common.auth_cookie_value("keivenc", "random-password") == first


@pytest.mark.parametrize("invalid", [b"not-hex\n", b"\xff"])
def test_invalid_auth_cookie_secret_is_rewritten(tmp_path, invalid):
    secret_path = tmp_path / "auth-cookie-secret"
    secret_path.write_bytes(invalid)

    secret = common.load_auth_cookie_secret(secret_path)

    assert len(secret) == 32
    assert secret_path.read_text(encoding="utf-8").strip() == secret.hex()
    assert secret_path.stat().st_mode & 0o777 == 0o600


def test_commit_time_display_uses_pt(monkeypatch):
    class GitResult:
        stdout = "2026-01-15T12:34:56+00:00\n"

    monkeypatch.setattr(common, "_YOMUX_COMMIT_TIME_PT", None)
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: GitResult())

    assert common.yomux_commit_time_pt() == "2026-01-15 04:34:56 PT"


def test_commit_sha_display_uses_git_head(monkeypatch):
    class GitResult:
        stdout = "abcdef123456\n"

    monkeypatch.setattr(common, "_YOMUX_COMMIT_SHA", None)
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: GitResult())

    assert common.yomux_commit_sha() == "abcdef123456"


def test_commit_count_display_uses_git_head(monkeypatch):
    class GitResult:
        stdout = "1234\n"

    monkeypatch.setattr(common, "_YOMUX_COMMIT_COUNT", None)
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: GitResult())

    assert common.yomux_commit_count() == 1234


def test_version_status_displays_post_release_commits_and_dirty_worktree(monkeypatch):
    commits = "2026-09-09T12:34:56+00:00\tOne\n2026-09-08T12:34:56+00:00\tTwo\n2026-09-07T12:34:56+00:00\tThree\n"
    results = iter((type("GitResult", (), {"stdout": commits})(), type("GitResult", (), {"stdout": " M app.py\n"})()))
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: next(results))

    assert common.yomux_version_metadata()[0] == f"{common.YOMUX_VERSION}(3)*"


@pytest.mark.parametrize(
    ("commit_count", "status_output", "expected"),
    [
        ("", "", common.YOMUX_VERSION),
        ("", "?? new.txt\n", common.YOMUX_VERSION),
        ("", "A  new.txt\n", common.YOMUX_VERSION),
        ("", "AM new.txt\n", common.YOMUX_VERSION),
        ("", " M app.py\n", f"{common.YOMUX_VERSION}*"),
        ("2026-09-09T12:34:56+00:00\tOne\n2026-09-08T12:34:56+00:00\tTwo\n2026-09-07T12:34:56+00:00\tThree\n", "", f"{common.YOMUX_VERSION}(3)"),
    ],
)
def test_version_status_formats_clean_and_dirty_variants(monkeypatch, commit_count, status_output, expected):
    results = iter((type("GitResult", (), {"stdout": commit_count})(), type("GitResult", (), {"stdout": status_output})()))
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: next(results))

    assert common.yomux_version_metadata()[0] == expected


def test_version_status_v2_ignores_staged_new_file_but_marks_tracked_file(monkeypatch):
    staged_new = "1 A. N... 000000 100644 100644 0000000000000000000000000000000000000000 abc new.txt\n"
    tracked_change = "1 .M N... 100644 100644 100644 abc abc file.txt\n"
    results = iter((type("GitResult", (), {"stdout": ""})(), type("GitResult", (), {"stdout": staged_new})()))
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: next(results))
    assert common.yomux_version_metadata()[0] == common.YOMUX_VERSION

    results = iter((type("GitResult", (), {"stdout": ""})(), type("GitResult", (), {"stdout": tracked_change})()))
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: next(results))
    assert common.yomux_version_metadata()[0] == f"{common.YOMUX_VERSION}*"


def test_version_status_does_not_claim_dirty_when_git_probe_fails(monkeypatch):
    results = iter((
        subprocess.TimeoutExpired(["git", "log"], 1.0),
        type("GitResult", (), {"stdout": " M app.py\n"})(),
    ))

    def run(*args, **kwargs):
        result = next(results)
        if isinstance(result, BaseException):
            raise result
        return result

    monkeypatch.setattr(common.subprocess, "run", run)

    assert common.yomux_version_metadata() == (f"{common.YOMUX_VERSION}*", [])


def test_version_status_does_not_claim_dirty_when_status_probe_fails(monkeypatch):
    results = iter((
        type("GitResult", (), {"stdout": "2026-09-09T12:34:56+00:00\tOne\n"})(),
        subprocess.TimeoutExpired(["git", "status"], 1.0),
    ))

    def run(*args, **kwargs):
        result = next(results)
        if isinstance(result, BaseException):
            raise result
        return result

    monkeypatch.setattr(common.subprocess, "run", run)

    assert common.yomux_version_metadata() == (f"{common.YOMUX_VERSION}(1)", ["2026-09-09 05:34:56 PT One"])


def test_post_release_commits_format_pt_date_time_and_subject(monkeypatch):
    result = type("GitResult", (), {"stdout": "2026-09-09T12:34:56+00:00\tFix the thing\n"})()
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: result)

    assert common.yomux_version_metadata()[1] == ["2026-09-09 05:34:56 PT Fix the thing"]


def test_version_status_uses_peeled_release_tag_and_fails_closed_on_status_error(monkeypatch):
    calls = []

    def run(*args, **kwargs):
        calls.append(args[0])
        if len(calls) == 1:
            return type("GitResult", (), {"stdout": "2026-09-09T12:34:56+00:00\tOne\n2026-09-08T12:34:56+00:00\tTwo\n2026-09-07T12:34:56+00:00\tThree\n"})()
        raise subprocess.TimeoutExpired(args[0], 1.0)

    monkeypatch.setattr(common.subprocess, "run", run)

    assert common.yomux_version_metadata()[0] == f"{common.YOMUX_VERSION}(3)"
    assert f"v{common.YOMUX_VERSION}^{{}}..HEAD" in calls[0]


def test_post_release_commits_use_peeled_release_tag(monkeypatch):
    calls = []
    result = type("GitResult", (), {"stdout": ""})()
    monkeypatch.setattr(common.subprocess, "run", lambda *args, **kwargs: calls.append(args[0]) or result)

    assert common.yomux_version_metadata()[1] == []
    assert f"v{common.YOMUX_VERSION}^{{}}..HEAD" in calls[0]


def test_main_page_bootstrap_includes_version_commit(monkeypatch):
    monkeypatch.setattr(web, "STATIC_DIR", SOURCE_STATIC_DIR)
    monkeypatch.setattr(web, "available_agent_commands", lambda: [])
    monkeypatch.setattr(web, "agent_auth_status", lambda: {})
    monkeypatch.setattr(web, "rules_status", lambda: {})
    monkeypatch.setattr(web, "settings_payload", lambda: {"settings": {"general": {"language": "en"}}})
    monkeypatch.setattr(web, "yomux_commit_sha", lambda: "abcdef123456")
    monkeypatch.setattr(web, "yomux_commit_time_pt", lambda: "2026-01-15 04:34:56 PT")
    monkeypatch.setattr(web, "yomux_commit_count", lambda: 1234)
    monkeypatch.setattr(web, "yomux_version_metadata", lambda: ("0.8.1(3)*", ["2026-09-09 05:34:56 PT Fix the thing"]))
    monkeypatch.setattr(web, "yomux_client_revision", lambda: "client-rev-test")
    monkeypatch.setattr(web, "yomux_dev_bundle_revision", lambda: "bundle-rev-test")
    monkeypatch.setattr(web, "SERVER_STARTED_AT", 1234.5)

    page = web.html_page([])
    match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
    assert match
    payload = json.loads(match.group(1))
    assert payload["versionCommit"] == "abcdef123456"
    assert payload["versionCommitCount"] == 1234
    assert payload["versionStatus"] == "0.8.1(3)*"
    assert payload["postReleaseCommits"] == ["2026-09-09 05:34:56 PT Fix the thing"]
    assert ">0.8.1(3)*</span>" in page
    assert '2026-09-09 05:34:56 PT Fix the thing' in page
    assert payload["clientRevision"] == "client-rev-test"
    assert payload["devBundleRevision"] == "bundle-rev-test"
    assert payload["serverStartedAt"] == 1234.5
    assert payload["serverStartedAtMs"] == 1234500
    assert web.server_string("en", "menu.help.about.sha", sha="abcdef123456") in page
    assert web.server_string("en", "menu.help.about.commits", count="1234") in page

    go_page = web.html_page([], backend_label="Go 0.9.1")
    go_match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', go_page, re.DOTALL)
    assert go_match
    go_payload = json.loads(go_match.group(1))
    assert go_payload["versionStatus"] == "0.8.1(3)*"
    assert go_payload["backendLabel"] == "Go 0.9.1"
    assert ">0.8.1(3)*</span>" in go_page
    assert "0.8.1(3)* [Go 0.9.1]" in go_page


def test_setup_auth_page_recommends_https_only_for_http(monkeypatch):
    monkeypatch.setattr(web, "STATIC_DIR", SOURCE_STATIC_DIR)
    monkeypatch.setattr(web, "login_username", lambda: "keivenc")

    secure_setup_html = web.setup_auth_html()
    setup_html = web.setup_auth_html(secure=False)

    recommendation = web.server_string(
        "en",
        "setup.httpsRecommended",
        command="<code>./boot.sh --force 9998</code>",
    )
    assert recommendation not in secure_setup_html
    assert "setupSecurity" not in secure_setup_html
    assert recommendation in setup_html
    assert "--self-signed" not in setup_html
    assert "--host 0.0.0.0" not in setup_html
    edit_label = web.server_string("en", "common.edit")
    assert setup_html.index(recommendation) < setup_html.index(f'{edit_label} <code id="setupAuthPath"')


def test_setup_screen_names_effective_auth_config_path(monkeypatch, tmp_path):
    auth_path = tmp_path / "private-config" / "auth.yaml"
    monkeypatch.setattr(web, "AUTH_CONFIG_PATH", auth_path)

    setup_html = web.setup_auth_html()

    assert f'<code id="setupAuthPath" dir="ltr">{auth_path}</code>' in setup_html
    assert 'id="setupCopyPath" hidden>Copy</button>' in setup_html
    assert "~/.config/yomux/auth.yaml" not in setup_html


def test_login_and_setup_screens_show_please_login_for_logged_out_agent(monkeypatch):
    # #39: codex installed but not logged in -> both screens name the exact login command.
    monkeypatch.setattr(web, "STATIC_DIR", SOURCE_STATIC_DIR)
    monkeypatch.setattr(web, "login_username", lambda: "keivenc")
    monkeypatch.setattr(web, "agent_auth_status", lambda *a, **k: {
        "claude": {"installed": True, "logged_in": True},
        "codex": {"installed": True, "logged_in": False},
    })
    login = web.login_html()
    setup = web.setup_auth_html()
    lead = web.server_string("en", "login.agent.login", names="codex")
    notice = web.server_string("en", "login.agent.run", lead=lead, commands="<code>codex login</code>")
    assert notice in login
    assert "codex login" in login
    assert "setup-login-notice" in setup
    assert notice in setup


def test_login_screen_strong_message_when_no_agent_logged_in(monkeypatch):
    monkeypatch.setattr(web, "STATIC_DIR", SOURCE_STATIC_DIR)
    monkeypatch.setattr(web, "agent_auth_status", lambda *a, **k: {
        "claude": {"installed": True, "logged_in": False},
        "codex": {"installed": True, "logged_in": False},
    })
    login = web.login_html()
    lead = web.server_string("en", "login.agent.loginTo", names="Claude or Codex")
    commands = "<code>claude auth login</code> <code>codex login</code>"
    assert web.server_string("en", "login.agent.run", lead=lead, commands=commands) in login


def test_login_screen_has_no_notice_when_agents_logged_in(monkeypatch):
    # All installed agents logged in (codex not installed) -> no login nag.
    monkeypatch.setattr(web, "STATIC_DIR", SOURCE_STATIC_DIR)
    monkeypatch.setattr(web, "login_username", lambda: "keivenc")
    monkeypatch.setattr(web, "agent_auth_status", lambda *a, **k: {
        "claude": {"installed": True, "logged_in": True},
        "codex": {"installed": False, "logged_in": False},
    })
    login = web.login_html()
    assert web.server_string("en", "login.agent.login", names="codex") not in login
    assert web.server_string("en", "login.agent.loginTo", names="Claude or Codex") not in login
    assert "setup-login-notice" not in web.setup_auth_html()


def test_login_screen_has_no_notice_when_installed_agent_auth_is_unknown(monkeypatch):
    monkeypatch.setattr(web, "STATIC_DIR", SOURCE_STATIC_DIR)
    monkeypatch.setattr(web, "agent_auth_status", lambda *a, **k: {
        "claude": {"installed": True, "logged_in": None, "unavailable_reason": "auth-unknown"},
        "codex": {"installed": False, "logged_in": False},
    })

    assert web.agent_login_notice_html() == ""


def test_auth_setup_brand_pulses_without_rotating():
    css = (Path(__file__).resolve().parents[1] / "static" / "setup-auth.css").read_text(encoding="utf-8")
    rule = re.search(r"\.setup-brand-waiting \.brand-mark\s*\{(?P<body>[^}]*)\}", css, re.DOTALL)

    assert rule is not None
    assert "setup-brand-mark-pulse" in rule.group("body")
    assert "setup-brand-mark-rotate" not in rule.group("body")
    assert "setup-brand-mark-rotate" not in css


def test_main_page_bootstrap_includes_agent_auth(monkeypatch):
    monkeypatch.setattr(web, "agent_auth_status", lambda *a, **k: {
        "claude": {"installed": True, "logged_in": True},
        "codex": {"installed": True, "logged_in": False},
    })
    page = web.html_page([])
    match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
    parsed = json.loads(match.group(1))
    assert parsed["agentAuth"]["codex"] == {"installed": True, "logged_in": False, "available": False}


def test_bootstrap_locale_resolves_language_and_serves_locale_catalogs():
    # bootstrap_locale: an explicit locale passes through; "system"/unknown falls back to en.
    assert web.bootstrap_locale({"settings": {"general": {"language": "en-XA"}}}) == "en-XA"
    assert web.bootstrap_locale({"settings": {"general": {"language": "system"}}}) == "en"
    assert web.bootstrap_locale({}) == "en"
    # /static/locales/<locale>.json is a served JSON asset; path traversal is rejected.
    assert web.static_content_type("locales/en.json") == "application/json; charset=utf-8"
    assert web.static_content_type("locales/en-XA.json") == "application/json; charset=utf-8"
    assert web.static_content_type("locales/../settings.yaml") is None
    assert web.static_content_type("locales/sub/dir.json") is None
    # The new font URLs are canonical; the old URLs remain served as transition aliases.
    assert web.static_content_type("fonts/yomux-ui.woff2") == "font/woff2"
    assert web.static_asset_path("fonts/yomux-ui.woff2").is_file()
    assert web.static_asset_path("fonts/yolomux-ui.woff2") == web.static_asset_path("fonts/yomux-ui.woff2")
    assert web.static_asset_path("fonts/yolomux-mono.woff2") == web.static_asset_path("fonts/yomux-mono.woff2")
    # /static/fonts/<asset>.woff2 is a served font asset; traversal is rejected.
    assert web.static_content_type("fonts/yolomux-ui.woff2") == "font/woff2"
    assert web.static_asset_path("fonts/yolomux-ui.woff2").is_file()
    assert web.static_content_type("fonts/../settings.yaml") is None
    assert web.static_content_type("fonts/sub/dir.woff2") is None


def test_pre_auth_brand_wordmark_localizes_product_mark():
    # Pre-auth pages render the selected locale directly because JavaScript has
    # not bootstrapped yet.
    traditional = web.brand_html(locale="zh-Hant")
    simplified = web.brand_html(locale="zh-Hans")
    english = web.brand_html()
    assert '<span class="brand-mark">優</span>' in traditional
    assert '<span class="brand-mark">优</span>' in simplified
    assert '<span class="brand-second brand-green"></span>' in traditional
    assert '<span class="brand-second brand-green"></span>' in simplified
    assert '<span class="brand-mark">Y</span><span class="brand-second brand-green">O</span>' in english
    renderers = [
        ("setup", lambda loc: web.setup_auth_html(loc)),
        ("login", lambda loc: web.login_html(current_locale=loc)),
    ]
    for name, render in renderers:
        zh_hant = render("zh-Hant")
        zh_hans = render("zh-Hans")
        assert '<span class="brand-mark">優</span>' in zh_hant, f"{name} zh-Hant wordmark"
        assert '<span class="brand-mark">优</span>' in zh_hans, f"{name} zh-Hans wordmark"
        assert '<span class="brand-mark">Y</span>' in render("en"), f"{name} en wordmark"


def test_setup_auth_script_has_no_parallel_english_status_fallbacks():
    source = (Path(__file__).resolve().parents[1] / "static" / "setup-auth.js").read_text(encoding="utf-8")

    for leaked in ("Waiting for auth.yaml changes", "Waiting for server", "Auth updated. Reloading"):
        assert leaked not in source
    assert "setupInitialStatus" in source
    assert "window.__setupStrings" in source


def test_bootstrap_exposes_agent_launch_commands_and_term_always_available():
    # Menu-bar: the new-session menu offers an explicit normal/full-access choice using server-owned
    # commands, and Term is always offered (a plain shell), not greyed "unavailable".
    assert "term" in available_agent_commands(), "Term (a shell) is always launchable"

    def boot(page):
        match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
        return json.loads(match.group(1))
    yolo = boot(web.html_page([], "admin", dangerously_yolo=True))
    assert "dangerouslyYolo" not in yolo
    assert yolo["agentLaunchCommands"]["claude"] == {
        "normal": "claude",
        "full_access": "claude --dangerously-skip-permissions",
    }
    assert yolo["agentLaunchCommands"]["codex"] == {
        "normal": "codex",
        "full_access": "codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust",
    }
    assert "term" in yolo["agentLaunchCommands"]
    assert isinstance(yolo["terminalCommands"], list)
    assert all(isinstance(command, str) for command in yolo["terminalCommands"])
    # Retired server-wide permission inputs do not alter the per-launch choices.
    plain = boot(web.html_page([], "admin"))
    assert "dangerouslyYolo" not in plain
    assert plain["agentLaunchCommands"] == yolo["agentLaunchCommands"]


def test_main_page_bootstrap_includes_resolved_locale():
    page = web.html_page([])
    match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
    parsed = json.loads(match.group(1))
    assert parsed["locale"] in {"en", "en-XA"}


def test_bootstrap_dev_flag_is_off_by_default_and_set_under_dev():
    # Dev-velocity #1b: the bootstrap carries a dev flag; the client only subscribes to /api/dev-reload
    # when it is true. Off by default so production never auto-reloads.
    def boot(page):
        match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
        return json.loads(match.group(1))
    assert boot(web.html_page([]))["dev"] is False
    assert boot(web.html_page([], "admin", dev=True))["dev"] is True


def test_bootstrap_json_escapes_breakout_chars_without_html_entities():
    page = web.html_page([])
    match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
    assert match, "bootstrap script tag is present"
    raw = match.group(1)
    # The YO!Agent answer-format default is embedded as JSON, not HTML; it must not contain a raw
    # </script> breakout or HTML-entity escaped text that would survive JSON.parse.
    assert "&lt;" not in raw
    assert "</script>" not in raw
    parsed = json.loads(raw)
    fmt = parsed["settingsPayload"]["settings"]["yoagent"]["format"]
    assert "columns: tmux session, full path, last worked, details" in fmt
    assert "[`2`](?yoagent-session=2)" in fmt
    assert "&lt;" not in fmt


def test_main_page_bootstrap_defers_preferences_metadata():
    page = web.html_page([])
    match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
    parsed = json.loads(match.group(1))
    settings_payload = parsed["settingsPayload"]

    assert settings_payload["deferred_metadata"] is True
    assert "settings" in settings_payload
    assert "defaults" in settings_payload
    assert "catalog" not in settings_payload
    assert "choices" not in settings_payload
    assert settings_payload["localeKeyOverrides"] == {
        "appearance.inactive_pane_dim_opacity": {
            "description": "pref.appearance.inactive_pane_opacity.help",
            "label": "pref.appearance.inactive_pane_opacity.label",
        },
        "appearance.preview_font_size": {"label": "common.previewFontSize"},
        "general.language": {"label": "common.language"},
        "github.watched_prs": {"label": "common.watchedPrs"},
    }


def test_main_page_has_logout_button():
    page = web.html_page([])

    assert 'id="logoutButton"' in page
    assert 'aria-label="Log out"' in page
    assert '"repoRoot":' in page
    assert 'id="fileExplorer"' in page
    assert 'id="fileExplorerTree"' in page
    assert 'id="panelPool"' in page
    assert 'id="fileEditor"' not in page


def test_locale_registry_normalizes_untrusted_values_and_browser_languages():
    assert normalize_locale("pt-br") == "pt-BR"
    assert normalize_locale("ZH-hant") == "zh-Hant"
    assert normalize_locale("../../outside") == "en"
    assert normalize_locale("/tmp/ar") == "en"
    assert normalize_locale("bogus") == "en"
    assert web.bootstrap_locale_catalogs("../../outside").keys() == {"en"}
    assert web.static_asset_path("locales/../settings.yaml") is None
    assert web.static_asset_path("locales/%2e%2e%2fsettings.yaml") is None
    assert resolve_locale_preference("system", "zh-TW,zh;q=0.9,en;q=0.8") == "zh-Hant"
    assert resolve_locale_preference("system", "zh-CN,zh;q=0.9") == "zh-Hans"
    assert resolve_locale_preference("system", "fr-CA;q=0.8,de;q=0.9") == "de"
    assert resolve_locale_preference("system", "de;q=0,fr;q=0.8,*;q=1") == "fr"

    registry = locale_registry_payload("fr-CA;q=0.8,de;q=0.9")
    assert registry["fallback"] == "en"
    assert registry["pseudo"] == "en-XA"
    assert registry["systemPreference"] == "system"
    assert registry["systemLocale"] == "de"
    assert [item["id"] for item in registry["locales"]] == [value for value, _label in web.LOCALE_ENDONYMS]
    assert next(item for item in registry["locales"] if item["id"] == "he")["direction"] == "rtl"
    assert next(item for item in registry["locales"] if item["id"] == "de")["direction"] == "ltr"


def test_html_page_system_language_uses_accept_language_for_first_paint(monkeypatch):
    payload = web.settings_payload()
    payload.setdefault("settings", {}).setdefault("general", {})["language"] = "system"
    monkeypatch.setattr(web, "settings_payload", lambda: payload)
    page = web.html_page([], accept_language="he-IL, en;q=0.5")
    match = re.search(r'<script id="yomux-bootstrap" type="application/json">(.*?)</script>', page, re.DOTALL)
    bootstrap = json.loads(match.group(1))

    assert bootstrap["locale"] == "he"
    assert 'lang="he" dir="rtl"' in page
    assert bootstrap["localeRegistry"] == locale_registry_payload("he-IL, en;q=0.5")
    assert "supportedLocales" not in bootstrap
    assert "localeChoices" not in bootstrap


def test_pre_auth_pages_share_reload_picker_and_localize_first_paint(monkeypatch):
    # Read the source catalogs so this focused pre-build test does not depend on generated locale
    # assets being refreshed by another parallel translation lane.
    monkeypatch.setattr(web, "STATIC_DIR", SOURCE_STATIC_DIR)
    monkeypatch.setattr(web, "agent_auth_status", lambda *args, **kwargs: {
        "claude": {"installed": True, "logged_in": True},
        "codex": {"installed": True, "logged_in": False},
    })

    login = web.login_html(current_locale="system", accept_language="he-IL", secure=False)
    setup = web.setup_auth_html("system", "he-IL")
    for page in (login, setup):
        assert '<html lang="he" dir="rtl">' in page
        assert page.count("preauth-locale.js") == 1
        assert 'name="locale" value="system"' in page

    assert web.server_string("he", "login.documentTitle") in login
    assert web.server_string("he", "login.signIn") in login
    assert web.server_string("he", "login.username") in login
    assert web.server_string("he", "login.password") in login
    assert web.server_string("en", "login.signIn") not in login
    assert web.server_string("he", "setup.documentTitle") in setup
    assert web.server_string("he", "setup.setUp") in setup
    assert web.server_string("en", "setup.setUp") not in setup
    localized_agent_notice = web.server_string("he", "login.agent.login", names="codex")
    assert localized_agent_notice in login and localized_agent_notice in setup
    assert web.server_string("en", "login.agent.login", names="codex") not in login
    assert web.server_string("en", "login.agent.login", names="codex") not in setup
    assert "Highly recommend that you restart with HTTPS" not in login
    assert "Highly recommend that you restart with HTTPS" not in setup

    picker_source = (Path(__file__).resolve().parents[1] / "static" / "preauth-locale.js").read_text(encoding="utf-8")
    assert "document.cookie = `yomux_locale=${encodeURIComponent(input.value)}" in picker_source
    assert picker_source.index("document.cookie =") < picker_source.index("location.reload()")
