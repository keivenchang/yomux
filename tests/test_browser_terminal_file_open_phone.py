# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Terminal file-path context menu "Open file" on a phone-sized touch layout."""

import shlex
import tempfile
from contextlib import ExitStack
from pathlib import Path

import pytest
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401
from tests.tmux_runtime import run_isolated_tmux

PNG = bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    '0000000d49444154789c6360f8cfc0f01f0005000201a5f645400000000049454e44ae426082'
)


@pytest.mark.parametrize('phone', [False, True], ids=['desktop', 'phone'])
@pytest.mark.parametrize('name', ['picture.png', 'notes.md'])
def test_terminal_path_open_file_menu_opens_tmp_file(browser, isolated_dev_server_factory, phone, name):
    _run(browser, isolated_dev_server_factory, phone, name, 'Open file')


@pytest.mark.parametrize('phone', [False, True], ids=['desktop', 'phone'])
def test_terminal_path_copy_path_menu_copies_the_path_without_the_period(browser, isolated_dev_server_factory, phone):
    _run(browser, isolated_dev_server_factory, phone, 'notes.md', 'Copy path')


def _run(browser, isolated_dev_server_factory, phone, name, action):
    server = isolated_dev_server_factory('file-open-phone')
    session = server.tmux.sessions[0]
    with tempfile.TemporaryDirectory(prefix='yfo-', dir='/tmp') as directory, ExitStack() as retirement:
        retirement.callback(browser.get, 'about:blank')
        path = Path(directory) / name
        path.write_bytes(PNG if name.endswith('.png') else b'# opened\n')
        if phone:
            browser.execute_cdp_cmd('Emulation.setTouchEmulationEnabled', {'enabled': True})
            browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width': 390, 'height': 844, 'deviceScaleFactor': 1, 'mobile': True})
            retirement.callback(browser.execute_cdp_cmd, 'Emulation.clearDeviceMetricsOverride', {})
            retirement.callback(browser.execute_cdp_cmd, 'Emulation.setTouchEmulationEnabled', {'enabled': False})
        browser.get(server.base_url + f'/?sessions={session}&layout=left&tabs=left:{session}')
        WebDriverWait(browser, 15).until(lambda driver: driver.execute_script(
            "return typeof terminalReferenceAtClientPoint === 'function' && terminals.get(arguments[0])?.term?.element && initialAppShellPainted", session))
        row = f'Copied to {path}.'
        browser.execute_script("terminals.get(arguments[0]).term.yomuxAgentKind='codex'", session)
        command = 'printf ' + ' '.join(shlex.quote(v) for v in [r'\033[2J\033[H\033[3J%s\r\n', row])
        run_isolated_tmux(server.tmux, 'send-keys', '-t', f'{session}:', command, 'Enter')
        point = browser.execute_async_script("""
          const session=arguments[0],row=arguments[1],done=arguments[arguments.length-1];
          (async()=>{
            const {term}=terminals.get(session),container=document.getElementById(`term-${session}`);
            await window.__yomuxTestWaitFor(()=>term.buffer.active.getLine(term.buffer.active.viewportY)?.translateToString(true)===row,{timeoutMs:10000});
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            const screen=terminalScreenElement(container),rect=screen.getBoundingClientRect(),cell=terminalCellDimensions(term,container);
            const p={x:rect.left+(row.indexOf('/')+3.5)*cell.width,y:rect.top+0.5*cell.height};
            return {...p,path:terminalReferenceAtClientPoint(term,container,p.x,p.y)?.path};
          })().then(done,e=>done({error:String(e.stack||e)}));
        """, session, row)
        assert 'error' not in point, point
        assert point['path'] == str(path), point
        # A long press is a stationary touch; right-click is the desktop equivalent.
        if phone:
            browser.execute_cdp_cmd('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': point['x'], 'y': point['y']}]})
            WebDriverWait(browser, 5).until(lambda d: d.find_elements(By.CSS_SELECTOR, '.terminal-context-menu button'))
            browser.execute_cdp_cmd('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        else:
            for event_type in ('mousePressed', 'mouseReleased'):
                browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': event_type, 'x': point['x'], 'y': point['y'], 'button': 'right', 'clickCount': 1})
        button = WebDriverWait(browser, 5).until(lambda d: next((b for b in d.find_elements(By.CSS_SELECTOR, '.terminal-context-menu button') if b.text == action), None))
        browser.execute_script("window.__copied=[];const real=copyTextWithFeedback;window.copyTextWithFeedback=(text,o)=>{window.__copied.push(text);return real(text,o)}")
        if phone:
            # iPhone Safari delivers touchstart and touchend to the menu button but no click, so the tap
            # must work with every click withheld from the menu.
            browser.execute_script("window.addEventListener('click',e=>{if(e.target.closest?.('.terminal-context-menu'))e.stopImmediatePropagation()},true)")
            rect = browser.execute_script('const r=arguments[0].getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}', button)
            for kind, points in (('touchStart', [rect]), ('touchEnd', [])):
                browser.execute_cdp_cmd('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': rect['x'], 'y': rect['y']}] if points else []})
        else:
            button.click()
        if action == 'Copy path':
            WebDriverWait(browser, 10).until(lambda d: d.execute_script("return window.__copied"))
            assert browser.execute_script("return window.__copied") == [str(path)]
            return
        WebDriverWait(browser, 10).until(lambda d: d.execute_script(
            "return fileState.has(arguments[0]) && activePaneItems().some(i => i === fileEditorItemFor(arguments[0]) || i === imageViewerItemFor(arguments[0]))",
            str(path)))
