# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""First launch without a terminal: the printed one-time link creates the first admin."""

import re
from urllib.parse import urlparse

import yaml

from selenium.webdriver.common.by import By
from tests.browser_helpers.browser_layout import WebDriverWait

from tests.browser_helpers.browser_console import assert_only_expected_browser_http_error
from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401

SETUP_LINK = re.compile(r"https?://[^/\s]+/setup\?code=([0-9a-f]{48})")


def test_setup_link_creates_first_admin_once(browser, isolated_dev_server_factory):
    server = isolated_dev_server_factory("browser-auth-setup", auth_bypass=False)
    # The startup banner and the structured log record both carry the link; startup issues one code.
    codes = {match.group(1) for line in list(server.output) for match in SETUP_LINK.finditer(line)}
    assert len(codes) == 1, "\n".join(server.output[-20:])
    (code,) = codes

    browser.get(server.base_url + "/login")
    assert browser.find_elements(By.CSS_SELECTOR, 'form[action="/setup"]') == []
    assert browser.find_elements(By.CSS_SELECTOR, "main pre"), "the setup page must show the account command"

    browser.get(server.base_url + "/setup?code=" + code)
    form = browser.find_element(By.CSS_SELECTOR, 'form[action="/setup"]')
    username = form.find_element(By.NAME, "username")
    username.clear()
    username.send_keys("owner")
    form.find_element(By.NAME, "password").send_keys("owner-password")
    form.find_element(By.NAME, "password_confirm").send_keys("owner-password")
    form.find_element(By.CSS_SELECTOR, 'button[type="submit"]').click()
    WebDriverWait(browser, 20).until(lambda current: urlparse(current.current_url).path == "/")

    text = server.paths.auth_config_path.read_text(encoding="utf-8")
    users = yaml.safe_load(text)["users"]
    owner = next(user for user in users if user.get("username") == "owner")
    assert "password" not in owner, owner
    assert re.fullmatch(r"pbkdf2_sha256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}", owner["password_hash"]), owner
    status = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      fetch('/api/ping').then(response => done(response.status), error => done(String(error)));
    """)
    assert status == 200

    # The consumed link no longer offers a form once an account exists.
    browser.get(server.base_url + "/setup?code=" + code)
    WebDriverWait(browser, 10).until(lambda current: urlparse(current.current_url).path == "/login")
    assert server.paths.auth_config_path.read_text(encoding="utf-8") == text

    browser.delete_all_cookies()
    browser.get(server.base_url + "/login")
    login_form = browser.find_element(By.CSS_SELECTOR, 'form[action="/login"]')
    login_form.find_element(By.NAME, "username").send_keys("owner")
    login_form.find_element(By.NAME, "password").send_keys("wrong-password")
    login_form.find_element(By.CSS_SELECTOR, 'button[type="submit"]').click()
    alert = WebDriverWait(browser, 10).until(lambda current: current.find_element(By.CSS_SELECTOR, ".login-error"))
    # The server answers a refused password with 401 plus the error page; Chrome logs that navigation
    # as a failed load, so the deliberate wrong password owns exactly this one console entry.
    assert_only_expected_browser_http_error(browser, path="/login", status=401, query={})
    alert_contents = browser.execute_script("""
      const alert = document.querySelector('.login-error');
      const error = alert?.querySelector('.login-error-message');
      const help = alert?.querySelector('.login-password-help');
      return {
        sameBox: Boolean(alert && error && help && alert.contains(error) && alert.contains(help)),
        error: error?.textContent.trim() || '',
        help: help?.textContent.trim() || '',
        border: getComputedStyle(alert).borderTopColor,
      };
    """)
    assert alert_contents['sameBox'], alert_contents
    assert alert_contents['error'], alert_contents
    assert alert_contents['help'].endswith('yomux passwd.'), alert_contents
    assert alert_contents['border'] != 'rgba(0, 0, 0, 0)', alert_contents
