# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Native filesystem event delivery through the rendered Finder."""

import base64
import json
import os
import sys
import threading
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import shlex
import tempfile
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode

import pytest
import xml.etree.ElementTree as ET

from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.actions.wheel_input import ScrollOrigin
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from tests.browser_helpers.saved_file import disk_bytes, disk_text
from tests.browser_helpers.native_pointer import cdp_drag_hold, cdp_release
from tests.browser_helpers.browser_layout import WebDriverWait

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.browser_helpers.browser_layout import load_live_runtime_boot_fixture
from tests.browser_helpers.browser_layout import register_browser_new_document_script
from tests.browser_helpers.browser_layout import set_browser_visual_profile
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401
from tests.gate_harness import run_fixture_cleanup_phases
from tests.tmux_runtime import run_isolated_tmux
from tests.browser_helpers.visual_contracts import wcag_contrast_ratio
from tests.browser_helpers.browser_console import assert_only_expected_browser_http_error
from tests.browser_helpers.browser_console import consume_only_expected_js_debug_api_error
from tests.helpers.terminal_url_fixtures import terminal_url_matrix_examples
from tests.helpers.fixture_tools import fixture_executable
from tools.product_environment import product_env


# Flaky, cause unknown. Once in a 20-worker gate (2026-12-06), focus was outside .file-get-info
# right after Tab. It then passed 1,280 runs at 20 workers, alone and right after the test that
# preceded it in that gate. Suspects: focus moving after viewport emulation, or a callback that
# steals focus between the Tab and the assert. The failure did not record the focused element.
@pytest.mark.flaky
@pytest.mark.browser
@pytest.mark.parametrize('theme', ['dark', 'light'])
def test_native_finder_get_info_permissions(browser, isolated_dev_server_factory, tmp_path, request, theme):
    server = isolated_dev_server_factory('get-info-' + theme)
    request.addfinalizer(lambda: browser.get('about:blank'))
    directory = tmp_path / 'info-folder'
    directory.mkdir()
    target = directory / '.hidden-file  spaces'
    target.write_bytes(b'contents')
    target.chmod(0o640)
    original_size = browser.get_window_size()
    request.addfinalizer(lambda: browser.set_window_size(original_size['width'], original_size['height']))
    browser.set_window_size(1280, 1200)
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return typeof showFileGetInfo === 'function' && typeof selectSession === 'function' && initialAppShellPainted"
    ))
    browser.execute_script("document.body.classList.toggle('theme-light', arguments[0] === 'light'); showFileGetInfo(arguments[1]);", theme, str(target))
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '.file-get-info [data-permission-bit]')) == 9)
    dialog = browser.find_element(By.CSS_SELECTOR, '.file-get-info')
    assert str(target) in dialog.text
    assert '-rw-r-----' in dialog.text
    assert '0640' in dialog.text
    assert 'OS checks use the account running YOmux' in dialog.text
    assert 'Resolved path' not in dialog.text
    assert 'Symlink target' not in dialog.text
    assert 'Octal mode' not in dialog.text
    geometry = browser.execute_script("""
      const dialog=document.querySelector('.file-get-info .file-editor-dialog'),body=dialog.querySelector('.file-editor-dialog-body');
      return {height:dialog.getBoundingClientRect().height,width:dialog.getBoundingClientRect().width,
        font:parseFloat(getComputedStyle(body).fontSize),normal:parseFloat(getComputedStyle(document.body).getPropertyValue('--ui-font-size')),
        background:getComputedStyle(dialog).backgroundColor,
        colors:[...body.querySelectorAll('dt,dd,p,th,legend,h3')].map(node=>getComputedStyle(node).color)};
    """)
    assert geometry['font'] >= geometry['normal']
    assert geometry['height'] <= 650.203125 * 0.8, geometry
    assert geometry['width'] <= 640
    assert all(wcag_contrast_ratio(color, geometry['background']) >= 4.5 for color in geometry['colors']), geometry
    browser.find_element(By.CSS_SELECTOR, '.file-get-info input[aria-label="Owner Execute"]').click()
    assert target.stat().st_mode & 0o777 == 0o640
    button_geometry = browser.execute_script("""
      const table=document.querySelector('.file-info-access-controls table').getBoundingClientRect();
      const button=document.querySelector('[data-permission-apply]'),rect=button.getBoundingClientRect();
      return {buttonCount:document.querySelectorAll('[data-permission-apply]').length,left:rect.left,right:table.right,
        center:(rect.top+rect.bottom)/2,tableCenter:(table.top+table.bottom)/2};
    """)
    assert button_geometry['buttonCount'] == 1, button_geometry
    assert button_geometry['left'] >= button_geometry['right'], button_geometry
    assert abs(button_geometry['center'] - button_geometry['tableCenter']) < 12, button_geometry
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-permission-apply]').click()
    wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '[data-info-result]').text and 'Applying' not in driver.find_element(By.CSS_SELECTOR, '[data-info-result]').text)
    assert 'Changed: 1' in browser.find_element(By.CSS_SELECTOR, '[data-info-result]').text
    assert target.stat().st_mode & 0o777 == 0o740
    assert '0740' in browser.find_element(By.CSS_SELECTOR, '[data-info-permissions]').text
    browser.execute_script('showFileGetInfo(arguments[0]);', str(directory))
    wait.until(lambda driver: 'Total:' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    assert '1 files' in browser.find_element(By.CSS_SELECTOR, '[data-info-size]').text
    assert browser.find_element(By.CSS_SELECTOR, '[data-permission-apply]').is_displayed() is False
    browser.find_element(By.CSS_SELECTOR, '[data-permission-recursive]').click()
    browser.find_element(By.CSS_SELECTOR, '.file-get-info input[aria-label="Others Write"]').click()
    browser.find_element(By.CSS_SELECTOR, '[data-permission-apply]').click()
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '[data-dialog-action="no"]')) == 1)
    confirmation = browser.find_element(By.CSS_SELECTOR, '[data-dialog-action="no"]').find_element(By.XPATH, '../..')
    assert str(directory) in confirmation.text
    assert 'including execute' in confirmation.text
    browser.find_element(By.CSS_SELECTOR, '[data-dialog-action="no"]').click()
    assert browser.execute_script("return document.activeElement.matches('[data-permission-apply]')")
    assert target.stat().st_mode & 0o777 == 0o740
    browser.find_element(By.CSS_SELECTOR, '[data-permission-apply]').click()
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '[data-dialog-action="yes"]')) == 1)
    browser.find_element(By.CSS_SELECTOR, '[data-dialog-action="yes"]').click()
    wait.until(lambda driver: 'Changed: 2' in driver.find_element(By.CSS_SELECTOR, '[data-info-result]').text)
    assert target.stat().st_mode & 0o777 == directory.stat().st_mode & 0o777
    link = tmp_path / 'info-link'
    link.symlink_to(target)
    browser.execute_script('showFileGetInfo(arguments[0]);', str(link))
    wait.until(lambda driver: 'Permissions cannot be edited on symlinks' in driver.find_element(By.CSS_SELECTOR, '[data-info-permissions]').text)
    assert not browser.find_element(By.CSS_SELECTOR, '[data-permission-apply]').is_enabled()
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').click()
    guest_server = isolated_dev_server_factory('get-info-guest-' + theme, auth_bypass=False)
    guest_server.paths.auth_config_path.write_text('users:\n  - username: reader\n    password: fixture-password\n    role: readonly\n', encoding='utf-8')
    # The guest modal owns this refusal; incidental startup enrichment is not an auth probe.
    browser.get(guest_server.base_url + '/?stats_only=1&sessions=debug&layout=left&tabs=left:__debug__')
    browser.find_element(By.NAME, 'username').send_keys('reader')
    browser.find_element(By.NAME, 'password').send_keys('fixture-password')
    browser.find_element(By.CSS_SELECTOR, 'button[type=submit]').click()
    wait.until(lambda driver: driver.execute_script("return typeof showFileGetInfo === 'function'"))
    browser.execute_script("document.body.classList.toggle('theme-light',arguments[0]==='light');showFileGetInfo(arguments[1]);", theme, str(target))
    wait.until(lambda driver: 'administrator account' in driver.find_element(By.CSS_SELECTOR, '[data-info-permissions]').text)
    assert not browser.find_element(By.CSS_SELECTOR, '[data-permission-apply]').is_enabled()
    reason_colors = browser.execute_script("const p=document.querySelector('[data-info-permissions] p[role=status]');return [getComputedStyle(p).color,getComputedStyle(p.closest('.file-editor-dialog')).backgroundColor]")
    assert wcag_contrast_ratio(*reason_colors) >= 4.5
    denied = browser.execute_async_script("""
      const path=arguments[0],done=arguments[arguments.length-1];
      fetchFilesystemBatchItem('info',path,{immediate:true,dedupe:false,user:true})
        .then(value=>done({unexpected:value}),error=>done({status:error.status}));
    """, str(target))
    assert denied == {'status':403}, denied
    assert_only_expected_browser_http_error(browser, path='/api/fs/batch', status=403, query={})
    consume_only_expected_js_debug_api_error(browser, path='/api/fs/batch', status=403, method='POST', query={})
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').click()
    browser.get(server.base_url)
    wait.until(lambda driver: driver.execute_script("return typeof showFileGetInfo === 'function'"))
    browser.execute_script("document.body.classList.toggle('theme-light',arguments[0]==='light')", theme)
    browser.execute_script("""
      window.originalSizeStream=fileMetadataStream;
      window.failNextGetInfoSize=false;
      fileMetadataStream=(url,options,signal,progress)=>{
        if(!url.startsWith('/api/fs/directory-size?')) return originalSizeStream(url,options,signal,progress);
        if(window.failNextGetInfoSize){window.failNextGetInfoSize=false;return Promise.reject(new Error('HTTP 501'))}
        return new Promise((resolve,reject)=>{
          const data={bytes:12,allocated_bytes:512,files:1,folders:0,complete:false,partial:false,errors:[]};
          signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')),{once:true});
          window.finishGetInfoSize=()=>{const final={...data,partial:true,errors:[{path:'long-directory/'.repeat(30),error:'Permission denied'}]};progress(final);resolve(final)};
          progress(data);
        });
      };
      showFileGetInfo(arguments[0]);
    """, str(directory))
    wait.until(lambda driver: '512 bytes' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    assert '99 bytes' not in browser.find_element(By.CSS_SELECTOR, '[data-info-size]').text
    browser.find_element(By.CSS_SELECTOR, '[data-size-cancel]').click()
    wait.until(lambda driver: 'Cancelled (partial)' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    browser.find_element(By.CSS_SELECTOR, '[data-size-recalculate]').click()
    wait.until(lambda driver: 'Calculating:' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    browser.execute_script('finishGetInfoSize()')
    wait.until(lambda driver: 'Permission denied' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    assert browser.execute_script("const b=document.querySelector('.file-get-info .file-editor-dialog-body');return b.scrollWidth <= b.clientWidth")
    browser.execute_script("window.failNextGetInfoSize=true")
    browser.find_element(By.CSS_SELECTOR, '[data-size-recalculate]').click()
    wait.until(lambda driver: 'HTTP 501' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    assert browser.find_element(By.CSS_SELECTOR, '[data-size-cancel]').is_displayed() is False
    assert browser.find_element(By.CSS_SELECTOR, '[data-size-recalculate]').is_displayed()
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').click()
    browser.execute_script('fileMetadataStream=originalSizeStream;delete window.originalSizeStream;delete window.finishGetInfoSize;delete window.failNextGetInfoSize')
    browser.execute_script("""
      window.originalGetInfoFetch=apiFetchJson;
      apiFetchJson=async(url,options)=>{
        const data=await originalGetInfoFetch(url,options);
        if(url.startsWith('/api/fs/info?')) delete data.metadata_identity;
        return data;
      };
      showFileGetInfo(arguments[0]);
    """, str(target))
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '[data-info-warning]')) == 1)
    assert 'backend' in browser.find_element(By.CSS_SELECTOR, '[data-info-warning]').text
    assert not browser.find_element(By.CSS_SELECTOR, '[data-permission-apply]').is_enabled()
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').click()
    browser.execute_script("""
      apiFetchJson=async(url,options)=>url.startsWith('/api/fs/info?') ? null : originalGetInfoFetch(url,options);
      showFileGetInfo(arguments[0]);
    """, str(target))
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '[data-info-warning]')) == 1)
    assert not browser.find_element(By.CSS_SELECTOR, '[data-permission-apply]').is_enabled()
    browser.execute_script("apiFetchJson=originalGetInfoFetch;delete window.originalGetInfoFetch")
    # Desktop Chrome can clamp its native window above the CSS breakpoint on macOS.
    set_browser_visual_profile(browser, theme=theme, viewport=(390, 700))
    try:
        browser.execute_script("document.querySelector('[data-info-warning]').textContent += ' ' + 'wrapped-path/'.repeat(40)")
        narrow = browser.execute_script("""
          const dialog=document.querySelector('.file-get-info .file-editor-dialog'),body=dialog.querySelector('.file-editor-dialog-body'),footer=dialog.querySelector('.file-editor-dialog-actions');
          const rect=dialog.getBoundingClientRect();
          return {width:rect.width,viewport:innerWidth,bottom:footer.getBoundingClientRect().bottom,height:innerHeight,
            scroll:body.scrollHeight,client:body.clientHeight,columns:getComputedStyle(dialog.querySelector('dl')).gridTemplateColumns};
        """)
        assert narrow['viewport'] == 390, narrow
        assert narrow['width'] <= narrow['viewport'] * 0.92 + 1, narrow
        assert narrow['bottom'] <= narrow['height'], narrow
        assert narrow['scroll'] > narrow['client'], narrow
        assert len(narrow['columns'].split()) == 1, narrow
        browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').send_keys(Keys.TAB)
        assert browser.execute_script("return document.activeElement.closest('.file-get-info') !== null")
        browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').click()
    finally:
        browser.execute_cdp_cmd('Emulation.clearDeviceMetricsOverride', {})
    browser.set_window_size(1280, 1200)
    for dialog_class in ['finder-move-dialog', 'markdown-link-url-dialog', 'drop-action-result-dialog',
                         'file-editor-compare-dialog', 'file-editor-conflict-dialog',
                         'file-editor-close-dialog']:
        browser.execute_script("showFileEditorDecisionDialog({title:'Dialog contrast',message:'Readable explanation',className:arguments[0]})", dialog_class)
        colors = browser.execute_script("const d=document.querySelector('.'+arguments[0]+' .file-editor-dialog');return [getComputedStyle(d.querySelector('.file-editor-dialog-body')).color,getComputedStyle(d).backgroundColor]", dialog_class)
        assert wcag_contrast_ratio(*colors) >= 4.5, (dialog_class, colors)
        browser.find_element(By.CSS_SELECTOR, '.' + dialog_class + ' [data-dialog-action]').send_keys(Keys.ESCAPE)
    browser.execute_script("showFileEditorDecisionDialog({title:'Danger',message:'Danger explanation',messageVariant:'danger'})")
    danger = browser.execute_script("const d=document.querySelector('.file-editor-dialog');return [getComputedStyle(d.querySelector('.danger')).color,getComputedStyle(d).backgroundColor]")
    assert wcag_contrast_ratio(*danger) >= 4.5
    browser.find_element(By.CSS_SELECTOR, '[data-dialog-action]').click()
    browser.execute_async_script("const done=arguments[arguments.length-1];setTabberMode('advanced');storageSet('yomux.finder.permissions.v1','0');selectSession(finderItemId).then(()=>done(true),error=>done(String(error)))")
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '[data-file-explorer-permissions]')) > 0)
    button = wait.until(lambda driver: next((node for node in driver.find_elements(By.CSS_SELECTOR, '.file-explorer-panel[data-file-explorer-view="finder"] [data-file-explorer-permissions]') if node.is_displayed()), None))
    assert button.text == 'ⓘ'
    assert button.get_attribute('aria-label') == 'Show size and permissions'
    assert button.get_attribute('title') == 'Show size and permissions'
    geometry = browser.execute_script("""
      const button = arguments[0], bounds = button.getBoundingClientRect();
      const siblings = [...button.parentElement.children].filter(node => node !== button && node.offsetWidth > 0);
      return {width: bounds.width, overlaps: siblings.some(node => {
        const other = node.getBoundingClientRect();
        return bounds.left < other.right && bounds.right > other.left && bounds.top < other.bottom && bounds.bottom > other.top;
      })};
    """, button)
    assert geometry['width'] <= 24, geometry
    assert not geometry['overlaps'], geometry
    browser.execute_script("window.permissionClicks=[];window.originalPermissionToggle=toggleFileExplorerPermissions;toggleFileExplorerPermissions=()=>{permissionClicks.push(fileExplorerPermissionsVisible());return originalPermissionToggle()}")
    button.click()
    assert browser.execute_script('return permissionClicks') == [False]
    browser.execute_script('toggleFileExplorerPermissions=originalPermissionToggle;delete window.originalPermissionToggle;delete window.permissionClicks')
    wait.until(lambda driver: driver.execute_script('return fileExplorerPermissionsVisible()'))
    assert button.get_attribute('aria-pressed') == 'true'
    browser.execute_script("const row = document.createElement('div'); row.className = 'file-tree-row'; row.id='permission-column-repro'; row.style.cssText='position:fixed;top:100px;left:0;width:100%;pointer-events:none'; document.body.append(row); updateFileTreeRowContents(row,'F','file',{permissionsText:'-rwxr-xr-x', dateText:''});")
    column = browser.find_element(By.CSS_SELECTOR, '#permission-column-repro .file-tree-permissions')
    assert column.is_displayed()
    assert browser.execute_script("return arguments[0].previousElementSibling.className", column) == 'file-tree-date'
    browser.refresh()
    wait.until(lambda driver: driver.execute_script("return typeof fileExplorerPermissionsVisible === 'function' && fileExplorerPermissionsVisible()"))


