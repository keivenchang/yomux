# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Read a file the server may be saving.

The server's save renames the old file aside before publishing the new one, so the name is briefly
absent between those two steps. For a wait that is "not saved yet", not a failed save.
"""

from selenium.common.exceptions import TimeoutException
from selenium.webdriver.support.ui import WebDriverWait


def disk_bytes(path):
    """The file's bytes, or None while a save has it moved aside."""
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def disk_text(path):
    """The file's UTF-8 text, or None while a save has it moved aside."""
    data = disk_bytes(path)
    return None if data is None else data.decode('utf-8')


def wait_saved_text(driver, path, expected, timeout=15):
    """Wait until *path* holds exactly *expected*; the failure names what was last on disk."""
    last = None

    def saved(_driver):
        nonlocal last
        last = disk_text(path)
        return last == expected

    try:
        WebDriverWait(driver, timeout).until(saved)
    except TimeoutException as error:
        shown = '<file absent>' if last is None else repr(last)
        raise AssertionError(f'{path.name} on disk should be {expected!r}; it holds {shown}') from error