@pytest.mark.browser
def test_native_finder_details_toolbar_control_is_compact(browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('finder-details-toolbar')
    request.addfinalizer(lambda: browser.get('about:blank'))
    browser.set_window_size(480, 800)
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return initialAppShellPainted && typeof selectSession === 'function'"))
    opened = browser.execute_async_script("""
      const root=arguments[0],done=arguments[arguments.length-1];
      (async()=>{setTabberMode('advanced');await selectSession(finderItemId);storageSet('yomux.finder.permissions.v1','0');
        return await openFileExplorerAt(root,{manualSelection:true,user:true});})().then(done,e=>done(String(e)));
    """, str(tmp_path))
    assert opened is True, opened
    button = wait.until(lambda driver: next((node for node in driver.find_elements(By.CSS_SELECTOR, '.file-explorer-panel[data-file-explorer-view="finder"] [data-file-explorer-permissions]') if node.is_displayed()), None))
    assert button.text == 'ⓘ'
    assert button.get_attribute('aria-label') == 'Show size and permissions'
    assert button.get_attribute('title') == 'Show size and permissions'
    geometry = browser.execute_script("""
      const button=arguments[0],bounds=button.getBoundingClientRect();
      const siblings=[...button.parentElement.children].filter(node=>node!==button&&node.offsetWidth>0);
      return {width:bounds.width,overlaps:siblings.some(node=>{
        const other=node.getBoundingClientRect();
        return bounds.left<other.right&&bounds.right>other.left&&bounds.top<other.bottom&&bounds.bottom>other.top;
      })};
    """, button)
    assert geometry['width'] <= 24, geometry
    assert not geometry['overlaps'], geometry


@pytest.mark.browser
def test_native_get_info_refreshes_directory_size_progress_each_second(browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('get-info-progress')
    request.addfinalizer(lambda: browser.get('about:blank'))
    directory = tmp_path / 'progress-folder'
    directory.mkdir()
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return initialAppShellPainted && typeof showFileGetInfo === 'function'"))
    browser.execute_script("""
      window.originalGetInfoFetch=apiFetchJson;
      apiFetchJson=async(url,options)=>{
        const data=await originalGetInfoFetch(url,options);
        if(url.startsWith('/api/fs/info?')) delete data.metadata_identity;
        return data;
      };
      window.originalSizeStream=fileMetadataStream;
      fileMetadataStream=(url,options,signal,progress)=>{
        if(!url.startsWith('/api/fs/directory-size?')) return originalSizeStream(url,options,signal,progress);
        return new Promise((resolve,reject)=>{
          const data={allocated_bytes:512,files:1,folders:0,complete:false,partial:false,errors:[]};
          signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')),{once:true});
          progress({...data,bytes:12});
          progress({...data,bytes:99});
          window.finishGetInfoSize=()=>{const final={...data,bytes:267323707392,complete:true};progress(final);resolve(final)};
          setTimeout(()=>progress({...data,bytes:999}),1100);
        });
      };
      void showFileGetInfo(arguments[0]);
    """, str(directory))
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '[data-info-warning]')) == 1)
    size = browser.find_element(By.CSS_SELECTOR, '[data-info-size]')
    wait.until(lambda driver: '12' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    assert '99 bytes' not in size.text
    wait.until(lambda driver: '999 bytes' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    browser.execute_script('finishGetInfoSize()')
    wait.until(lambda driver: 'Total:' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    assert '1 files' in size.text
    assert '267,323,707,392 bytes (249 GB)' in size.text
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').click()
    browser.execute_script('fileMetadataStream=originalSizeStream;delete window.originalSizeStream;delete window.finishGetInfoSize')
    browser.execute_script('apiFetchJson=originalGetInfoFetch;delete window.originalGetInfoFetch')


@pytest.mark.browser
def test_native_get_info_directory_size_go_endpoint(browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('get-info-directory-size-route')
    request.addfinalizer(lambda: browser.get('about:blank'))
    directory = tmp_path / 'real-size-folder'
    directory.mkdir()
    counted = directory / 'counted.txt'
    counted.write_bytes(b'count-me-123')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return initialAppShellPainted && typeof showFileGetInfo === 'function'"))
    browser.execute_script('void showFileGetInfo(arguments[0])', str(directory))
    wait.until(lambda driver: 'Total:' in driver.find_element(By.CSS_SELECTOR, '[data-info-size]').text)
    summary = browser.find_element(By.CSS_SELECTOR, '[data-info-size]').text
    allocated_size = counted.stat().st_blocks * 512
    expected_size = max(counted.stat().st_size, allocated_size)
    assert f'{expected_size:,} bytes' in summary, summary
    assert '1 files' in summary, summary
    assert '0 folders' in summary, summary
    assert 'HTTP 501' not in summary, summary
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-dialog-action]').click()


@pytest.mark.browser
def test_chmod_read_permission_reloads_an_open_unreadable_markdown_file(browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('chmod-readable-editor-refresh')
    request.addfinalizer(lambda: browser.get('about:blank'))
    target = tmp_path / 'locked.md'
    target.write_text('# Recovered content\n', encoding='utf-8')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    setup = browser.execute_script("""
      const path=arguments[0];
      const metadata={path,name:'locked.md',kind:'file',size:0,mtime:0,created:null,accessed:null,allocated_size:0,
        realpath:path,is_symlink:false,owner:'owner',owner_id:1,group:'group',group_id:2,mode:0o200,
        permissions:'--w-------',octal_mode:'0200',metadata_identity:'fixture-file-identity',permission_edit_reason:'',
        writable:true,write_reason:''};
      window.__chmodMetadata=metadata;window.__chmodCanRead=false;window.__chmodReadCount=0;
      window.__originalApiFetchJson=apiFetchJson;
      apiFetchJson=async(url,...args)=>{
        const parsed=new URL(String(url),location.href);
        if(parsed.pathname==='/api/fs/read'){
          window.__chmodReadCount++;
          if(!window.__chmodCanRead){const error=new Error('Permission denied');error.status=403;throw error;}
          return {...metadata,content:'# Recovered content\\n',size:20,mode:0o600,permissions:'-rw-------',octal_mode:'0600'};
        }
        if(parsed.pathname==='/api/fs/info')return {...metadata};
        return window.__originalApiFetchJson(url,...args);
      };
      window.__originalFileMetadataStream=fileMetadataStream;
      fileMetadataStream=async(url,options,signal,onProgress)=>{
        if(!String(url).includes('/api/fs/chmod'))return window.__originalFileMetadataStream(url,options,signal,onProgress);
        window.__chmodCanRead=true;
        const changed={...metadata,mode:0o600,permissions:'-rw-------',octal_mode:'0600',writable:true,write_reason:''};
        const result={path,complete:true,metadata:changed,files:1,changed:1,skipped:0,errors:[]};
        onProgress(result);
        return result;
      };
    """, str(target))
    browser.execute_async_script("""
      const done=arguments[arguments.length-1];
      openFileInEditor(arguments[0],{name:'locked.md'},{viewMode:'preview',userInitiated:true}).then(done,error=>done(String(error)));
    """, str(target))
    wait.until(lambda driver: driver.execute_script("return fileState.get(arguments[0])?.kind==='error'", str(target)))
    assert browser.execute_script("return window.__chmodReadCount") == 1
    browser.execute_script('void showFileGetInfo(arguments[0])', str(target))
    wait.until(lambda driver: len(driver.find_elements(By.CSS_SELECTOR, '.file-get-info [data-permission-bit="256"]')) == 1)
    browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-permission-bit="256"]').click()
    apply = browser.find_element(By.CSS_SELECTOR, '.file-get-info [data-permission-apply]')
    assert apply.is_displayed()
    apply.click()
    wait.until(lambda driver: driver.execute_script("""
      const panel=panelNodes.get(fileEditorItemFor(arguments[0]));
      return fileState.get(arguments[0])?.kind==='text' && editorViewModeFor(arguments[0],fileEditorItemFor(arguments[0]))==='edit' &&
        panel?._cmView?.contentDOM.isConnected && panel._cmView.state.doc.toString()==='# Recovered content\\n';
    """, str(target)))
    result = browser.execute_script("""
      const path=arguments[0],state=fileState.get(path),item=fileEditorItemFor(path),panel=panelNodes.get(item);
      return {content:state.content,writable:state.writable,mode:editorViewModeFor(path,item),readCount:window.__chmodReadCount,
        editor:panel._cmView?.contentDOM.textContent||'',preview:panel.querySelector('.file-editor-preview-pane-panel')?.textContent||''};
    """, str(target))
    assert result['content'] == '# Recovered content\n' and result['writable'] is True, result
    assert result['mode'] == 'edit' and 'Recovered content' in result['editor'], result
    assert result['readCount'] == 2, result


@pytest.mark.browser
def test_native_create_empty_markdown_opens_editable(browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('create-empty-markdown')
    request.addfinalizer(lambda: browser.get('about:blank'))
    directory = tmp_path / 'empty-markdown'
    directory.mkdir()
    target = directory / '_hello.md'
    target.touch()
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    browser.execute_async_script("""
      const done=arguments[arguments.length-1];
      openFileInEditor(arguments[0],{name:'_hello.md'},{userInitiated:true}).then(done,error=>done(String(error)));
    """, str(target))
    wait.until(lambda driver: driver.execute_script("""
      const state=fileState.get(arguments[0]),item=fileEditorItemFor(arguments[0]),panel=panelNodes.get(item);
      return state?.kind==='text' && !state.loading && panel?._cmView && panel._cmView.contentDOM.isContentEditable;
    """, str(target)))
    snapshot = browser.execute_script("""
      const path=arguments[0],state=fileState.get(path),item=fileEditorItemFor(path),panel=panelNodes.get(item);
      return {content:state.content,size:state.size,writable:state.writable,mode:editorViewModeFor(path,item),
        editable:panel._cmView.contentDOM.isContentEditable,editor:panel._cmView.contentDOM.textContent};
    """, str(target))
    assert snapshot['content'] == '' and snapshot['size'] == 0, snapshot
    assert snapshot['writable'] is not False and snapshot['mode'] == 'edit' and snapshot['editable'], snapshot
    editor = browser.find_element(By.CSS_SELECTOR, '.file-editor-panel .cm-content')
    ActionChains(browser).click(editor).send_keys('hello').perform()
    wait.until(lambda driver: driver.execute_script("return fileState.get(arguments[0])?.content==='hello'", str(target)))
    wait.until(lambda _driver: disk_text(target) == 'hello')


@pytest.mark.browser
@pytest.mark.parametrize(('view_mode', 'surface'), [
    ('edit', 'text-editor'),
    ('preview', 'view-editor'),
    ('split', 'text-editor'),
    ('split', 'view-editor'),
], ids=['text-edit', 'view-edit', 'split-text-edit', 'split-view-edit'])
def test_native_markdown_image_file_drop_uploads_and_inserts_at_drop_point(
        browser, isolated_dev_server_factory, tmp_path, request, view_mode, surface):
    server = isolated_dev_server_factory('markdown-image-drop')
    request.addfinalizer(lambda: browser.get('about:blank'))
    target = tmp_path / 'note.md'
    original = 'beforeafter'
    target.write_text(original, encoding='utf-8')
    image_bytes = bytes.fromhex(
        '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
        '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    opened = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      openFileInEditor(arguments[0], {name: 'note.md'}, {viewMode: 'edit', userInitiated: true})
        .then(() => done(true), error => done(String(error)));
    """, str(target))
    assert opened is True, opened
    wait.until(lambda driver: driver.execute_script("""
      const state = fileState.get(arguments[0]), panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      return Boolean(state?.kind === 'error' || (state?.kind === 'text' && !state.loading && panel?._cmView));
    """, str(target)))
    editor_state = browser.execute_script("""
      const path = arguments[0], item = fileEditorItemFor(path), state = fileState.get(path), panel = panelNodes.get(item);
      return {kind: state?.kind || '', loading: Boolean(state?.loading), error: String(state?.error?.message || ''),
        item, panel: Boolean(panel)};
    """, str(target))
    assert editor_state['kind'] == 'text' and editor_state['panel'], editor_state
    initial_source = browser.execute_script("""
      const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      return panel._cmView.state.doc.toString();
    """, str(target))
    assert initial_source == original, initial_source
    if view_mode != 'edit':
        browser.execute_script("""
          const path = arguments[0], mode = arguments[1], item = fileEditorItemFor(path);
          setFileEditorViewMode(path, mode, item);
          renderFileEditorPanel(panelNodes.get(item), item);
        """, str(target), view_mode)
        wait.until(lambda driver: driver.execute_script("""
          return Boolean(panelNodes.get(fileEditorItemFor(arguments[0]))?._pmView);
        """, str(target)))
    result = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      (async () => {
      const [path, surface] = arguments;
      const panel = panelNodes.get(fileEditorItemFor(path));
      const node = panel.querySelector(surface === 'text-editor' ? '.cm-content' : '.ProseMirror');
      const view = surface === 'text-editor' ? panel._cmView : panel._pmView;
      const at = position => {
        const caret = view.coordsAtPos(surface === 'text-editor' ? position : position + 1);
        return {x: caret.left + 1, y: (caret.top + caret.bottom) / 2};
      };
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const indicator = () => {
        const caret = document.querySelector('.file-editor-drop-caret');
        if (!caret || caret.hidden) return null;
        const rect = caret.getBoundingClientRect();
        return {left: rect.left, top: rect.top, height: rect.height};
      };
      const transfer = new DataTransfer();
      const png = Uint8Array.from(atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      ), byte => byte.charCodeAt(0));
      transfer.items.add(new File([png], 'matcha.png', {type: 'image/png'}));
      const dispatch = (type, point, dataTransfer = transfer, extra = {}) => {
        const event = new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer,
          clientX: point.x, clientY: point.y, ...extra});
        node.dispatchEvent(event);
        return event;
      };
      const firstPoint = at(6);
      const firstOver = dispatch('dragover', firstPoint);
      await frame();
      const firstIndicator = indicator();
      const movedOver = dispatch('dragover', at(1));
      await frame();
      const movedIndicator = indicator();
      const textTransfer = new DataTransfer();
      textTransfer.setData('text/plain', 'not an image');
      dispatch('dragover', at(4), textTransfer);
      await frame();
      const nonImageIndicator = indicator();
      dispatch('dragover', at(4));
      await frame();
      const leave = new DragEvent('dragleave', {bubbles: true, cancelable: true,
        dataTransfer: transfer, clientX: firstPoint.x, clientY: firstPoint.y, relatedTarget: document.body});
      node.dispatchEvent(leave);
      const hiddenAfterLeave = indicator() === null;
      dispatch('dragover', firstPoint);
      await frame();
      document.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, key: 'Escape'}));
      const hiddenAfterEscape = indicator() === null;
      const overlayHiddenAfterEscape = !panel.classList.contains('file-drag-over');
      dispatch('dragover', firstPoint);
      await frame();
      node.dispatchEvent(new DragEvent('dragend', {bubbles: true, cancelable: true, dataTransfer: transfer}));
      const hiddenAfterDragend = indicator() === null;
      const overlayHiddenAfterDragend = !panel.classList.contains('file-drag-over');
      const finalOver = dispatch('dragover', firstPoint);
      await frame();
      const shownAtDrop = indicator();
      const drop = dispatch('drop', firstPoint);
      const hiddenAfterDrop = indicator() === null;
      done({firstPrevented: firstOver.defaultPrevented, movedPrevented: movedOver.defaultPrevented,
        finalPrevented: finalOver.defaultPrevented, dropPrevented: drop.defaultPrevented,
        firstIndicator, movedIndicator, nonImageIndicator, shownAtDrop, hiddenAfterLeave,
        hiddenAfterEscape, hiddenAfterDragend, overlayHiddenAfterEscape, overlayHiddenAfterDragend, hiddenAfterDrop,
        pointer: firstPoint, highlighted: panel.classList.contains('file-drag-over')});
      })().catch(error => done({error: String(error?.stack || error)}));
    """, str(target), surface)
    assert 'error' not in result, result
    assert result['firstPrevented'] and result['movedPrevented'] and result['finalPrevented'] and result['dropPrevented'], result
    assert result['firstIndicator'] and result['movedIndicator'] and result['shownAtDrop'], result
    assert abs(result['firstIndicator']['left'] - result['pointer']['x']) <= 2, result
    assert result['movedIndicator']['left'] != result['firstIndicator']['left'], result
    assert result['nonImageIndicator'] is None, result
    assert result['hiddenAfterLeave'] and result['hiddenAfterEscape'] and result['hiddenAfterDragend'] and result['hiddenAfterDrop'], result
    assert result['overlayHiddenAfterEscape'] and result['overlayHiddenAfterDragend'], result
    reference = '![matcha](note/matcha.png)'
    expected = f'before{reference}after'
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      return fileEditorPanelState(panel).content === arguments[1];
    """, str(target), expected))
    image_path = target.parent / 'note' / 'matcha.png'
    wait.until(lambda _driver: disk_bytes(image_path) == image_bytes)
    if view_mode == 'edit':
        browser.execute_script("""
          const path = arguments[0], item = fileEditorItemFor(path), panel = panelNodes.get(item);
          setFileEditorViewMode(path, 'preview', item);
          renderFileEditorPanel(panel, item);
        """, str(target))
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
          return Boolean(panel._pmView && panel._pmView.dom.querySelector('img'));
        """, str(target)))
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      const image = panel._pmView?.dom.querySelector('img');
      return image?.naturalWidth > 0 && image.dataset.resolvedPath === arguments[1];
    """, str(target), str(image_path)))
    wait.until(lambda driver: driver.execute_script("""
      const state = fileState.get(arguments[0]);
      return state?.content === arguments[1] && !state.dirty;
    """, str(target), expected) and target.read_text(encoding='utf-8') == expected)


@pytest.mark.browser
@pytest.mark.parametrize(('extension', 'view_mode', 'surface', 'expected_insert'), [
    ('html', 'edit', 'text-editor', '<img src="note/matcha.png" alt="matcha">'),
    ('html', 'preview', 'view-editor', '<img src="note/matcha.png" alt="matcha">'),
    ('html', 'split', 'text-editor', '<img src="note/matcha.png" alt="matcha">'),
    ('html', 'split', 'view-editor', '<img src="note/matcha.png" alt="matcha">'),
    ('tex', 'edit', 'text-editor', r'\includegraphics{note/matcha.png}'),
    ('txt', 'edit', 'text-editor', 'note/matcha.png'),
], ids=['html-text-edit', 'html-view-edit', 'html-split-text-edit', 'html-split-view-edit',
       'tex-text-edit', 'plain-text-edit'])
def test_native_html_tex_and_text_image_file_drop_uploads_at_drop_point(
        browser, isolated_dev_server_factory, tmp_path, request, extension, view_mode, surface, expected_insert):
    server = isolated_dev_server_factory('editor-image-drop-' + extension + '-' + view_mode + '-' + surface)
    request.addfinalizer(lambda: browser.get('about:blank'))
    target = tmp_path / f'note.{extension}'
    original = 'beforeafter'
    target.write_text(original, encoding='utf-8')
    image_bytes = bytes.fromhex(
        '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
        '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    opened = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      openFileInEditor(arguments[0], {name: arguments[1]}, {viewMode: 'edit', userInitiated: true})
        .then(() => done(true), error => done(String(error)));
    """, str(target), target.name)
    assert opened is True, opened
    wait.until(lambda driver: driver.execute_script("""
      const path = arguments[0], state = fileState.get(path), panel = panelNodes.get(fileEditorItemFor(path));
      return state?.kind === 'text' && !state.loading && Boolean(panel?._cmView);
    """, str(target)))
    assert browser.execute_script("""
      return panelNodes.get(fileEditorItemFor(arguments[0]))._cmView.state.doc.toString();
    """, str(target)) == original
    if view_mode != 'edit':
        browser.execute_script("""
          const path = arguments[0], item = fileEditorItemFor(path), panel = panelNodes.get(item);
          setFileEditorViewMode(path, arguments[1], item);
          renderFileEditorPanel(panel, item);
        """, str(target), view_mode)
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
          return arguments[1] === 'html'
            ? Boolean(htmlEditorPreviewFrame(panel))
            : Boolean(panel._pmView);
        """, str(target), extension))
    result = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      (async () => {
      const [path, surface] = arguments;
      const item = fileEditorItemFor(path), panel = panelNodes.get(item);
      let target, frame = null, x, y;
      if (surface === 'text-editor') {
        target = panel.querySelector('.cm-content');
        const caret = panel._cmView.coordsAtPos(6);
        x = caret.left + 1;
        y = (caret.top + caret.bottom) / 2;
      } else {
        frame = htmlEditorPreviewFrame(panel);
        const doc = frame?.contentDocument;
        const text = [...(doc?.querySelectorAll('p, body') || [])].find(node => node.textContent === 'beforeafter')?.firstChild;
        if (!frame || !doc || !text) throw new Error('HTML ViewEdit text run was not found');
        const range = doc.createRange();
        range.setStart(text, 6);
        range.collapse(true);
        const caret = range.getBoundingClientRect();
        target = doc;
        x = caret.left + 1;
        y = (caret.top + caret.bottom) / 2;
      }
      const transfer = new DataTransfer();
      const png = Uint8Array.from(atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      ), byte => byte.charCodeAt(0));
      transfer.items.add(new File([png], 'matcha.png', {type: 'image/png'}));
      const init = {bubbles: true, cancelable: true, dataTransfer: transfer, clientX: x, clientY: y};
      const dragover = new DragEvent('dragover', init);
      target.dispatchEvent(dragover);
      await new Promise(requestAnimationFrame);
      const dropCaret = document.querySelector('.file-editor-drop-caret');
      const dropCaretRect = dropCaret && !dropCaret.hidden ? dropCaret.getBoundingClientRect() : null;
      const expectedX = surface === 'text-editor' ? x : frame.getBoundingClientRect().left + x;
      const overState = {prevented: dragover.defaultPrevented, dropEffect: transfer.dropEffect,
        highlighted: panel.classList.contains('file-drag-over'),
        caret: dropCaretRect && {left: dropCaretRect.left, height: dropCaretRect.height}, expectedX};
      const drop = new DragEvent('drop', init);
      target.dispatchEvent(drop);
      done({overState, dropPrevented: drop.defaultPrevented, x, y});
      })().catch(error => done({error: String(error?.stack || error)}));
    """, str(target), surface)
    assert 'error' not in result, result
    assert result['overState']['prevented'] and result['dropPrevented'], result
    assert result['overState']['caret'] and result['overState']['caret']['height'] > 0, result
    assert abs(result['overState']['caret']['left'] - result['overState']['expectedX']) <= 2, result
    expected = f'before{expected_insert}after'
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      return fileEditorPanelState(panel).content === arguments[1];
    """, str(target), expected))
    image_path = target.parent / 'note' / 'matcha.png'
    wait.until(lambda _driver: disk_bytes(image_path) == image_bytes)
    if extension == 'html' and view_mode != 'edit':
        wait.until(lambda driver: driver.execute_script("""
          const frame = htmlEditorPreviewFrame(panelNodes.get(fileEditorItemFor(arguments[0])));
          const image = frame?.contentDocument?.querySelector('img');
          return image?.naturalWidth > 0 && image.getAttribute('src') === rawFileUrl(arguments[1])
            && image.getAttribute('alt') === 'matcha';
        """, str(target), str(image_path)))
    wait.until(lambda _driver: disk_text(target) == expected)


@pytest.mark.browser
def test_html_image_drag_clears_drop_caret_when_preview_frame_is_replaced(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('html-image-drop-frame-disposal')
    request.addfinalizer(lambda: browser.get('about:blank'))
    target = tmp_path / 'note.html'
    target.write_text('beforeafter', encoding='utf-8')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    opened = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      openFileInEditor(arguments[0], {name: arguments[1]}, {viewMode: 'edit', userInitiated: true})
        .then(() => done(true), error => done(String(error)));
    """, str(target), target.name)
    assert opened is True, opened
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      return Boolean(panel?._cmView);
    """, str(target)))
    browser.execute_script("""
      const path = arguments[0], item = fileEditorItemFor(path), panel = panelNodes.get(item);
      setFileEditorViewMode(path, 'preview', item);
      renderFileEditorPanel(panel, item);
    """, str(target))
    wait.until(lambda driver: driver.execute_script("""
      return Boolean(htmlEditorPreviewFrame(panelNodes.get(fileEditorItemFor(arguments[0]))));
    """, str(target)))
    result = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      (async () => {
        const path = arguments[0], panel = panelNodes.get(fileEditorItemFor(path));
        const frame = htmlEditorPreviewFrame(panel), doc = frame?.contentDocument;
        const text = doc?.body?.firstChild;
        if (!frame || !doc || text?.nodeType !== Node.TEXT_NODE) throw new Error('HTML preview text was not ready');
        const range = doc.createRange();
        range.setStart(text, 6);
        range.collapse(true);
        const caret = range.getBoundingClientRect();
        const transfer = new DataTransfer();
        const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
        transfer.items.add(new File([png], 'matcha.png', {type: 'image/png'}));
        const dragover = new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer: transfer,
          clientX: caret.left + 1, clientY: (caret.top + caret.bottom) / 2});
        doc.dispatchEvent(dragover);
        await new Promise(requestAnimationFrame);
        const dropCaret = document.querySelector('.file-editor-drop-caret');
        const visibleBefore = Boolean(dropCaret && !dropCaret.hidden);
        const highlightedBefore = panel.classList.contains('file-drag-over');
        await removeOpenFile(path, {confirmDirty: false});
        await window.__yomuxTestWaitFor(() => !panel.isConnected,
          {description: 'HTML preview frame retirement'});
        done({dragPrevented: dragover.defaultPrevented, visibleBefore, highlightedBefore,
          visibleAfter: Boolean(dropCaret && !dropCaret.hidden), highlightedAfter: panel.classList.contains('file-drag-over')});
      })().catch(error => done({error: String(error?.stack || error)}));
    """, str(target))
    assert 'error' not in result, result
    assert result['dragPrevented'] and result['visibleBefore'] and result['highlightedBefore'], result
    assert result['visibleAfter'] is False and result['highlightedAfter'] is False, result


@pytest.mark.browser
def test_native_markdown_image_clipboard_without_filename_uses_generic_alt_name(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('markdown-image-generic-name')
    target = tmp_path / 'note.md'
    original = 'beforeafter'
    target.write_text(original, encoding='utf-8')

    def leave_page_clean():
        try:
            state = browser.execute_script("""
              return {dirty: [...fileState].filter(([, value]) => value?.dirty === true).map(([path]) => path),
                guestDrafts: bootstrap.guestWorkspace && shareWorkspace.drafts.size > 0};
            """)
            if state['dirty'] or state['guestDrafts']:
                raise AssertionError(f'clipboard image test left drafts before teardown: {state!r}')
            browser.execute_script("""
              if (window.__yomuxDirtyFileNavigationGuard) {
                window.removeEventListener('beforeunload', window.__yomuxDirtyFileNavigationGuard);
              }
            """)
        finally:
            browser.get('about:blank')

    request.addfinalizer(leave_page_clean)
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    opened = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      openFileInEditor(arguments[0], {name: 'note.md'}, {viewMode: 'edit', userInitiated: true})
        .then(() => done(true), error => done(String(error)));
    """, str(target))
    assert opened is True, opened
    wait.until(lambda driver: driver.execute_script("""
      const state = fileState.get(arguments[0]), panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      return state?.kind === 'text' && !state.loading && Boolean(panel?._cmView);
    """, str(target)))
    result = browser.execute_script("""
      const path = arguments[0], panel = panelNodes.get(fileEditorItemFor(path));
      panel._cmView.dispatch({selection: {anchor: 6}});
      panel._cmView.focus();
      const transfer = new DataTransfer();
      const png = Uint8Array.from(atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      ), byte => byte.charCodeAt(0));
      transfer.items.add(new File([png], '', {type: 'image/png'}));
      const event = new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: transfer});
      panel.querySelector('.cm-content').dispatchEvent(event);
      return {prevented: event.defaultPrevented, errors: jsDebugFailureEvents('error')};
    """, str(target))
    assert result['prevented'] is True, result
    expected = 'before![img1](note/img1.png)after'
    wait.until(lambda driver: driver.execute_script("""
      return fileEditorPanelState(panelNodes.get(fileEditorItemFor(arguments[0]))).content === arguments[1];
    """, str(target), expected))
    image_path = target.parent / 'note' / 'img1.png'
    wait.until(lambda _driver: disk_bytes(image_path) == bytes.fromhex(
        '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
        '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082'))
    wait.until(lambda driver: driver.execute_script("""
      const state = fileState.get(arguments[0]);
      return state?.content === arguments[1] && !state.dirty;
    """, str(target), expected) and target.read_text(encoding='utf-8') == expected)
    assert result['errors'] == []


def select_finder_pane_and_settle(browser, wait):
    """Make the real YO!Finder pane the visible Finder and pin its root, as a user choosing a folder does.

    Normal Tabber mode creates the Finder pane only when it is selected, and until then the Tabber pane lists
    the same rows without ever accepting Finder drops. In Sync mode the Finder also follows the session folder and
    the active file, and each of those syncs supersedes an explicit open still in flight (openFileExplorerAt
    resolves false) or re-roots the Finder afterwards, which left it listing "/" or the session folder on a slow
    browser. Fixed root mode takes the Finder out of those syncs, so the test's own folder stays the root.
    """
    selected = browser.execute_async_script("""
      const done = arguments[0];
      storeTabberNormalSelections([finderItemId]);
      applyTabberNormalSelections(finderItemId).then(() => {
        setFileExplorerManualRootMode();
        done(true);
      }, error => done(String(error)));
    """)
    assert selected is True, selected
    wait.until(lambda driver: driver.execute_script(
        "return fileExplorerRootMode === 'fixed' && Boolean(document.querySelector('#panel-__finder__'))"))


@pytest.mark.browser
@pytest.mark.parametrize(('extension', 'expected_reference'), [
    ('md', '![diagram](diagram.png)'),
    ('html', '<img src="diagram.png" alt="diagram">'),
    ('tex', r'\includegraphics{diagram.png}'),
], ids=['markdown', 'html', 'tex'])
def test_native_finder_image_row_drop_links_existing_file_without_copying(
        browser, isolated_dev_server_factory, tmp_path, request, extension, expected_reference):
    server = isolated_dev_server_factory('finder-image-link-drop-' + extension)
    target = tmp_path / f'note.{extension}'
    target.write_text('beforeafter', encoding='utf-8')

    def leave_page_clean():
        try:
            saved = browser.execute_async_script("""
              const [path, done] = arguments;
              const panel = panelNodes.get(fileEditorItemFor(path));
              if (!panel) return done(true);
              saveFileEditor(path, panel).then(done, error => done(String(error)));
            """, str(target))
            if saved is not True:
                raise AssertionError(f'Finder image drop cleanup save failed: {saved!r}')
            dirty = browser.execute_script("""
              return [...fileState].filter(([, value]) => value?.dirty === true).map(([path]) => path);
            """)
            if dirty:
                raise AssertionError(f'Finder image drop cleanup left dirty files: {dirty!r}')
            browser.execute_script("""
              if (window.__yomuxDirtyFileNavigationGuard) {
                window.removeEventListener('beforeunload', window.__yomuxDirtyFileNavigationGuard);
              }
            """)
        finally:
            browser.get('about:blank')

    request.addfinalizer(leave_page_clean)
    image_path = tmp_path / 'diagram.png'
    image_bytes = bytes.fromhex(
        '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
        '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')
    image_path.write_bytes(image_bytes)
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function' && typeof openFileInEditor === 'function'"))
    select_finder_pane_and_settle(browser, wait)
    opened = browser.execute_async_script("""
      const [root, path, done] = arguments;
      openFileExplorerAt(root, {manualSelection: true, user: true})
        .then(() => openFileInEditor(path, {name: 'note.md'}, {viewMode: 'edit', userInitiated: true}))
        .then(() => done(true), error => done(String(error)));
    """, str(tmp_path), str(target))
    assert opened is True, opened
    row_selector = f'#panel-__finder__ .file-tree-row[data-path="{image_path}"]'
    wait.until(lambda driver: driver.execute_script(
        'return Boolean(document.querySelector(arguments[0]))', row_selector))
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(fileEditorItemFor(arguments[0]));
      return panel?._cmView?.state.doc.toString() === 'beforeafter';
    """, str(target)))
    result = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      (async () => {
      const [path, rowSelector] = arguments;
      const panel = panelNodes.get(fileEditorItemFor(path)), row = document.querySelector(rowSelector);
      let uploads = 0, writes = 0;
      const originalFetch = window.fetch;
      window.fetch = (input, options = {}) => {
        const url = new URL(String(input), location.href);
        if (url.pathname === '/api/upload') uploads++;
        if (url.pathname === '/api/fs/write') writes++;
        return originalFetch(input, options);
      };
      const transfer = new DataTransfer();
      row.dispatchEvent(new DragEvent('dragstart', {bubbles: true, cancelable: true, dataTransfer: transfer}));
      const payload = JSON.parse(transfer.getData('application/x-yolomux-file') || '{}');
      const caret = panel._cmView.coordsAtPos(6);
      const init = {bubbles: true, cancelable: true, dataTransfer: transfer,
        clientX: caret.left + 1, clientY: (caret.top + caret.bottom) / 2};
      const enter = new DragEvent('dragenter', init);
      panel.querySelector('.cm-content').dispatchEvent(enter);
      const over = new DragEvent('dragover', init);
      panel.querySelector('.cm-content').dispatchEvent(over);
      await new Promise(requestAnimationFrame);
      const splitPreview = document.querySelectorAll('.dv-drop-target-dropzone').length;
      const dropCaret = document.querySelector('.file-editor-drop-caret');
      const dropCaretRect = dropCaret && !dropCaret.hidden ? dropCaret.getBoundingClientRect() : null;
      const preview = document.querySelector('.file-drag-image');
      const previewVisibility = preview ? getComputedStyle(preview).visibility : null;
      const drop = new DragEvent('drop', init);
      panel.querySelector('.cm-content').dispatchEvent(drop);
      window.fetch = originalFetch;
      done({payload, plain: transfer.getData('text/plain'), enterPrevented: enter.defaultPrevented, splitPreview, overPrevented: over.defaultPrevented,
        dropPrevented: drop.defaultPrevented, uploads, writes,
        caret: dropCaretRect && {left: dropCaretRect.left, height: dropCaretRect.height}, expectedX: init.clientX,
        previewVisibility});
      })().catch(error => done({error: String(error?.stack || error)}));
    """, str(target), row_selector)
    assert 'error' not in result, result
    assert result['payload'] == {
        'path': str(image_path), 'paths': [str(image_path)], 'kind': 'file', 'name': 'diagram.png'}
    assert result['plain'] == str(image_path), result
    assert result['overPrevented'] and result['dropPrevented'], result
    assert result['enterPrevented'] and result['splitPreview'] == 0, 'a picture headed into editor text shows no split preview'
    assert result['caret'] and result['caret']['height'] > 0, result
    assert abs(result['caret']['left'] - result['expectedX']) <= 2, result
    assert result['previewVisibility'] == 'hidden', 'the drop caret alone marks the landing point'
    expected = f'before{expected_reference}after'
    wait.until(lambda driver: driver.execute_script("""
      return fileEditorPanelState(panelNodes.get(fileEditorItemFor(arguments[0]))).content === arguments[1];
    """, str(target), expected))
    assert result['uploads'] == 0 and result['writes'] == 0, result
    assert image_path.read_bytes() == image_bytes


@pytest.mark.browser
@pytest.mark.parametrize('refusal', ['read-only', 'diff', 'binary'])
def test_editor_image_file_drop_refuses_readonly_diff_and_binary_targets(browser, tmp_path, refusal):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=1', sessions=['1'])
    metrics = browser.execute_async_script(
        """
        const [refusal, done] = arguments;
        (async () => {
          const path = `/fixture/drop-${refusal}.${refusal === 'binary' ? 'png' : 'md'}`;
          const source = 'unchanged';
          const item = fileEditorItemFor(path);
          const state = refusal === 'binary'
            ? {kind: 'image', content: '', original: '', dirty: false, language: 'image'}
            : {kind: 'text', content: source, original: source, dirty: false, language: 'markdown', readOnly: refusal === 'read-only'};
          setFileState(path, state);
          setFileEditorViewMode(path, 'edit', item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panelNodes.set(item, panel);
          document.getElementById('grid').append(panel);
          renderFileEditorPanel(panel, item);
          await window.__yomuxTestWaitFor(() => refusal === 'binary' || panel._cmView);
          if (refusal === 'diff') panel._cmMode = 'diff';
          let uploads = 0;
          const originalFetch = window.fetch;
          window.fetch = (input, options = {}) => {
            if (new URL(String(input), location.href).pathname === '/api/upload') uploads++;
            return originalFetch(input, options);
          };
          const transfer = new DataTransfer();
          const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
          transfer.items.add(new File([png], 'blocked.png', {type: 'image/png'}));
          const target = panel._cmView?.dom || panel;
          const dragover = new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer: transfer,
            clientX: 10, clientY: 10});
          target.dispatchEvent(dragover);
          await new Promise(requestAnimationFrame);
          const dragHighlighted = panel.classList.contains('file-drag-over');
          const dropCaret = document.querySelector('.file-editor-drop-caret');
          const caretVisible = Boolean(dropCaret && !dropCaret.hidden);
          const event = new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: transfer,
            clientX: 10, clientY: 10});
          target.dispatchEvent(event);
          window.fetch = originalFetch;
          done({prevented: event.defaultPrevented, dragPrevented: dragover.defaultPrevented,
            dropEffect: transfer.dropEffect, dragHighlighted, caretVisible, uploads,
            source: fileEditorPanelState(panel).content,
            stateKind: fileEditorPanelState(panel).kind,
            errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        })().catch(error => done({failure: String(error?.stack || error)}));
        """, refusal,
    )
    assert 'failure' not in metrics, metrics
    assert metrics['uploads'] == 0, metrics
    assert metrics['dragPrevented'] is True and metrics['dropEffect'] == 'none', metrics
    assert metrics['dragHighlighted'] is False and metrics['caretVisible'] is False, metrics
    if refusal != 'binary':
        assert metrics['prevented'] is True, metrics
        assert metrics['source'] == 'unchanged', metrics
    else:
        assert metrics['stateKind'] == 'image', metrics
    assert metrics['errors'] == [] and metrics['rejections'] == [], metrics


@pytest.mark.browser
def test_image_drop_caret_survives_leaving_previous_editor_panel(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=1', sessions=['1'])
    result = browser.execute_async_script("""
      const done = arguments[0];
      (async () => {
        const createEditor = async path => {
          const item = fileEditorItemFor(path);
          setFileState(path, {kind: 'text', content: 'beforeafter', original: 'beforeafter',
            dirty: false, language: 'markdown'});
          setFileEditorViewMode(path, 'edit', item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panelNodes.set(item, panel);
          document.getElementById('grid').append(panel);
          renderFileEditorPanel(panel, item);
          await window.__yomuxTestWaitFor(() => panel._cmView,
            {description: `CodeMirror for ${path}`});
          return panel;
        };
        const first = await createEditor('/fixture/drop-first.md');
        const second = await createEditor('/fixture/drop-second.md');
        const transfer = new DataTransfer();
        const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
        transfer.items.add(new File([png], 'matcha.png', {type: 'image/png'}));
        const at = (panel, position) => {
          const caret = panel._cmView.coordsAtPos(position);
          return {x: caret.left + 1, y: (caret.top + caret.bottom) / 2};
        };
        const frame = () => new Promise(requestAnimationFrame);
        const dispatch = (panel, type, point, extra = {}) => {
          const event = new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: transfer,
            clientX: point.x, clientY: point.y, ...extra});
          panel._cmView.dom.dispatchEvent(event);
          return event;
        };
        const firstPoint = at(first, 6), secondPoint = at(second, 2);
        dispatch(first, 'dragover', firstPoint);
        await frame();
        const firstCaret = document.querySelector('.file-editor-drop-caret');
        const firstVisible = Boolean(firstCaret && !firstCaret.hidden);
        dispatch(second, 'dragover', secondPoint);
        dispatch(first, 'dragleave', firstPoint, {relatedTarget: second._cmView.dom});
        await frame();
        const secondCaret = firstCaret?.getBoundingClientRect();
        done({firstVisible,
          firstHighlighted: first.classList.contains('file-drag-over'),
          secondHighlighted: second.classList.contains('file-drag-over'),
          secondVisible: Boolean(firstCaret && !firstCaret.hidden),
          caretLeft: secondCaret?.left, expectedX: secondPoint.x});
      })().catch(error => done({error: String(error?.stack || error)}));
    """)
    assert 'error' not in result, result
    assert result['firstVisible'] and result['secondVisible'], result
    assert result['firstHighlighted'] is False and result['secondHighlighted'] is True, result
    assert abs(result['caretLeft'] - result['expectedX']) <= 2, result


@pytest.mark.browser
def test_terminal_image_file_drop_still_uploads_through_terminal_owner(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=1', sessions=['1'])
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const panel = document.querySelector('#panel-1');
        if (!panel) return done({failure: 'terminal panel missing'});
        const originalFetch = window.fetch;
        const requests = [];
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/upload') {
            const files = Array.from(options.body?.getAll?.('files') || []);
            requests.push({session: url.searchParams.get('session'), files: files.map(file => ({name: file.name, type: file.type, size: file.size}))});
            return new Response(JSON.stringify({files: []}), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([png], 'terminal.png', {type: 'image/png'}));
        const init = {bubbles: true, cancelable: true, dataTransfer: transfer, clientX: 20, clientY: 20};
        const dragover = new DragEvent('dragover', init);
        panel.dispatchEvent(dragover);
        const highlighted = panel.classList.contains('file-drag-over');
        const drop = new DragEvent('drop', init);
        panel.dispatchEvent(drop);
        const wait = () => {
          if (requests.length) {
            window.fetch = originalFetch;
            return done({dragoverPrevented: dragover.defaultPrevented, dropPrevented: drop.defaultPrevented,
              highlighted, requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
          if (performance.now() > 3000) {
            window.fetch = originalFetch;
            return done({failure: 'terminal upload request missing', requests,
              errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
          requestAnimationFrame(wait);
        };
        requestAnimationFrame(wait);
        """
    )
    assert 'failure' not in metrics, metrics
    assert metrics['dragoverPrevented'] and metrics['dropPrevented'] and metrics['highlighted'], metrics
    assert metrics['requests'] == [{'session': '1', 'files': [{'name': 'terminal.png', 'type': 'image/png', 'size': 68}]}], metrics
    assert metrics['errors'] == [] and metrics['rejections'] == [], metrics


@pytest.mark.browser
def test_editor_image_drop_discards_upload_after_document_replacement(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=1', sessions=['1'])
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
          const path = '/home/test/yolomux.dev/DROP-LIFECYCLE.md';
          const original = 'beforeafter';
          const item = fileEditorItemFor(path);
          setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
          setFileEditorViewMode(path, 'edit', item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panelNodes.set(item, panel);
          document.getElementById('grid').append(panel);
          renderFileEditorPanel(panel, item);
          await window.__yomuxTestWaitFor(() => panel._cmView);
          const originalFetch = window.fetch;
          const originalInsert = insertEditorImageReferences;
          let uploadCalls = 0, releaseUpload, insertionAttempts = 0, insertionAccepted = null;
          insertEditorImageReferences = (...args) => {
            insertionAttempts++;
            insertionAccepted = originalInsert(...args);
            return insertionAccepted;
          };
          window.fetch = (input, options = {}) => {
            const url = new URL(String(input), location.href);
            if (url.pathname === '/api/upload') {
              uploadCalls++;
              return new Promise(resolve => {
                releaseUpload = () => resolve(new Response(JSON.stringify({files: [{
                  name: 'screen.png', alt_name: 'screen', path: '/home/test/yolomux.dev/DROP-LIFECYCLE/screen.png',
                  relative_path: 'DROP-LIFECYCLE/screen.png',
                }]}), {status: 200, headers: {'Content-Type': 'application/json'}}));
              });
            }
            return originalFetch(input, options);
          };
          try {
            const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
            const transfer = new DataTransfer();
            transfer.items.add(new File([png], 'screen.png', {type: 'image/png'}));
            const view = panel._cmView;
            const caret = view.coordsAtPos(6);
            const init = {bubbles: true, cancelable: true, dataTransfer: transfer,
              clientX: caret.left + 1, clientY: (caret.top + caret.bottom) / 2};
            const drop = new DragEvent('drop', init);
            panel.querySelector('.cm-content').dispatchEvent(drop);
            await window.__yomuxTestWaitFor(() => typeof releaseUpload === 'function',
              {description: 'held editor upload response'});
            const changed = 'before concurrently edited after';
            view.dispatch({changes: {from: 6, to: 6, insert: ' concurrently edited '}, selection: {anchor: 6 + ' concurrently edited '.length}});
            if (view.state.doc.toString() !== changed) throw new Error(`replacement source mismatch: ${view.state.doc.toString()}`);
            await window.__yomuxTestWaitFor(() => fileEditorPanelState(panel).content === changed,
              {description: 'canonical source after concurrent editor change'});
            releaseUpload();
            await window.__yomuxTestWaitFor(() => insertionAttempts === 1,
              {description: 'stale editor upload response handling'});
            done({dropPrevented: drop.defaultPrevented, uploadCalls,
              insertionAttempts, insertionAccepted,
              source: panel._cmView.state.doc.toString(), stateSource: fileEditorPanelState(panel).content,
              errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } finally {
            releaseUpload?.();
            window.fetch = originalFetch;
            insertEditorImageReferences = originalInsert;
          }
        })().catch(error => done({failure: String(error?.stack || error),
          errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}));
        """
    )
    assert 'failure' not in metrics, metrics
    assert metrics['dropPrevented'] is True, metrics
    assert metrics['uploadCalls'] == 1, metrics
    assert metrics['insertionAttempts'] == 1 and metrics['insertionAccepted'] is False, metrics
    assert metrics['source'] == 'before concurrently edited after', metrics
    assert metrics['stateSource'] == metrics['source'], metrics
    assert metrics['errors'] == [] and metrics['rejections'] == [], metrics
    browser.execute_async_script("""
      const path = '/home/test/yolomux.dev/DROP-LIFECYCLE.md', done = arguments[0];
      Promise.resolve(removeOpenFile(path, {confirmDirty: false})).then(() => {
        fileState.delete(path);
        done(true);
      }, error => done(String(error)));
    """)


@pytest.mark.browser
def test_editor_image_drop_rejects_closed_view_after_upload(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=1', sessions=['1'])
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
          const path = '/home/test/yolomux.dev/DROP-CLOSED-VIEW.md';
          const original = 'beforeafter';
          const item = fileEditorItemFor(path);
          setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
          setFileEditorViewMode(path, 'edit', item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panelNodes.set(item, panel);
          document.getElementById('grid').append(panel);
          renderFileEditorPanel(panel, item);
          await window.__yomuxTestWaitFor(() => panel._cmView);
          const originalFetch = window.fetch;
          const originalInsert = insertEditorImageReferences;
          let uploadCalls = 0, releaseUpload, insertionAttempts = 0, insertionAccepted = null;
          insertEditorImageReferences = (...args) => {
            insertionAttempts++;
            insertionAccepted = originalInsert(...args);
            return insertionAccepted;
          };
          window.fetch = (input, options = {}) => {
            const url = new URL(String(input), location.href);
            if (url.pathname === '/api/upload') {
              uploadCalls++;
              return new Promise(resolve => {
                releaseUpload = () => resolve(new Response(JSON.stringify({files: [{
                  name: 'screen.png', alt_name: 'screen', path: '/home/test/yolomux.dev/DROP-CLOSED-VIEW/screen.png',
                  relative_path: 'DROP-CLOSED-VIEW/screen.png',
                }]}), {status: 200, headers: {'Content-Type': 'application/json'}}));
              });
            }
            return originalFetch(input, options);
          };
          try {
            const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
            const transfer = new DataTransfer();
            transfer.items.add(new File([png], 'screen.png', {type: 'image/png'}));
            const oldView = panel._cmView, oldDocument = oldView.state.doc;
            const caret = oldView.coordsAtPos(6);
            const drop = new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: transfer,
              clientX: caret.left + 1, clientY: (caret.top + caret.bottom) / 2});
            panel.querySelector('.cm-content').dispatchEvent(drop);
            await window.__yomuxTestWaitFor(() => typeof releaseUpload === 'function',
              {description: 'held editor upload response'});
            setFileEditorViewMode(path, 'preview', item);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView !== oldView,
              {description: 'replacement Preview view'});
            const unchangedOldDocument = oldView.state.doc === oldDocument && oldView.state.doc.toString() === original;
            releaseUpload();
            await window.__yomuxTestWaitFor(() => insertionAttempts === 1,
              {description: 'closed editor upload response handling'});
            done({dropPrevented: drop.defaultPrevented, uploadCalls, insertionAttempts, insertionAccepted,
              viewReplaced: panel._cmView !== oldView, unchangedOldDocument,
              activeMode: fileEditorPanelMode(panel), activeSource: fileEditorPanelState(panel).content,
              previewSource: serializeProseMirrorSource(panel), previewImages: panel._pmView.dom.querySelectorAll('img').length,
              errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } finally {
            releaseUpload?.();
            window.fetch = originalFetch;
            insertEditorImageReferences = originalInsert;
          }
        })().catch(error => done({failure: String(error?.stack || error),
          errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}));
        """
    )
    assert 'failure' not in metrics, metrics
    assert metrics['dropPrevented'] is True, metrics
    assert metrics['uploadCalls'] == 1, metrics
    assert metrics['insertionAttempts'] == 1 and metrics['insertionAccepted'] is False, metrics
    assert metrics['viewReplaced'] is True and metrics['unchangedOldDocument'] is True, metrics
    assert metrics['activeMode'] == 'preview', metrics
    assert metrics['activeSource'] == 'beforeafter' and metrics['previewSource'] == metrics['activeSource'], metrics
    assert metrics['previewImages'] == 0, metrics
    assert metrics['errors'] == [] and metrics['rejections'] == [], metrics


@pytest.mark.browser
def test_native_readonly_editor_and_finder_details(browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('readonly-details')
    request.addfinalizer(lambda: browser.get('about:blank'))
    target = tmp_path / '_HELLO.md'
    original = '# Locked\nOriginal content.\n'
    target.write_text(original, encoding='utf-8')
    target.chmod(0o444)
    other = tmp_path / 'larger.log'
    other.write_bytes(b'x' * 10240)
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    browser.execute_async_script("const done=arguments[arguments.length-1];openFileInEditor(arguments[0],'_HELLO.md',{viewMode:'split',userInitiated:true}).then(()=>done(true),e=>done(String(e)))", str(target))
    wait.until(lambda driver: driver.execute_script("const p=panelNodes.get(fileEditorItemFor(arguments[0]));return Boolean(p?._cmView && p?._pmView)", str(target)))
    snapshot = browser.execute_script("""
      const p=panelNodes.get(fileEditorItemFor(arguments[0]));window.readonlyPanel=p;
      window.readonlyTextView=p._cmView;window.readonlyViewView=p._pmView;
      return {text:p._cmView.contentDOM.contentEditable,view:p._pmView.editable,
        writable:fileState.get(arguments[0]).writable,saveHidden:p.querySelector('.file-editor-save-panel').hidden,
        uploadHidden:p.querySelector('.file-editor-upload-panel').hidden,status:p.querySelector('.file-editor-status-message').textContent};
    """, str(target))
    assert snapshot['text'] == 'false' and snapshot['view'] is False, snapshot
    assert snapshot['writable'] is False and snapshot['saveHidden'] and snapshot['uploadHidden'], snapshot
    assert 'read-only' in snapshot['status'].lower(), snapshot
    for selector in ['.cm-content', '.ProseMirror']:
        surface = browser.execute_script('return readonlyPanel.querySelector(arguments[0])', selector)
        ActionChains(browser).click(surface).send_keys('blocked').perform()
        assert browser.execute_script('return fileState.get(arguments[0]).content', str(target)) == original
    connection = HTTPConnection('127.0.0.1', server.port, timeout=10)
    try:
        connection.request('POST', '/api/fs/write', json.dumps({'path': str(target), 'content': 'must not replace'}),
                           headers={'Content-Type': 'application/json', 'Origin': server.base_url})
        response = connection.getresponse()
        failure = json.loads(response.read())
        status = response.status
        if status == 202:
            receipt = failure
            def terminal(_server):
                result = _server.request(receipt['operation']['status_url'])
                return result if result[0] != 202 else False
            status, _, body = WebDriverWait(server, 5, poll_frequency=0.05).until(terminal)
            failure = json.loads(body)
        assert status == 403 and 'read-only' in str(failure).lower(), failure
    finally:
        connection.close()
    assert target.read_text(encoding='utf-8') == original
    target.chmod(0o640)
    browser.execute_async_script('const done=arguments[arguments.length-1];refreshOpenFilesIfChanged({paths:[arguments[0]],fresh:true}).then(()=>done(true),e=>done(String(e)))', str(target))
    wait.until(lambda driver: driver.execute_script("return readonlyTextView.contentDOM.contentEditable==='true' && readonlyViewView.editable"))
    assert browser.execute_script('return readonlyPanel._cmView===readonlyTextView && readonlyPanel._pmView===readonlyViewView')
    target.chmod(0o444)
    browser.execute_async_script('const done=arguments[arguments.length-1];refreshOpenFilesIfChanged({paths:[arguments[0]],fresh:true}).then(()=>done(true),e=>done(String(e)))', str(target))
    wait.until(lambda driver: driver.execute_script("return readonlyTextView.contentDOM.contentEditable==='false' && !readonlyViewView.editable"))
    assert browser.execute_script('return readonlyPanel._cmView===readonlyTextView && readonlyPanel._pmView===readonlyViewView')
    browser.execute_async_script("""
      const root=arguments[0],done=arguments[arguments.length-1];
      (async()=>{setTabberMode('advanced');await selectSession(finderItemId);storageSet('yomux.finder.permissions.v1','0');
        setFileExplorerManualRootMode();return await openFileExplorerAt(root,{manualSelection:true,user:true});})().then(done,e=>done(String(e)));
    """, str(tmp_path))
    button = wait.until(lambda driver: next((node for node in driver.find_elements(By.CSS_SELECTOR, '[data-file-explorer-permissions]') if node.is_displayed()), None))
    button.click()
    def details(driver, path):
        return next((row for row in driver.find_elements(By.CSS_SELECTOR, f'.file-tree-row[data-path="{path}"]')
                     if row.is_displayed() and row.find_element(By.CSS_SELECTOR, '.file-tree-permissions').text.startswith('-')), None)
    first = wait.until(lambda driver: details(driver, target))
    second = wait.until(lambda driver: details(driver, other))
    assert first.find_element(By.CSS_SELECTOR, '.file-tree-permissions').text == '-r--r--r--'
    assert first.find_element(By.CSS_SELECTOR, '.file-tree-size').text == f'{len(original.encode())} B'
    assert second.find_element(By.CSS_SELECTOR, '.file-tree-size').text == '10 KB'
    browser.execute_script('updateFileTreeGitStatusRows()')
    assert first.find_element(By.CSS_SELECTOR, '.file-tree-permissions').text == '-r--r--r--'
    assert first.find_element(By.CSS_SELECTOR, '.file-tree-size').text == f'{len(original.encode())} B'
    geometry = browser.execute_script("""
      return arguments[0].map(row=>({permission:row.querySelector('.file-tree-permissions').getBoundingClientRect().right,
        size:row.querySelector('.file-tree-size').getBoundingClientRect().right,
        font:parseFloat(getComputedStyle(row.querySelector('.file-tree-permissions')).fontSize),
        name:parseFloat(getComputedStyle(row.querySelector('.file-tree-name')).fontSize)}));
    """, [first, second])
    assert abs(geometry[0]['permission'] - geometry[1]['permission']) < 1, geometry
    assert abs(geometry[0]['size'] - geometry[1]['size']) < 1, geometry
    assert all(row['font'] <= row['name'] for row in geometry), geometry
    assert target.read_text(encoding='utf-8') == original


def test_native_codex_wrapped_file_context_menu_opens_complete_path(browser, isolated_dev_server_factory):
    server = isolated_dev_server_factory('codex-wrapped-file')
    session = server.tmux.sessions[0]
    with tempfile.TemporaryDirectory(prefix='yfl-', dir='/tmp') as directory, ExitStack() as retirement:
        retirement.callback(browser.get, 'about:blank')
        browser.get(server.base_url + f'/?sessions={session}&layout=left&tabs=left:{session}')
        WebDriverWait(browser, 15).until(lambda driver: driver.execute_script(
            "return typeof terminalReferenceAtClientPoint === 'function' && terminals.get(arguments[0])?.term?.element && initialAppShellPainted",
            session,
        ))
        path = Path(directory) / 'ssc-resident-cintas-schedule-2026-10-26.md'
        content = 'Wrapped file link reached the complete file.\n'
        path.write_text(content, encoding='utf-8')
        for split in ('ssc-resident-', 'ssc-resident-cintas-'):
            for row in (1, 2):
                # The last row differs every round, so the wait below cannot match the previous round's screen.
                rows = [f'See ({directory}/{split}', f'  {path.name[len(split):]}) to require all units',
                        f'  unrelated following prose {len(split)}-{row}']
                browser.execute_script("selectSession(arguments[0]); terminals.get(arguments[0]).term.yomuxAgentKind='codex'", session)
                # The fixture shell is the only output producer; browser injection races its startup stream.
                output_format = r'\033[2J\033[H\033[3J' + r'%s\r\n' * len(rows)
                command = 'printf ' + ' '.join(shlex.quote(value) for value in [output_format, *rows])
                run_isolated_tmux(server.tmux, 'send-keys', '-t', f'{session}:', command, 'Enter')
                point = browser.execute_async_script(r"""
                  const session=arguments[0],rows=arguments[1],row=arguments[2],done=arguments[arguments.length-1];
                  (async()=>{
                    await selectSession(session);
                    const {term}=terminals.get(session),container=document.getElementById(`term-${session}`);
                    term.yomuxAgentKind='codex';
                    try {
                      await window.__yomuxTestWaitFor(()=>rows.every((text,index)=>
                        term.buffer.active.getLine(term.buffer.active.viewportY+index)?.translateToString(true)===text),{timeoutMs:10000});
                    } catch(error) {
                      return {error:String(error),cols:term.cols,viewportY:term.buffer.active.viewportY,
                        actual:Array.from({length:Math.min(term.buffer.active.length,30)},(_,index)=>term.buffer.active.getLine(index)?.translateToString(true))};
                    }
                    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                    const screen=terminalScreenElement(container),rect=screen.getBoundingClientRect();
                    const cell=terminalCellDimensions(term,container);
                    const x=row===1?rows[0].indexOf('/')+1:3;
                    const point={x:rect.left+(x-0.5)*cell.width,y:rect.top+(row-0.5)*cell.height};
                    const ref=terminalReferenceAtClientPoint(term,container,point.x,point.y);
                    return {...point,path:ref?.path,cols:term.cols,rows:rows.map((_,i)=>term.buffer.active.getLine(term.buffer.active.viewportY+i).translateToString(true))};
                  })().then(done,error=>done({error:String(error.stack||error)}));
                """, session, rows, row)
                assert 'error' not in point, json.dumps(point)
                assert point['cols'] >= max(map(len, rows)), point
                assert point['path'] == str(path), point
                for event_type in ('mousePressed', 'mouseReleased'):
                    browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
                        'type': event_type, 'x': point['x'], 'y': point['y'], 'button': 'right', 'clickCount': 1,
                    })
                open_button = WebDriverWait(browser, 5).until(lambda driver: next((
                    button for button in driver.find_elements(By.CSS_SELECTOR, '.terminal-context-menu button')
                    if button.text == 'Open file'
                ), None))
                open_button.click()
                WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("""
                  const item=fileEditorItemFor(arguments[0]), panel=panelNodes.get(item);
                  return itemIsActivePaneTab(item) && editorViewModeFor(arguments[0],item)==='preview'
                    && panel?.getBoundingClientRect().height>0
                    && fileStateFor(arguments[0])?.content===arguments[1]
                    && panel?._pmView?.state.doc.textContent===arguments[1].trimEnd();
                """, str(path), content))


def test_native_terminal_url_right_click_preserves_scrollback(browser, isolated_dev_server_factory, request, tmp_path):
    server = isolated_dev_server_factory('url-scrollbar-context')
    (server.paths.config_dir / 'settings.yaml').write_text('general:\n  startup_tips: false\n', encoding='utf-8')
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = server.tmux.sessions[0]
    browser.get(server.base_url + f'/?sessions={session}&layout=left&tabs=left:{session}')
    WebDriverWait(browser, 15).until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof installTerminalContextMenu === 'function' && terminals.get(arguments[0])?.term?.element?.classList.contains('xterm')",
        session,
    ))
    browser.execute_cdp_cmd('Browser.grantPermissions', {
        'origin':server.base_url, 'permissions':['clipboardReadWrite', 'clipboardSanitizedWrite'],
    })
    try:
        expected = terminal_url_matrix_examples()[32]
        assert len(expected) == 128
        point = browser.execute_async_script("""
          const session=arguments[0],url=arguments[1],done=arguments[arguments.length-1];
          (async()=>{
            const host=document.createElement('div');
            host.className='terminal';
            Object.assign(host.style,{position:'fixed',left:'40px',top:'100px',width:'600px',height:'420px',zIndex:'100'});
            document.body.appendChild(host);
            const TerminalCtor=window.Terminal?.Terminal||window.Terminal;
            const term=new TerminalCtor({cols:64,rows:20,scrollback:1000,fontSize:13});
            term.open(host);
            const cell=terminalCellDimensions(term,host);
            host.style.width=`${Math.ceil(64*cell.width)}px`;
            host.style.height=`${Math.ceil(20*cell.height)}px`;
            installTerminalContextMenu(session,term,host);
            window.__urlScrollbarFixture={term,host};
            await new Promise(resolve=>term.write('scrollbar history\\r\\n'.repeat(120)+'\\x1b[2J\\x1b[H'+url+'\\r\\nURL-SCROLLBAR-DONE',resolve));
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            const rect=terminalScreenElement(host).getBoundingClientRect();
            return {x:rect.left+63.5*cell.width,y:rect.top+1.5*cell.height,
              realXterm:term.element.classList.contains('xterm'),cols:term.cols,rows:term.rows,
              viewportY:term.buffer.active.viewportY,
              href:terminalReferenceAtPosition(term,{x:64,y:term.buffer.active.viewportY+2})?.href||null};
          })().then(done,error=>done({error:String(error.stack||error)}));
        """, session, expected)
        assert 'error' not in point, point
        assert point['realXterm'] and point['cols'] == 64 and point['rows'] == 20, point
        assert point['viewportY'] > 0 and point['href'] == expected, point
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type':'mouseMoved', 'x':point['x'], 'y':point['y'], 'button':'none',
        })
        before = browser.execute_async_script("""
          const x=arguments[0],y=arguments[1],done=arguments[arguments.length-1];
          const {term,host}=window.__urlScrollbarFixture;
          window.__yomuxTestWaitFor(()=>host.querySelector('.scrollbar.vertical.visible'),{timeoutMs:5000})
            .then(()=>{
              const hit=document.elementFromPoint(x,y);
              done({viewportY:term.buffer.active.viewportY,hit:hit?.className,
                rail:!!hit?.closest('.scrollbar.vertical.visible'),
                href:terminalReferenceAtClientPoint(term,host,x,y)?.href||null});
            },error=>done({error:String(error.stack||error)}));
        """, point['x'], point['y'])
        assert before.get('rail') and before['href'] == expected, before
        evidence = Path(product_env('E2E_EVIDENCE_DIR', '') or tmp_path)
        evidence.mkdir(parents=True, exist_ok=True)
        browser.save_screenshot(str(evidence / 'terminal-url-scrollbar-before.png'))
        for event_type in ('mousePressed', 'mouseReleased'):
            browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
                'type':event_type, 'x':point['x'], 'y':point['y'], 'button':'right', 'clickCount':1,
            })
        after = browser.execute_script("""
          const {term,host}=window.__urlScrollbarFixture;
          return {viewportY:term.buffer.active.viewportY,
            href:terminalReferenceAtClientPoint(term,host,arguments[0],arguments[1])?.href||null,
            labels:Array.from(document.querySelectorAll('.terminal-context-menu button'),button=>button.textContent)};
        """, point['x'], point['y'])
        (evidence / 'terminal-url-scrollbar.json').write_text(json.dumps({'point':point,'before':before,'after':after}, indent=2), encoding='utf-8')
        assert after['viewportY'] == before['viewportY'], {'before':before,'after':after}
        copy = next(button for button in browser.find_elements(By.CSS_SELECTOR, '.terminal-context-menu button') if button.text == 'Copy URL')
        browser.execute_script('window.__urlScrollbarCopyButton=arguments[0]', copy)
        copy.click()
        copied = browser.execute_async_script("""
          const done=arguments[arguments.length-1];
          window.__yomuxTestWaitFor(()=>window.__urlScrollbarCopyButton.dataset.copyFeedbackActive==='true',{timeoutMs:5000})
            .then(()=>navigator.clipboard.readText()).then(done,error=>done({error:String(error)}));
        """)
        assert copied == expected
        browser.execute_script('closeTerminalContextMenu();window.__urlScrollbarFixture.term.scrollToBottom();')
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type':'mouseMoved', 'x':point['x'], 'y':point['y'], 'button':'none',
        })
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return !!document.elementFromPoint(arguments[0],arguments[1])?.closest('.scrollbar.vertical.visible')",
            point['x'], point['y'],
        ))
        for event_type in ('mousePressed', 'mouseReleased'):
            browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
                'type':event_type, 'x':point['x'], 'y':point['y'], 'button':'left', 'clickCount':1,
            })
        assert browser.execute_script('return window.__urlScrollbarFixture.term.buffer.active.viewportY') < before['viewportY']
    finally:
        browser.execute_script("""
          closeTerminalContextMenu();
          const fixture=window.__urlScrollbarFixture;
          fixture?.term?.dispose();
          fixture?.host?.remove();
          delete window.__urlScrollbarFixture;
          delete window.__urlScrollbarCopyButton;
        """)


# Every seeded URL and gutter case is resolved at its first, middle and last wrapped cell on every
# width. Native right-click plus clipboard runs only for these cases, which cover a one-row URL,
# the shortest, a mid-length and the longest wrapped seeds, and every gutter layout; the native
# cases also assert that the clipboard equals the resolver answer the other cases rely on.
TERMINAL_URL_MATRIX_NATIVE_CASES = frozenset(
    [(index, 'soft') for index in (0, 1, 6, 9)]
    + [(index, layout) for index in (0, 13, 59) for layout in ('codex', 'opencode', 'quote')]
)


@pytest.mark.parametrize('width', [40, 64, 80, 120])
def test_native_tmux_random_url_clipboard_matrix(browser, isolated_dev_server_factory, request, tmp_path, width):
    server = isolated_dev_server_factory(f'url-matrix-{width}')
    (server.paths.config_dir / 'settings.yaml').write_text('general:\n  startup_tips: false\n', encoding='utf-8')
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = server.tmux.sessions[0]
    original_size = browser.get_window_size()
    request.addfinalizer(lambda: browser.set_window_size(original_size['width'], original_size['height']))
    browser.set_window_size(1500, 1900)
    browser.get(server.base_url + f'/?sessions={session}&layout=left&tabs=left:{session}')
    WebDriverWait(browser, 15).until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && terminals.get(arguments[0])?.socket?.readyState === WebSocket.OPEN && document.querySelector('.xterm-rows')",
        session,
    ))
    assert browser.execute_script('return startupHelpersEnabled') is False
    browser.execute_cdp_cmd('Browser.grantPermissions', {
        'origin': server.base_url, 'permissions': ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    })
    fitted = browser.execute_async_script("""
      const session=arguments[0],width=arguments[1],done=arguments[arguments.length-1];
      (async()=>{
        const {term,container}=terminals.get(session),cell=terminalCellDimensions(term,container);
        const style=getComputedStyle(container);
        container.style.setProperty('width',`${Math.ceil(width*cell.width+2+parseFloat(style.paddingLeft)+parseFloat(style.paddingRight))}px`,'important');
        container.style.setProperty('height',`${Math.ceil(80*cell.height+terminalFitBottomReservePx+parseFloat(style.paddingTop)+parseFloat(style.paddingBottom))}px`,'important');
        fitTerminal(session,{force:true,claim:true});
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        return {cols:term.cols,rows:term.rows};
      })().then(done,error=>done({error:String(error.stack||error)}));
    """, session, width)
    assert fitted == {'cols':width,'rows':80}, fitted
    for args in [('set-window-option', '-t', session, 'window-size', 'manual'),
                 ('resize-window', '-t', session, '-x', str(width), '-y', '80'),
                 ('send-keys', '-t', session, 'stty -echo; PS1=; PROMPT_COMMAND=', 'Enter')]:
        completed = run_isolated_tmux(server.tmux, *args)
        assert completed.returncode == 0, completed.stderr
    failures, results = [], []
    examples = terminal_url_matrix_examples()
    cases = [(index, expected, 'soft') for index, expected in enumerate(examples)]
    cases.extend((index, examples[index], layout) for index in [0, 13, 59] for layout in ['codex', 'opencode', 'quote'])
    evidence = Path(product_env('E2E_EVIDENCE_DIR', '') or tmp_path)
    evidence.mkdir(parents=True, exist_ok=True)
    report = evidence / f'terminal-url-matrix-{width}.json'
    progress = evidence / f'terminal-url-matrix-{width}.jsonl'
    for index, expected, layout in cases:
        prefix = {'soft': '', 'codex': '    ', 'opencode': '   ', 'quote': '  | '}[layout]
        content_width = width - len(prefix)
        if layout == 'soft':
            printed = [expected]
        else:
            # Repeated OpenCode gutters use an initial URL delimiter to distinguish a wrapped token
            # from a complete URL followed by an unrelated indented word.
            first_width = content_width
            if layout == 'opencode' and len(expected) > content_width:
                first_width = max(position + 1 for position, char in enumerate(expected[:content_width]) if char in '/-.?&=#%')
            printed = [prefix + expected[:first_width]]
            printed.extend(prefix + expected[offset:offset + content_width] for offset in range(first_width, len(expected), content_width))
        marker = f'URL-MATRIX-DONE-{index}-{layout}'
        command = 'printf ' + ' '.join(shlex.quote(value) for value in [
            r'\033[2J\033[H\033[3J' + r'%s\r\n' * (len(printed) + 1), *printed, marker,
        ])
        completed = run_isolated_tmux(server.tmux, 'send-keys', '-t', session, command, 'Enter')
        assert completed.returncode == 0, completed.stderr
        observation = browser.execute_async_script("""
          const session=arguments[0],marker=arguments[1],kind=arguments[2],prefix=arguments[3],done=arguments[arguments.length-1];
          (async()=>{
            const {term}=terminals.get(session);
            term.yomuxAgentKind=kind;
            await window.__yomuxTestWaitFor(()=>Array.from({length:term.rows},(_,index)=>
              term.buffer.active.getLine(term.buffer.active.viewportY+index)?.translateToString(true)||'').some(line=>line===marker),
              {timeoutMs:10000,description:marker});
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            const active=term.buffer.active;
            const lines=Array.from({length:term.rows},(_,index)=>active.getLine(active.viewportY+index)?.translateToString(true)||'');
            const end=lines.indexOf(marker);
            const rows=lines.slice(0,end).map(line=>line.replace(/ +$/,''));
            const container=document.getElementById(`term-${session}`),rect=terminalScreenElement(container).getBoundingClientRect();
            const cell=terminalCellDimensions(term,container);
            const points=[...new Set([0,Math.floor((rows.length-1)/2),rows.length-1])].map(row=>{
              const text=rows[row],indent=text.startsWith(prefix)?prefix.length:(text.match(/^\\s*/)||[''])[0].length;
              const column=row===rows.length-1?text.length-1:indent;
              const x=rect.left+(column+0.5)*cell.width,y=rect.top+(row+0.5)*cell.height;
              // The context menu resolves its Copy URL target through terminalReferenceAtClientPoint, so
              // this is the same answer a native right-click copies for this cell.
              return {row,column,x,y,inside:container.contains(document.elementFromPoint(x,y)),
                clientHref:terminalReferenceAtClientPoint(term,container,x,y)?.href||null,
                reference:terminalReferenceAtPosition(term,{x:column+1,y:active.viewportY+row+1})?.href||null};
            });
            const afterColumn=rows.at(-1).length;
            const after=afterColumn<term.cols?{x:afterColumn+1,y:active.viewportY+rows.length}:{x:1,y:active.viewportY+rows.length+1};
            return {cols:term.cols,rows,points,realXterm:term.element.classList.contains('xterm'),
              wrapped:rows.map((_,index)=>active.getLine(active.viewportY+index).isWrapped),
              afterReference:terminalReferenceAtPosition(term,after)?.href||null};
          })().then(done,error=>done({error:String(error.stack||error)}));
        """, session, marker, 'opencode' if layout in ('opencode', 'quote') else 'codex', prefix)
        assert 'error' not in observation, observation
        tmux_width = run_isolated_tmux(server.tmux, 'display-message', '-p', '-t', session, '#{pane_width}').stdout.strip()
        assert observation['realXterm'] and observation['cols'] == width and tmux_width == str(width), observation
        captured = run_isolated_tmux(server.tmux, 'capture-pane', '-p', '-t', session).stdout.splitlines()
        assert [line.rstrip(' ') for line in captured[:captured.index(marker)]] == observation['rows'], {'tmux':captured, 'xterm':observation}
        copied_values = []
        for point in observation['points']:
            if (index, layout) not in TERMINAL_URL_MATRIX_NATIVE_CASES:
                assert point['inside'], {'index':index,'layout':layout,'point':point}
                copied_values.append({'row':point['row'], 'copied':point['clientHref'], 'reference':point['reference'], 'native':False})
                continue
            browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
                'type':'mouseMoved', 'x':point['x'], 'y':point['y'], 'button':'none',
            })
            point['hit'] = browser.execute_async_script("""
              const done=arguments[arguments.length-1];
              const x=arguments[0],y=arguments[1],session=arguments[2];
              requestAnimationFrame(()=>requestAnimationFrame(()=>{
                const {term,container}=terminals.get(session),hit=document.elementFromPoint(x,y);
                done({tag:hit?.tagName,className:hit?.className,inside:container.contains(hit),
                  href:terminalReferenceAtClientPoint(term,container,x,y)?.href||null,
                  viewportY:term.buffer.active.viewportY});
              }));
            """, point['x'], point['y'], session)
            assert point['hit']['inside'], {'index':index,'layout':layout,'point':point}
            for event_type in ('mousePressed', 'mouseReleased'):
                browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
                    'type':event_type, 'x':point['x'], 'y':point['y'], 'button':'right', 'clickCount':1,
                })
            point['afterRightClick'] = browser.execute_script("""
              const session=arguments[0],x=arguments[1],y=arguments[2];
              const {term,container}=terminals.get(session);
              return {viewportY:term.buffer.active.viewportY,
                href:terminalReferenceAtClientPoint(term,container,x,y)?.href||null,
                rows:Array.from({length:3},(_,index)=>term.buffer.active.getLine(term.buffer.active.viewportY+index)?.translateToString(true)||'')};
            """, session, point['x'], point['y'])
            assert point['afterRightClick']['viewportY'] == point['hit']['viewportY'], {
                'index':index, 'layout':layout, 'point':point,
            }
            copy_button = next((button for button in browser.find_elements(By.CSS_SELECTOR, '.terminal-context-menu button')
                                if button.text == 'Copy URL'), None)
            if copy_button is None:
                copied_values.append({'row':point['row'], 'error':'Copy URL is missing', 'reference':point['reference'],
                                      'labels':[button.text for button in browser.find_elements(By.CSS_SELECTOR, '.terminal-context-menu button')]})
                browser.execute_script('closeTerminalContextMenu()')
                continue
            browser.execute_script('window.__urlMatrixCopyButton=arguments[0]', copy_button)
            copy_button.click()
            copied = browser.execute_async_script("""
              const done=arguments[arguments.length-1];
              window.__yomuxTestWaitFor(()=>window.__urlMatrixCopyButton.dataset.copyFeedbackActive==='true',{timeoutMs:5000})
                .then(()=>navigator.clipboard.readText()).then(done,error=>done({error:String(error)}));
            """)
            copied_values.append({'row':point['row'], 'copied':copied, 'reference':point['reference'], 'native':True})
            if point['clientHref'] != copied:
                copied_values.append({'row':point['row'], 'error':'resolver and clipboard disagree', 'clientHref':point['clientHref']})
        result = {'index':index,'width':width,'layout':layout,'expected':expected,**observation,'copies':copied_values}
        results.append(result)
        with progress.open('a', encoding='utf-8') as stream:
            stream.write(json.dumps(result) + '\n')
        if observation['afterReference'] is not None or any(value.get('copied') != expected for value in copied_values):
            failures.append(result)
    report.write_text(json.dumps({'seed':20261026,'results':results,'failures':failures}, indent=2), encoding='utf-8')
    print(json.dumps({'width':width,'urls':len(examples),'combinations':len(results),'copies':sum(len(row['copies']) for row in results),
                      'failures':len(failures),'evidence':str(report)}))
    assert not failures, json.dumps({'failed':len(failures),'examples':[
        {'index':row['index'],'layout':row['layout'],'length':len(row['expected']),'rows':len(row['rows']),
         'copies':[{'row':value['row'],'error':value.get('error'),'length':len(value.get('copied') or ''),
                    'correct':value.get('copied')==row['expected']} for value in row['copies']]}
        for row in failures[:3]],'evidence':str(report)})


def test_native_mixed_notices_scroll_below_editor_controls_on_short_viewports(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('short-notice-stack')
    request.addfinalizer(lambda: browser.get('about:blank'))
    # The test owns explicit tips; automatic startup delivery must not replace its native wheel target.
    (server.paths.config_dir / 'settings.yaml').write_text('general:\n  startup_tips: false\n', encoding='utf-8')
    path = server.paths.home_dir / 'notices.json'
    path.write_text('{"notice":true}\n', encoding='utf-8')
    session = server.tmux.sessions[0]
    browser.get(server.base_url + f'/?sessions={session}&layout=left&tabs=left:{session}')
    setup = browser.execute_async_script("""
      const path=arguments[0],done=arguments[arguments.length-1];
      (async()=>{
        await window.__yomuxTestWaitFor(()=>initialAppShellPainted && clientEventTransportState.connected,{timeoutMs:10000});
        const item=await openFileInEditor(path,'notices.json',{viewMode:'edit',userInitiated:true});
        await window.__yomuxTestWaitFor(()=>panelNodes.get(item)?._cmView,{timeoutMs:10000});
        return {item,automaticTips:startupHelpersEnabled};
      })().then(done,error=>done({error:String(error.stack||error)}));
    """, str(path))
    assert 'error' not in setup, setup
    assert setup['automaticTips'] is False, setup
    original_compact = browser.execute_script("return document.body.classList.contains('app-topbar-touch-compact')")
    try:
        for width, height, usable_height in ((1000, 235, None), (400, 235, None), (1000, 480, 235)):
            browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width':width,'height':height,'deviceScaleFactor':1,'mobile':False})
            browser.execute_script('setAppViewportOverride(arguments[0])', {'width':width,'height':usable_height} if usable_height else None)
            for compact in (False, True):
                geometry = browser.execute_async_script("""
                  const item=arguments[0],compact=arguments[1],done=arguments[arguments.length-1];
                  (async()=>{
                    document.body.classList.toggle('app-topbar-touch-compact',compact);
                    await new Promise(requestAnimationFrame);
                    await new Promise(requestAnimationFrame);
                    const enabled=startupHelpersEnabled;startupHelpersEnabled=true;
                    const tip=showStartupHelperTip();startupHelpersEnabled=enabled;
                    // Each geometry case owns a distinct notice, including its rolling dedupe identity.
                    const command=showTimedStatusNotice(`The command could not complete. Please review request ${innerWidth}/${innerHeight}/${compact} and try again.`);
                    window.__shortNoticeIds=[tip,command].map(node=>Number(node.dataset.alertId));
                    const stack=tip.parentElement;
                    const reload=panelNodes.get(item).querySelector('.file-editor-reload-panel');
                    const noticeGeometry=()=>{
                      const bounds=stack.getBoundingClientRect(),button=reload.getBoundingClientRect();
                      const header=reload.closest('.file-editor-toolbars').getBoundingClientRect();
                      const hit=document.elementFromPoint(button.x+button.width/2,button.y+button.height/2);
                      return {top:bounds.top, headerBottom:header.bottom, hit:hit===reload, hitClass:hit?.className,
                        width:innerWidth,height:innerHeight,compact, stackHeight:bounds.height,
                        appScroll:appRootElement().scrollTop, pageScroll:document.scrollingElement.scrollTop};
                    };
                    await window.__yomuxTestWaitFor(()=>{
                      const {top, headerBottom, hit}=noticeGeometry();
                      return Math.abs(top-(Math.ceil(headerBottom)+12))<=1 && hit;
                    },{timeoutMs:5000,description:'notice and header geometry converge after viewport change'})
                      .catch(error=>{throw new Error(error.message + ': ' + JSON.stringify(noticeGeometry()));});
                    const bounds=stack.getBoundingClientRect(),button=reload.getBoundingClientRect();
                    const body=tip.querySelector('.toast-body').getBoundingClientRect();
                    const bodyHit=document.elementFromPoint(body.left+4,Math.max(body.top,bounds.top)+2);
                    return {top:bounds.top,bottom:bounds.bottom,height:Math.min(innerHeight,appViewport().height),reloadBottom:button.bottom,headerBottom:reload.closest('.file-editor-toolbars').getBoundingClientRect().bottom,
                      hit:document.elementFromPoint(button.x+button.width/2,button.y+button.height/2)===reload,
                      passthrough:!bodyHit?.closest('.attention-alerts'),
                      scrollHeight:stack.scrollHeight,clientHeight:stack.clientHeight,
                      horizontalOverflow:stack.scrollWidth > stack.clientWidth+1,
                      clipped:[tip,command].some(node=>node.scrollHeight > node.clientHeight+1),
                      remaining:Number(command.dataset.toastRemainingMs),
                      tipId:tip.dataset.alertId,commandId:command.dataset.alertId,
                      groups:[...document.querySelectorAll('.dv-groupview')].map(node=>({rect:node.getBoundingClientRect().toJSON(),heads:[...node.querySelectorAll('.panel-head,.file-editor-toolbars')].map(head=>head.getBoundingClientRect().toJSON())})),
                      button:button.toJSON(),width:innerWidth,compact};
                  })().then(done,error=>done({error:String(error.stack||error)}));
                """, setup['item'], compact)
                assert 'error' not in geometry, geometry.get('error', geometry)
                assert geometry['hit'] and geometry['top'] >= geometry['reloadBottom'], json.dumps(geometry)
                assert abs(geometry['top'] - (geometry['headerBottom'] + 12)) <= 1, geometry
                assert geometry['bottom'] <= geometry['height'] - 12 + 1, geometry
                assert geometry['scrollHeight'] > geometry['clientHeight'] and geometry['remaining'] > 0 and not geometry['clipped'] and not geometry['horizontalOverflow'], geometry
                if compact:
                    assert geometry['passthrough'], geometry
                command_keep = browser.find_element(By.CSS_SELECTOR, f'[data-alert-id="{geometry["commandId"]}"] [data-toast-keep]')
                tip_keep = browser.find_element(By.CSS_SELECTOR, f'[data-alert-id="{geometry["tipId"]}"] [data-toast-keep]')
                ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(tip_keep), 0, geometry['scrollHeight']).perform()
                WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return document.querySelector('.attention-alerts').scrollTop > 0"))
                command_keep.click()
                assert 'kept' in browser.find_element(By.CSS_SELECTOR, f'[data-alert-id="{geometry["commandId"]}"]').get_attribute('class')
                command_close = browser.find_element(By.CSS_SELECTOR, f'[data-alert-id="{geometry["commandId"]}"] [data-toast-close]')
                command_close.click()
                WebDriverWait(browser, 5).until(lambda driver: not driver.find_elements(By.CSS_SELECTOR, f'[data-alert-id="{geometry["commandId"]}"]'))
                browser.find_element(By.CSS_SELECTOR, f'[data-alert-id="{geometry["tipId"]}"] [data-toast-keep]').click()
                assert 'kept' in browser.find_element(By.CSS_SELECTOR, f'[data-alert-id="{geometry["tipId"]}"]').get_attribute('class')
                browser.find_element(By.CSS_SELECTOR, f'[data-alert-id="{geometry["tipId"]}"] [data-toast-close]').click()
    finally:
        browser.execute_script("""
          for(const id of window.__shortNoticeIds||[]) removeAttentionAlert(id);
          document.body.classList.toggle('app-topbar-touch-compact',arguments[0]);
          setAppViewportOverride(null);
        """, original_compact)
        browser.execute_cdp_cmd('Emulation.clearDeviceMetricsOverride', {})


def test_native_filesystem_root_lists_through_http_and_rendered_finder(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory("native-filesystem-root")
    request.addfinalizer(lambda: browser.get("about:blank"))
    alias = server.paths.workspace_dir / "filesystem-root"
    alias.symlink_to("/", target_is_directory=True)

    def get_terminal(path):
        response = server.request(path)
        if response[0] != 202:
            return response
        receipt = json.loads(response[2])

        def terminal(_server):
            result = _server.request(receipt["operation"]["status_url"])
            return result if result[0] != 202 else False

        return WebDriverWait(server, 5, poll_frequency=0.05).until(terminal)

    for root in ("/", "/./", "/tmp/..", str(alias)):
        for route in ("/api/fs/fast/list", "/api/fs/list", "/api/fs/info"):
            status, _, body = get_terminal(route + "?" + urlencode({"path": root}))
            payload = json.loads(body)
            assert status == 200, (root, route, payload)
            if route.endswith("/info"):
                assert payload["kind"] == "dir" and payload["realpath"] == "/"
            else:
                assert payload["entries"], (root, route, payload)
        status, _, body = get_terminal("/api/fs/read?" + urlencode({"path": root}))
        assert status == 400 and json.loads(body)["error_code"] == "invalid_request", body

    connection = HTTPConnection("127.0.0.1", server.port, timeout=5)
    try:
        connection.request("POST", "/api/fs/batch", headers={"Content-Type": "application/json"}, body=json.dumps({
            "requests": [{"type": kind, "path": "/", "include_repo_info": False} for kind in ("list", "info")],
        }))
        response = connection.getresponse()
        status, body = response.status, response.read()
    finally:
        connection.close()
    if status == 202:
        receipt = json.loads(body)
        status, _, body = get_terminal(receipt["operation"]["status_url"])
    assert status == 200, body
    assert all(item["ok"] and item["status"] == 200 for item in json.loads(body)["responses"]), body

    browser.get(server.base_url + "/?sessions=__finder__&layout=left&tabs=left:__finder__")
    try:
        result = browser.execute_async_script("""
          const done = arguments[arguments.length - 1];
          (async () => {
            await window.__yomuxTestWaitFor(() => typeof openFileExplorerManualRoot === 'function'
              && typeof openFileExplorerPane === 'function', {timeoutMs:10000});
            await openFileExplorerPane();
            await openFileExplorerManualRoot('/');
            await window.__yomuxTestWaitFor(() => currentFileExplorerRoot() === '/'
              && [...document.querySelectorAll('.file-tree-row')].some(row => row.dataset.path === '/usr'),
              {timeoutMs:5000});
            return {root:currentFileExplorerRoot(), visible:[...document.querySelectorAll('.file-tree-row')]
              .some(row => row.dataset.path === '/usr')};
          })().then(done, error => done({error:String(error.stack || error)}));
        """)
        assert result == {"root": "/", "visible": True}, result
    finally:
        browser.get("about:blank")


def test_native_filesystem_events_refresh_visible_finder_and_hidden_finder_editor(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory("native-finder")
    request.addfinalizer(lambda: browser.get("about:blank"))
    directory = server.paths.home_dir / "finder-watch"
    directory.mkdir()
    existing = directory / "existing.json"
    existing.write_text('{"baseline":true}\n', encoding="utf-8")
    created = directory / "created.json"
    browser.get(server.base_url + "/?sessions=__finder__&layout=left&tabs=left:__finder__")
    setup = browser.execute_async_script("""
      const root = arguments[0], existing = arguments[1], done = arguments[arguments.length - 1];
      (async () => {
        await window.__yomuxTestWaitFor(() => typeof openFileExplorerAt === 'function'
          && typeof clientEventTransportState !== 'undefined', {timeoutMs:10000});
        await window.__yomuxTestWaitFor(() => clientEventTransportState.connected, {timeoutMs:10000});
        await openFileExplorerPane();
        await window.__yomuxTestWaitFor(() => fileExplorerTreePaneIsVisible(), {timeoutMs:5000});
        await openFileExplorerManualRoot(root);
        await syncServerWatchRoots({immediate:true});
        await window.__yomuxTestWaitFor(() => serverWatchRootsState.registered
          && serverWatchRootsState.signature.includes(root) && fileExplorerFilesystemWatchToken
          && clientEventTransportState.connected && clientEventTransportState.source
          && [...document.querySelectorAll('.file-tree-row')].some(row => row.dataset.path === existing), {timeoutMs:10000});
        window.__nativeFinderEvents = [];
        window.__nativeFinderObservedSources = new WeakSet();
        window.__observeNativeFinderSource = source => {
          if (window.__nativeFinderObservedSources.has(source)) return;
          window.__nativeFinderObservedSources.add(source);
          source.addEventListener('fs_changed', event => window.__nativeFinderEvents.push(JSON.parse(event.data)));
        };
        window.__observeNativeFinderSource(clientEventTransportState.source);
        return {root:currentFileExplorerRoot(), token:fileExplorerFilesystemWatchToken,
          registered:serverWatchRootsState.registered, connected:clientEventTransportState.connected};
      })().then(done, error => done({error:String(error.stack || error),
        root:typeof currentFileExplorerRoot === 'function' ? currentFileExplorerRoot() : '',
        token:typeof fileExplorerFilesystemWatchToken === 'string' ? fileExplorerFilesystemWatchToken : '',
        registered:typeof serverWatchRootsState === 'object' ? serverWatchRootsState.registered : null,
        rootMode:typeof fileExplorerRootMode === 'string' ? fileExplorerRootMode : '',
        finderVisible:typeof fileExplorerTreePaneIsVisible === 'function' ? fileExplorerTreePaneIsVisible() : null,
        registrationPending:typeof serverWatchRootsState === 'object' ? serverWatchRootsState.registrationPending : null,
        inFlight:typeof serverWatchRootsState === 'object' ? serverWatchRootsState.inFlight : null,
        baselinePromise:typeof serverWatchRootsState === 'object' ? Boolean(serverWatchRootsState.watchBaselinePromise) : null,
        rejectedSignature:typeof serverWatchRootsState === 'object' ? serverWatchRootsState.rejectedSignature : '',
        signature:typeof serverWatchRootsState === 'object' ? serverWatchRootsState.signature : '',
        connected:typeof clientEventTransportState === 'object' ? clientEventTransportState.connected : null,
        apiFailures:typeof jsDebugEvents === 'object' ? jsDebugEvents.filter(event => event.type === 'api'
          && (event.error || event.ok === false)).slice(-5).map(event => ({path:event.endpoint,status:event.status,
            error:event.error,code:event.code})) : [],
        visible:[...document.querySelectorAll('.file-tree-row')].map(row => row.dataset.path)}));
    """, str(directory), str(existing))
    status, _, watch_body = server.request("/api/fs/watch-diff?full=1")
    setup["watchHttpStatus"] = status
    setup["watchResponse"] = json.loads(watch_body)
    evidence = Path(product_env("E2E_EVIDENCE_DIR", "") or server.paths.log_dir) / "native-finder-setup.json"
    evidence.parent.mkdir(parents=True, exist_ok=True)
    evidence.write_text(json.dumps(setup, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(setup, sort_keys=True))
    assert "error" not in setup, setup
    observations = []
    try:
        for path, present in ((created, True), (existing, False)):
            before = browser.execute_script("return window.__nativeFinderEvents.length;")
            if present:
                path.write_text('{"created":true}\n', encoding="utf-8")
            else:
                path.unlink()
            result = browser.execute_async_script("""
              const root = arguments[0], path = arguments[1], present = arguments[2], before = arguments[3];
              const done = arguments[arguments.length - 1];
              (async () => {
                await window.__yomuxTestWaitFor(() => window.__nativeFinderEvents.slice(before).some(event =>
                  (event.payload?.paths || []).some(changed => changed === root || changed === path)), {timeoutMs:10000});
                let converged = true;
                try {
                  await window.__yomuxTestWaitFor(() => [...document.querySelectorAll('.file-tree-row')]
                    .some(row => row.dataset.path === path) === present, {timeoutMs:5000});
                } catch (_) { converged = false; }
                return {path, present, converged, token:fileExplorerFilesystemWatchToken,
                  events:window.__nativeFinderEvents.slice(before),
                  visible:[...document.querySelectorAll('.file-tree-row')].map(row => row.dataset.path)};
              })().then(done, error => done({error:String(error.stack || error)}));
            """, str(directory), str(path), present, before)
            assert "error" not in result, result
            observations.append(result)
            evidence.with_name("native-finder-transitions.json").write_text(
                json.dumps(observations, indent=2, sort_keys=True) + "\n", encoding="utf-8"
            )
        editor_setup = browser.execute_async_script("""
          const path = arguments[0], done = arguments[arguments.length - 1];
          (async () => {
            const item = await openFileInEditor(path, {name:'created.json'}, {userInitiated:true});
            removeSessionFromLayout(fileExplorerItemId);
            syncClientEventDemand({immediate:true});
            await window.__yomuxTestWaitFor(() => clientEventTransportState.connected
              && !clientEventTransportState.replacementSource, {timeoutMs:10000});
            await syncServerWatchRoots({immediate:true});
            await window.__yomuxTestWaitFor(() => !fileExplorerTreePaneIsVisible()
              && serverWatchRootsState.registered && JSON.parse(serverWatchRootsState.signature).files.includes(path)
              && fileState.get(path)?.content.includes('"created":true')
              && panelNodes.get(item)?.querySelector('.cm-content'), {timeoutMs:10000});
            window.__nativeFinderEvents = [];
            window.__observeNativeFinderSource(clientEventTransportState.source);
            return {item, content:fileState.get(path)?.content, finderVisible:fileExplorerTreePaneIsVisible(),
              signature:serverWatchRootsState.signature, token:fileExplorerFilesystemWatchToken};
          })().then(done, error => done({error:String(error.stack || error)}));
        """, str(created))
        evidence.with_name("native-editor-setup.json").write_text(
            json.dumps(editor_setup, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        assert "error" not in editor_setup, editor_setup
        browser.execute_script(
            "return panelNodes.get(arguments[0]).querySelector('.cm-content');", editor_setup["item"]
        ).click()
        assert browser.execute_script("return fileEditorPathHasFocus(arguments[0]);", str(created)) is True
        watch_read_start = browser.execute_script("return jsDebugEvents.length;")
        created.write_text('{"external":true,"revision":2}\n', encoding="utf-8")
        editor = browser.execute_async_script("""
          const path = arguments[0], item = arguments[1], before = arguments[2], done = arguments[arguments.length - 1];
          (async () => {
            await window.__yomuxTestWaitFor(() => window.__nativeFinderEvents.some(event =>
              (event.payload?.paths || []).includes(path)), {timeoutMs:10000});
            let converged = true;
            try {
              await window.__yomuxTestWaitFor(() => {
                const state = fileState.get(path), panel = panelNodes.get(item);
                const status = panel?.querySelector('.file-editor-status-message');
                return state?.externalChanged && state?.externalReloadDeferred && fileEditorPathHasFocus(path)
                  && state.content === '{"created":true}\\n'
                  && panel?.querySelector('.cm-content')?.textContent.includes('"created":true')
                  && status?.textContent === t('dialog.externalTitle') && status.getClientRects().length > 0;
              }, {timeoutMs:5000});
            } catch (_) { converged = false; }
            return {converged, finderVisible:fileExplorerTreePaneIsVisible(), content:fileState.get(path)?.content,
              externalChanged:fileState.get(path)?.externalChanged,
              deferred:Boolean(fileState.get(path)?.externalReloadDeferred), focused:fileEditorPathHasFocus(path),
              status:panelNodes.get(item)?.querySelector('.file-editor-status-message')?.textContent,
              watchReadbacks:jsDebugEvents.slice(before).filter(event => event.type === 'api'
                && event.endpoint === '/api/fs/watch-diff').map(event => ({url:event.url,status:event.status,requestId:event.requestId})),
              events:window.__nativeFinderEvents, token:fileExplorerFilesystemWatchToken};
          })().then(done, error => done({error:String(error.stack || error)}));
        """, str(created), editor_setup["item"], watch_read_start)
        evidence.with_name("native-editor-transition.json").write_text(
            json.dumps(editor, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        assert "error" not in editor, editor
        assert editor["watchReadbacks"] and all(row["status"] == 200 and row["requestId"] for row in editor["watchReadbacks"]), editor
        observations.append(editor)
        read_start = browser.execute_script("return jsDebugEvents.length;")
        toast_geometry = browser.execute_script("""
          const item=arguments[0], reload=panelNodes.get(item).querySelector('.file-editor-reload-panel');
          const enabled=startupHelpersEnabled, compact=document.body.classList.contains('app-topbar-touch-compact');
          startupHelpersEnabled=true;
          const tip=showStartupHelperTip();
          startupHelpersEnabled=enabled;
          const stack=tip.parentElement, samples=[];
          const sample=label => {
            const button=reload.getBoundingClientRect(), bounds=stack.getBoundingClientRect();
            samples.push({label,bottom:bounds.bottom,viewport:innerHeight,top:bounds.top,
              reloadBottom:button.bottom,
              hit:document.elementFromPoint(button.x+button.width/2,button.y+button.height/2) === reload});
          };
          try {
            sample('startup');
            const command=showTimedStatusNotice('A command could not complete.');
            sample('command-present');
            document.body.classList.add('app-topbar-touch-compact');
            sample('compact');
            removeAttentionAlert(Number(command.dataset.alertId));
            sample('command-removed');
          } finally {
            document.body.classList.toggle('app-topbar-touch-compact',compact);
          }
          sample('restored');
          return {kind:tip.dataset.toastKind,samples};
        """, editor_setup["item"])
        evidence.with_name("native-editor-toast-geometry.json").write_text(
            json.dumps(toast_geometry, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        assert toast_geometry["kind"] == "startup-helper", toast_geometry
        assert all(sample["hit"] and sample["top"] >= sample["reloadBottom"]
                   and sample["bottom"] <= sample["viewport"] - 12 + 1
                   for sample in toast_geometry["samples"]), toast_geometry
        browser.execute_script(
            "return panelNodes.get(arguments[0]).querySelector('.file-editor-reload-panel');", editor_setup["item"]
        ).click()
        reloaded = browser.execute_async_script("""
          const path = arguments[0], item = arguments[1], before = arguments[2], done = arguments[arguments.length - 1];
          (async () => {
            await window.__yomuxTestWaitFor(() => fileState.get(path)?.content === '{"external":true,"revision":2}\\n'
              && panelNodes.get(item)?.querySelector('.cm-content')?.textContent.includes('"external":true')
              && !fileState.get(path)?.externalChanged, {timeoutMs:5000});
            return {content:fileState.get(path)?.content, finderVisible:fileExplorerTreePaneIsVisible(),
              readbacks:jsDebugEvents.slice(before).filter(event => event.type === 'api' && event.endpoint === '/api/fs/read'
                && new URL(event.url, location.href).searchParams.get('path') === path)
                .map(event => ({url:event.url,status:event.status,requestId:event.requestId}))};
          })().then(done, error => done({error:String(error.stack || error)}));
        """, str(created), editor_setup["item"], read_start)
        evidence.with_name("native-editor-reload.json").write_text(
            json.dumps(reloaded, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        assert "error" not in reloaded, reloaded
        assert reloaded["finderVisible"] is False and reloaded["readbacks"], reloaded
        assert created.read_text(encoding="utf-8") == reloaded["content"]
    finally:
        run_fixture_cleanup_phases("native filesystem browser", [
            ("browser", lambda: browser.get("about:blank")),
            ("server", server.stop),
        ])
    assert all(item["converged"] for item in observations), observations


@pytest.mark.browser
def test_native_terminal_info_bar_receives_cold_metadata_publication(browser, isolated_dev_server_factory, tmp_path, request):
    held = threading.Event()
    released = threading.Event()

    class MetadataBarrier(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == '/hold':
                held.set()
                allowed = released.wait(timeout=8)
            elif self.path == '/entered':
                allowed = held.wait(timeout=8)
            elif self.path == '/release':
                released.set()
                allowed = True
            else:
                allowed = False
            self.send_response(200 if allowed else 503)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            self.wfile.write(b'released' if allowed else b'barrier failed')

        def log_message(self, _format, *_args):
            pass

    barrier = ThreadingHTTPServer(('127.0.0.1', 0), MetadataBarrier)
    worker = threading.Thread(target=barrier.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    worker.start()
    endpoint = f'http://127.0.0.1:{barrier.server_port}'
    tools = tmp_path / 'metadata-tools'
    tools.mkdir()
    wrapper = tools / 'tmux'
    attempts = tools / 'metadata-inventory.log'
    # Hold only the enrichment inventory, never roster discovery or PTY attachment.
    wrapper.write_text(f"""#!{sys.executable}
import os
import sys
from urllib.request import urlopen
if any('#{{@yomux_description}}' in argument for argument in sys.argv[1:]):
    with open({str(attempts)!r}, 'a') as evidence:
        evidence.write('inventory-entered\\n')
    try:
        with urlopen({endpoint + '/hold'!r}, timeout=8) as response:
            response.read()
        with open({str(attempts)!r}, 'a') as evidence:
            evidence.write('barrier-released\\n')
    except OSError as error:
        with open({str(attempts)!r}, 'a') as evidence:
            evidence.write('barrier-error: ' + repr(error) + '\\n')
        raise
os.execv({fixture_executable('tmux')!r}, [{fixture_executable('tmux')!r}, *sys.argv[1:]])
""", encoding='utf-8')
    wrapper.chmod(0o700)
    try:
        server = isolated_dev_server_factory('cold-terminal-metadata', env_overrides={
            'PATH': str(tools) + os.pathsep + os.environ['PATH'],
            'YOMUX_GO_EVENT_QUEUE_SIZE': '1', 'YOMUX_GO_EVENT_STREAM_DELAY_MS': '500',
        })
        request.addfinalizer(lambda: browser.get('about:blank'))
        (server.paths.config_dir / 'settings.yaml').write_text(
            'general:\n  default_tabber_mode: advanced\n  startup_tips: false\n', encoding='utf-8')
        session = server.tmux.sessions[0]
        window = run_isolated_tmux(server.tmux, 'new-window', '-d', '-t', '=' + session + ':', '-n', 'second', '/bin/bash')
        assert window.returncode == 0, window.stderr
        server.restart()
        register_browser_new_document_script(browser, r"""
          window.__coldMetadataBarrier = {requests:[], holdAdmitted:false, placeholderApplied:false, releaseSent:false, releaseAcknowledged:false};
          const originalFetch = window.fetch;
          window.fetch = async (...args) => {
            const response = await originalFetch(...args);
            if (String(args[0]).includes('/api/session-metadata')) {
              const payload = await response.clone().json();
              window.__coldMetadataBarrier.requests.push({url:String(args[0]), generation:payload.metadata_generation});
              if (payload.metadata_generation === 0) {
                const admission = await originalFetch(ENTERED_URL);
                window.__coldMetadataBarrier.admissionStatus = admission.status;
                window.__coldMetadataBarrier.holdAdmitted = admission.ok;
                if (!admission.ok) throw new Error('Metadata inventory barrier was not entered');
                const releaseWhenApplied = () => {
                  const state = typeof transcriptMetadataState === 'undefined' ? null : transcriptMetadataState;
                  const info = state?.payload.sessions?.[SESSION];
                  if (state?.loaded && state.generation === 0 && info?.work_graph?.loading === true) {
                    window.__coldMetadataBarrier.placeholderApplied = true;
                    window.__coldMetadataBarrier.releaseSent = true;
                    void originalFetch(RELEASE_URL).then(acknowledgement => {
                      window.__coldMetadataBarrier.releaseStatus = acknowledgement.status;
                      window.__coldMetadataBarrier.releaseAcknowledged = acknowledgement.ok;
                    }, error => {
                      window.__coldMetadataBarrier.releaseError = String(error);
                    });
                  } else requestAnimationFrame(releaseWhenApplied);
                };
                requestAnimationFrame(releaseWhenApplied);
              }
            }
            return response;
          };
        """.replace('SESSION', json.dumps(session)).replace('ENTERED_URL', json.dumps(endpoint + '/entered')).replace('RELEASE_URL', json.dumps(endpoint + '/release')))
        browser.get(server.base_url + '/?sessions=' + session + '&layout=left&tabs=left:' + session)
        wait = WebDriverWait(browser, 10)
        def barrier_state():
            return {
                'held': held.is_set(), 'released': released.is_set(),
                'inventory': attempts.read_text() if attempts.exists() else '',
                'browser': browser.execute_script('return window.__coldMetadataBarrier'),
            }

        try:
            wait.until(lambda driver: driver.execute_script('return window.__coldMetadataBarrier?.placeholderApplied === true && window.__coldMetadataBarrier.releaseAcknowledged === true'))
        except TimeoutException:
            print('Cold metadata admission diagnostic: ' + json.dumps(barrier_state(), sort_keys=True), flush=True)
            raise
        assert held.is_set(), barrier_state()
        assert released.is_set(), barrier_state()
        try:
            wait.until(lambda driver: driver.execute_script("""
              const session=arguments[0], info=transcriptMetadataState.payload.sessions?.[session];
              const button=document.querySelector('.panel-detail-row [data-window-session="'+CSS.escape(session)+'"][data-window-index="1"]');
              // A pane inventory that outlives the server's 2s tmux deadline publishes empty panes
              // first; the server's retry then publishes them, so wait for the panes themselves.
              return transcriptMetadataState.generation > 0 && info?.work_graph?.loading !== true
                && button?.getClientRects().length > 0 && info?.panes?.length === 2;
            """, session))
        except TimeoutException:
            # Observe server publication only AFTER the browser convergence assertion has failed.
            # This read cannot supply the missing client demand or make that assertion pass.
            status, _headers, body = server.request('/api/session-metadata')
            state = browser.execute_script("""
              return {barrier:window.__coldMetadataBarrier, demand:clientEventDemandDescriptor(),
                mode:tabberMode, activeItems:activePaneItems(), generation:transcriptMetadataState.generation,
                info:transcriptMetadataState.payload.sessions[arguments[0]],
                connected:clientEventTransportState.connected};
            """, session)
            print('Cold terminal metadata publication diagnostic: ' + json.dumps({
                'browser':state, 'serverStatus':status, 'serverMetadata':json.loads(body),
            }, sort_keys=True), flush=True)
            raise
        observation = browser.execute_script("""
          return {barrier:window.__coldMetadataBarrier, mode:tabberMode,
            activeItems:activePaneItems(), demand:clientEventDemandDescriptor(),
            generation:transcriptMetadataState.generation,
            panes:transcriptMetadataState.payload.sessions[arguments[0]].panes};
        """, session)
        assert observation['mode'] == 'advanced', observation
        assert observation['activeItems'] == [session], observation
        assert all('force=1' not in item['url'] for item in observation['barrier']['requests']), observation
        assert len(observation['panes']) == 2, observation
    finally:
        released.set()
        barrier.shutdown()
        barrier.server_close()
        worker.join(timeout=5)
        assert not worker.is_alive()


@pytest.mark.browser
def test_native_viewedit_image_dropped_on_finder_folder_saves_numbered_copy(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('editor-image-save-as')
    request.addfinalizer(lambda: browser.get('about:blank'))
    image_bytes = bytes.fromhex(
        '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
        '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')
    (tmp_path / 'diagram.png').write_bytes(image_bytes)
    target = tmp_path / 'note.md'
    original = 'Before ![diagram](diagram.png) after.'
    target.write_text(original, encoding='utf-8')
    out = tmp_path / 'out'
    out.mkdir()
    (out / 'diagram.png').write_bytes(b'existing')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function' && typeof openFileInEditor === 'function'"))
    select_finder_pane_and_settle(browser, wait)
    opened = browser.execute_async_script("""
      const [root, path, done] = arguments;
      openFileExplorerAt(root, {manualSelection: true, user: true})
        .then(() => openFileInEditor(path, {name: 'note.md'}, {viewMode: 'preview', userInitiated: true}))
        .then(() => done(true), error => done(String(error)));
    """, str(tmp_path), str(target))
    assert opened is True, opened
    row_selector = f'#panel-__finder__ .file-tree-row[data-path="{out}"]'
    wait.until(lambda driver: driver.execute_script("""
      const image = panelNodes.get(fileEditorItemFor(arguments[0]))?._pmView?.dom.querySelector('img');
      return image?.naturalWidth > 0 && Boolean(document.querySelector(arguments[1]));
    """, str(target), row_selector))
    result = browser.execute_script("""
      const [path, rowSelector] = arguments;
      const image = panelNodes.get(fileEditorItemFor(path))._pmView.dom.querySelector('img');
      const row = document.querySelector(rowSelector);
      window.__saveAsPrompts = [];
      window.__saveAsAnswers = ['diagram.png'];
      // Answer YOmux's own Save As dialog the way a user would: read the suggestion, optionally type, click Save.
      new MutationObserver(() => {
        const dialog = document.querySelector('.finder-save-as-dialog:not([data-test-answered])');
        if (!dialog) return;
        dialog.dataset.testAnswered = 'true';
        const field = dialog.querySelector('[data-dialog-field="name"]');
        window.__saveAsPrompts.push(field.value);
        const answer = window.__saveAsAnswers.shift();
        if (answer) field.value = answer;
        dialog.querySelector('[data-dialog-action="save"]').click();
      }).observe(document.body, {childList: true, subtree: true});
      const transfer = new DataTransfer();
      image.dispatchEvent(new DragEvent('dragstart', {bubbles: true, cancelable: true, dataTransfer: transfer}));
      const rect = row.getBoundingClientRect();
      const init = {bubbles: true, cancelable: true, dataTransfer: transfer,
        clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
      const over = new DragEvent('dragover', init);
      row.dispatchEvent(over);
      const highlighted = row.classList.contains('finder-move-drop-target');
      const drop = new DragEvent('drop', init);
      row.dispatchEvent(drop);
      return {overPrevented: over.defaultPrevented, dropEffect: transfer.dropEffect, highlighted, dropPrevented: drop.defaultPrevented};
    """, str(target), row_selector)
    assert result['overPrevented'] and result['dropPrevented'] and result['highlighted'], result
    saved = out / 'diagram-2.png'
    wait.until(lambda _driver: disk_bytes(saved) == image_bytes)
    assert (out / 'diagram.png').read_bytes() == b'existing'
    refused_query = {'base_dir': str(out), 'exact_name': '1'}
    assert_only_expected_browser_http_error(browser, path='/api/upload', status=409, query=refused_query)
    consume_only_expected_js_debug_api_error(browser, path='/api/upload', status=409, method='POST', query=refused_query)
    # The first suggestion is the next free name; choosing a taken name asks again with the next free one.
    assert browser.execute_script('return window.__saveAsPrompts') == ['diagram-2.png', 'diagram-2.png']
    assert target.read_text(encoding='utf-8') == original
    assert browser.execute_script("""
      return fileEditorPanelState(panelNodes.get(fileEditorItemFor(arguments[0]))).content;
    """, str(target)) == original


@pytest.mark.browser
def test_native_desktop_files_dropped_on_finder_are_copied_in(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('desktop-files-into-finder')
    request.addfinalizer(lambda: browser.get('about:blank'))
    out = tmp_path / 'out'
    out.mkdir()
    (tmp_path / 'a.bin').write_bytes(b'existing')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function'"))
    opened = browser.execute_async_script("""
      const [root, done] = arguments;
      openFileExplorerAt(root, {manualSelection: true, user: true}).then(() => done(true), error => done(String(error)));
    """, str(tmp_path))
    assert opened is True, opened
    row_selector = f'.file-tree-row[data-path="{out}"]'
    wait.until(lambda driver: driver.execute_script('return Boolean(document.querySelector(arguments[0]))', row_selector))
    result = browser.execute_script("""
      const rowSelector = arguments[0];
      window.__saveAsPrompts = [];
      new MutationObserver(() => {
        const dialog = document.querySelector('.finder-save-as-dialog:not([data-test-answered])');
        if (!dialog) return;
        dialog.dataset.testAnswered = 'true';
        window.__saveAsPrompts.push(dialog.querySelector('[data-dialog-field="name"]').value);
        dialog.querySelector('[data-dialog-action="save"]').click();
      }).observe(document.body, {childList: true, subtree: true});
      // dropEffect is not asserted: Chrome ignores it on untrusted synthetic events and the handlers stop propagation.
      // A file manager drag carries real File objects and only the 'Files' type.
      const drop = (target, files) => {
        const transfer = new DataTransfer();
        for (const [name, text] of files) transfer.items.add(new File([text], name));
        const rect = target.getBoundingClientRect();
        const init = {bubbles: true, cancelable: true, dataTransfer: transfer,
          clientX: rect.left + rect.width / 2, clientY: rect.bottom - 2};
        const over = new DragEvent('dragover', init);
        target.dispatchEvent(over);
        const state = {overPrevented: over.defaultPrevented, highlighted: target.classList.contains('finder-move-drop-target')};
        const dropped = new DragEvent('drop', init);
        target.dispatchEvent(dropped);
        return {...state, dropPrevented: dropped.defaultPrevented};
      };
      const row = drop(document.querySelector(rowSelector), [['notes.txt', 'one file']]);
      // The panel that holds the visible row: other Finder panels (changes, tabber) are not drop targets.
      const tree = drop(document.querySelector(rowSelector).closest('#fileExplorerTree, .file-explorer-tree-panel'), [['a.bin', 'second a'], ['b.bin', 'second b']]);
      return {row, tree};
    """, row_selector)
    for case in (result['row'], result['tree']):
        assert case['overPrevented'] and case['dropPrevented'], result
    assert result['row']['highlighted'], result
    # The two-file drop uploads each file separately; wait for every file asserted below.
    wait.until(lambda _driver: [disk_bytes(path) for path in (out / 'notes.txt', tmp_path / 'b.bin', tmp_path / 'a-2.bin')]
               == [b'one file', b'second b', b'second a'])
    assert (tmp_path / 'a.bin').read_bytes() == b'existing'
    # One file always confirms its name; of several, only the clashing one asks, with the next free name.
    assert sorted(browser.execute_script('return window.__saveAsPrompts')) == ['a-2.bin', 'notes.txt']


@pytest.mark.browser
def test_native_finder_path_suggestions_search_past_the_listing_cap(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('finder-path-suggestions-large-dir')
    request.addfinalizer(lambda: browser.get('about:blank'))
    big = tmp_path / 'big'
    big.mkdir()
    for index in range(1200):
        (big / f'filler-{index:04d}.txt').write_bytes(b'')
    (big / 'svgtarget').mkdir()
    (big / 'svgtarget.txt').write_bytes(b'')
    (big / 'sxvyg.md').write_bytes(b'')
    browser.get(server.base_url + "/?sessions=__finder__&layout=left&tabs=left:__finder__")
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function'"))
    opened = browser.execute_async_script("""
      const [root, done] = arguments;
      openFileExplorerAt(root, {manualSelection: true, user: true}).then(() => done(true), error => done(String(error)));
    """, str(tmp_path))
    assert opened is True, opened
    input_el = wait.until(lambda driver: driver.execute_script(
        "return Array.from(document.querySelectorAll('.file-explorer-path-inline')).find(node => node.getClientRects().length > 0)"))
    options_script = """
        const popover = document.getElementById('file-explorer-path-suggestions');
        return popover && !popover.hidden ? Array.from(popover.querySelectorAll('[role=option]')).map(node => node.textContent) : [];
    """
    for typed, expected in ((f'{big}/svgt', ['svgtarget/', 'svgtarget.txt']),
                            (f'{big}/s*v*g*', ['svgtarget/', 'svgtarget.txt', 'sxvyg.md'])):
        input_el.click()
        input_el.send_keys(Keys.CONTROL, 'a')
        input_el.send_keys(typed)
        wait.until(lambda driver, expected=expected: driver.execute_script(options_script) == expected)


@pytest.mark.browser
def test_native_html_inline_svg_dropped_on_finder_folder_saves_svg_file(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('html-inline-svg-save-as')
    request.addfinalizer(lambda: browser.get('about:blank'))
    art = '<svg class="hero-art" width="80" height="80" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="green"></circle></svg>'
    target = tmp_path / 'page.html'
    original = f'<p>Intro</p>{art}<p>Outro</p>'
    target.write_text(original, encoding='utf-8')
    out = tmp_path / 'out'
    out.mkdir()
    (out / 'hero-art.svg').write_text('existing', encoding='utf-8')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function' && typeof openFileInEditor === 'function'"))
    select_finder_pane_and_settle(browser, wait)
    opened = browser.execute_async_script("""
      const [root, path, done] = arguments;
      openFileExplorerAt(root, {manualSelection: true, user: true})
        .then(() => openFileInEditor(path, {name: 'page.html'}, {viewMode: 'preview', userInitiated: true}))
        .then(() => done(true), error => done(String(error)));
    """, str(tmp_path), str(target))
    assert opened is True, opened
    row_selector = f'#panel-__finder__ .file-tree-row[data-path="{out}"]'
    wait.until(lambda driver: driver.execute_script("""
      const frame = panelNodes.get(fileEditorItemFor(arguments[0]))?.querySelector('.file-editor-html-preview');
      return Boolean(frame?._htmlPreviewDocument?.querySelector('svg.hero-art') && document.querySelector(arguments[1]));
    """, str(target), row_selector))
    # A real pointerdown on the drawing builds the drag source; the release over a Finder row is
    # handed to the same owner the frame calls.
    handled = browser.execute_script("""
      const [path, rowSelector] = arguments;
      const frame = panelNodes.get(fileEditorItemFor(path)).querySelector('.file-editor-html-preview');
      const doc = frame._htmlPreviewDocument, svg = doc.querySelector('svg.hero-art'), rect = svg.getBoundingClientRect();
      window.__saveAsPrompts = [];
      window.__saveAsAnswers = [];
      // Answer YOmux's own Save As dialog the way a user would: read the suggestion, optionally type, click Save.
      new MutationObserver(() => {
        const dialog = document.querySelector('.finder-save-as-dialog:not([data-test-answered])');
        if (!dialog) return;
        dialog.dataset.testAnswered = 'true';
        const field = dialog.querySelector('[data-dialog-field="name"]');
        window.__saveAsPrompts.push(field.value);
        const answer = window.__saveAsAnswers.shift();
        if (answer) field.value = answer;
        dialog.querySelector('[data-dialog-action="save"]').click();
      }).observe(document.body, {childList: true, subtree: true});
      // This is the pointer-driven drag a browser without -webkit-user-drag (Firefox) falls back to;
      // Chromium drags an inline <svg> natively, which the picture drag matrix covers.
      frame.contentWindow.CSS.supports = () => false;
      let captured = null;
      const realBegin = window.beginFileEditorImagePointerMove;
      window.beginFileEditorImagePointerMove = source => { captured = source; return realBegin(source); };
      const point = {bubbles: true, cancelable: true, pointerId: 7, button: 0, buttons: 1, isPrimary: true,
        clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
      svg.dispatchEvent(new PointerEvent('pointerdown', point));
      doc.dispatchEvent(new PointerEvent('pointermove', {...point, clientX: point.clientX + 40}));
      window.beginFileEditorImagePointerMove = realBegin;
      const row = document.querySelector(rowSelector);
      const id = fileEditorImageMoveState.active?.id;
      const result = dropEditorImageOnFinder({target: row}, id, captured);
      doc.dispatchEvent(new PointerEvent('pointercancel', point));
      return {result, name: captured?.inlineSvgName || '', active: Boolean(fileEditorImageMoveState.active)};
    """, str(target), row_selector)
    assert handled == {'result': True, 'name': 'hero-art.svg', 'active': False}, handled
    saved = out / 'hero-art-2.svg'
    # The server creates an upload empty and then writes it, so wait for the closing tag.
    wait.until(lambda _driver: (disk_bytes(saved) or b'').rstrip().endswith(b'</svg>'))
    assert browser.execute_script('return window.__saveAsPrompts') == ['hero-art-2.svg']
    root = ET.fromstring(saved.read_bytes())
    assert root.tag == '{http://www.w3.org/2000/svg}svg' and root.get('class') == 'hero-art', root.attrib
    assert [(child.tag.rsplit('}', 1)[-1], child.get('fill')) for child in root] == [('circle', 'green')]
    assert (out / 'hero-art.svg').read_bytes() == b'existing'
    assert target.read_text(encoding='utf-8') == original


SAVE_AS_PNG = bytes.fromhex(
    '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
    '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')
SAVE_AS_SVG = b'<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="green"/></svg>'


@pytest.mark.browser
@pytest.mark.parametrize(('kind', 'extension'), [('file', 'png'), ('file', 'svg'), ('data', 'png'), ('data', 'svg')])
def test_native_viewedit_every_picture_kind_saves_into_finder_alike(
        browser, isolated_dev_server_factory, tmp_path, request, kind, extension):
    server = isolated_dev_server_factory(f'editor-image-save-kind-{kind}-{extension}')
    request.addfinalizer(lambda: browser.get('about:blank'))
    data = SAVE_AS_PNG if extension == 'png' else SAVE_AS_SVG
    mime = 'image/png' if extension == 'png' else 'image/svg+xml'
    if kind == 'file':
        (tmp_path / f'diagram.{extension}').write_bytes(data)
        src = f'diagram.{extension}'
    else:
        src = f'data:{mime};base64,{base64.b64encode(data).decode()}'
    target = tmp_path / 'note.md'
    target.write_text(f'Before ![diagram]({src}) after.', encoding='utf-8')
    out = tmp_path / 'out'
    out.mkdir()
    (out / f'diagram.{extension}').write_bytes(b'existing')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function' && typeof openFileInEditor === 'function'"))
    select_finder_pane_and_settle(browser, wait)
    opened = browser.execute_async_script("""
      const [root, path, done] = arguments;
      openFileExplorerAt(root, {manualSelection: true, user: true})
        .then(() => openFileInEditor(path, {name: 'note.md'}, {viewMode: 'preview', userInitiated: true}))
        .then(() => done(true), error => done(String(error)));
    """, str(tmp_path), str(target))
    assert opened is True, opened
    row_selector = f'#panel-__finder__ .file-tree-row[data-path="{out}"]'
    wait.until(lambda driver: driver.execute_script("""
      const image = panelNodes.get(fileEditorItemFor(arguments[0]))?._pmView?.dom.querySelector('img');
      return image?.naturalWidth > 0 && Boolean(document.querySelector(arguments[1]));
    """, str(target), row_selector))
    result = browser.execute_script("""
      const [path, rowSelector] = arguments;
      const image = panelNodes.get(fileEditorItemFor(path))._pmView.dom.querySelector('img');
      const row = document.querySelector(rowSelector);
      window.__saveAsPrompts = [];
      window.__saveAsAnswers = [];
      // Answer YOmux's own Save As dialog the way a user would: read the suggestion, optionally type, click Save.
      new MutationObserver(() => {
        const dialog = document.querySelector('.finder-save-as-dialog:not([data-test-answered])');
        if (!dialog) return;
        dialog.dataset.testAnswered = 'true';
        const field = dialog.querySelector('[data-dialog-field="name"]');
        window.__saveAsPrompts.push(field.value);
        const answer = window.__saveAsAnswers.shift();
        if (answer) field.value = answer;
        dialog.querySelector('[data-dialog-action="save"]').click();
      }).observe(document.body, {childList: true, subtree: true});
      const transfer = new DataTransfer();
      image.dispatchEvent(new DragEvent('dragstart', {bubbles: true, cancelable: true, dataTransfer: transfer}));
      const rect = row.getBoundingClientRect();
      const init = {bubbles: true, cancelable: true, dataTransfer: transfer, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
      const over = new DragEvent('dragover', init);
      row.dispatchEvent(over);
      // The handler sets the copy cursor and the row highlight from the same decision; a synthetic
      // DataTransfer reports dropEffect "none" once dispatch returns, so the highlight is what we read.
      const dbgPayload = fileEditorImageMovePayload(over);
      const state = {overPrevented: over.defaultPrevented, highlighted: row.classList.contains('finder-move-drop-target'),
        dbg: {kind: dbgPayload?.kind, savable: dbgPayload?.source ? editorImageSavable(dbgPayload.source) : null, ro: readOnlyMode,
          connected: row.isConnected, target: finderMoveDropTarget(over)?.element === row, pending: fileTreeMovePending,
          active: fileEditorImageMoveState.active && {id: fileEditorImageMoveState.active.id, cancelled: fileEditorImageMoveState.active.cancelled},
          types: Array.from(transfer.types), rect: [rect.left, rect.top, rect.width, rect.height], at: document.elementFromPoint(init.clientX, init.clientY)?.className}};
      row.dispatchEvent(new DragEvent('drop', init));
      return state;
    """, str(target), row_selector)
    # Every kind shows the same "copy here" drop and saves the same way.
    assert (result['overPrevented'], result['highlighted']) == (True, True), result
    saved = out / f'diagram-2.{extension}'
    wait.until(lambda _driver: disk_bytes(saved) == data)
    assert (out / f'diagram.{extension}').read_bytes() == b'existing'
    assert browser.execute_script('return window.__saveAsPrompts') == [f'diagram-2.{extension}']


@pytest.mark.browser
@pytest.mark.parametrize('sized', [False, True], ids=['viewbox-only', 'sized'])
def test_native_finder_hover_preview_shows_svg_with_or_without_size(browser, isolated_dev_server_factory, tmp_path, request, sized):
    server = isolated_dev_server_factory(f'finder-svg-hover-preview-{sized}')
    request.addfinalizer(lambda: browser.get('about:blank'))
    size = ' width="230" height="150"' if sized else ''
    (tmp_path / 'hero.svg').write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 460 300"{size}><circle cx="230" cy="150" r="120" fill="green"/></svg>',
        encoding='utf-8')
    browser.get(server.base_url + "/?sessions=__finder__&layout=left&tabs=left:__finder__")
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return initialAppShellPainted && typeof openFileExplorerAt === 'function'"))
    opened = browser.execute_async_script("""
      const [root, done] = arguments;
      openFileExplorerAt(root, {manualSelection: true, user: true}).then(() => done(true), error => done(String(error)));
    """, str(tmp_path))
    assert opened is True, opened
    row_selector = f'.file-tree-row[data-path="{tmp_path / "hero.svg"}"]'
    point = wait.until(lambda driver: driver.execute_script("""
      const row = [...document.querySelectorAll(arguments[0])].find(node => node.getClientRects().length > 0);
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      return {x: rect.left + 30, y: rect.top + rect.height / 2};
    """, row_selector))
    for offset in (0, 2, 4):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': point['x'] + offset, 'y': point['y']})
    drawn = wait.until(lambda driver: driver.execute_script("""
      const image = document.querySelector('.file-image-preview-popover img');
      const rect = image?.complete && image.getBoundingClientRect();
      return rect && rect.width >= 100 ? [Math.round(rect.width), Math.round(rect.height)] : false;
    """))
    # The drawing keeps its 460:300 shape either way.
    assert abs(drawn[0] / drawn[1] - 460 / 300) < 0.05, drawn
