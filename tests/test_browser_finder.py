import json
import math
import re

import pytest
from pathlib import Path
from urllib.parse import quote

from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.common.actions.wheel_input import ScrollOrigin

from tools import filesystem

from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401

from tests.latency_calibration import certification_phase_fixture, write_latency_evidence, run_browser_latency_calibration, browser_calibration_qualification, merged_qualification, assert_fixed_ceiling

from tests.browser_helpers.browser_layout import *  # noqa: F401,F403
from tests.browser_helpers.browser_console import consume_only_expected_js_debug_api_error
from tests.browser_helpers.browser_console import consume_only_expected_js_debug_api_errors
from tests.browser_helpers.native_file_actions import rename_finder_file_with_native_input
from tests.browser_helpers.browser_layout import _reset_browser_state  # noqa: F401
from tools.bazel_go_browser_e2e import git_stats_done_hold_source
from tools.bazel_go_browser_e2e import resource_request_observer_source
from tests.helpers.timing_budget import assert_timing

def hold_finder_startup_root_open(browser, entries):
    browser.execute_script(
        """
        const original = fetchDirectory;
        const state = {original, release: null};
        fetchDirectory = (path, options) => {
          if (path !== '/home/test' || state.release) return original(path, options);
          return new Promise(resolve => {state.release = () => resolve(arguments[0]);});
        };
        state.promise = openFileExplorerAt('/home/test');
        window.__heldFinderStartupOpen = state;
        """,
        entries,
    )


def settle_finder_startup_root_open(browser):
    accepted = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1], state = window.__heldFinderStartupOpen;
        fetchDirectory = state.original;
        state.release();
        state.promise.then(result => {delete window.__heldFinderStartupOpen; done(result);});
        """
    )
    assert accepted is False, 'the explicit editor click must retire the earlier root-open transaction'


def test_finder_restore_advances_ready_branches_while_another_listing_is_held(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        fs_entries={
            '/home/test': [{'name': 'slow', 'kind': 'dir'}, {'name': 'fast', 'kind': 'dir'}],
            '/home/test/slow': [{'name': 'deep', 'kind': 'dir'}],
            '/home/test/slow/deep': [{'name': 'slow.txt', 'kind': 'file'}],
            '/home/test/fast': [{'name': 'deep', 'kind': 'dir'}],
            '/home/test/fast/deep': [{'name': 'fast.txt', 'kind': 'file'}],
        },
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const root = '/home/test';
          const slowPath = `${root}/slow`;
          const fastDeepPath = `${root}/fast/deep`;
          const originalFetch = window.fetch;
          const requested = [];
          let releaseSlow;
          let fastDeepRequested = false;
          window.fetch = (input, options) => {
            const url = new URL(String(input), location.href);
            if (url.pathname !== '/api/fs/fast/list') return originalFetch(input, options);
            const path = url.searchParams.get('path');
            requested.push(path);
            if (path === slowPath) return new Promise(resolve => { releaseSlow = () => resolve(new Response(JSON.stringify({path, entries: [{name: 'deep', kind: 'dir'}]}), {headers: {'Content-Type': 'application/json'}})); });
            if (path === fastDeepPath) fastDeepRequested = true;
            const entries = path === `${root}/fast`
              ? [{name: 'deep', kind: 'dir'}]
              : path === fastDeepPath ? [{name: 'fast.txt', kind: 'file'}] : [{name: 'slow.txt', kind: 'file'}];
            return Promise.resolve(new Response(JSON.stringify({path, entries}), {headers: {'Content-Type': 'application/json'}}));
          };
          try {
            fileExplorerExpanded.clear();
            invalidateFileExplorerRoots([`${root}/slow`, `${root}/fast`]);
            const restore = restoreFileExplorerExpandedPaths([
              `${root}/slow`, `${root}/slow/deep`, `${root}/fast`, fastDeepPath,
            ], root);
            const deadline = performance.now() + 1500;
            while (!fastDeepRequested && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
            const reachedWhileSlowWasHeld = fastDeepRequested;
            const requestedBeforeSlowRelease = [...requested];
            if (typeof releaseSlow !== 'function') return done({error:'slow listing was not held',requested,expanded:[...fileExplorerExpanded],pending:[...fileExplorerPendingExpansions]});
            releaseSlow();
            await restore;
            done({
              reachedWhileSlowWasHeld,
              requested,
              requestedBeforeSlowRelease,
              expanded: [...fileExplorerExpanded].sort(),
              pendingRows: [...document.querySelectorAll('.file-tree-row.loading-children')].map(row => row.dataset.path),
              childPaths: [...document.querySelectorAll('.file-tree-row[data-path]')].map(row => row.dataset.path).sort(),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } finally {
          window.fetch = originalFetch;
        }
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert not metrics.get('error'), metrics
    assert metrics['reachedWhileSlowWasHeld'], metrics
    assert '/home/test/fast/deep' in metrics['requestedBeforeSlowRelease'], metrics
    assert set(metrics['expanded']) == {
        '/home/test/fast', '/home/test/fast/deep', '/home/test/slow', '/home/test/slow/deep',
    }, metrics
    assert metrics['pendingRows'] == [], metrics
    assert metrics['errors'] == [] and metrics['rejections'] == [], metrics


def test_finder_manual_empty_directory_settles_expanded_without_loading(browser, tmp_path):
    root, empty = '/home/test', '/home/test/empty'
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        fs_entries={root: [{'name': 'empty', 'kind': 'dir'}], empty: []},
    )
    selector = f'#panel-__finder__ .file-tree-row[data-path="{empty}"]'
    WebDriverWait(browser, 8).until(lambda driver: driver.find_elements(By.CSS_SELECTOR, selector))
    browser.find_element(By.CSS_SELECTOR, selector).click()
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
        "const row=document.querySelector(arguments[0]); return row?.getAttribute('aria-expanded')==='true' && !row.classList.contains('loading-children') && fileExplorerPendingExpansions.size===0;",
        selector,
    ))
    result = browser.execute_script(
        "const row=document.querySelector(arguments[0]); const children=childContainerForRow(row,arguments[1]); return {expanded:fileExplorerExpanded.has(arguments[1]),children:Boolean(children),childRows:children?.querySelectorAll('.file-tree-row[data-path]').length ?? -1,status:children?.querySelector('[role=status]')?.textContent || '',errors:jsDebugFailureEvents('error'),rejections:jsDebugFailureEvents('rejection')};",
        selector,
        empty,
    )
    assert result == {
        'expanded': True,
        'children': True,
        'childRows': 0,
        'status': '',
        'errors': [],
        'rejections': [],
    }, result


def test_finder_network_failed_expansion_retries_after_reconnect(browser, tmp_path):
    root, branch = '/home/test', '/home/test/retry'
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        fs_entries={root: [{'name': 'retry', 'kind': 'dir'}], branch: [{'name': 'ready.txt', 'kind': 'file'}]},
    )
    selector = f'#panel-__finder__ .file-tree-row[data-path="{branch}"]'
    WebDriverWait(browser, 8).until(lambda driver: driver.find_elements(By.CSS_SELECTOR, selector))
    browser.execute_script(
        """
        const branch = arguments[0], original = fetchDirectory;
        let attempts = 0;
        fetchDirectory = (path, options = {}) => {
          if (path !== branch || ++attempts !== 1) return original(path, options);
          return Promise.reject(new Error('temporary listing disconnect'));
        };
        window.__finderReconnectRetry = {original, attempts: () => attempts};
        """,
        branch,
    )
    try:
        browser.find_element(By.CSS_SELECTOR, selector).click()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "const row=document.querySelector(arguments[0]); return row?.getAttribute('aria-expanded')==='false' && !row.classList.contains('loading-children') && Boolean(childContainerForRow(row,arguments[1])?.querySelector('[role=status]')) && fileExplorerPendingExpansions.size===0;",
            selector,
            branch,
        ))
        result = browser.execute_async_script(
            """
            const done=arguments[arguments.length-1], branch=arguments[0];
            retryNetworkFailedFileExplorerExpansion().then(
              retried => {
                const row=document.querySelector(arguments[1]);
                done({retried,expanded:row?.getAttribute('aria-expanded'),loading:row?.classList.contains('loading-children'),
                  child:Boolean(childContainerForRow(row,branch)?.querySelector(`[data-path="${branch}/ready.txt"]`)),
                  pending:fileExplorerPendingExpansions.has(branch),error:currentFileExplorerListError(branch),
                  attempts:window.__finderReconnectRetry.attempts(),errors:jsDebugFailureEvents('error'),rejections:jsDebugFailureEvents('rejection')});
              }, error => done({error:String(error?.stack || error)}),
            );
            """,
            branch,
            selector,
        )
        assert result == {
            'retried': True,
            'expanded': 'true',
            'loading': False,
            'child': True,
            'pending': False,
            'error': '',
            'attempts': 2,
            'errors': [],
            'rejections': [],
        }, result
    finally:
        browser.execute_script(
            "const state=window.__finderReconnectRetry; if (state) {fetchDirectory=state.original; delete window.__finderReconnectRetry;}"
        )


def test_finder_reload_restores_ready_branch_while_saved_sibling_listing_is_held(browser, tmp_path):
    root = '/home/test'
    slow = f'{root}/slow'
    fast = f'{root}/fast'
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={
            root: [{'name': 'slow', 'kind': 'dir'}, {'name': 'fast', 'kind': 'dir'}],
            slow: [{'name': 'slow.txt', 'kind': 'file'}],
            fast: [{'name': 'fast.txt', 'kind': 'file'}],
        },
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return document.querySelector('#panel-__finder__ [data-path=\"/home/test/slow\"]') !== null && document.querySelector('#panel-__finder__ [data-path=\"/home/test/fast\"]') !== null"
    ))
    for path in (slow, fast):
        browser.find_element(By.CSS_SELECTOR, f'#panel-__finder__ .file-tree-row[data-path="{path}"]').click()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "const row=document.querySelector(arguments[0]); return row?.getAttribute('aria-expanded') === 'true' && childContainerForRow(row, arguments[1])?.querySelector('.file-tree-row[data-path]') !== null;",
            f'#panel-__finder__ .file-tree-row[data-path="{path}"]', path,
        ))
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
        "const paths=JSON.parse(new URLSearchParams(location.search).get('state') || '{}').finder?.expanded || []; return paths.includes('/home/test/slow') && paths.includes('/home/test/fast');"
    ))
    saved = browser.execute_script(
        "return JSON.parse(new URLSearchParams(location.search).get('state') || '{}').finder?.expanded || [];"
    )
    assert slow in saved and fast in saved, saved
    register_browser_new_document_script(browser, f"""
      (() => {{
        const slow = {json.dumps(slow)}, state = {{release:null, requests:[]}};
        let current = window.fetch;
        const wrap = next => function(input, options) {{
          const url = new URL(String(input), location.href);
          if (url.pathname !== '/api/fs/fast/list') return next(input, options);
          const path = url.searchParams.get('path');
          state.requests.push(path);
          if (path !== slow) return next(input, options);
          return new Promise((resolve, reject) => {{ state.release = () => next(input, options).then(resolve, reject); }});
        }};
        Object.defineProperty(window, 'fetch', {{configurable:true, enumerable:true, get:() => current, set:next => {{current = wrap(next);}}}});
        current = wrap(current);
        window.__finderReloadHold = state;
      }})();
    """)
    browser.refresh()
    ready = browser.execute_async_script(
        """
        const done=arguments[arguments.length-1], deadline=performance.now()+7000;
        const check=()=>{
          const state=window.__finderReloadHold;
          const row=document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/fast"]');
          const child=childContainerForRow(row,'/home/test/fast')?.querySelector('[data-path="/home/test/fast/fast.txt"]');
          if (state?.release && row?.getAttribute('aria-expanded')==='true' && child) return done({ready:true});
          if (performance.now()>=deadline) return done({ready:false,root:currentFileExplorerRoot(),expanded:[...fileExplorerExpanded],pending:[...fileExplorerPendingExpansions],requests:state?.requests || [],slowRelease:Boolean(state?.release),rows:[...document.querySelectorAll('#panel-__finder__ .file-tree-row[data-path]')].map(node=>node.dataset.path),errors:jsDebugFailureEvents('error'),rejections:jsDebugFailureEvents('rejection')});
          setTimeout(check,25);
        };
        check();
        """
    )
    assert ready['ready'], json.dumps(ready, sort_keys=True)
    held = browser.execute_script(
        "const state=window.__finderReloadHold, slowRow=document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/slow\"]'), fastRow=document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/fast\"]'); return {saved:JSON.parse(new URLSearchParams(location.search).get('state') || '{}').finder?.expanded || [],requests:state.requests,slowExpanded:slowRow?.getAttribute('aria-expanded'),slowLoading:slowRow?.classList.contains('loading-children'),fastLoading:fastRow?.classList.contains('loading-children'),fastChild:childContainerForRow(fastRow,'/home/test/fast')?.querySelector('[data-path=\"/home/test/fast/fast.txt\"]') !== null};"
    )
    assert slow in held['saved'] and fast in held['saved'], held
    assert slow in held['requests'] and held['slowExpanded'] == 'true' and held['slowLoading'], held
    assert held['fastLoading'] is False and held['fastChild'], held
    browser.execute_script('window.__finderReloadHold.release()')
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "const rows=[...document.querySelectorAll('#panel-__finder__ .file-tree-row.loading-children')]; return rows.length === 0 && fileExplorerPendingExpansions.size === 0 && childContainerForRow(document.querySelector('#panel-__finder__ [data-path=\"/home/test/slow\"]'),'/home/test/slow')?.querySelector('[data-path=\"/home/test/slow/slow.txt\"]') !== null;"
    ))
    settled = browser.execute_script(
        "return {expanded:[...fileExplorerExpanded].filter(path=>path==='/home/test/slow'||path==='/home/test/fast').sort(),pending:[...fileExplorerPendingExpansions],errors:jsDebugFailureEvents('error'),rejections:jsDebugFailureEvents('rejection')};"
    )
    assert settled['expanded'] == [fast, slow] and settled['pending'] == [], settled
    assert settled['errors'] == [] and settled['rejections'] == [], settled


@pytest.mark.parametrize('two_surfaces', [False, True], ids=['builtin-surfaces', 'extra-surface'])
@pytest.mark.parametrize('hold_descendant', [False, True], ids=['reopen', 'collapse-during-fetch'])
def test_finder_reload_preserves_nested_expansion_under_collapsed_parent(browser, tmp_path, two_surfaces, hold_descendant):
    root, parent, child = '/home/test', '/home/test/a', '/home/test/a/b'
    load_live_runtime_boot_fixture(
        browser, tmp_path, '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={root: [{'name': 'a', 'kind': 'dir'}],
                    parent: [{'name': 'b', 'kind': 'dir'}],
                    child: [{'name': 'leaf.txt', 'kind': 'file'}]},
    )
    for path in (parent, child):
        selector = f'#panel-__finder__ .file-tree-row[data-path="{path}"]'
        WebDriverWait(browser, 8).until(lambda driver: driver.find_elements(By.CSS_SELECTOR, selector))
        browser.find_element(By.CSS_SELECTOR, selector).click()
        WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
            "const row=document.querySelector(arguments[0]); return row?.getAttribute('aria-expanded')==='true' && childContainerForRow(row,arguments[1])?.querySelector('[data-path]') !== null;", selector, path,
        ))
    parent_selector = f'#panel-__finder__ .file-tree-row[data-path="{parent}"]'
    browser.find_element(By.CSS_SELECTOR, parent_selector).click()
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "const paths=JSON.parse(new URLSearchParams(location.search).get('state')||'{}').finder?.expanded||[]; return paths.includes(arguments[0]) && !paths.includes(arguments[1]);", child, parent,
    ))
    browser.refresh()
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof fileExplorerPendingExpansions !== 'undefined' && document.querySelector(arguments[0])?.getAttribute('aria-expanded')==='false' && fileExplorerPendingExpansions.size===0;", parent_selector,
    ))
    state = browser.execute_script("return {expanded:[...fileExplorerExpanded],loading:document.querySelectorAll('.loading-children').length};")
    assert child in state['expanded'] and parent not in state['expanded'] and state['loading'] == 0, state
    browser.execute_script(
        """
        const [twoSurfaces, holdDescendant] = arguments;
        const originalFetch = fetchDirectory;
        const state = window.__latentExpansionTest = {originalFetch, secondary:null, release:null};
        if (twoSurfaces) {
          state.secondary = document.createElement('div');
          state.secondary.className = 'file-explorer-tree-panel';
          document.body.append(state.secondary);
          renderTreeChildren(state.secondary, '/home/test', [{name:'a',kind:'dir'}], 0, {view:'finder'});
        }
        if (holdDescendant) fetchDirectory = (path, options) => path !== '/home/test/a/b'
          ? originalFetch(path, options)
          : new Promise((resolve, reject) => {
            state.release = () => {
              fetchDirectory = originalFetch;
              originalFetch(path, options).then(resolve, reject);
            };
          });
        """, two_surfaces, hold_descendant,
    )
    try:
        browser.find_element(By.CSS_SELECTOR, parent_selector).click()
        if hold_descendant:
            WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
                "return !!window.__latentExpansionTest.release && fileExplorerPendingExpansions.has('/home/test/a/b');"
            ))
            browser.find_element(By.CSS_SELECTOR, parent_selector).click()
            browser.execute_script('window.__latentExpansionTest.release()')
            WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
                "return fileExplorerPendingExpansions.size===0 && liveDirectoryRows('/home/test/a',null).every(row=>row.getAttribute('aria-expanded')==='false' && !childContainerForRow(row,'/home/test/a'));"
            ))
            browser.find_element(By.CSS_SELECTOR, parent_selector).click()
        WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
            "const rows=liveDirectoryRows(arguments[0],null);return rows.length===arguments[1] && rows.every(row=>row.getAttribute('aria-expanded')==='true' && !!childContainerForRow(row,arguments[0])?.querySelector('[data-path=\"/home/test/a/b/leaf.txt\"]')) && !document.querySelector('.loading-children') && fileExplorerPendingExpansions.size===0;", child, 3 if two_surfaces else 2,
        ))
    finally:
        print('latent expansion settlement', browser.execute_script("return {rows:liveDirectoryRows('/home/test/a/b',null).map(row=>({expanded:row.getAttribute('aria-expanded'),children:childContainerForRow(row,'/home/test/a/b')?.innerText,tree:row.closest('.file-explorer-tree-panel')?.id})),parents:liveDirectoryRows('/home/test/a',null).length,pending:[...fileExplorerPendingExpansions],loading:[...document.querySelectorAll('.loading-children')].map(row=>row.dataset.path)};"))
        browser.execute_script('fetchDirectory=window.__latentExpansionTest.originalFetch;window.__latentExpansionTest.secondary?.remove();delete window.__latentExpansionTest;')


def test_finder_restore_expanded_paths_bypasses_idle_push_suppression(browser, tmp_path):
    root, branch = '/home/test', '/home/test/dev'
    load_live_runtime_boot_fixture(
        browser, tmp_path, '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={root: [{'name': 'dev', 'kind': 'dir'}], branch: [{'name': 'README.md', 'kind': 'file'}]},
    )
    result = browser.execute_async_script(
        """
        const done=arguments[arguments.length-1], root='/home/test', branch=`${root}/dev`;
        clientPushConnectedForData=()=>true;
        fileExplorerUserIsActive=()=>false;
        restoreFileExplorerExpandedPaths([branch],root).then(restored=>{
          const row=document.querySelector(`#panel-__finder__ .file-tree-row[data-path="${branch}"]`);
          const children=childContainerForRow(row,branch);
          done({restored,expanded:row?.getAttribute('aria-expanded'),childRows:children?.querySelectorAll('.file-tree-row[data-path]').length||0,
            pending:fileExplorerPendingExpansions.size,errors:jsDebugFailureEvents('error'),rejections:jsDebugFailureEvents('rejection')});
        }).catch(error=>done({error:String(error)}));
        """
    )
    assert result == {'restored': True, 'expanded': 'true', 'childRows': 1, 'pending': 0, 'errors': [], 'rejections': []}, result


def test_finder_restore_reconciles_both_tree_surfaces_after_cache_eviction(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={'/home/test': [{'name': 'branch', 'kind': 'dir'}]},
    )
    # The boot render owns the tree surfaces until its root listing lands; replacing rows before
    # then lets that render wipe the rows this test arranges. The boot Finder renders into its
    # panel tree, not the static sidebar tree, so wait for the listing on any tree surface.
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return fileExplorerTreeContainers().some(tree => tree.querySelector('.file-tree-row[data-path=\"/home/test/branch\"]'))"))
    result = browser.execute_async_script(
        """
        const done=arguments[arguments.length-1], root='/home/test', branch=`${root}/branch`;
        (async()=>{
          const primary=fileExplorerTree, secondary=document.createElement('div');
          secondary.className='file-explorer-tree-panel'; secondary.id='finder-restore-secondary-tree';
          document.body.append(secondary);
          const rootEntries=[{name:'branch',kind:'dir'}], oldEntries=[{name:'old.txt',kind:'file'}];
          renderTreeChildren(primary,root,rootEntries,0,{view:'finder'});
          fileExplorerExpanded.add(branch);
          const primaryRow=primary.querySelector(`[data-path="${branch}"]`);
          const primaryChildren=createFileTreeChildContainer(branch);
          primaryRow.insertAdjacentElement('afterend',primaryChildren);
          renderTreeChildren(primaryChildren,branch,oldEntries,1,{view:'finder'});
          renderTreeChildren(secondary,root,rootEntries,0,{view:'finder'});
          const secondaryRow=secondary.querySelector(`[data-path="${branch}"]`);
          const cacheKey=fileExplorerFsBatchKey('list',branch);
          fileExplorerFsResourceRecords.delete(cacheKey);
          const originalFetchDirectory=fetchDirectory;
          fetchDirectory=(path,options={})=>path===branch?Promise.resolve([{name:'current.txt',kind:'file'}]):originalFetchDirectory(path,options);
          try {
            const restored=await restoreFileExplorerExpandedPaths([branch],root);
            const read=tree=>[...tree.querySelectorAll(`.file-tree-row[data-path^="${branch}/"]`)].map(row=>row.dataset.path);
            done({restored,primary:read(primary),secondary:read(secondary),secondaryExpanded:secondaryRow.getAttribute('aria-expanded'),pending:[...fileExplorerPendingExpansions]});
          } finally {fetchDirectory=originalFetchDirectory; secondary.remove();}
        })().catch(error=>done({error:String(error?.stack||error)}));
        """
    )
    assert 'error' not in result, result
    assert result['restored'] is True, result
    assert result['primary'] == ['/home/test/branch/current.txt'], result
    assert result['secondary'] == result['primary'], result
    assert result['secondaryExpanded'] == 'true' and result['pending'] == [], result


def test_finder_saved_restore_does_not_reclaim_a_newer_child_render(browser, tmp_path):
    root = '/home/test'
    bulk = f'{root}/bulk'
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        fs_entries={root: [{'name': 'bulk', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof restoreFileExplorerExpandedPaths === 'function' && fileExplorerTreeContainers().some(tree => itemIsActivePaneTab(finderItemId)"
        " && tree.closest('.file-explorer-panel[data-file-explorer-view=\"finder\"]')"
        " && tree.getBoundingClientRect().width > 0 && tree.getBoundingClientRect().height > 0"
        " && tree.querySelector('.file-tree-row[data-path=\"/home/test/bulk\"]'))"
    ))
    result = browser.execute_async_script(
        """
        const done=arguments[arguments.length-1], root='/home/test', bulk=`${root}/bulk`;
        (async()=>{
          const visibleTree=fileExplorerTreeContainers().find(tree=>itemIsActivePaneTab(finderItemId)
            && tree.closest('.file-explorer-panel[data-file-explorer-view="finder"]')
            && tree.getBoundingClientRect().width>0&&tree.getBoundingClientRect().height>0);
          const currentRow=()=>visibleTree?.querySelector(`.file-tree-row[data-path="${bulk}"]`);
          if(!visibleTree||!currentRow())throw new Error('no active visible Finder row for the restore');
          const state={superseded:false};
          const entries=Array.from({length:1200},(_,index)=>({name:`old-${String(index).padStart(4,'0')}.txt`,kind:'file'}));
          const originalFetchDirectory=fetchDirectory;
          try {
            fetchDirectory=(path,options={})=>path===bulk?Promise.resolve(entries):originalFetchDirectory(path,options);
            fileExplorerExpanded.clear();
            const restored=restoreFileExplorerExpandedPaths([bulk],root);
            const deadline=performance.now()+5000;
            let childContainer=null;
            while(!childContainer&&performance.now()<deadline){childContainer=childContainerForRow(currentRow(),bulk);await new Promise(resolve=>setTimeout(resolve,0));}
            if(!childContainer)throw new Error('restore did not create the child container in the visible Finder');
            const partialDeadline=performance.now()+5000;
            while((childContainer.querySelectorAll('.file-tree-row[data-path]').length===0||childContainer.querySelectorAll('.file-tree-row[data-path]').length>=entries.length)&&performance.now()<partialDeadline)await new Promise(resolve=>setTimeout(resolve,0));
            const partialRows=childContainer.querySelectorAll('.file-tree-row[data-path]').length;
            if(partialRows===0||partialRows>=entries.length)throw new Error(`render did not pause after a partial batch: ${partialRows}`);
            await renderTreeChildren(childContainer,bulk,[{name:'replacement.txt',kind:'file'}],1,{view:'finder'});
            state.superseded=true;
            await restored;
            const row=currentRow();
            const currentChildContainer=childContainerForRow(row,bulk);
            done({partialRows,superseded:state.superseded,paths:[...currentChildContainer?.querySelectorAll('.file-tree-row[data-path]')||[]].map(node=>node.dataset.path),pending:[...fileExplorerPendingExpansions],loading:row?.classList.contains('loading-children')||false,currentWrapperMatches:Boolean(row?.isConnected&&currentChildContainer?.isConnected&&currentChildContainer===childContainer)});
          } finally {fetchDirectory=originalFetchDirectory;}
        })().catch(error=>done({error:String(error?.stack||error)}));
        """
    )
    assert 'error' not in result, result
    assert result['superseded'] and 0 < result['partialRows'] < 1200, result
    assert result['paths'] == [f'{bulk}/replacement.txt'], result
    assert result['currentWrapperMatches'] is True, result
    assert result['pending'] == [] and result['loading'] is False, result


@pytest.mark.parametrize('restore', [False, True], ids=['active-reveal', 'saved-restore'])
def test_finder_superseded_yielded_auto_expansion_removes_partial_rows(browser, tmp_path, restore):
    root, bulk = '/home/test', '/home/test/bulk'
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        fs_entries={root: [{'name': 'bulk', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof expandDirectoryRow === 'function' && fileExplorerTreeContainers().some(tree => itemIsActivePaneTab(finderItemId)"
        " && tree.closest('.file-explorer-panel[data-file-explorer-view=\"finder\"]')"
        " && tree.getBoundingClientRect().width > 0 && tree.getBoundingClientRect().height > 0"
        " && tree.querySelector('.file-tree-row[data-path=\"/home/test/bulk\"]'))"
    ))
    result = browser.execute_async_script("""
      const done=arguments[arguments.length-1], useRestore=arguments[0], root='/home/test', bulk=`${root}/bulk`;
      (async()=>{
        if(useRestore){
          const hiddenTree=fileExplorerTree;
          hiddenTree.replaceChildren();
          await renderTreeChildren(hiddenTree,'/',[{name:'home',kind:'dir'}],0,{view:'finder',yieldToInput:false});
          const home=hiddenTree.querySelector('[data-path="/home"]');
          const homeChildren=createFileTreeChildContainer('/home');
          home.insertAdjacentElement('afterend',homeChildren);
          await renderTreeChildren(homeChildren,'/home',[{name:'test',kind:'dir'}],1,{view:'finder',yieldToInput:false});
          const testRow=homeChildren.querySelector('[data-path="/home/test"]');
          const testChildren=createFileTreeChildContainer('/home/test');
          testRow.insertAdjacentElement('afterend',testChildren);
          await renderTreeChildren(testChildren,'/home/test',[{name:'bulk',kind:'dir'}],2,{view:'finder',yieldToInput:false});
        }
        const originalFetch=fetchDirectory;
        const originalRender=renderTreeChildren;
        const renders=[];
        renderTreeChildren=(container,parentPath,...args)=>{
          const index=renders.length;
          const options=args[2]||{};
          const owner=options.renderOwner;
          renders.push({parentPath,owner,epoch:options.renderTransaction?.epoch,stack:new Error().stack});
          const result=originalRender(container,parentPath,...args);
          return Promise.resolve(result).then(value=>{
            renders[index].result=value;
            renders[index].ownsContainer=fileTreeRenderOwners.get(container)?.renderOwner===owner;
            return value;
          });
        };
        const secondary=document.createElement('div');
        secondary.className='file-explorer-tree-panel';
        document.body.append(secondary);
        renderTreeChildren(secondary,root,[{name:'bulk',kind:'dir'}],0,{view:'finder'});
        const capturedRows=liveDirectoryRows(bulk,null);
        const visibleTree=fileExplorerTreeContainers().find(tree=>itemIsActivePaneTab(finderItemId)
          && tree.closest('.file-explorer-panel[data-file-explorer-view="finder"]')
          && tree.getBoundingClientRect().width>0&&tree.getBoundingClientRect().height>0);
        const visibleRow=visibleTree?.querySelector(`.file-tree-row[data-path="${bulk}"]`);
        const capturedRow=useRestore?capturedRows[0]:visibleRow;
        const entries=Array.from({length:1200},(_,index)=>({name:`entry-${String(index).padStart(4,'0')}.txt`,kind:'file'}));
        let releaseRootRefresh=null;
        const heldFetch=(path,options={})=>path===root&&useRestore
          ?new Promise((resolve,reject)=>{releaseRootRefresh=()=>{void Promise.resolve().then(()=>originalFetch(path,options)).then(resolve,reject);};})
          :originalFetch(path,options);
        const releaseHeldRootRefresh=()=>{const release=releaseRootRefresh;releaseRootRefresh=null;release?.();};
        fetchDirectory=(path,options={})=>path===bulk?Promise.resolve(entries):heldFetch(path,options);
        try {
          if(!visibleTree||!visibleRow)throw new Error('no active visible Finder row for the expansion');
          const generation=fileExplorerSyncState.generation;
          fileExplorerExpanded.clear();
          const expansion=useRestore
            ? restoreFileExplorerExpandedPaths([bulk],root)
            : expandDirectoryRow(capturedRow,bulk,{auto:true,generation});
          if(useRestore){
            const gateDeadline=performance.now()+1000;
            while(!releaseRootRefresh&&performance.now()<gateDeadline)await new Promise(resolve=>setTimeout(resolve,0));
            if(!releaseRootRefresh)throw new Error('restore did not start the held root refresh');
            releaseHeldRootRefresh();
          }
          const expansionRow=useRestore
            ?()=>visibleTree.querySelector(`.file-tree-row[data-path="${bulk}"]`)
            :()=>visibleRow;
          const deadline=performance.now()+5000;
          let children=null;
          while(!children&&performance.now()<deadline){children=childContainerForRow(expansionRow(),bulk);await new Promise(resolve=>setTimeout(resolve,0));}
          if(!children)throw new Error(`expansion did not create a child wrapper: ${JSON.stringify({capturedConnected:capturedRow?.isConnected,visibleRows:visibleTree?[...visibleTree.querySelectorAll(`.file-tree-row[data-path="${bulk}"]`)].length:0})}`);
          while((children.querySelectorAll('.file-tree-row[data-path]').length===0||children.querySelectorAll('.file-tree-row[data-path]').length>=entries.length)&&performance.now()<deadline)await new Promise(resolve=>setTimeout(resolve,0));
          const partial=children.querySelectorAll('.file-tree-row[data-path]').length;
          if(partial===0||partial>=entries.length)throw new Error(`render was not partially yielded: ${partial}`);
          fileExplorerSyncState.generation+=1;
          await expansion;
          done({partial,capturedConnected:capturedRow?.isConnected,visibleTree:visibleTree?.id||'',rows:liveDirectoryRows(bulk,null).map(row=>({tree:row.closest('.file-explorer-tree-panel')?.id,expanded:row.getAttribute('aria-expanded'),loading:row.classList.contains('loading-children'),children:childContainerForRow(row,bulk)?.querySelectorAll('.file-tree-row[data-path]').length||0,wrapper:Boolean(childContainerForRow(row,bulk))})),renders:renders.map(({owner,...render})=>render),pending:fileExplorerPendingExpansions.has(bulk),expanded:fileExplorerExpanded.has(bulk)});
        } finally {
          releaseHeldRootRefresh();
          fetchDirectory=originalFetch;
          renderTreeChildren=originalRender;
          secondary.remove();
        }
      })().catch(error=>done({error:String(error?.stack||error)}));
    """, restore)
    assert 'error' not in result, result
    assert 0 < result['partial'] < 1200, result
    assert result['capturedConnected'] is (not restore), result
    assert result['pending'] is False and result['expanded'] is restore, result
    assert len(result['rows']) >= 2 and all(
        row['expanded'] == 'false' and row['loading'] is False and not row['wrapper']
        for row in result['rows']
    ), result


def test_finder_bulk_failure_settlement_indexes_rows_and_publishes_once(browser, tmp_path):
    root = '/home/test'
    paths = [f'{root}/first', f'{root}/second']
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        fs_entries={root: [{'name': 'first', 'kind': 'dir'}, {'name': 'second', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof settleFileExplorerDirectoryFailures === 'function' && arguments[0].every(path => liveDirectoryRows(path, null).length > 0)",
        paths,
    ))
    result = browser.execute_async_script("""
      const done=arguments[arguments.length-1], paths=arguments[0];
      const original={remember:rememberFileExplorerSyncExpandedState,url:refreshLayoutUrlStateSoon,watches:syncServerWatchRoots};
      const calls={remember:0,url:0,watches:0};
      rememberFileExplorerSyncExpandedState=()=>{calls.remember+=1;};
      refreshLayoutUrlStateSoon=()=>{calls.url+=1;};
      syncServerWatchRoots=()=>{calls.watches+=1;};
      (async()=>{
        try {
          for(const path of paths){
                fileExplorerExpanded.add(path);
                fileExplorerPendingExpansions.add(path);
                markFileExplorerDirectoryDemandNegative(path,503);
          }
          await settleFileExplorerDirectoryFailures(new Map(paths.map(path=>[path,0])),()=>true);
          done({calls,rows:paths.map(path=>({path,rows:liveDirectoryRows(path,null).map(row=>({expanded:row.getAttribute('aria-expanded'),loading:row.classList.contains('loading-children'),error:childContainerForRow(row,path)?.querySelector('[role="status"]')?.textContent||''})),pending:fileExplorerPendingExpansions.has(path)}))});
        } finally {
          rememberFileExplorerSyncExpandedState=original.remember;
          refreshLayoutUrlStateSoon=original.url;
          syncServerWatchRoots=original.watches;
        }
      })().catch(error=>done({error:String(error?.stack||error)}));
    """, paths)
    assert 'error' not in result, result
    assert result['calls'] == {'remember': 1, 'url': 1, 'watches': 1}, result
    assert all(
        not item['pending'] and item['rows'] and all(
            row['expanded'] == 'false' and row['loading'] is False and row['error']
            for row in item['rows']
        )
        for item in result['rows']
    ), result


certification_phase_only = certification_phase_fixture()


@pytest.mark.parametrize('restore_scope', ['all-surfaces', 'visible-publication'])
def test_finder_saved_restore_large_listing_yields_to_native_input(browser, tmp_path, restore_scope):
    _finder_saved_restore_workload(browser, tmp_path, restore_scope)


def test_finder_saved_restore_latency_certification(certification_phase_only, browser, tmp_path):
    calibration = run_browser_latency_calibration(browser)
    qualification = merged_qualification(certification_phase_only, browser_calibration_qualification(calibration))
    for restore_scope in ('all-surfaces', 'visible-publication'):
        _finder_saved_restore_workload(browser, tmp_path, restore_scope, certify=qualification)
    _finder_listing_input_workload(browser, tmp_path, certify=qualification)


def _certify_finder_frames(samples, qualification, label, metrics):
    for statistic, measured, ceiling in [('p95', samples[max(0, math.ceil(len(samples) * 0.95) - 1)], 50), ('max', max(samples), 200)]:
        assert_fixed_ceiling(nodeid='finder-input-certification', label=label, raw_measured_ms=measured,
                            ceiling_ms=ceiling, qualification=qualification, statistic=statistic,
                            extra_evidence={'samples': samples, 'metrics': metrics})


def _finder_saved_restore_workload(browser, tmp_path, restore_scope, *, certify=False):
    root = '/home/test'
    bulk = f'{root}/bulk'
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={root: [{'name': 'keep.txt', 'kind': 'file'}, {'name': 'bulk', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof restoreFileExplorerExpandedPaths === 'function' && liveDirectoryRows('/home/test/bulk', null).length > 0"
    ))
    browser.execute_script(
        """
        const root = '/home/test', bulk = `${root}/bulk`;
        const restoreScope = arguments[0];
        const allTrees = fileExplorerTreeContainers();
        const surfaces = allTrees.map(tree => ({
          id:tree.id, panel:tree.closest('.panel')?.id || '',
          hidden:Boolean(tree.closest('[hidden], [aria-hidden="true"]')),
          width:tree.getBoundingClientRect().width, height:tree.getBoundingClientRect().height,
        }));
        const trees = allTrees.filter(tree => itemIsActivePaneTab(finderItemId)
          && tree.closest('.file-explorer-panel[data-file-explorer-view="finder"]'));
        if (trees.length !== 1 || !trees[0].getBoundingClientRect().width || !trees[0].getBoundingClientRect().height) {
          throw new Error(`Expected one visible Finder tree: ${JSON.stringify(surfaces)}`);
        }
        const restorationTrees = restoreScope === 'all-surfaces' ? allTrees : trees;
        const originalFetch = fetchDirectory;
        const entries = Array.from({length:4000}, (_, index) => ({name:`entry-${String(index).padStart(4,'0')}.txt`,kind:'file'}));
        fileExplorerExpanded.clear();
        invalidateFileExplorerRoots([bulk]);
        restorationTrees.forEach(tree => childContainerForRow(liveDirectoryRows(bulk, null).find(row => row.closest('.file-explorer-tree-panel') === tree), bulk)?.remove());
        const input = document.createElement('input');
        input.id = 'finder-saved-restore-input';
        input.style.cssText = 'position:fixed;left:10px;top:0;z-index:99999';
        document.body.append(input); input.focus();
        const originalSchedule = scheduleAfterFileExplorerFirstPaint;
        const state = {startSteps:fileTreeRenderStepCount, trees:restorationTrees, surfaces, input, originalFetch, originalSchedule, settled:false, events:[], paints:[], longTasks:[], fetchCalls:[], inputHandoff:false, resumeAfterInput:null, continuations:[]};
        if (restoreScope === 'visible-publication') {
          // Keep the first partial publication available until native input arrives;
          // a WebDriver poll must not have to catch a transient render slice.
          scheduleAfterFileExplorerFirstPaint = (callback, options) => {
            const rows = trees[0].querySelectorAll(`.file-tree-row[data-path^="${bulk}/"]`).length;
            if (state.resumeAfterInput || (!state.inputHandoff && rows > 0 && rows < entries.length)) {
              state.partialRows = rows;
              state.inputHandoff = true;
              state.continuations.push({callback, options});
              state.resumeAfterInput = () => {
                state.resumeAfterInput = null;
                scheduleAfterFileExplorerFirstPaint = originalSchedule;
                for (const continuation of state.continuations.splice(0)) {
                  originalSchedule(continuation.callback, continuation.options);
                }
              };
              return;
            }
            return originalSchedule(callback, options);
          };
        }
        state.longTaskObserver = new PerformanceObserver(list => state.longTasks.push(...list.getEntries().map(entry => entry.duration)));
        state.longTaskObserver.observe({type:'longtask'});
        input.addEventListener('keydown', event => {
          const rowsByTree = restorationTrees.map(tree => tree.querySelectorAll(`.file-tree-row[data-path^="${bulk}/"]`).length);
          const sample = {trusted:event.isTrusted, rows:Math.min(...rowsByTree), pending:fileExplorerPendingExpansions.has(bulk)};
          state.events.push(sample);
          const started = performance.now();
          requestAnimationFrame(() => state.paints.push(performance.now() - started));
          if (event.isTrusted) state.resumeAfterInput?.();
        });
        fetchDirectory = (path, options = {}) => {
          state.fetchCalls.push(path);
          return path === bulk ? Promise.resolve(entries) : originalFetch(path, options);
        };
        const observer = new MutationObserver(() => {
          const rows = trees[0].querySelectorAll(`.file-tree-row[data-path^="${bulk}/"]`).length;
          if (rows > 0 && rows < entries.length) { state.partialRows = rows; observer.disconnect(); }
        });
        observer.observe(trees[0], {childList:true, subtree:true});
        state.observer = observer;
        window.__finderSavedRestore = state;
        const restore = restoreScope === 'all-surfaces'
          ? restoreFileExplorerExpandedPaths([bulk], root)
          : restoreFileExplorerExpandedPaths([bulk], root, {containers:restorationTrees});
        state.promise = restore.then(() => {state.settled = true;}, error => {state.error = String(error); state.settled = true;});
        """,
        restore_scope,
    )
    try:
        if restore_scope == 'visible-publication':
            try:
                WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
                    "const state=window.__finderSavedRestore; return state.inputHandoff && state.resumeAfterInput && state.partialRows > 0 && state.partialRows < 4000 && !state.settled;"
                ))
            except TimeoutException as error:
                state = browser.execute_script(
                    "const state=window.__finderSavedRestore; return {partialRows:state.partialRows,settled:state.settled,error:state.error,fetchCalls:state.fetchCalls,rows:state.trees.map(tree=>tree.querySelectorAll('.file-tree-row[data-path^=\"/home/test/bulk/\"]').length)};"
                )
                raise AssertionError(state) from error
        input_element = browser.find_element(By.ID, 'finder-saved-restore-input')
        native_text = 'responsiveresponsiveresponsive'
        for character in native_text:
            input_element.send_keys(character)
            browser.execute_async_script('const done = arguments[arguments.length-1]; requestAnimationFrame(() => requestAnimationFrame(done));')
        metrics = browser.execute_script(
            "const state = window.__finderSavedRestore; return {surfaces:state.surfaces,value:state.input.value,events:state.events,paints:state.paints,longTasks:state.longTasks,settled:state.settled,fetchCalls:state.fetchCalls,treeRows:state.trees.map(tree=>tree.querySelectorAll('.file-tree-row[data-path^=\"/home/test/bulk/\"]').length)};"
        )
        ordered = sorted(metrics['paints'])
        p95 = ordered[max(0, math.ceil(len(ordered) * 0.95) - 1)]
        long_tasks_over_200ms = [duration for duration in metrics['longTasks'] if duration > 200]
        print('Finder saved restore input latency:', {'samples': len(ordered), 'p95_ms': p95, 'max_ms': max(ordered), 'long_tasks_over_200ms': long_tasks_over_200ms})
        assert metrics['value'] == native_text, metrics
        assert any(
            event['trusted'] and event['pending'] and event['rows'] < 4000
            and (restore_scope == 'all-surfaces' or event['rows'] > 0)
            for event in metrics['events']
        ), metrics
        assert len(ordered) >= 30, metrics
        assert metrics['fetchCalls'].count(bulk) <= len(metrics['treeRows']), metrics
        write_latency_evidence(nodeid='finder-saved-restore', label=restore_scope, payload={'certification': certify, 'metrics': metrics})
        if certify:
            _certify_finder_frames(ordered, certify, restore_scope, metrics)
        final = browser.execute_async_script(
            "const done = arguments[arguments.length-1], state = window.__finderSavedRestore; state.promise.then(() => done({steps:fileTreeRenderStepCount-state.startSteps,error:state.error || null,rows:state.trees.map(tree => tree.querySelectorAll('.file-tree-row[data-path^=\"/home/test/bulk/\"]').length),surfaces:state.trees.map(tree=>({id:tree.id,connected:tree.isConnected,parentRows:tree.querySelectorAll('.file-tree-row[data-path=\"/home/test/bulk\"]').length,childContainers:tree.querySelectorAll('.file-tree-children[data-parent=\"/home/test/bulk\"]').length})),pending:[...fileExplorerPendingExpansions],loading:[...document.querySelectorAll('.file-tree-row.loading-children')].map(row => row.dataset.path),expanded:fileExplorerExpanded.has('/home/test/bulk')}));"
        )
        assert final['steps'] <= 4000 * 200 * len(final['rows']), final
        assert final['error'] is None and final['rows'] and all(count == 4000 for count in final['rows']), json.dumps(final, sort_keys=True)
        assert '/home/test/bulk' not in final['pending'] and final['loading'] == [] and final['expanded'], final
    finally:
        browser.execute_script(
            "const state = window.__finderSavedRestore; if (state) {fetchDirectory=state.originalFetch; scheduleAfterFileExplorerFirstPaint=state.originalSchedule; state.resumeAfterInput?.(); state.observer.disconnect(); state.longTaskObserver.disconnect(); state.input.remove(); delete window.__finderSavedRestore;}"
        )


def test_sync_descendant_listing_failure_shows_error_and_settles_expansion(browser, tmp_path):
    root = '/home/test'
    denied = f'{root}/denied'
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={root: [{'name': 'denied', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof syncFileExplorerRootToPlan === 'function' && liveDirectoryRows('/home/test/denied', null).length > 0"
    ))
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length-1], root = '/home/test', denied = `${root}/denied`;
        const originalFetch = fetchDirectory;
        fileExplorerRootMode = 'sync';
        setFileExplorerVisibleSyncTarget('1', root);
        fileExplorerExpanded.clear();
        fetchDirectory = (path, options = {}) => {
          if (path === denied) {
            setFileExplorerListError(path, new Error('fixture permission denied'), 403);
            return Promise.resolve(null);
          }
          return originalFetch(path, options);
        };
        syncFileExplorerRootToPlan({session:'1',root,expandPaths:[denied],affectedDirs:[root,denied]}, '1', {force:true})
          .then(result => {
            const row = liveDirectoryRows(denied, null)[0];
            const status = childContainerForRow(row, denied)?.querySelector('[role="status"]');
            done({result,expanded:row?.getAttribute('aria-expanded'),loading:row?.classList.contains('loading-children'),status:status?.textContent || '',remembered:fileExplorerExpanded.has(denied),pending:fileExplorerPendingExpansions.has(denied)});
              }, error => done({error:String(error)}))
          .finally(() => {fetchDirectory = originalFetch;});
        """
    )
    assert 'error' not in metrics, metrics
    assert metrics['expanded'] == 'false' and metrics['loading'] is False, metrics
    assert 'permission denied' in metrics['status'] and metrics['remembered'] is False and metrics['pending'] is False, metrics


@pytest.mark.parametrize('status', [400, 404], ids=['not-directory', 'not-found'])
def test_manual_terminal_listing_failure_settles_expansion_row(browser, tmp_path, status):
    root = '/home/test'
    denied = f'{root}/denied'
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={root: [{'name': 'denied', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof expandDirectoryRow === 'function' && liveDirectoryRows('/home/test/denied', null).length > 0"
    ))
    browser.execute_script(
        """
        const status = arguments[0];
        const denied = '/home/test/denied';
        const originalFetchDirectory = fetchDirectory;
        const secondary = document.createElement('div');
        secondary.className = 'file-explorer-tree-panel';
        secondary.id = 'finder-terminal-failure-secondary-tree';
        document.body.append(secondary);
        renderTreeChildren(secondary, '/home/test', [{name: 'denied', kind: 'dir'}], 0, {view: 'finder'});
        fetchDirectory = (path, options = {}) => {
          if (path !== denied) return originalFetchDirectory(path, options);
          const payload = status === 400
            ? {error: 'not a directory', user_message: {key: 'fs.error.notDirectory', params: {path: denied}, fallback: 'not a directory'}}
            : {error: 'path not found', user_message: {key: 'common.pathNotFound', params: {path: denied}, fallback: 'path not found'}};
          const error = Object.assign(new Error(payload.error), {status, payload});
          handleFileExplorerDirectoryListFailure(path, error, status);
          return Promise.reject(error);
        };
        window.__finderTerminalFailureFetchDirectory = originalFetchDirectory;
        window.__finderTerminalFailureSecondary = secondary;
        """,
        status,
    )
    try:
        row = browser.find_element(By.CSS_SELECTOR, '#panel-__finder__ .file-tree-row[data-path="/home/test/denied"]')
        row.click()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return liveDirectoryRows('/home/test/denied', null).length === 2 && liveDirectoryRows('/home/test/denied', null).every(row => row.classList.contains('loading-children') === false && childContainerForRow(row,'/home/test/denied')?.querySelector('[role=status]')) && fileExplorerPendingExpansions.has('/home/test/denied') === false;"
        ))
        browser.execute_async_script("""
          const done=arguments[arguments.length-1];
          const containers = [...new Set(liveDirectoryRows('/home/test/denied', null).map(row => row.parentElement))];
          Promise.all(containers.map(container => renderTreeChildren(
            container,'/home/test',[{name:'denied',kind:'dir'}],0,{view:'finder',yieldToInput:true},
          ))).then(()=>done(true),error=>done({error:String(error)}));
        """)
        state = browser.execute_script(
            "const rows = liveDirectoryRows('/home/test/denied', null); return {rows:rows.map(row => ({expanded:row.getAttribute('aria-expanded'),loading:row.classList.contains('loading-children'),error:childContainerForRow(row, '/home/test/denied')?.querySelector('[role=\"status\"]')?.textContent || ''})),pending:fileExplorerPendingExpansions.has('/home/test/denied')};"
        )
        assert state['pending'] is False and len(state['rows']) == 2, state
        assert all(row['expanded'] == 'false' and row['loading'] is False and row['error'] for row in state['rows']), state
    finally:
        browser.execute_script(
            "if (window.__finderTerminalFailureFetchDirectory) {fetchDirectory = window.__finderTerminalFailureFetchDirectory; delete window.__finderTerminalFailureFetchDirectory;} window.__finderTerminalFailureSecondary?.remove(); delete window.__finderTerminalFailureSecondary;"
        )


def test_finder_listing_deadline_settles_all_surface_rows(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={'/home/test': [{'name': 'slow', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof expandDirectoryRow === 'function' && liveDirectoryRows('/home/test/slow', null).length > 0"
    ))
    browser.execute_script(
        """
        const slow = '/home/test/slow';
        const originalFetchDirectory = fetchDirectory;
        const directoryCalls = [];
        const secondary = document.createElement('div');
        secondary.className = 'file-explorer-tree-panel';
        secondary.id = 'finder-deadline-secondary-tree';
        document.body.append(secondary);
        renderTreeChildren(secondary, '/home/test', [{name: 'slow', kind: 'dir'}], 0, {view: 'finder'});
        fetchDirectory = (path, options = {}) => path !== slow
          ? originalFetchDirectory(path, options)
          : (directoryCalls.push(path), promiseWithDeadline(new Promise(() => {}), 20, 'Finder listing fixture'));
        window.__finderDeadlineFixture = {originalFetchDirectory, secondary, directoryCalls};
        """
    )
    try:
        browser.find_element(By.CSS_SELECTOR, '#panel-__finder__ .file-tree-row[data-path="/home/test/slow"]').click()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return liveDirectoryRows('/home/test/slow', null).length === 2 && liveDirectoryRows('/home/test/slow', null).every(row => row.classList.contains('loading-children') === false && childContainerForRow(row, '/home/test/slow')?.querySelector('[role=status]')) && fileExplorerPendingExpansions.has('/home/test/slow') === false;"
        ))
        state = browser.execute_script(
            "const state=window.__finderDeadlineFixture; const rows = liveDirectoryRows('/home/test/slow', null); return {rows: rows.map(row => ({expanded: row.getAttribute('aria-expanded'), loading: row.classList.contains('loading-children'), error: childContainerForRow(row, '/home/test/slow')?.querySelector('[role=\"status\"]')?.textContent || ''})), pending: fileExplorerPendingExpansions.has('/home/test/slow'), directoryCalls:state.directoryCalls};"
        )
        assert state['pending'] is False and len(state['rows']) == 2, state
        assert state['directoryCalls'] == ['/home/test/slow'], state
        assert all(row['expanded'] == 'false' and row['loading'] is False and row['error'] for row in state['rows']), state
    finally:
        browser.execute_script(
            "if (window.__finderDeadlineFixture) {fetchDirectory=window.__finderDeadlineFixture.originalFetchDirectory; window.__finderDeadlineFixture.secondary.remove(); delete window.__finderDeadlineFixture;}"
        )


def test_finder_large_listing_publishes_between_native_input_and_wheel(browser, tmp_path):
    _finder_listing_input_workload(browser, tmp_path)


def _finder_listing_input_workload(browser, tmp_path, *, certify=False):
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        fs_entries={'/home/test': [{'name': '000-keep.txt', 'kind': 'file'}, {'name': 'bulk', 'kind': 'dir'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof syncFileExplorerRootToPlan === 'function' && document.querySelector('.panel.file-explorer-panel .file-tree-row[data-path=\"/home/test/000-keep.txt\"]') !== null"
    ))
    try:
        first = browser.execute_async_script(
            """
            const done = arguments[arguments.length-1], root = '/home/test', bulk = `${root}/bulk`;
            const tree = document.querySelector('.panel.file-explorer-panel .file-explorer-tree-panel');
            const originalFetch = fetchDirectory;
            const entries = Array.from({length:4000}, (_, index) => ({name:`entry-${String(index).padStart(4,'0')}.txt`,kind:'file'}));
            const state = {startSteps:fileTreeRenderStepCount, tree, originalFetch, count:() => tree.querySelectorAll(`.file-tree-row[data-path^="${bulk}/"]`).length,
              inputEvents:[], nextPaintMs:[], longTasks:[], rowsObserved:0, settled:false, keep:tree.querySelector('[data-path="/home/test/000-keep.txt"]')};
            state.longTaskObserver = new PerformanceObserver(list => {
              state.longTasks.push(...list.getEntries().map(entry => ({duration:entry.duration, startTime:entry.startTime})));
            });
            state.longTaskObserver.observe({type:'longtask'});
            const input = document.createElement('input'); input.id = 'finder-bounded-input';
            input.style.cssText = 'position:fixed;left:10px;top:0;z-index:99999';
            document.body.append(input); input.focus(); state.input = input;
            input.addEventListener('keydown', event => {
              const sample = {key:event.key, rows:state.rowsObserved, settled:state.settled, trusted:event.isTrusted, nextPaintMs:null};
              state.inputEvents.push(sample);
              const started = performance.now();
              requestAnimationFrame(() => {
                sample.nextPaintMs = performance.now() - started;
                state.nextPaintMs.push(sample.nextPaintMs);
              });
            });
            fileExplorerRootMode = 'sync';
            setFileExplorerVisibleSyncTarget('1', root);
            selectFileTreePath('/home/test/000-keep.txt');
            rememberFileExplorerSyncExpandedState('1', root);
            fetchDirectory = async (path, options) => path === bulk ? entries : originalFetch(path, options);
            const observer = new MutationObserver(() => {
              const rows = state.count();
              state.rowsObserved = rows;
              if (rows > 0) {observer.disconnect(); done({rows});}
            });
            state.observer = observer; observer.observe(tree, {childList:true,subtree:true});
            window.__finderBoundedInput = state;
            state.promise = syncFileExplorerRootToPlan({session:'1',root,expandPaths:[bulk],affectedDirs:[root,bulk]}, '1', {force:true})
              .then(() => {state.settled = true;}, error => {state.error = String(error); state.settled = true; observer.disconnect(); done({error:state.error});});
            """
        )
        assert 'error' not in first and 0 < first['rows'] < 4000, first
        input_element = browser.find_element(By.ID, 'finder-bounded-input')
        native_text = 'responsiveresponsiveresponsive'
        for character in native_text:
            input_element.send_keys(character)
            browser.execute_async_script(
                'const done = arguments[arguments.length-1]; requestAnimationFrame(() => requestAnimationFrame(done));'
            )
        input_state = browser.execute_script(
            'const state = window.__finderBoundedInput; return {events:state.inputEvents, nextPaintMs:state.nextPaintMs, longTasks:state.longTasks, value:state.input.value};'
        )
        assert input_state['value'] == native_text, input_state
        assert any(event['rows'] < 4000 and not event['settled'] and event['trusted'] for event in input_state['events']), input_state
        assert len(input_state['nextPaintMs']) == len(input_state['events']), input_state
        ordered = sorted(input_state['nextPaintMs'])
        p95 = ordered[max(0, math.ceil(len(ordered) * 0.95) - 1)]
        long_tasks_over_200ms = [task for task in input_state['longTasks'] if task['duration'] > 200]
        print('Finder restore input latency:', {'samples': len(ordered), 'p95_ms': p95, 'max_ms': max(ordered), 'long_tasks_over_200ms': long_tasks_over_200ms})
        assert len(ordered) >= 30, input_state
        write_latency_evidence(nodeid='finder-listing-input', label='native-input', payload={'certification': certify, 'metrics': input_state})
        if certify:
            _certify_finder_frames(ordered, certify, 'listing-input', input_state)
        tree = browser.find_element(By.CSS_SELECTOR, '.panel.file-explorer-panel .file-explorer-tree-panel')
        ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(tree), 0, 120).perform()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return window.__finderBoundedInput.tree.scrollTop > 0'))
        scroll_after_wheel = browser.execute_script('return window.__finderBoundedInput.tree.scrollTop')
        final = browser.execute_async_script(
            """
            const done = arguments[arguments.length-1], state = window.__finderBoundedInput;
            const invalidContainers = [...state.tree.querySelectorAll('.file-tree-children[data-parent]')]
              .filter(children => children.previousElementSibling?.dataset.path !== children.dataset.parent)
              .map(children => children.dataset.parent);
            state.promise.then(() => done({steps:fileTreeRenderStepCount-state.startSteps,error:state.error,rows:state.count(),scroll:state.tree.scrollTop,invalidContainers,
              paths:[...state.tree.querySelectorAll('.file-tree-row[data-path^="/home/test/bulk/"]')].map(row => row.dataset.path),
              keepIdentity:state.keep === state.tree.querySelector('[data-path="/home/test/000-keep.txt"]'),
              replacementIdentity:state.replacement === state.tree.querySelector('[data-path="/home/test/bulk/replacement.txt"]'),
              otherTreeRows:fileExplorerTree.querySelectorAll('.file-tree-row[data-path^="/home/test/bulk/"]').length,
              selected:fileExplorerSelectedPaths.has('/home/test/000-keep.txt'),value:state.input.value,invalidContainers}));
            """
        )
        assert final['steps'] <= 4000 * 200 * 2, final
        assert final['error'] is None and final['rows'] == 4000, final
        assert not final['invalidContainers'], final['invalidContainers']
        assert final['paths'] == [f'/home/test/bulk/entry-{index:04d}.txt' for index in range(4000)]
        assert final['otherTreeRows'] == 4000, final
        assert final['scroll'] == scroll_after_wheel and scroll_after_wheel > 0, final
        assert final['keepIdentity'] and final['selected'] and final['value'] == native_text, final
    except TimeoutException as error:
        diagnostic = browser.execute_script("""
          const state = window.__finderBoundedInput;
          return {settled:state?.settled, error:state?.error, rows:state?.count(), observed:state?.rowsObserved,
            steps:fileTreeRenderStepCount, history:fileTreeRenderHistory.slice(-12),
            sync:{generation:fileExplorerSyncState.generation, signature:fileExplorerSyncState.inFlightSignature},
            visibility:document.visibilityState, inputCount:state?.inputEvents.length};
        """)
        message = f"Finder publication timed out: {json.dumps(diagnostic, default=str)}"
        # Publication paces rows by animation frame, so a busy host can stretch a correct render past
        # the WebDriver script timeout. Only a render that is still advancing is a timing miss.
        try:
            WebDriverWait(browser, 2).until(lambda driver: driver.execute_script(
                'return fileTreeRenderStepCount') != diagnostic.get('steps'))
            advancing = diagnostic.get('error') is None
        except TimeoutException:
            advancing = False
        if advancing:
            assert_timing(False, message)
        raise AssertionError(message) from error
    finally:
        browser.execute_script(
            "const state = window.__finderBoundedInput; if (state) {cancelPendingFileExplorerActiveSync(); fetchDirectory=state.originalFetch; state.observer.disconnect(); state.longTaskObserver.disconnect(); state.input.remove(); delete window.__finderBoundedInput;}"
        )


def test_finder_async_scroll_restore_preserves_clamps_and_native_gestures(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path)
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof captureFileExplorerScrollPositions === 'function'"
    ))
    owner = None
    try:
        clamp = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            (async () => {
              const owner = document.createElement('div');
              owner.id = 'finder-native-scroll-owner-fixture';
              owner.className = 'file-explorer-tree-panel';
              owner.style.cssText = 'position:fixed;left:50px;top:50px;width:250px;height:200px;overflow:scroll;z-index:99999;background:var(--panel);scrollbar-width:auto';
              const content = document.createElement('div');
              content.style.cssText = 'height:50000px;width:100px';
              owner.append(content);
              document.body.append(owner);
              const capture = () => captureFileExplorerScrollPositions().filter(record => record.element === owner);
              window.__finderNativeScrollOwnerFixture = {owner, capture};
              owner.scrollTop = 300;
              const records = capture();
              content.style.height = '220px';
              await new Promise(requestAnimationFrame);
              const clamped = owner.scrollTop;
              content.style.height = '50000px';
              await new Promise(requestAnimationFrame);
              restoreFileExplorerScrollPositions(records);
              await new Promise(requestAnimationFrame);
              done({clamped, restored: owner.scrollTop});
            })().catch(error => done({error: String(error)}));
            """
        )
        assert "error" not in clamp, clamp
        assert 0 <= clamp["clamped"] < 300 and clamp["restored"] == 300, clamp
        owner = browser.find_element(By.ID, "finder-native-scroll-owner-fixture")
        browser.execute_script(
            """
            const state = window.__finderNativeScrollOwnerFixture;
            state.owner.addEventListener('wheel', () => {state.records = state.capture();}, {once: true});
            """
        )
        ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(owner), 0, 140).perform()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return window.__finderNativeScrollOwnerFixture.owner.scrollTop > 300"
        ))
        wheel = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1], state = window.__finderNativeScrollOwnerFixture;
            const captured = state.records[0].position.top, before = state.owner.scrollTop;
            restoreFileExplorerScrollPositions(state.records);
            requestAnimationFrame(() => done({captured, before, after: state.owner.scrollTop}));
            """
        )
        assert wheel["before"] > wheel["captured"] and wheel["after"] == wheel["before"], wheel
        # A stationary track press keeps scrolling without pointermove events. Its ownership
        # must survive longer than the recent-input window, until the pointer is released.
        browser.execute_script("window.__finderNativeScrollOwnerFixture.owner.scrollTop = 300")
        ActionChains(browser).move_to_element_with_offset(owner, 122, 72).click_and_hold().perform()
        held = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1], state = window.__finderNativeScrollOwnerFixture;
            setTimeout(() => {
              const captured = state.owner.scrollTop, records = state.capture();
              setTimeout(() => {
                const before = state.owner.scrollTop;
                restoreFileExplorerScrollPositions(records);
                requestAnimationFrame(() => done({captured, before, after: state.owner.scrollTop}));
              }, 400);
            }, previewScrollRecentOwnershipMs + 300);
            """
        )
        assert held["before"] > held["captured"] and held["after"] >= held["before"], held
    finally:
        if owner is not None:
            ActionChains(browser).release().perform()
        browser.execute_script(
            """
            window.__finderNativeScrollOwnerFixture?.owner.remove();
            delete window.__finderNativeScrollOwnerFixture;
            """
        )


def test_finder_sync_cursor_preserves_native_wheel_before_late_row_mount(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path)
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof syncFileExplorerTreeActiveDescendant === 'function'"
    ))
    try:
        browser.execute_script(
            """
            const owner = document.createElement('div');
            owner.id = 'finder-cursor-wheel-fixture';
            owner.className = 'file-explorer-tree-panel';
            owner.style.cssText = 'position:fixed;left:50px;top:50px;width:250px;height:200px;overflow:scroll;z-index:99999;background:var(--panel)';
            const content = document.createElement('div');
            content.style.height = '5000px';
            owner.append(content); document.body.append(owner);
            window.__finderCursorWheel = {owner, content, scrollOwner: createInputOwnedDeferredElementScrollOwner(owner)};
            """
        )
        owner = browser.find_element(By.ID, 'finder-cursor-wheel-fixture')
        ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(owner), 0, 480).perform()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return window.__finderCursorWheel.owner.scrollTop > 0"
        ))
        result = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1], state = window.__finderCursorWheel;
            const before = state.owner.scrollTop;
            const row = document.createElement('div');
            row.className = 'file-tree-row kind-file'; row.dataset.path = '/repo/late.txt';
            row.dataset.kind = 'file'; row.textContent = 'late.txt'; row.style.height = '24px';
            state.content.prepend(row);
            syncFileExplorerTreeActiveDescendant('/repo/late.txt', {progressive:true, scrollOwner:state.scrollOwner});
            requestAnimationFrame(() => done({before, after:state.owner.scrollTop, active:state.owner.getAttribute('aria-activedescendant'), rowId:row.id}));
            """
        )
        assert result['after'] == result['before'], result
        assert result['active'] == result['rowId'] and result['rowId'], result
        browser.execute_script(
            """
            const state = window.__finderCursorWheel, replacement = state.owner.cloneNode(true);
            replacement.removeAttribute('aria-activedescendant');
            state.owner.replaceWith(replacement); state.owner = replacement;
            """
        )
        owner = browser.find_element(By.ID, 'finder-cursor-wheel-fixture')
        ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(owner), 0, 480).perform()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return window.__finderCursorWheel.owner.scrollTop > 0"
        ))
        replacement = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1], state = window.__finderCursorWheel;
            const before = state.owner.scrollTop;
            syncFileExplorerTreeActiveDescendant('/repo/late.txt', {progressive:true, scrollOwner:state.scrollOwner});
            requestAnimationFrame(() => done({before, after:state.owner.scrollTop}));
            """
        )
        assert replacement['after'] == replacement['before'], replacement
    finally:
        browser.execute_script("window.__finderCursorWheel?.owner.remove(); delete window.__finderCursorWheel;")


def test_finder_parent_collapse_converges_all_surfaces_before_reexpand(browser, tmp_path):
    fs_entries = {
        "/home/test": [{"name": "dev", "kind": "dir"}],
        "/home/test/dev": [{"name": "ai-config", "kind": "dir"}],
        "/home/test/dev/ai-config": [{"name": "CLAUDE.md", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        fs_entries=fs_entries,
    )
    opened = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        openFileExplorerAt('/home/test', {user: true})
          .then(result => done({result}))
          .catch(error => done({error: String(error)}));
        """
    )
    assert opened == {"result": True}, opened
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const rows = liveDirectoryRows('/home/test/dev', null);
            return rows.length === 2 && rows.every(row => row.getAttribute('aria-expanded') === 'false');
            """
        )
    )

    browser.find_element(By.CSS_SELECTOR, '#panel-__finder__ .file-tree-row[data-path="/home/test/dev"]').click()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const rows = liveDirectoryRows('/home/test/dev', null);
            return rows.length === 2 && rows.every(row => (
              row.getAttribute('aria-expanded') === 'true'
              && childContainerForRow(row, '/home/test/dev') !== null
            ));
            """
        )
    )
    browser.find_element(By.CSS_SELECTOR, '#panel-__finder__ .file-tree-row[data-path="/home/test/dev/ai-config"]').click()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const rows = liveDirectoryRows('/home/test/dev/ai-config', null);
            return rows.length === 2 && rows.every(row => (
              row.getAttribute('aria-expanded') === 'true'
              && childContainerForRow(row, '/home/test/dev/ai-config') !== null
            ));
            """
        )
    )

    browser.find_element(By.CSS_SELECTOR, '#panel-__finder__ .file-tree-row[data-path="/home/test/dev"]').click()
    # The click's own activation is intentionally deferred by one macrotask (see
    # scheduleFileTreeRowActivation in 40_file_explorer_files.js -- the deferral lets a
    # same-gesture contextmenu cancel it first, a documented, load-bearing behavior this
    # fix does not touch). A bare synchronous read here would race that deferred tick,
    # exactly like the two preceding expand assertions above already wait for their own
    # async settling instead of reading immediately. This waits for the complete
    # collapsed state -- both rows, both stores -- then captures the SAME state the
    # assertion below already expected; no invariant is relaxed, only correctly timed.
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const rows = liveDirectoryRows('/home/test/dev', null);
            return rows.length === 2
              && rows.every(row => (
                row.getAttribute('aria-expanded') === 'false'
                && childContainerForRow(row, '/home/test/dev') === null
              ))
              && !fileExplorerExpanded.has('/home/test/dev')
              && fileExplorerPendingExpansions.size === 0;
            """
        )
    )
    collapsed = browser.execute_script(
        """
        const rows = liveDirectoryRows('/home/test/dev', null);
        return {
          surfaces: rows.map(row => ({
            expanded: row.getAttribute('aria-expanded'),
            hasChildren: childContainerForRow(row, '/home/test/dev') !== null,
          })),
          expandedPaths: Array.from(fileExplorerExpanded).sort(),
          pendingPaths: Array.from(fileExplorerPendingExpansions).sort(),
        };
        """
    )
    assert collapsed == {
        "surfaces": [
            {"expanded": "false", "hasChildren": False},
            {"expanded": "false", "hasChildren": False},
        ],
        "expandedPaths": ["/home/test/dev/ai-config"],
        "pendingPaths": [],
    }

    browser.find_element(By.CSS_SELECTOR, '#panel-__finder__ .file-tree-row[data-path="/home/test/dev"]').click()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const rows = liveDirectoryRows('/home/test/dev', null);
            return rows.length === 2
              && rows.every(row => (
                row.getAttribute('aria-expanded') === 'true'
                && childContainerForRow(row, '/home/test/dev') !== null
              ))
              && fileExplorerPendingExpansions.size === 0;
            """
        )
    )


@pytest.mark.parametrize("include_root_listing", [True, False], ids=["with-root", "without-root"])
def test_finder_reloaded_expansion_stops_spinning_after_failed_directory_push(browser, tmp_path, include_root_listing):
    root_entries = [{"name": "bin", "kind": "dir"}]
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        fs_entries={"/home/test": root_entries, "/home/test/bin": [{"name": "tool", "kind": "file"}]},
    )
    assert browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        openFileExplorerAt('/home/test', {user: true})
          .then(result => done({result}))
          .catch(error => done({error: String(error)}));
        """
    ) == {"result": True}
    selector = '#panel-__finder__ .file-tree-row[data-path="/home/test/bin"]'
    WebDriverWait(browser, 5).until(lambda driver: driver.find_element(By.CSS_SELECTOR, selector))
    browser.find_element(By.CSS_SELECTOR, selector).click()
    WebDriverWait(browser, 5).until(
        lambda driver: browser.execute_script(
            "return document.querySelector(arguments[0])?.getAttribute('aria-expanded') === 'true' && fileExplorerExpanded.has('/home/test/bin');",
            selector,
        )
    )
    WebDriverWait(browser, 5).until(
        lambda driver: browser.execute_script(
            "const state = JSON.parse(new URLSearchParams(location.search).get('state') || '{}'); return state.finder?.expanded?.includes('/home/test/bin') === true;"
        )
    )

    browser.refresh()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return typeof refreshFileExplorerFromPush === 'function' && document.querySelector(arguments[0]) !== null;",
            selector,
        )
    )
    WebDriverWait(browser, 5).until(
        lambda driver: browser.execute_script(
            "return document.querySelector(arguments[0])?.getAttribute('aria-expanded') === 'true';",
            selector,
        )
    )
    browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const includeRootListing = arguments[0];
        const directories = [{path: '/home/test/bin', ok: false, status: 403, error: 'permission denied'}];
        if (includeRootListing) {
          directories.unshift({path: '/home/test', ok: true, status: 200, data: {path: '/home/test', entries: [{name: 'bin', kind: 'dir'}]}});
        } else {
          // A mounted tree can outlive the bounded directory cache's root record.
          fileExplorerFsResourceRecords.delete(fileExplorerFsBatchKey('list', '/home/test'));
        }
        refreshFileExplorerFromPush({
          mode: 'full',
          token: 'reload-failed-child-listing',
          directories,
        }).then(() => done(null)).catch(error => done(String(error)));
        """,
        include_root_listing,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: browser.execute_script(
            "const row = document.querySelector(arguments[0]); return row?.getAttribute('aria-expanded') === 'false' && row.classList.contains('loading-children') === false && childContainerForRow(row, '/home/test/bin')?.querySelector('[role=status]') !== null;",
            selector,
        )
    )
    WebDriverWait(browser, 5).until(
        lambda driver: browser.execute_script(
            "const state = JSON.parse(new URLSearchParams(location.search).get('state') || '{}'); return state.finder?.expanded?.includes('/home/test/bin') !== true;"
        )
    )
    state = browser.execute_script(
        "const row = document.querySelector(arguments[0]); const status = childContainerForRow(row, '/home/test/bin')?.querySelector('[role=status]'); const layout = JSON.parse(new URLSearchParams(location.search).get('state') || '{}'); return {expanded: row?.getAttribute('aria-expanded'), status: status?.textContent || '', restored: layout.finder?.expanded?.includes('/home/test/bin') === true, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')};",
        selector,
    )
    assert state["expanded"] == "false" and state["status"] and not state["restored"], state
    assert state["errors"] == [] and state["rejections"] == [], state


def test_older_failed_filesystem_push_cannot_settle_after_newer_success(browser, tmp_path):
    selector = '#panel-__finder__ .file-tree-row[data-path="/home/test/bin"]'
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,1&layout=left&tabs=left:files',
        fs_entries={
            '/home/test': [{'name': 'bin', 'kind': 'dir'}],
            '/home/test/bin': [{'name': 'old.txt', 'kind': 'file'}],
        },
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof refreshFileExplorerFromPush === 'function' && document.querySelector(arguments[0]) !== null;",
        selector,
    ))
    browser.find_element(By.CSS_SELECTOR, selector).click()
    WebDriverWait(browser, 5).until(lambda driver: browser.execute_script(
        "return document.querySelector(arguments[0])?.getAttribute('aria-expanded') === 'true';", selector,
    ))
    result = browser.execute_async_script(
        """
        const done=arguments[arguments.length-1], root='/home/test', path=`${root}/bin`;
        const originalRefresh=refreshFileExplorerTreesInPlace;
        let releaseOld=null;
        let oldRefreshStarted=false;
        refreshFileExplorerTreesInPlace=(...args)=>{
          if (!oldRefreshStarted) {
            oldRefreshStarted=true;
            return new Promise((resolve,reject)=>{releaseOld=()=>originalRefresh(...args).then(resolve,reject);});
          }
          return originalRefresh(...args);
        };
        const cleanup=()=>{refreshFileExplorerTreesInPlace=originalRefresh;};
        (async()=>{
          const oldPush=refreshFileExplorerFromPush({token:'older-failure',directories:[
            {path:root,ok:true,status:200,data:{path:root,entries:[{name:'bin',kind:'dir'}]}},
            {path,ok:false,status:403,error:'older permission error'},
          ]});
          const deadline=performance.now()+5000;
          while(!releaseOld && performance.now()<deadline) await new Promise(requestAnimationFrame);
          if(!releaseOld) throw new Error('older push did not reach held tree publication');
          await refreshFileExplorerFromPush({token:'newer-success',directories:[
            {path:root,ok:true,status:200,data:{path:root,entries:[{name:'bin',kind:'dir'}]}},
            {path,ok:true,status:200,data:{path,entries:[{name:'new.txt',kind:'file'}]}},
          ]});
          const row=()=>document.querySelector(`[data-path="${path}"]`);
          const container=()=>childContainerForRow(row(),path);
          const afterSuccess={expanded:fileExplorerExpanded.has(path),status:container()?.querySelector('[role=status]')?.textContent||'',children:[...(container()?.querySelectorAll('.file-tree-row[data-path]')||[])].map(node=>node.dataset.path)};
          releaseOld();
          await oldPush;
          const afterOldSettlement={expanded:fileExplorerExpanded.has(path),status:container()?.querySelector('[role=status]')?.textContent||'',children:[...(container()?.querySelectorAll('.file-tree-row[data-path]')||[])].map(node=>node.dataset.path)};
          cleanup();
          done({afterSuccess,afterOldSettlement,generation:fileExplorerFsResourceRecord('list',path).record.generation,error:currentFileExplorerListError(path)});
        })().catch(error=>{cleanup();done({error:String(error)});});
        """
    )
    assert result['error'] == '', result
    assert result['afterSuccess']['expanded'] is True and '/home/test/bin/new.txt' in result['afterSuccess']['children'], result
    assert result['afterOldSettlement'] == result['afterSuccess'], result


def test_finder_mobile_second_tap_collapses_directory_instead_of_being_discarded(browser, tmp_path):
    selector = '#panel-__finder__ .file-tree-row[data-path="/home/test/dev"]'
    with trusted_touch_emulation(browser, user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1"):
        browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 1, "mobile": True})
        load_live_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=files,1&layout=left&tabs=left:files",
            grid_width=390,
            grid_height=844,
            fs_entries={
                "/home/test": [{"name": "dev", "kind": "dir"}],
                "/home/test/dev": [{"name": "note.txt", "kind": "file"}],
            },
        )
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return document.querySelector(arguments[0])", selector))
        trusted_touch_tap(browser, selector)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                "const row = document.querySelector(arguments[0]); return row?.getAttribute('aria-expanded') === 'true' && childContainerForRow(row, '/home/test/dev') !== null;",
                selector,
            )
        )
        trusted_touch_tap(browser, selector)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                "const row = document.querySelector(arguments[0]); return row?.getAttribute('aria-expanded') === 'false' && childContainerForRow(row, '/home/test/dev') === null;",
                selector,
            )
        )
        metrics = browser.execute_script(
            "const row = document.querySelector(arguments[0]); return {touchAction: getComputedStyle(row).touchAction, expanded: row.getAttribute('aria-expanded'), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')};",
            selector,
        )
    assert metrics["touchAction"] == "manipulation", metrics
    assert metrics["expanded"] == "false", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_mobile_delayed_synthetic_click_does_not_toggle_twice(browser, tmp_path):
    selector = '#panel-__finder__ .file-tree-row[data-path="/home/test/dev"]'
    with trusted_touch_emulation(browser, user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1"):
        browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 1, "mobile": True})
        load_live_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=files,1&layout=left&tabs=left:files",
            fs_entries={
                "/home/test": [{"name": "dev", "kind": "dir"}],
                "/home/test/dev": [{"name": "note.txt", "kind": "file"}],
            },
        )
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return document.querySelector(arguments[0])", selector))
        metrics = browser.execute_async_script(
            """
            const selector = arguments[0];
            const done = arguments[arguments.length - 1];
            (async () => {
              try {
                const row = document.querySelector(selector);
                const rect = row.getBoundingClientRect();
                const point = {bubbles: true, cancelable: true, pointerType: 'touch', button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
                row.dispatchEvent(new PointerEvent('pointerdown', point));
                row.dispatchEvent(new PointerEvent('pointerup', {...point, detail: 1}));
                await window.__yomuxTestWaitFor(
                  () => row.getAttribute('aria-expanded') === 'true' && childContainerForRow(row, '/home/test/dev') !== null,
                  {timeoutMs: 5000, description: 'directory expanded after touch'},
                );
                await new Promise(resolve => setTimeout(resolve, 50));
                row.onclick(new MouseEvent('click', {bubbles: true, detail: 1}));
                await new Promise(resolve => setTimeout(resolve, 50));
                done({expanded: row.getAttribute('aria-expanded'), hasChildren: childContainerForRow(row, '/home/test/dev') !== null});
              } catch (error) {
                done({error: String(error?.stack || error)});
              }
            })();
            """,
            selector,
        )
        assert 'error' not in metrics, metrics
    assert metrics == {"expanded": "true", "hasChildren": True}, metrics


def test_finder_mouse_double_click_still_opens_directory_root(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        fs_entries={
            "/home/test": [{"name": "dev", "kind": "dir"}],
            "/home/test/dev": [{"name": "note.txt", "kind": "file"}],
        },
    )
    selector = '#panel-__finder__ .file-tree-row[data-path="/home/test/dev"]'
    WebDriverWait(browser, 5).until(lambda driver: driver.find_element(By.CSS_SELECTOR, selector))
    ActionChains(browser).double_click(browser.find_element(By.CSS_SELECTOR, selector)).perform()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return currentFileExplorerRoot() === '/home/test/dev';")
    )
    metrics = browser.execute_script(
        "return {root: currentFileExplorerRoot(), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')};"
    )
    assert metrics == {"root": "/home/test/dev", "errors": [], "rejections": []}, metrics


def test_finder_64_item_batch_settles_from_operation_terminal_event(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        fs_entries={"/home/test": []},
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalFetch = window.fetch;
          const root = '/home/test/workspace/projects/provider/component-with-a-realistic-long-name';
          const paths = Array.from({length: 64}, (_, index) => `${root}/entry-${String(index).padStart(2, '0')}.json`);
          let batchRequests = [];
          window.fetch = async (input, options = {}) => {
            const url = new URL(String(input), location.href);
            if (url.pathname !== '/api/fs/batch') return originalFetch(input, options);
            batchRequests = JSON.parse(options.body || '{}').requests || [];
            return new Response(JSON.stringify({
              state: 'queued',
              request: {id: 'r-fs-batch-64'},
              operation: {
                id: 'op-fs-batch-64',
                kind: 'fs_batch',
                status_url: '/api/operations/op-fs-batch-64',
                events_url: '/api/client-events?operation_id=op-fs-batch-64',
                cursor: {epoch: 'epoch', seq: 0},
                context: {product_key: 'fs-batch:64'},
              },
            }), {status: 202, headers: {'Content-Type': 'application/json'}});
          };
          try {
            const pending = paths.map(path => fetchFilePathInfo(path, {fresh: true, trigger: 'tree-render'}));
            await flushFileExplorerFsBatch();
            if (batchRequests.length !== 64) throw new Error(`expected one 64-item batch, got ${batchRequests.length}`);
            handleClientPushEventNow('operation_terminal', {
              operation: {id: 'op-fs-batch-64', cursor: {epoch: 'epoch', seq: 1}},
              result: {
                state: 'ready',
                request: {id: 'r-fs-batch-64'},
                data: {
                  responses: batchRequests.map(request => ({
                    id: request.id,
                    ok: true,
                    status: 200,
                    payload: {path: request.path, name: request.path.split('/').pop(), kind: 'file'},
                  })),
                },
                quality: {complete: true, stale: false},
                warnings: [],
              },
            });
            const results = await Promise.all(pending);
            done({
              batchSize: batchRequests.length,
              ids: batchRequests.map(request => request.id),
              requestedPaths: paths,
              resultPaths: results.map(result => result.path),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } finally {
            window.fetch = originalFetch;
          }
        })().catch(error => done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}));
        """
    )

    assert not metrics.get("error"), metrics
    assert metrics["batchSize"] == 64
    assert len(set(metrics["ids"])) == 64
    assert metrics["resultPaths"] == metrics["requestedPaths"], {"resultPaths": metrics["resultPaths"]}
    assert metrics["errors"] == []
    assert metrics["rejections"] == []


def test_finder_batch_gate_rejects_results_for_another_path(browser, tmp_path, monkeypatch):
    original_execute = browser.execute_async_script

    def execute_with_wrong_paths(script, *args):
        if "const paths = Array.from({length: 64}" in script:
            script = script.replace("payload: {path: request.path, name:", "payload: {path: '/home/test/wrong.txt', name:")
        return original_execute(script, *args)

    monkeypatch.setattr(browser, "execute_async_script", execute_with_wrong_paths)
    with pytest.raises(AssertionError, match="resultPaths"):
        test_finder_64_item_batch_settles_from_operation_terminal_event(browser, tmp_path)


@pytest.mark.shared_tooling
def test_live_bundle_batches_at_the_bound_a_real_boot_page_states(browser, tmp_path):
    """The size the flush splits at must be the bound a REAL rendered page states.

    `fileExplorerFsBatchRequestLimit` is what /api/fs/batch posts are chunked at, and it fails
    closed to one item when the boot payload states no bound — so a page that does not deliver
    `filesystemBatchLimits`, or a bundle that reads it before `bootstrap` exists, turns every
    Finder listing into one HTTP request per entry while every payload-level assertion stays
    green. Take the bound from the production Go page bootstrap and require the live bundle
    constant to match it.
    """
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        fs_entries={"/home/test": []},
    )
    live = browser.execute_script(
        """
        const differences = (actual, native, path = []) => {
          if (actual && native && typeof actual === 'object' && typeof native === 'object'
              && !Array.isArray(actual) && !Array.isArray(native)) {
            return [...new Set([...Object.keys(actual), ...Object.keys(native)])]
              .flatMap(key => {
                if (Object.hasOwn(actual, key) !== Object.hasOwn(native, key)) return [`${[...path, key].join('.')}`];
                return differences(actual[key], native[key], [...path, key]);
              });
          }
          const allowed = window.__browserBootAllowedOverridePaths.some(override =>
            override.every((part, index) => path[index] === part));
          return allowed || JSON.stringify(actual) === JSON.stringify(native) ? [] : [path.join('.')];
        };
        return {
          maxRequests: fileExplorerFsBatchRequestLimit,
          triggerCountLimit: fileExplorerFsBatchTriggerCountLimit,
          bootstrapType: typeof bootstrap,
          payload: (typeof bootstrap === 'object' && bootstrap && bootstrap.filesystemBatchLimits) || null,
          nativePayload: window.__nativeGoBootstrap?.filesystemBatchLimits || null,
          unexpectedBootstrapDifferences: differences(bootstrap, window.__nativeGoBootstrap),
        };
        """
    )
    assert live["bootstrapType"] == "object", live
    stated = live["nativePayload"]
    assert isinstance(stated, dict) and stated["maxRequests"] == stated["triggerCountLimit"], live
    assert live["unexpectedBootstrapDifferences"] == [], live
    assert live["payload"] == stated, live
    assert {"maxRequests": live["maxRequests"], "triggerCountLimit": live["triggerCountLimit"]} == stated, live


def test_file_tree_disclosure_chevron_scales_and_rotates_from_row_font(browser, tmp_path):
    page = tmp_path / "disclosure-size.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        page_html(
            """
            <div id="row" class="file-tree-row kind-dir" aria-expanded="false">
              <span id="icon" class="file-tree-icon ui-disclosure-triangle" data-disclosure-expanded="false">›</span>
              <span class="file-tree-name">project</span>
            </div>
            """,
            extra_css="body { display:block; padding:12px; } #row { width:240px; }",
        ),
    )
    before = browser.execute_script(
        """
        const row = document.getElementById('row');
        const icon = document.getElementById('icon');
        return {
          rowFont: parseFloat(getComputedStyle(row).fontSize),
          iconFont: parseFloat(getComputedStyle(icon).fontSize),
          iconWidth: icon.getBoundingClientRect().width,
          iconTransform: getComputedStyle(icon).transform,
          iconText: icon.textContent.trim(),
          rowHeight: row.getBoundingClientRect().height,
        };
        """
    )
    browser.execute_script(
        """
        document.getElementById('row').setAttribute('aria-expanded', 'true');
        document.getElementById('icon').dataset.disclosureExpanded = 'true';
        """
    )
    after = browser.execute_script(
        """
        const row = document.getElementById('row');
        const icon = document.getElementById('icon');
        return {
          rowFont: parseFloat(getComputedStyle(row).fontSize),
          iconFont: parseFloat(getComputedStyle(icon).fontSize),
          iconTransform: getComputedStyle(icon).transform,
          iconText: icon.textContent.trim(),
          rowHeight: row.getBoundingClientRect().height,
        };
        """
    )
    metrics = {"before": before, "after": after}
    assert before["iconText"] == "›", metrics
    assert after["iconText"] == "›", metrics
    assert before["iconTransform"] == "none", metrics
    assert after["iconTransform"] != "none", metrics
    assert abs(before["iconFont"] - before["rowFont"]) <= 0.5, metrics
    assert abs(after["iconFont"] - after["rowFont"]) <= 0.5, metrics
    assert before["iconWidth"] >= before["iconFont"], metrics
    assert abs(after["rowHeight"] - before["rowHeight"]) <= 0.5, metrics


def test_file_tree_context_menu_zip_download_is_folder_only(browser, tmp_path):
    fs_entries = {
        "/home/test": [
            {"name": "project", "kind": "dir"},
            {"name": "note.txt", "kind": "file"},
            {"name": "preview.png", "kind": "file"},
            {"name": "preview.gif", "kind": "file"},
        ],
        "/home/test/project": [{"name": "src", "kind": "dir"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.file-tree-row[data-path="/home/test/project"]')
              && document.querySelector('.file-tree-row[data-path="/home/test/note.txt"]')
              && document.querySelector('.file-tree-row[data-path="/home/test/preview.png"]')
              && document.querySelector('.file-tree-row[data-path="/home/test/preview.gif"]');
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
          const rowsForMenu = () => Array.from(document.querySelectorAll('.file-context-menu button')).map(button => ({
            text: button.textContent.trim(),
            disabled: button.disabled,
          }));
          const layoutForMenu = () => Array.from(document.querySelector('.file-context-menu').children).map(child => child.matches('button')
            ? {type: 'action', text: child.textContent.trim(), hasIcon: Boolean(child.querySelector('.file-context-menu-icon-svg'))}
            : {type: 'separator'});
          const sizingForMenu = () => {
            const contextMenu = document.querySelector('.file-context-menu');
            const contextItem = contextMenu.querySelector('button');
            const contextLine = contextItem.querySelector('.context-menu-line');
            const contextIcon = contextItem.querySelector('.context-menu-icon');
            const contextLabel = contextItem.querySelector('.context-menu-label');
            const appItem = document.querySelector('.app-menu[data-app-menu="help"] .app-menu-command[aria-label="About"]');
            const contextStyle = getComputedStyle(contextItem);
            const appStyle = getComputedStyle(appItem);
            return {
              rowHeight: contextItem.getBoundingClientRect().height,
              appRowHeight: appItem.getBoundingClientRect().height,
              fontSize: parseFloat(contextStyle.fontSize),
              iconColumnWidth: parseFloat(getComputedStyle(contextLine).gridTemplateColumns),
              iconWidth: contextIcon.querySelector('.file-context-menu-icon-svg').getBoundingClientRect().width,
              labelFits: contextLabel.scrollWidth <= contextLabel.clientWidth + 1,
              labelWhiteSpace: getComputedStyle(contextLabel).whiteSpace,
              padding: contextStyle.padding,
              appPadding: appStyle.padding,
              font: contextStyle.font,
              appFont: appStyle.font,
              menuPadding: getComputedStyle(contextMenu).padding,
              appMenuPadding: getComputedStyle(appItem.closest('.app-menu-popover')).padding,
            };
          };
          const folderRow = document.querySelector('.file-tree-row[data-path="/home/test/project"]');
          selectFileTreePath('/home/test/project');
          await showFileTreeContextMenu(folderRow, '/home/test/project', {kind: 'dir', name: 'project'}, 32, 32, {surface: 'finder'});
          const folderButtons = rowsForMenu();
          const folderLayout = layoutForMenu();
          const folderSizing = sizingForMenu();
          closeFileContextMenu();
          const fileRow = document.querySelector('.file-tree-row[data-path="/home/test/note.txt"]');
          selectFileTreePath('/home/test/note.txt');
          await showFileTreeContextMenu(fileRow, '/home/test/note.txt', {kind: 'file', name: 'note.txt'}, 32, 32, {surface: 'finder'});
          const fileButtons = rowsForMenu();
          const fileLayout = layoutForMenu();
          const fileSizing = sizingForMenu();
          closeFileContextMenu();
          const imageMenus = {};
          const imageModes = {};
          for (const name of ['preview.png', 'preview.gif']) {
            const path = `/home/test/${name}`;
            const row = document.querySelector(`.file-tree-row[data-path="${path}"]`);
            selectFileTreePath(path);
            await showFileTreeContextMenu(row, path, {kind: 'file', name}, 32, 32, {surface: 'finder'});
            imageMenus[name] = rowsForMenu().map(button => button.text);
            closeFileContextMenu();
            setFileEditorViewMode(path, 'edit');
            imageModes[name] = editorViewModeFor(path);
          }
          done({folderButtons, fileButtons, folderLayout, fileLayout, folderSizing, fileSizing, imageMenus, imageModes, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        })().catch(error => done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}));
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    folder_zip = [button for button in metrics["folderButtons"] if button["text"] == "Zip & download"]
    assert folder_zip == [{"text": "Zip & download", "disabled": False}], metrics
    assert all(button["text"] != "Zip & download" for button in metrics["fileButtons"]), metrics
    folder_actions = [row["text"] for row in metrics["folderLayout"] if row["type"] == "action"]
    file_actions = [row["text"] for row in metrics["fileLayout"] if row["type"] == "action"]
    assert folder_actions[:4] == ["Get Info", "Rename", "Zip & download", "Copy relative path"], metrics
    assert file_actions[:4] == ["Edit in new tab", "Preview in new tab", "ΔShow Diff", "Get Info"], metrics
    assert metrics["imageMenus"] == {
        "preview.png": ["Preview in new tab", "Get Info", "Rename", "Copy relative path", "Copy full path", "Copy image", "Download", "Delete"],
        "preview.gif": ["Preview in new tab", "Get Info", "Rename", "Copy relative path", "Copy full path", "Copy image", "Download", "Delete"],
    }, metrics
    assert metrics["imageModes"] == {"preview.png": "preview", "preview.gif": "preview"}, metrics
    for layout in (metrics["folderLayout"], metrics["fileLayout"]):
        actions = [row["text"] for row in layout if row["type"] == "action"]
        assert actions[-1] == "Delete", layout
        assert actions.index("Get Info") < actions.index("Rename"), layout
        assert actions.index("Rename") < actions.index("Copy relative path") < actions.index("Copy full path") < actions.index("Download"), layout
        assert all(row["hasIcon"] for row in layout if row["type"] == "action"), layout
        assert all(layout[index]["type"] != "separator" or layout[index + 1]["type"] != "separator" for index in range(len(layout) - 1)), layout
    for sizing in (metrics["folderSizing"], metrics["fileSizing"]):
        assert sizing["rowHeight"] == sizing["appRowHeight"], sizing
        assert sizing["padding"] == sizing["appPadding"], sizing
        assert sizing["font"] == sizing["appFont"], sizing
        assert sizing["menuPadding"] == sizing["appMenuPadding"], sizing
        assert sizing["iconColumnWidth"] / sizing["fontSize"] < 3, sizing
        assert sizing["iconWidth"] / sizing["fontSize"] < 2, sizing
        assert sizing["labelFits"] is True and sizing["labelWhiteSpace"] == "normal", sizing
    original_size = browser.get_window_size()
    try:
        browser.set_window_size(390, 844)
        mobile = browser.execute_script(
            """
            const path = '/home/test/note.txt';
            const row = document.querySelector(`#panel-__finder__ .file-tree-row[data-path="${path}"]`);
            selectFileTreePath(path);
            showFileTreeContextMenu(row, path, {kind: 'file', name: 'note.txt'}, innerWidth - 2, innerHeight - 2, {surface: 'finder'});
            const rect = document.querySelector('.file-context-menu').getBoundingClientRect();
            return {left: rect.left, right: rect.right, width: rect.width, viewportWidth: innerWidth,
              top: rect.top, bottom: rect.bottom, viewportHeight: innerHeight};
            """
        )
    finally:
        browser.set_window_size(original_size["width"], original_size["height"])
    assert mobile["left"] >= 0 and mobile["right"] <= mobile["viewportWidth"], mobile
    assert mobile["bottom"] <= mobile["viewportHeight"], mobile


def test_finder_path_input_keeps_typed_text_through_background_refresh(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=files,1&layout=left&tabs=left:files", fs_entries={"/home/test": []})
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return Array.from(document.querySelectorAll('.file-explorer-path-inline')).some(node => node.getClientRects().length > 0)")
    )
    input_el = browser.execute_script("return Array.from(document.querySelectorAll('.file-explorer-path-inline')).find(node => node.getClientRects().length > 0)")
    committed = input_el.get_attribute('value')
    input_el.click()
    input_el.send_keys(Keys.CONTROL, 'a')
    input_el.send_keys('/home/test/typ')
    state = browser.execute_script(
        """
        const input = arguments[0];
        setFileExplorerPathDisplay(currentFileExplorerRoot());
        const whileTyping = input.value;
        input.blur();
        setFileExplorerPathDisplay(currentFileExplorerRoot());
        return {whileTyping, afterFocusLoss: input.value};
        """,
        input_el,
    )
    assert state == {'whileTyping': '/home/test/typ', 'afterFocusLoss': '/home/test/typ'}
    browser.execute_script("document.querySelector('.file-explorer-tree-panel').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))")
    assert input_el.get_attribute('value') == committed
    input_el.click()
    input_el.send_keys(Keys.CONTROL, 'a')
    input_el.send_keys('/home/test/esc')
    input_el.send_keys(Keys.ESCAPE)
    input_el.send_keys(Keys.ESCAPE)
    assert input_el.get_attribute('value') == committed


@pytest.mark.parametrize(("typed", "expected"), [
    ("/home/test/svg", ["svga/", "svgb.txt"]),
    ("/home/test/s*v*g*", ["svga/", "svgb.txt", "sxvyg.md"]),
])
def test_finder_path_input_suggests_matching_names(browser, tmp_path, typed, expected):
    root = "/home/test"
    load_live_runtime_boot_fixture(
        browser, tmp_path, "?sessions=files,1&layout=left&tabs=left:files",
        fs_entries={
            root: [
                {"name": "svga", "kind": "dir"},
                {"name": "svgb.txt", "kind": "file"},
                {"name": "sxvyg.md", "kind": "file"},
                {"name": "other.txt", "kind": "file"},
                {"name": ".svghidden", "kind": "file"},
            ],
            f"{root}/svga": [{"name": "inner.txt", "kind": "file"}],
        },
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return Array.from(document.querySelectorAll('.file-explorer-path-inline')).some(node => node.getClientRects().length > 0)")
    )
    input_el = browser.execute_script("return Array.from(document.querySelectorAll('.file-explorer-path-inline')).find(node => node.getClientRects().length > 0)")
    input_el.click()
    input_el.send_keys(Keys.CONTROL, 'a')
    input_el.send_keys(typed)
    options_script = """
        const popover = document.getElementById('file-explorer-path-suggestions');
        return popover && !popover.hidden ? Array.from(popover.querySelectorAll('[role=option]')).map(node => node.textContent) : [];
    """
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(options_script) == expected)
    input_el.send_keys(Keys.ARROW_DOWN)
    input_el.send_keys(Keys.ENTER)
    assert input_el.get_attribute('value') == f"{root}/svga/"
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(options_script) == ["inner.txt"])
    # Enter with nothing highlighted goes to the typed folder, even while the list is open.
    input_el.send_keys(Keys.ENTER)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
        "return currentFileExplorerRoot() === arguments[0] && document.getElementById('file-explorer-path-suggestions').hidden", f"{root}/svga"))


def test_finder_copy_path_uses_the_visible_pending_root_input(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=files,1&layout=left&tabs=left:files", fs_entries={"/home/test": []})
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('.file-explorer-path-inline') && document.querySelector('.file-explorer-path-copy-panel')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const copied = [];
        const pathWrites = [];
        const originalSetPath = setFileExplorerPathElementValue;
        setFileExplorerPathElementValue = (node, path) => {
          if (node?.classList.contains('file-explorer-path-inline')) {
            pathWrites.push({before: node.value, path, stack: new Error().stack});
          }
          return originalSetPath(node, path);
        };
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async text => copied.push(text)}});
        const input = Array.from(document.querySelectorAll('.file-explorer-path-inline')).find(node => node.getClientRects().length > 0);
        input.value = '/home/test/pending-root';
        const button = document.querySelector('.file-explorer-path-copy-panel');
        const before = {aria: button.getAttribute('aria-label'), title: button.getAttribute('title')};
        const deadline = performance.now() + 4000;
        const waitFor = predicate => new Promise((resolve, reject) => {
          const poll = () => {
            if (predicate()) return resolve();
            if (performance.now() >= deadline) return reject(new Error('copy-feedback state did not settle'));
            requestAnimationFrame(poll);
          };
          requestAnimationFrame(poll);
        });
        (async () => {
          button.click();
          await waitFor(() => button.dataset.copyFeedbackActive === 'true' && /copied/i.test(button.getAttribute('aria-label') || ''));
          const first = {aria: button.getAttribute('aria-label'), title: button.getAttribute('title'), checkmark: getComputedStyle(button, '::after').content, active: button.dataset.copyFeedbackActive};
          await waitFor(() => !button.dataset.copyFeedbackActive && button.getAttribute('aria-label') === before.aria && button.getAttribute('title') === before.title);
          button.click();
          await waitFor(() => copied.length === 2 && button.dataset.copyFeedbackActive === 'true' && /copied/i.test(button.getAttribute('aria-label') || ''));
          const repeat = {aria: button.getAttribute('aria-label'), title: button.getAttribute('title'), active: button.dataset.copyFeedbackActive};
          await waitFor(() => !button.dataset.copyFeedbackActive);
          Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async () => { throw new Error('clipboard denied'); }}});
          button.click();
          await waitFor(() => Boolean(document.querySelector('#status .err')));
          done({
            copied,
            pathWrites,
            before,
            first,
            repeat,
            copyFailure: document.getElementById('status')?.textContent || '',
            copyFailureIsVisible: Boolean(document.querySelector('#status .err')),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })().catch(error => done({error: String(error?.stack || error), copied, pathWrites, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')})).finally(() => {setFileExplorerPathElementValue = originalSetPath;});
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["copied"] == ["/home/test/pending-root", "/home/test/pending-root"], metrics
    assert "copied" in metrics["first"]["aria"].lower(), metrics
    assert "copied" in metrics["first"]["title"].lower(), metrics
    assert metrics["first"]["active"] == "true", metrics
    assert "✓" in metrics["first"]["checkmark"], metrics
    assert "copied" in metrics["repeat"]["aria"].lower(), metrics
    assert metrics["repeat"]["active"] == "true", metrics
    assert metrics["copyFailureIsVisible"] is True and "copy failed" in metrics["copyFailure"].lower(), metrics


def test_finder_reload_button_uses_the_delegated_force_refresh(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=files,1&layout=left&tabs=left:files", fs_entries={"/home/test": [{"name": "shown", "kind": "file"}]})
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('.file-explorer-refresh-cluster') && document.querySelector('.file-tree-row[data-path=\"/home/test/shown\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const sessionFileFetches = () => window.__bootFetches.filter(item => item.path === '/api/session-files' || item.path === '/api/session-files-stream').length;
        const filesystemFetches = () => window.__bootFetches.filter(item => item.path === '/api/fs/batch' || item.path === '/api/fs/list' || item.path === '/api/fs/fast/list').length;
        const before = {sessionFiles: sessionFileFetches(), filesystem: filesystemFetches()};
        document.querySelector('.file-explorer-refresh-cluster').click();
        const deadline = performance.now() + 2000;
        const inspect = () => {
          const after = {sessionFiles: sessionFileFetches(), filesystem: filesystemFetches()};
          if ((after.sessionFiles <= before.sessionFiles || after.filesystem <= before.filesystem) && performance.now() < deadline) {
            requestAnimationFrame(inspect);
            return;
          }
          done({before, after, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        };
        requestAnimationFrame(inspect);
        """
    )
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics
    assert metrics["after"]["sessionFiles"] > metrics["before"]["sessionFiles"], metrics
    assert metrics["after"]["filesystem"] > metrics["before"]["filesystem"], metrics


def test_finder_tree_toolbar_and_disclosure_use_real_events(browser, tmp_path):
    fs_entries = {
        "/home/test": [{"name": "project", "kind": "dir"}, {"name": "note.txt", "kind": "file"}],
        "/home/test/project": [{"name": "nested.txt", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('.file-tree-row[data-path=\"/home/test/project\"]') && document.querySelector('[data-file-explorer-tree-sort]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const panel = document.querySelector('#panel-__finder__');
        const tree = panel.querySelector('.file-explorer-tree-panel');
        const projectPath = '/home/test/project';
        const row = () => tree.querySelector(`.file-tree-row[data-path="${projectPath}"]`);
        const child = () => tree.querySelector('.file-tree-row[data-path="/home/test/project/nested.txt"]');
        const waitFor = (predicate, next, deadline = performance.now() + 2000) => {
          if (predicate()) return next();
          if (performance.now() >= deadline) return done({error: 'timed out waiting for toolbar action', state: snapshot()});
          requestAnimationFrame(() => waitFor(predicate, next, deadline));
        };
        const snapshot = () => ({
          sort: fileExplorerTreeSortModeForView('finder'),
          date: fileExplorerTreeDateModeForView('finder'),
          mode: fileExplorerRootModeValue(),
          root: currentFileExplorerRoot(),
          expandedPaths: Array.from(fileExplorerExpanded),
          filesystemFetches: window.__bootFetches.filter(item => item.path === '/api/fs/batch' || item.path === '/api/fs/list' || item.path === '/api/fs/fast/list'),
          expanded: row()?.getAttribute('aria-expanded') || '',
          child: Boolean(child()),
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
        });
        const sort = panel.querySelector('[data-file-explorer-tree-sort]');
        sort.value = 'newest';
        sort.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
        panel.querySelector('[data-file-explorer-tree-dates]').click();
        panel.querySelector('[data-file-tree-expand-collapse-all="expand"]').click();
        waitFor(() => child(), () => {
          const expanded = snapshot();
          panel.querySelector('[data-file-tree-expand-collapse-all="collapse"]').click();
          waitFor(() => !child() && row()?.getAttribute('aria-expanded') === 'false', () => {
            row().click();
            waitFor(() => child() && row()?.getAttribute('aria-expanded') === 'true', () => done({expanded, final: snapshot()}));
          });
        });
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["expanded"]["sort"] == "newest", metrics
    assert metrics["expanded"]["date"] != "none", metrics
    assert metrics["expanded"]["expanded"] == "true" and metrics["expanded"]["child"] is True, metrics
    assert metrics["final"]["expanded"] == "true" and metrics["final"]["child"] is True, metrics
    assert metrics["final"]["errors"] == [] and metrics["final"]["rejections"] == [], metrics


def test_finder_create_actions_use_active_working_directory_and_reject_invalid_names(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "notes", "kind": "dir"}], "/home/test/notes": []},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ [data-file-explorer-new-file]') && document.querySelector('#panel-__finder__ [data-file-explorer-new-folder]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const panel = document.querySelector('#panel-__finder__');
        explicitPaneFocusState.tmuxSession = '1';
        window.terminalCurrentPath = session => session === '1' ? '/home/test/notes' : '';
        const originalFetch = window.fetch;
        const originalPrompt = window.prompt;
        const prompts = ['created.txt', 'created-dir', 'bad/name'];
        const requests = [];
        window.prompt = () => prompts.shift() || '';
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/write' || url.pathname === '/api/fs/mkdir') {
            const body = JSON.parse(options.body || '{}');
            requests.push({path: url.pathname, body});
            const parent = body.path.slice(0, body.path.lastIndexOf('/')) || '/';
            const name = body.path.slice(body.path.lastIndexOf('/') + 1);
            const kind = url.pathname === '/api/fs/mkdir' ? 'dir' : 'file';
            window.__fixtureFsEntries[parent] = [...(window.__fixtureFsEntries[parent] || []), {name, kind}];
            if (kind === 'dir') window.__fixtureFsEntries[body.path] = [];
            return new Response(JSON.stringify({path: body.path}), {headers: {'Content-Type': 'application/json'}});
          }
          if (url.pathname === '/api/fs/raw') return new Response('', {headers: {'Content-Type': 'text/plain'}});
          return originalFetch(input, options);
        };
        const waitFor = (predicate, next, deadline = performance.now() + 2000) => {
          if (predicate()) return next();
          if (performance.now() >= deadline) return done({error: 'timed out waiting for create action', requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          requestAnimationFrame(() => waitFor(predicate, next, deadline));
        };
        panel.querySelector('[data-file-explorer-new-file]').click();
        waitFor(() => requests.length === 1, () => {
          panel.querySelector('[data-file-explorer-new-folder]').click();
          waitFor(() => requests.length === 2, () => {
            panel.querySelector('[data-file-explorer-new-file]').click();
            requestAnimationFrame(() => requestAnimationFrame(() => {
              window.fetch = originalFetch;
              window.prompt = originalPrompt;
              done({requests, root: currentFileExplorerRoot(), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            }));
          });
        });
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["root"] == "/home/test", metrics
    assert metrics["requests"] == [
        {"path": "/api/fs/write", "body": {"path": "/home/test/notes/created.txt", "content": "", "create_only": True}},
        {"path": "/api/fs/mkdir", "body": {"path": "/home/test/notes/created-dir"}},
    ], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_file_context_menu_uses_the_real_right_click_and_copy_action(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "note.txt", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/note.txt\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const copied = [];
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async text => copied.push(text)}});
        const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/note.txt"]');
        row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
        const deadline = performance.now() + 2000;
        const inspect = () => {
          const button = Array.from(document.querySelectorAll('.file-context-menu button')).find(node => /copy full path/i.test(node.textContent));
          if (!button && performance.now() < deadline) {
            requestAnimationFrame(inspect);
            return;
          }
          if (!button) return done({error: 'full-path button missing', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          button.click();
          requestAnimationFrame(() => done({copied, menuOpen: Boolean(document.querySelector('.file-context-menu')), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}));
        };
        requestAnimationFrame(inspect);
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["copied"] == ["/home/test/note.txt"], metrics
    assert metrics["menuOpen"] is False, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_context_rename_uses_the_real_input_submit_path(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "note.txt", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/note.txt\"]')")
    )
    browser.execute_script("""
      const originalFetch=window.fetch;
      window.__renameRequests=[];
      window.fetch=async(input,options={})=>{
        const url=new URL(String(input),location.href);
        if(url.pathname!=='/api/fs/rename') return originalFetch(input,options);
        const body=JSON.parse(options.body||'{}');
        window.__renameRequests.push(body);
        window.__fixtureFsEntries['/home/test']=[{name:body.new_name,kind:'file'}];
        return new Response(JSON.stringify({path:`/home/test/${body.new_name}`,reindex_roots:[]}),
          {headers:{'Content-Type':'application/json'}});
      };
    """)
    rename_finder_file_with_native_input(browser, '/home/test/note.txt', 'renamed.txt')
    WebDriverWait(browser, 2).until(lambda driver: driver.execute_script("""
      return window.__renameRequests.length && Boolean(document.querySelector(
        '#panel-__finder__ .file-tree-row[data-path="/home/test/renamed.txt"]'));
    """))
    metrics = browser.execute_script("""
      return {requests:window.__renameRequests,errors:jsDebugFailureEvents('error'),
        rejections:jsDebugFailureEvents('rejection')};
    """)
    assert metrics['requests'] == [{'path':'/home/test/note.txt','new_name':'renamed.txt'}], metrics
    assert metrics['errors'] == [] and metrics['rejections'] == [], metrics


def test_finder_context_delete_invalidates_parent_and_removes_the_real_row(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "remove-me.txt", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/remove-me.txt\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const originalFetch = window.fetch;
        const originalConfirm = window.confirm;
        const requests = [];
        window.confirm = () => true;
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/delete') {
            const body = JSON.parse(options.body || '{}');
            requests.push(body);
            window.__fixtureFsEntries['/home/test'] = [];
            return new Response(JSON.stringify({path: body.path}), {headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/remove-me.txt"]');
        row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
        const deadline = performance.now() + 2000;
        const inspect = () => {
          const remove = Array.from(document.querySelectorAll('.file-context-menu button')).find(node => /^delete$/i.test(node.textContent.trim()));
          if (!remove && performance.now() < deadline) return requestAnimationFrame(inspect);
          if (!remove) return done({error: 'delete button missing', requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          remove.click();
          const waitForDelete = () => {
            if (requests.length && !document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/remove-me.txt"]')) {
              window.fetch = originalFetch;
              window.confirm = originalConfirm;
              return done({requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            }
            if (performance.now() >= deadline) return done({error: 'delete did not refresh the Finder tree', requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            requestAnimationFrame(waitForDelete);
          };
          requestAnimationFrame(waitForDelete);
        };
        requestAnimationFrame(inspect);
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["requests"] == [{"path": "/home/test/remove-me.txt"}], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_delete_gate_rejects_a_request_without_row_removal(browser, tmp_path, monkeypatch):
    original_execute = browser.execute_async_script

    def execute_without_row_removal(script, *args):
        if "delete did not refresh the Finder tree" in script:
            script = "removeFileTreePathsImmediately = () => {}; refreshFileExplorerTrees = async () => {};\n" + script
        return original_execute(script, *args)

    monkeypatch.setattr(browser, "execute_async_script", execute_without_row_removal)
    with pytest.raises(AssertionError, match="delete did not refresh the Finder tree"):
        test_finder_context_delete_invalidates_parent_and_removes_the_real_row(browser, tmp_path)


def test_finder_context_delete_directory_removes_subtree_immediately(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={
            "/home/test": [{"name": "salvaged-frontend-demo", "kind": "dir"}],
            "/home/test/salvaged-frontend-demo": [{"name": "package.json", "kind": "file"}],
        },
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/salvaged-frontend-demo\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const originalFetch = window.fetch;
        const originalConfirm = window.confirm;
        const started = performance.now();
        const requests = [];
        window.confirm = () => true;
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/delete') {
            const body = JSON.parse(options.body || '{}');
            requests.push(body);
            await new Promise(resolve => setTimeout(resolve, 400));
            return new Response(JSON.stringify({path: body.path, deleted: true}), {headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/salvaged-frontend-demo"]');
        row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
        const inspect = () => {
          const remove = [...document.querySelectorAll('.file-context-menu button')].find(node => /^delete$/i.test(node.textContent.trim()));
          if (!remove) return requestAnimationFrame(inspect);
          remove.click();
          const waitForImmediateRemoval = () => {
            const visible = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/salvaged-frontend-demo"]');
            if (!visible) {
              window.fetch = originalFetch;
              window.confirm = originalConfirm;
              return done({elapsed: performance.now() - started, requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            }
            if (performance.now() - started > 1000) return done({error: 'directory row was not removed immediately', requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            requestAnimationFrame(waitForImmediateRemoval);
          };
          requestAnimationFrame(waitForImmediateRemoval);
        };
        requestAnimationFrame(inspect);
        """
    )
    assert not metrics.get("error"), metrics
    assert_timing(metrics["elapsed"] < 1000, metrics)
    assert metrics["requests"] == [{"path": "/home/test/salvaged-frontend-demo"}], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_keyboard_selection_drag_payload_and_readonly_context_are_real_paths(browser, tmp_path):
    entries = {"/home/test": [{"name": "alpha.txt", "kind": "file"}, {"name": "beta.txt", "kind": "file"}]}
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries=entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelectorAll('#panel-__finder__ .file-tree-row[data-path]').length >= 2")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const panel = document.querySelector('#panel-__finder__');
        const alpha = panel.querySelector('.file-tree-row[data-path="/home/test/alpha.txt"]');
        const beta = panel.querySelector('.file-tree-row[data-path="/home/test/beta.txt"]');
        alpha.click();
        panel.querySelector('.file-explorer-tree-panel').dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true}));
        panel.querySelector('.file-explorer-tree-panel').dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowUp', shiftKey: true, bubbles: true, cancelable: true}));
        const dataTransfer = new DataTransfer();
        beta.dispatchEvent(new DragEvent('dragstart', {bubbles: true, cancelable: true, dataTransfer}));
        const selection = Array.from(fileExplorerSelectedPaths).sort();
        const drag = {plain: dataTransfer.getData('text/plain'), custom: JSON.parse(dataTransfer.getData('application/x-yolomux-file') || '{}')};
        done({selection, lead: fileExplorerSelectionLead, drag, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        """
    )
    assert metrics["selection"] == ["/home/test/alpha.txt", "/home/test/beta.txt"], metrics
    assert metrics["lead"] == "/home/test/alpha.txt", metrics
    assert metrics["drag"] == {
        "plain": "/home/test/alpha.txt\n/home/test/beta.txt",
        "custom": {"path": "/home/test/beta.txt", "paths": ["/home/test/alpha.txt", "/home/test/beta.txt"], "kind": "file", "name": "beta.txt"},
    }, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics

    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "locked.txt", "kind": "file"}]},
        access_role="readonly",
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/locked.txt\"]')")
    )
    readonly = browser.execute_async_script(
        """
        const done = arguments[0];
        const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/locked.txt"]');
        row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
        const deadline = performance.now() + 2000;
        const inspect = () => {
          const buttons = Array.from(document.querySelectorAll('.file-context-menu button')).map(button => ({text: button.textContent.trim(), disabled: button.disabled}));
          if (!buttons.length && performance.now() < deadline) return requestAnimationFrame(inspect);
          done({buttons, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        };
        requestAnimationFrame(inspect);
        """
    )
    disabled = {button["text"]: button["disabled"] for button in readonly["buttons"]}
    assert [button["text"] for button in readonly["buttons"][:3]] == [
        "Edit in new tab",
        "Preview in new tab",
        "ΔShow Diff",
    ], readonly
    assert all(disabled[label] is True for label in ("Edit in new tab", "Preview in new tab", "ΔShow Diff")), readonly
    assert disabled["Rename"] is True and disabled["Delete"] is True and disabled["Download"] is True, readonly
    assert readonly["errors"] == [] and readonly["rejections"] == [], readonly


def test_finder_context_download_actions_use_the_selected_file_or_folder(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={
            "/home/test": [{"name": "note.txt", "kind": "file"}, {"name": "project", "kind": "dir"}],
            "/home/test/project": [{"name": "nested.txt", "kind": "file"}],
        },
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/note.txt\"]') && document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/project\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const originalDownload = triggerFileDownload;
        const originalZip = triggerFolderZipDownload;
        const calls = [];
        triggerFileDownload = path => calls.push({kind: 'file', path});
        triggerFolderZipDownload = path => calls.push({kind: 'folder', path});
        const open = (path, label, next) => {
          const row = document.querySelector(`#panel-__finder__ .file-tree-row[data-path="${path}"]`);
          row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
          const deadline = performance.now() + 2000;
          const inspect = () => {
            const button = Array.from(document.querySelectorAll('.file-context-menu button')).find(node => node.textContent.trim() === label);
            if (!button && performance.now() < deadline) return requestAnimationFrame(inspect);
            if (!button) return done({error: `${label} missing`, calls, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            button.click();
            requestAnimationFrame(next);
          };
          requestAnimationFrame(inspect);
        };
        open('/home/test/note.txt', 'Download', () => open('/home/test/project', 'Zip & download', () => {
          triggerFileDownload = originalDownload;
          triggerFolderZipDownload = originalZip;
          done({calls, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        }));
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["calls"] == [{"kind": "file", "path": "/home/test/note.txt"}, {"kind": "folder", "path": "/home/test/project"}], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_context_index_action_and_nonimage_guard_use_real_menu_state(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "project", "kind": "dir"}, {"name": "note.txt", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/project\"]') && document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/note.txt\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const open = (path, next) => {
          document.querySelector(`#panel-__finder__ .file-tree-row[data-path="${path}"]`).dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
          const deadline = performance.now() + 2000;
          const inspect = () => {
            const buttons = Array.from(document.querySelectorAll('.file-context-menu button'));
            if (!buttons.length && performance.now() < deadline) return requestAnimationFrame(inspect);
            next(buttons);
          };
          requestAnimationFrame(inspect);
        };
        open('/home/test/project', buttons => {
          const include = buttons.find(button => button.textContent.trim() === 'Include in index');
          if (!include) return done({error: 'include action missing', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          include.click();
          requestAnimationFrame(() => open('/home/test/note.txt', fileButtons => done({
            indexed: fileExplorerDirectoryIsIndexed('/home/test/project'),
            fileButtons: fileButtons.map(button => ({text: button.textContent.trim(), disabled: button.disabled})),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          })));
        });
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["indexed"] is True, metrics
    nonimage = next(button for button in metrics["fileButtons"] if button["text"] == "Copy image")
    assert nonimage["disabled"] is True, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_context_file_actions_share_one_dirty_editor_tab(browser, tmp_path):
    path = "/home/test/note.md"
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "note.md", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/note.md\"]')"
        )
    )
    metrics = browser.execute_async_script(
        """
        const path = arguments[0];
        const done = arguments[arguments.length - 1];
        // The tab must stay unsaved while Finder acts on it, so use the product delay, not the fast test one.
        delete bootstrap.testAutosaveDelayMs;
        const originalFetch = window.fetch.bind(window);
        const requests = [];
        const waitFor = window.__yomuxTestWaitFor;
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          requests.push(url.pathname + url.search);
          if (url.pathname === '/api/fs/batch') {
            const body = JSON.parse(options.body || '{}');
            return jsonResponse({responses: (body.requests || []).map((request, index) => ({
              id: request.id ?? index,
              ok: true,
              status: 200,
              payload: {
                path: request.path,
                name: request.path.split('/').filter(Boolean).pop() || '/',
                kind: request.path === '/home/test' ? 'dir' : 'file',
                realpath: request.path,
                repo_root: '/home/test',
                relative_path: request.path === path ? 'note.md' : '',
              },
            }))});
          }
          if (url.pathname === '/api/fs/read') return jsonResponse({
            path,
            content: '# original\\n',
            size: 11,
            mtime: 1,
            mtime_ns: 1,
            realpath: path,
            file_id: 'dev:1:ino:2',
            git_root: '/home/test',
            git_tracked: true,
            git_history: [{ref: 'HEAD'}],
            git_has_history: true,
          });
          if (url.pathname === '/api/fs/info') return jsonResponse({path, kind: 'file', realpath: path, repo_root: '/home/test', relative_path: 'note.md', diff_capable: true, git_tracked: true, git_history: [{ref: 'HEAD'}, {ref: 'parent'}], git_has_history: true});
          if (url.pathname === '/api/fs/diff') return jsonResponse({
            repo: '/home/test',
            relative_path: 'note.md',
            from_ref: url.searchParams.get('from'),
            to_ref: url.searchParams.get('to'),
            diff: '@@ -1 +1 @@\\n-# original\\n+# dirty\\n',
            original: '# original\\n',
            working: '# dirty\\n',
          });
          return originalFetch(input, options);
        };
        const openMenu = async () => {
          closeFileContextMenu();
          const row = document.querySelector(`#panel-__finder__ .file-tree-row[data-path="${path}"]`);
          row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
          return waitFor(() => {
            const buttons = Array.from(document.querySelectorAll('.file-context-menu button'));
            const diff = buttons.find(node => node.textContent.trim() === 'ΔShow Diff');
            return buttons.length && diff && !diff.disabled ? buttons : null;
          });
        };
        const choose = async label => {
          const buttons = await openMenu();
          const button = buttons.find(node => node.textContent.trim() === label);
          if (!button) throw new Error(`${label} action missing: ${buttons.map(node => node.textContent.trim()).join(', ')}`);
          if (button.disabled) throw new Error(`${label} action unexpectedly disabled: ${button.title}`);
          button.click();
        };
        (async () => {
          invalidateFileExplorerFsCaches();
          const initialButtons = await openMenu();
          const initialOrder = initialButtons.slice(0, 3).map(button => button.textContent.trim());
          closeFileContextMenu();

          await choose('Edit in new tab');
          const item = fileEditorItemFor(path);
          const panel = await waitFor(() => {
            const candidate = panelNodes.get(item);
            return fileState.has(path) && editorViewModeFor(path, item) === 'edit' && candidate?._cmView ? candidate : null;
          });
          panel._cmView.dispatch({
            changes: {from: 0, to: panel._cmView.state.doc.length, insert: '# dirty and unsaved\\n'},
          });
          await waitFor(() => fileStateFor(path)?.dirty === true);

          await choose('Preview in new tab');
          await waitFor(() => editorViewModeFor(path, item) === 'preview');
          const afterPreview = {
            item: activeItemForSide(slotForItem(item)),
            content: fileStateFor(path)?.content,
            dirty: fileStateFor(path)?.dirty === true,
            mode: editorViewModeFor(path, item),
            tabLabel: document.querySelector('[data-pane-tab="' + CSS.escape(item) + '"] .session-button-dir')?.textContent || '',
          };

          Object.assign(fileStateFor(path), {
            diffLoaded: true,
            diffUnavailable: false,
            diff: 'stale arbitrary refs',
            diffFromRef: 'old-from',
            diffToRef: 'old-to',
            diffPinnedFromRef: 'old-from',
            diffPinnedToRef: 'old-to',
          });
          await choose('ΔShow Diff');
          await waitFor(() => editorViewModeFor(path, item) === 'diff' && fileStateFor(path)?.diffLoaded === true);
          const finalState = fileStateFor(path);
          done({
            initialOrder,
            expectedItem: item,
            afterPreview,
            openItems: openFileEditorItems(),
            panelItems: filePanelItemsForPath(path),
            content: finalState?.content,
            dirty: finalState?.dirty === true,
            mode: editorViewModeFor(path, item),
            diffFrom: finalState?.diffFromRef,
            diffTo: finalState?.diffToRef,
            tabLabel: document.querySelector('[data-pane-tab="' + CSS.escape(item) + '"] .session-button-dir')?.textContent || '',
            diffRequests: requests.filter(request => request.startsWith('/api/fs/diff')),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })().catch(error => done({error: String(error?.stack || error), requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')})).finally(() => {
          window.fetch = originalFetch;
        });
        """,
        path,
    )
    assert not metrics.get("error"), metrics
    assert metrics["initialOrder"] == ["Edit in new tab", "Preview in new tab", "ΔShow Diff"], metrics
    assert metrics["expectedItem"] == f"file:{path}", metrics
    assert metrics["afterPreview"] == {
        "item": f"file:{path}",
        "content": "# dirty and unsaved\n",
        "dirty": True,
        "mode": "preview",
        "tabLabel": "note.md",
    }, metrics
    assert metrics["openItems"] == [f"file:{path}"], metrics
    assert metrics["panelItems"] == [f"file:{path}"], metrics
    assert metrics["content"] == "# dirty and unsaved\n" and metrics["dirty"] is True, metrics
    assert metrics["mode"] == "diff" and metrics["diffFrom"] == "HEAD" and metrics["diffTo"] == "current", metrics
    assert metrics["tabLabel"] == "Δnote.md;test", metrics
    assert metrics["diffRequests"] == [f"/api/fs/diff?path=%2Fhome%2Ftest%2Fnote.md&from=HEAD&to=current"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_repo_context_menu_and_diff_tab_are_immediate_while_metadata_is_deferred(browser, tmp_path):
    repo = "/home/test/notes"
    sha = "a" * 40
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@50(left,right)&tabs=left:files;right:1",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "notes", "kind": "dir", "is_repo": True}], repo: []},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/notes\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const repo = arguments[0];
        const sha = arguments[1];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        const batchResolvers = [];
        const historyResolvers = [];
        const worktreeResolvers = [];
        const requests = [];
        window.fetch = (input, options = {}) => {
          const url = new URL(String(input), location.href);
          requests.push(url.pathname + url.search);
          if (url.pathname === '/api/fs/batch') return new Promise(resolve => {
            const requests = JSON.parse(options.body || '{}').requests || [];
            const payload = {responses: requests.map((request, index) => ({id: request.id ?? index, ok: true, status: 200, payload: {path: request.path, name: 'notes', kind: 'dir', realpath: request.path, repo_root: repo}}))};
            batchResolvers.push(() => resolve(jsonResponse(payload)));
          });
          if (url.pathname === '/api/fs/git-history' && url.searchParams.get('worktree') === 'only') return new Promise(resolve => {
            worktreeResolvers.push(() => resolve(jsonResponse({path: repo, repository_identity: '', worktree_status: {available: true, dirty: true, entries: [{status: 'M', path: 'dirty.txt'}], files: 1, status_counts: {M: 1}}})));
          });
           if (url.pathname === '/api/fs/git-history') return new Promise(resolve => {
            const payload = {path: repo, repo, branch: 'feature/notes', relative_path: '', shallow_boundary: 'complete', head: sha, snapshot_cursor: 'notes-snapshot', next_cursor: '', truncated: false, commits: [{sha, short: sha.slice(0, 9), parents: [], subject: 'Immediate tab test', author: 'Test', authored_at: 0, files: 1, added: 1, removed: 1, binary_files: 0, signature_status: ''}]};
            historyResolvers.push(() => resolve(jsonResponse(payload)));
          });
          return originalFetch(input, options);
        };
        (async () => {
          invalidateFileExplorerFsCaches();
          const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/notes"]');
          const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32});
          row.dispatchEvent(event);
          const diffButton = Array.from(document.querySelectorAll('.file-context-menu button')).find(button => button.textContent.trim() === 'ΔShow Diff');
          if (!diffButton || diffButton.disabled) throw new Error('repository Diff action did not paint enabled before path info');
          const infoRequestsBeforeClick = requests.filter(request => request.startsWith('/api/fs/batch')).length;
          diffButton.click();
          const item = gitDiffItemFor(repo);
          const loading = await waitFor(() => panelNodes.get(item)?.querySelector('.git-diff-state-loading[role="status"]') || null);
          const immediateLabel = itemLabel(item);
          if (batchResolvers.length !== 1 || historyResolvers.length !== 1) throw new Error('expected one context-menu metadata refresh and one tab history request');
          batchResolvers.shift()();
          historyResolvers.shift()();
          const infoRequestsAfterClick = requests.filter(request => request.startsWith('/api/fs/batch')).length;
          const historyRequest = requests.find(request => request.startsWith('/api/fs/git-history?') && !request.includes('worktree=only')) || '';
          const pathNode = await waitFor(() => {
            const candidate = panelNodes.get(item)?.querySelector('.git-diff-path');
            return candidate?.querySelector('.git-diff-branch')?.textContent === '[feature/notes]' ? candidate : null;
          });
          const paintedBeforeDirty = Boolean(await waitFor(() => panelNodes.get(item)?.querySelector(`[data-git-diff-commit-group="${sha}"] .git-diff-commit-row`)));
          if (worktreeResolvers.length !== 1) throw new Error('the Dirty request was not issued independently after the history response');
          worktreeResolvers.shift()();
          const dirtyRow = await waitFor(() => panelNodes.get(item)?.querySelector('.git-diff-worktree-status'));
          const historyUrls = requests.filter(request => request.startsWith('/api/fs/git-history?') && !request.includes('worktree=only'));
          done({nativeSuppressed: event.defaultPrevented, item, immediateLabel, active: itemIsActivePaneTab(item), loadingText: loading.textContent, movingEllipsis: Boolean(loading.querySelector('.moving-ellipsis')), pathLabel: pathNode.textContent, pathTitle: pathNode.title, infoRequestsBeforeClick, infoRequestsAfterClick, historyRequests: historyUrls.length, historyUrls, historyRequest, paintedBeforeDirty, dirtyPainted: Boolean(dirtyRow), requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        })().catch(error => done({error: String(error?.stack || error), requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')})).finally(() => { window.fetch = originalFetch; });
        """,
        repo,
        sha,
    )
    assert not metrics.get("error"), metrics
    assert metrics["nativeSuppressed"] is True and metrics["item"] == f"gitdiff:{quote(repo, safe='')}", metrics
    assert metrics["immediateLabel"] == "Δnotes", metrics
    assert metrics["pathLabel"].endswith("/notes[feature/notes]"), metrics
    assert metrics["pathTitle"] == "/home/test/notes [feature/notes]", metrics
    assert metrics["active"] is True and metrics["loadingText"] == "loading..." and metrics["movingEllipsis"] is True, metrics
    assert metrics["infoRequestsBeforeClick"] == metrics["infoRequestsAfterClick"] == 1, metrics
    assert metrics["historyRequests"] == 1, metrics["historyUrls"]
    assert metrics["historyRequest"].startswith("/api/fs/git-history?path=%2Fhome%2Ftest%2Fnotes"), metrics
    assert "worktree=0" in metrics["historyRequest"] and metrics["paintedBeforeDirty"] is True and metrics["dirtyPainted"] is True, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_diff_dirty_worktree_columns_align_with_commit_rows(browser, tmp_path):
    repo = "/home/test/repo"
    sha = "a" * 40
    browser.set_window_size(1900, 900)
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "repo", "kind": "dir"}], repo: []},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/repo\"]')"
        )
    )
    metrics = browser.execute_async_script(
        """
        const repo = arguments[0];
        const sha = arguments[1];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        const worktreeResponses = [];
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/git-history') {
            const payload = {
            path: repo,
            repo,
            repository_identity: 'alignment-repository',
            relative_path: '',
            shallow_boundary: 'complete',
            head: sha,
            snapshot_cursor: 'alignment-snapshot',
            next_cursor: '',
            truncated: false,
            commits: [{sha, short: sha.slice(0, 9), parents: [], subject: 'YOmux 0.10.8 Repo Diff and Finder fixes', author: '', signature_status: 'N', decorations: ['HEAD -> yo7111', 'tag: v0.10.8', 'origin/main', 'yo7110', 'main'], authored_at: 1786931640, files: 1, added: 2, removed: 1, binary_files: 0}],
            worktree_status: {
              available: true,
              dirty: true,
              entries: [{status: 'M', path: 'note.txt', counts_available: true, added: 74, removed: 22, binary: false}],
              truncated: false,
              files: 3,
              added: 74,
              removed: 22,
              binary_files: 0,
              stats_available: true,
              modified_at: 1786931640,
              status_counts: {M: 3},
            },
            };
            if (url.searchParams.get('worktree') === 'only') return new Promise(resolve => {
              worktreeResponses.push(() => resolve(jsonResponse(payload)));
            });
            return jsonResponse(payload);
          }
          return originalFetch(input, options);
        };
        (async () => {
          const item = gitDiffItemFor(repo);
          openGitDiffTab(repo, {userInitiated: true});
          const panel = await waitFor(() => {
            const candidate = panelNodes.get(item);
            return candidate?.querySelector('.git-diff-worktree-summary')
              && candidate?.querySelector('.git-diff-commit-row[data-git-diff-commit]') ? candidate : null;
          });
          const fieldNames = ['caret', 'sha', 'date', 'changes', 'author', 'description'];
          const measureFields = () => {
            const dirty = panel.querySelector('.git-diff-worktree-summary');
            const commit = panel.querySelector('.git-diff-commit-row[data-git-diff-commit]');
            return fieldNames.map((name, index) => {
              const dirtyField = dirty.children[index];
              const commitField = commit.children[index];
              return {
                name,
                dirtyConnected: dirtyField.isConnected,
                commitConnected: commitField.isConnected,
                visible: getComputedStyle(dirtyField).display !== 'none' && getComputedStyle(commitField).display !== 'none',
                delta: Math.abs(dirtyField.getBoundingClientRect().left - commitField.getBoundingClientRect().left),
              };
            });
          };
          const firstFields = measureFields();
          const inlineTracks = panel.querySelector('.git-diff-worktree-summary').style.gridTemplateColumns;
          const firstDirtyChanges = panel.querySelector('.git-diff-worktree-summary .git-diff-commit-changes');
          const firstDirtyRange = document.createRange();
          firstDirtyRange.selectNodeContents(firstDirtyChanges);
          const firstDirtyLineTops = [...new Set([...firstDirtyRange.getClientRects()].map(rect => Math.round(rect.top)))];
          const firstDirtyLayout = {
            text: firstDirtyChanges.textContent,
            lines: firstDirtyLineTops.length,
            width: firstDirtyChanges.clientWidth,
            height: firstDirtyChanges.getBoundingClientRect().height,
          };
          panel.style.width = '1800px';
          await new Promise(resolve => requestAnimationFrame(resolve));
          const initialDirtyRow = panel.querySelector('.git-diff-worktree-summary');
          const commitDescription = panel.querySelector('.git-diff-commit-row[data-git-diff-commit] .git-diff-commit-description');
          const descriptionBeforeStats = commitDescription.getBoundingClientRect().left;
          applyGitDiffStatsPayload(item, gitDiffTabState.get(item), {
            shallow_boundary: 'complete',
            commits: [{sha, files: 556, added: 87420, removed: 214022, binary_files: 0, signature_status: 'N'}],
          });
          const commitDescriptionShift = commitDescription.getBoundingClientRect().left - descriptionBeforeStats;
          const immediateStatsFields = measureFields();
          const completeWorktree = await waitFor(() => worktreeResponses.shift());
          completeWorktree();
          await waitFor(() => !gitDiffTabState.get(item)?.worktreeController);
          await new Promise(resolve => requestAnimationFrame(resolve));
          // Worktree refresh retains the mounted Dirty summary and commit rows.
          // Measure that connected pair after its content update.
          const dirtyRow = panel.querySelector('.git-diff-worktree-summary');
          const commitRow = panel.querySelector('.git-diff-commit-row[data-git-diff-commit]');
          const fields = measureFields();
          const dirtyChangesWide = dirtyRow.querySelector('.git-diff-commit-changes');
          const dirtyDescriptionWide = dirtyRow.querySelector('.git-diff-commit-description');
          const dirtyCountText = document.createRange();
          dirtyCountText.selectNodeContents(dirtyRow.querySelector('.git-diff-worktree-count'));
          const commitDecorationText = document.createRange();
          commitDecorationText.selectNodeContents(commitRow.querySelector('.git-diff-commit-decoration'));
          const dirtyWide = {
            changesClientWidth: dirtyChangesWide.clientWidth,
            changesScrollWidth: dirtyChangesWide.scrollWidth,
            changesRight: dirtyChangesWide.getBoundingClientRect().right,
            descriptionLeft: dirtyDescriptionWide.getBoundingClientRect().left,
            countTextLeft: dirtyCountText.getBoundingClientRect().left,
            decorationTextLeft: commitDecorationText.getBoundingClientRect().left,
          };
          panel.style.width = '900px';
          // Measure during this transaction, before a ResizeObserver or another response can repair the row.
          const immediateMediumFields = measureFields();
          await new Promise(resolve => requestAnimationFrame(resolve));
          const mediumFields = measureFields();
          panel.style.width = '500px';
          const immediateNarrowFields = measureFields();
          await new Promise(resolve => requestAnimationFrame(resolve));
          const dirtyChangesNarrow = panel.querySelector('.git-diff-worktree-summary .git-diff-commit-changes');
          const dirtyDescriptionNarrow = panel.querySelector('.git-diff-worktree-summary .git-diff-commit-description');
          done({
            firstDirtyLayout,
            firstFields,
            immediateStatsFields,
            commitDescriptionShift,
            inlineTracks,
            fields,
            immediateMediumFields,
            mediumFields,
            immediateNarrowFields,
            dirtyRetained: dirtyRow === initialDirtyRow && initialDirtyRow.isConnected,
            dirtyChangesText: dirtyChangesWide.textContent,
            dirtyChangesClientWidth: dirtyWide.changesClientWidth,
            dirtyChangesScrollWidth: dirtyWide.changesScrollWidth,
            dirtyChangesRight: dirtyWide.changesRight,
            dirtyDescriptionWideLeft: dirtyWide.descriptionLeft,
            dirtyCountTextLeft: dirtyWide.countTextLeft,
            commitDecorationTextLeft: dirtyWide.decorationTextLeft,
            dirtyDescriptionClientWidth: dirtyDescriptionNarrow.clientWidth,
            dirtyDescriptionScrollWidth: dirtyDescriptionNarrow.scrollWidth,
            dirtyDescriptionText: dirtyDescriptionNarrow.textContent,
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })().catch(error => done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')})).finally(() => { window.fetch = originalFetch; });
        """,
        repo,
        sha,
    )
    assert not metrics.get("error"), metrics
    assert metrics["commitDescriptionShift"] > 1, metrics
    for sample in ["firstFields", "immediateStatsFields", "immediateMediumFields", "immediateNarrowFields"]:
        assert all(not field["visible"] or field["delta"] <= 1 for field in metrics[sample]), metrics[sample]
    assert metrics["inlineTracks"] == "", metrics["inlineTracks"]
    assert metrics["firstDirtyLayout"]["lines"] == 1, metrics["firstDirtyLayout"]
    assert metrics["dirtyRetained"], metrics
    assert all(field["dirtyConnected"] and field["commitConnected"] and field["visible"] and field["delta"] <= 1 for field in metrics["fields"]), metrics["fields"]
    assert all(not field["visible"] or field["delta"] <= 1 for field in metrics["mediumFields"]), metrics["mediumFields"]
    assert metrics["dirtyChangesText"] == "3 files +74 -22", metrics
    assert metrics["dirtyChangesClientWidth"] > 0 and metrics["dirtyChangesScrollWidth"] >= metrics["dirtyChangesClientWidth"], metrics
    assert metrics["dirtyChangesRight"] <= metrics["dirtyDescriptionWideLeft"], metrics
    assert abs(metrics["dirtyCountTextLeft"] - metrics["commitDecorationTextLeft"]) <= 1, metrics
    assert metrics["dirtyDescriptionText"] == "3 M", metrics
    assert metrics["dirtyDescriptionClientWidth"] > 0 and metrics["dirtyDescriptionScrollWidth"] <= metrics["dirtyDescriptionClientWidth"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_diff_dirty_worktree_is_commit_shaped_and_expandable(browser, tmp_path):
    repo = "/home/test/repo"
    sha = "a" * 40
    browser.set_window_size(1600, 900)
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "repo", "kind": "dir"}], repo: []},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/repo\"]')"
        )
    )
    metrics = browser.execute_async_script(
        """
        const repo = arguments[0];
        const sha = arguments[1];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        const requests = [];
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          requests.push(url.pathname + url.search);
          if (url.pathname === '/api/fs/git-history') return jsonResponse({
            path: repo,
             repo,
             relative_path: '',
             shallow_boundary: 'complete',
            head: sha,
            snapshot_cursor: 'dirty-snapshot',
            next_cursor: '',
            truncated: false,
            commits: [{sha, short: sha.slice(0, 9), parents: [], subject: 'Clean commit', author: 'Test', authored_at: 1786931640, files: 1, added: 2, removed: 1, binary_files: 0}],
            worktree_status: {
              available: true,
              dirty: true,
              entries: [
                {status: '??', path: 'new.txt', counts_available: true, added: 1, removed: 0, binary: false},
                {status: 'M', path: 'note.txt', counts_available: true, added: 2, removed: 1, binary: false},
              ],
              truncated: false,
              files: 2,
              added: 3,
              removed: 1,
              binary_files: 0,
              stats_available: true,
              modified_at: 1786931640,
              status_counts: {'??': 1, M: 1},
            },
          });
          if (url.pathname === '/api/fs/diff') return jsonResponse({
            path: '/home/test/repo/note.txt',
            repo,
            relative_path: 'note.txt',
            diff: '-old\\n+new\\n',
            original: 'old\\n',
            original_error: '',
            working: 'new\\n',
            working_error: '',
            working_missing: false,
            from_ref: 'HEAD',
            to_ref: 'current',
            untracked: false,
          });
          return originalFetch(input, options);
        };
        (async () => {
          const item = gitDiffItemFor(repo);
          openGitDiffTab(repo, {userInitiated: true});
          const panel = await waitFor(() => {
            const candidate = panelNodes.get(item);
            return candidate?.querySelector('.git-diff-worktree-summary') && candidate?.querySelector('.git-diff-commit-row[data-git-diff-commit]') ? candidate : null;
          });
          panel.style.width = '1200px';
          await new Promise(resolve => requestAnimationFrame(resolve));
              const details = panel.querySelector('.git-diff-worktree-status');
              const dirtyRow = panel.querySelector('.git-diff-worktree-summary');
              const commitRow = panel.querySelector('.git-diff-commit-row[data-git-diff-commit]');
              const fieldNames = ['caret', 'sha', 'date', 'changes', 'author', 'description'];
          const fields = row => Object.fromEntries(fieldNames.map((name, index) => [name, {
            text: row.children[index]?.textContent || '',
            className: row.children[index]?.className || '',
          }]));
          const alignment = fieldNames.map((name, index) => {
            const dirtyLeft = dirtyRow.children[index]?.getBoundingClientRect().left;
            const commitLeft = commitRow.children[index]?.getBoundingClientRect().left;
            return {name, dirtyLeft, commitLeft, delta: Math.abs(dirtyLeft - commitLeft)};
          });
          const alignmentVisibility = Object.fromEntries(fieldNames.map((name, index) => [
            name,
            getComputedStyle(dirtyRow.children[index]).display !== 'none',
          ]));
          panel.style.width = '';
          await new Promise(resolve => requestAnimationFrame(resolve));
          const before = {
            fields: fields(dirtyRow),
            alignment,
            alignmentVisibility,
            open: details.open,
            entries: Array.from(panel.querySelectorAll('.git-diff-worktree-entries .file-tree-row[data-path]')).map(row => ({
              status: row.querySelector('.file-tree-git-status')?.textContent || '',
              path: row.querySelector('.file-tree-name')?.textContent || '',
              changes: row.querySelector('.file-tree-diff')?.textContent || '',
              role: row.getAttribute('role'),
              tabIndex: row.tabIndex,
            })),
            statusBadges: Array.from(panel.querySelectorAll('.git-diff-worktree-entries .file-tree-git-status')).map(node => node.textContent),
                hasOldLabel: panel.querySelector('.git-diff-worktree-label') != null,
          };
          dirtyRow.click();
          await waitFor(() => details.open === true);
          const expandedRows = Array.from(panel.querySelectorAll('.git-diff-worktree-entries .file-tree-row[data-path]'));
          const visibleRows = expandedRows.filter(row => {
            const rect = row.getBoundingClientRect();
            const style = getComputedStyle(row);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          });
          const panelBodyRect = panel.querySelector('.git-diff-panel-body')?.getBoundingClientRect();
          const expanded = {
            open: details.open,
            bodyContain: getComputedStyle(panel.querySelector('.git-diff-panel-body')).contain,
            entries: expandedRows.length,
            visibleEntries: visibleRows.length,
            visiblePathEntries: visibleRows.filter(row => {
              const pathNode = row.querySelector('.file-tree-name');
              const rect = pathNode?.getBoundingClientRect();
              return rect?.width > 0 && rect?.height > 0 && pathNode?.textContent;
            }).length,
            visibleFiles: visibleRows.map(row => ({
              status: row.querySelector('.file-tree-git-status')?.textContent || '',
              path: row.querySelector('.file-tree-name')?.textContent || '',
              changes: row.querySelector('.file-tree-diff')?.textContent || '',
              changesVisible: (() => {
                const changes = row.querySelector('.file-tree-diff');
                const rect = changes?.getBoundingClientRect();
                const style = changes ? getComputedStyle(changes) : null;
                return Boolean(changes?.textContent && rect?.width > 0 && rect?.height > 0 && style?.display !== 'none' && style?.visibility !== 'hidden');
              })(),
              clippedRight: panelBodyRect ? row.getBoundingClientRect().right > panelBodyRect.right + 1 : true,
            })),
          };
          const noteRow = panel.querySelector('.git-diff-worktree-entries .file-tree-row[data-path="/home/test/repo/note.txt"]');
          if (!noteRow) throw new Error('dirty note row did not render as an actionable path row');
          noteRow.click();
          const diffRequest = await waitFor(() => requests.find(request => request.startsWith('/api/fs/diff?')) || null);
          const historicalItem = historicalFileEditorItemFor('/home/test/repo/note.txt', 'HEAD', 'current');
          const historicalActive = await waitFor(() => itemIsActivePaneTab(historicalItem) ? historicalItem : null);
          dirtyRow.click();
          await waitFor(() => details.open === false);
          const collapsed = {open: details.open, entries: panel.querySelectorAll('.git-diff-worktree-entries .file-tree-row[data-path]').length};
          done({before, collapsed, expanded, diffRequest, historicalActive, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        })().catch(error => done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')})).finally(() => { window.fetch = originalFetch; });
        """,
        repo,
        sha,
    )
    assert not metrics.get("error"), metrics
    assert metrics["before"]["fields"]["sha"]["text"] == "Dirty", metrics
    assert metrics["before"]["fields"]["date"]["text"], metrics
    assert metrics["before"]["fields"]["changes"]["text"] == "2 files +3 -1", metrics
    assert metrics["before"]["fields"]["author"]["text"] == "", metrics
    assert metrics["before"]["fields"]["description"]["text"] == "1 ?? · 1 M", metrics
    assert all(metrics["before"]["alignmentVisibility"].values()), metrics["before"]["alignmentVisibility"]
    assert all(field["delta"] <= 1 for field in metrics["before"]["alignment"]), metrics["before"]["alignment"]
    assert metrics["before"]["entries"] == [
        {"status": "?", "path": "new.txt", "changes": "+1", "role": "treeitem", "tabIndex": 0},
        {"status": "M", "path": "note.txt", "changes": "+2 -1", "role": "treeitem", "tabIndex": -1},
    ], metrics
    assert metrics["before"]["statusBadges"] == ["?", "M"], metrics
    assert not metrics["before"]["hasOldLabel"], metrics
    assert metrics["collapsed"] == {"open": False, "entries": 2}, metrics
    assert metrics["expanded"]["visiblePathEntries"] == metrics["expanded"]["entries"], metrics["expanded"]
    assert metrics["expanded"] == {
        "open": True,
        "bodyContain": "strict",
        "entries": 2,
        "visibleEntries": 2,
        "visiblePathEntries": 2,
        "visibleFiles": [
            {"status": "?", "path": "new.txt", "changes": "+1", "changesVisible": True, "clippedRight": False},
            {"status": "M", "path": "note.txt", "changes": "+2 -1", "changesVisible": True, "clippedRight": False},
        ],
    }, metrics
    assert metrics["diffRequest"] == "/api/fs/diff?path=%2Fhome%2Ftest%2Frepo%2Fnote.txt&from=HEAD&to=current", metrics
    expected_historical_item = "filehistory:" + quote(
        json.dumps(["/home/test/repo/note.txt", "HEAD", "current"], separators=(",", ":")),
        safe="",
    )
    assert metrics["historicalActive"] == expected_historical_item, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_repo_diff_commit_row_click_and_touch_expand_while_a_terminal_keeps_focus(browser, tmp_path):
    # iOS Safari keeps focus in the terminal after a tap on a plain row; the row click must still expand.
    repo = "/home/test/repo"
    sha = "a" * 40
    browser.set_window_size(1600, 900)
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "repo", "kind": "dir"}], repo: []},
    )
    result = browser.execute_async_script(
        """
        const repo = arguments[0];
        const sha = arguments[1];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/git-history') return jsonResponse({
            path: repo, repo, relative_path: '', shallow_boundary: 'complete', head: sha,
            snapshot_cursor: 'snapshot', next_cursor: '', truncated: false,
            commits: [{sha, short: sha.slice(0, 9), parents: [], subject: 'Clean commit', author: 'Test', authored_at: 1786931640, files: 1, added: 2, removed: 1, binary_files: 0}],
            worktree_status: {available: true, dirty: true, entries: [{status: 'M', path: 'note.txt', counts_available: true, added: 2, removed: 1, binary: false}], truncated: false, files: 1, added: 2, removed: 1, binary_files: 0, stats_available: true, modified_at: 1786931640, status_counts: {M: 1}},
          });
          return originalFetch(input, options);
        };
        (async () => {
          const item = gitDiffItemFor(repo);
          openGitDiffTab(repo, {userInitiated: true});
          const panel = await waitFor(() => panelNodes.get(item)?.querySelector('.git-diff-commit-row[data-git-diff-commit]') ? panelNodes.get(item) : null);
          const terminal = document.createElement('div');
          terminal.className = 'xterm';
          terminal.innerHTML = '<textarea class="xterm-helper-textarea"></textarea>';
          document.body.appendChild(terminal);
          terminal.querySelector('textarea').focus();
          const focused = document.activeElement?.className || '';
          const row = () => panel.querySelector('.git-diff-commit-row[data-git-diff-commit]');
          row().click();
          await waitFor(() => row()?.getAttribute('aria-expanded') === 'true');
          const clickExpanded = row().getAttribute('aria-expanded');
          row().click();
          await waitFor(() => row()?.getAttribute('aria-expanded') === 'false');
          // A touch tap whose click Safari never sends still toggles, and a late click does not undo it.
          const rect = row().getBoundingClientRect();
          const init = {bubbles: true, cancelable: true, composed: true, pointerId: 9, pointerType: 'touch', isPrimary: true,
            button: 0, buttons: 1, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
          row().dispatchEvent(new PointerEvent('pointerdown', init));
          row().dispatchEvent(new PointerEvent('pointerup', {...init, buttons: 0}));
          await waitFor(() => row()?.getAttribute('aria-expanded') === 'true');
          row().dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: init.clientX, clientY: init.clientY}));
          await new Promise(resolve => setTimeout(resolve, 200));
          const touchExpanded = row().getAttribute('aria-expanded');
          const details = panel.querySelector('.git-diff-worktree-status');
          const summary = details.querySelector(':scope > .git-diff-worktree-summary');
          const dirtyBefore = details.open;
          const dirtyRect = summary.getBoundingClientRect();
          const dirtyInit = {...init, pointerId: 10, clientX: dirtyRect.left + dirtyRect.width / 2, clientY: dirtyRect.top + dirtyRect.height / 2};
          summary.dispatchEvent(new PointerEvent('pointerdown', dirtyInit));
          summary.dispatchEvent(new PointerEvent('pointerup', {...dirtyInit, buttons: 0}));
          await waitFor(() => details.open === true);
          summary.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: dirtyInit.clientX, clientY: dirtyInit.clientY}));
          await new Promise(resolve => setTimeout(resolve, 200));
          terminal.remove();
          done({focused, clickExpanded, touchExpanded, dirtyBefore, dirtyOpen: details.open});
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        repo,
        sha,
    )
    assert result == {"focused": "xterm-helper-textarea", "clickExpanded": "true", "touchExpanded": "true", "dirtyBefore": False, "dirtyOpen": True}, result


def test_finder_context_diff_repo_eligibility_and_touch_long_press(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
            settings={"file_explorer": {"root_mode": "fixed"}},
            fs_entries={
                "/home/test": [
                    {"name": "repo", "kind": "dir", "is_repo": True},
                    {"name": "plain", "kind": "dir"},
                ],
            "/home/test/repo": [
                {"name": "binary.dat", "kind": "file", "size": 32},
                {"name": "large.txt", "kind": "file", "size": 20971521},
            ],
            "/home/test/plain": [],
        },
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/repo"]')
              && document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/plain"]');
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          const info = path => { const repoBacked = path === '/home/test/repo' || path.startsWith('/home/test/repo/'), binary = path.endsWith('/binary.dat'), large = path.endsWith('/large.txt'); return {path, name: path.split('/').filter(Boolean).pop() || '/', kind: binary || large ? 'file' : 'dir', realpath: path, ...(repoBacked ? {repo_root: '/home/test/repo', relative_path: path.slice('/home/test/repo'.length).replace(/^\\//, ''), diff_capable: true, git_tracked: true, git_history: [{ref: 'HEAD'}, {ref: 'parent'}], git_has_history: true} : {}), ...(binary ? {size: 32, preview_mime: 'application/octet-stream', diff_capable: false} : {}), ...(large ? {size: 20971521, preview_mime: 'text/plain', diff_capable: false} : {})}; };
          if (url.pathname === '/api/fs/fast/list') { const path = url.searchParams.get('path') || ''; return jsonResponse({path, entries: window.__fixtureFsEntries[path] || []}); }
          if (url.pathname === '/api/fs/info') return jsonResponse(info(url.searchParams.get('path') || ''));
          if (url.pathname === '/api/fs/batch') {
            const body = JSON.parse(options.body || '{}');
            return jsonResponse({responses: (body.requests || []).map((request, index) => {
              const repoBacked = request.path === '/home/test/repo' || request.path.startsWith('/home/test/repo/');
              const binary = request.path.endsWith('/binary.dat');
              const large = request.path.endsWith('/large.txt');
              return {
                id: request.id ?? index,
                ok: true,
                status: 200,
                    payload: info(request.path),
              };
            })});
          }
          return originalFetch(input, options);
        };
        const menuButtons = async path => {
          closeFileContextMenu();
          const selector = '#panel-__finder__ .file-tree-row[data-path="' + path + '"]';
          const row = await waitFor(() => document.querySelector(selector), {
            timeoutMs: 5000,
            description: `Finder context-menu row ${path}`,
          });
          row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
              const buttons = await waitFor(() => { const values = Array.from(document.querySelectorAll('.file-context-menu button')), diff = values.find(button => button.textContent.trim() === 'ΔShow Diff'); if (!values.length || (path === '/home/test/repo' && fileTreeActionPaths(path).length === 1 && (!diff || diff.disabled)) || (path.startsWith('/home/test/repo/') && (!diff || diff.title === 'Diff not available'))) return null; return values; });
          return buttons;
        };
        const menuLabels = async path => {
          const buttons = await menuButtons(path);
          return buttons.map(button => button.textContent.trim());
        };
        (async () => {
          invalidateFileExplorerFsCaches();
          const eligible = await menuLabels('/home/test/repo');
          const plain = await menuLabels('/home/test/plain');
          document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/repo"]').click();
          document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/repo"]').click();
          await waitFor(() => document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/repo/binary.dat"]'));
          const binary = (await menuButtons('/home/test/repo/binary.dat')).map(button => ({
            label: button.textContent.trim(), disabled: button.disabled, title: button.title,
          }));
          const large = (await menuButtons('/home/test/repo/large.txt')).map(button => ({
            label: button.textContent.trim(), disabled: button.disabled, title: button.title,
          }));

          selectFileTreePath('/home/test/repo');
          selectFileTreePath('/home/test/plain', {clear: false});
          const multiple = await menuLabels('/home/test/repo');

          selectFileTreePath('/home/test/repo');
          closeFileContextMenu();
          const touchRow = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/repo"]');
          touchRow.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerId: 41,
            pointerType: 'touch',
            isPrimary: true,
            button: 0,
            clientX: 36,
            clientY: 36,
          }));
          const touchButtons = await waitFor(() => {
            const values = Array.from(document.querySelectorAll('.file-context-menu button'));
            return values.length ? values : null;
          });
          done({
            eligible,
            plain,
            binary,
            large,
            multiple,
            touch: touchButtons.map(button => button.textContent.trim()),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })().catch(error => done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')})).finally(() => {
          window.fetch = originalFetch;
        });
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["eligible"][0] == "ΔShow Diff", metrics
    assert all(label not in metrics["eligible"] for label in ["Edit in new tab", "Preview in new tab"]), metrics
    assert "ΔShow Diff" not in metrics["plain"], metrics
    assert "ΔShow Diff" not in metrics["multiple"], metrics
    binary_diff = next(button for button in metrics["binary"] if button["label"] == "ΔShow Diff")
    large_diff = next(button for button in metrics["large"] if button["label"] == "ΔShow Diff")
    assert binary_diff["disabled"] is True and "binary" in binary_diff["title"].lower(), metrics
    assert large_diff["disabled"] is True and "large" in large_diff["title"].lower(), metrics
    assert metrics["touch"][0] == "ΔShow Diff", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_diff_repo_history_opens_ref_pinned_current_editor(browser, tmp_path):
    repo = "/home/test/repo"
    nested = f"{repo}/src"
    sha_a = "a" * 40
    parent_a = "b" * 40
    second_parent = "c" * 40
    sha_b = "d" * 40
    parent_b = "e" * 40
    historical_path = f"{nested}/new.js"
    fr_catalog = json.loads((Path(__file__).resolve().parents[1] / "static/locales/fr.json").read_text(encoding="utf-8"))
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={
            "/home/test": [{"name": "repo", "kind": "dir"}],
            repo: [{"name": "src", "kind": "dir"}, {"name": "README.md", "kind": "file"}],
            nested: [{"name": "new.js", "kind": "file"}],
        },
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/repo\"]')"
        )
    )
    metrics = browser.execute_async_script(
        """
        const repo = arguments[0];
        const nested = arguments[1];
        const shaA = arguments[2];
        const parentA = arguments[3];
        const secondParent = arguments[4];
        const shaB = arguments[5];
        const parentB = arguments[6];
        const historicalPath = arguments[7];
        const frCatalog = arguments[8];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        const requests = [];
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          requests.push(url.pathname + url.search);
          if (url.pathname === '/api/fs/batch') {
            const body = JSON.parse(options.body || '{}');
            return jsonResponse({responses: (body.requests || []).map((request, index) => ({
              id: request.id ?? index,
              ok: true,
              status: 200,
              payload: {
                path: request.path,
                name: request.path.split('/').filter(Boolean).pop() || '/',
                kind: request.path === historicalPath ? 'file' : 'dir',
                realpath: request.path,
                ...(request.path === repo || request.path.startsWith(repo + '/') ? {repo_root: repo} : {}),
              },
            }))});
          }
          if (url.pathname === '/api/fs/git-history' && url.searchParams.get('worktree') === 'only') {
            return jsonResponse({path: url.searchParams.get('path'), repository_identity: '', dirty_count: 2, dirty_entries: [{status: ' M', path: 'README.md'}, {status: '??', path: 'new file.txt'}], dirty_entries_truncated: false});
          }
          if (url.pathname === '/api/fs/git-history') {
            const path = url.searchParams.get('path');
            if (url.searchParams.get('cursor') === 'page-2') return jsonResponse({
              path,
               repo,
               relative_path: path === repo ? '' : 'src',
               shallow_boundary: 'complete',
              head: shaA,
              hosted_remote: {provider: 'github', base_url: 'https://github.com/example/project'},
              branch: 'yo7110',
              dirty_count: 2,
              dirty_entries: [{status: ' M', path: 'README.md'}, {status: '??', path: 'new file.txt'}],
              snapshot_cursor: 'snapshot-zero',
              next_cursor: '',
              truncated: false,
              commits: [{
                sha: 'f'.repeat(40),
                short: 'f'.repeat(9),
                parents: [shaB],
                subject: 'Oldest loaded page',
                author: 'Older Author',
                authored_at: 1786758840,
                files: 1,
                added: 1,
                removed: 0,
                binary_files: 0,
              }],
            });
            return jsonResponse({
              path,
             repo,
             relative_path: path === repo ? '' : 'src',
             shallow_boundary: 'complete',
              head: shaA,
              hosted_remote: {provider: 'github', base_url: 'https://github.com/example/project'},
              branch: 'yo7110',
              dirty_count: 2,
              dirty_entries: [{status: ' M', path: 'README.md'}, {status: '??', path: 'new file.txt'}],
              snapshot_cursor: 'snapshot-zero',
              next_cursor: 'page-2',
              truncated: false,
              commits: [
                {
                  sha: shaA,
                  short: shaA.slice(0, 9),
                  parents: [parentA, secondParent],
                  subject: 'Merge exact history #123 ' + 'with a long description '.repeat(12).trim(),
                  decorations: ['HEAD -> yo7110', 'tag: v0.8.8', 'origin/main', 'tag: ' + 'long-tag-'.repeat(20)],
                  author: 'Keiven Chang',
                  authored_at: 1786931640,
                  files: 3,
                  added: 5,
                  removed: 6,
                  binary_files: 1,
                },
                {
                  sha: shaB,
                  short: shaB.slice(0, 9),
                  parents: [parentB],
                  subject: 'Older ordinary change',
                  author: 'Other Author',
                  authored_at: 1786845240,
                  files: 1,
                  added: 2,
                  removed: 1,
                  binary_files: 0,
                },
              ],
            });
          }
          if (url.pathname === '/api/fs/git-commit') {
            const sha = url.searchParams.get('commit');
            if (sha === shaA) return jsonResponse({
               repo,
               scope_path: '',
               shallow_boundary: 'complete',
              sha: shaA,
              parents: [parentA, secondParent],
              from_ref: parentA,
              to_ref: shaA,
              subject: 'Merge exact history #123 ' + 'with a long description '.repeat(12).trim(),
              message: 'Merge exact history #123 ' + 'with a long description '.repeat(12).trim() + '\\n\\nBody text',
              authored_at: 1786931640,
              message_truncated: false,
              files_truncated: false,
              truncated: false,
              files: [
                {status: 'R', path: 'src/new.js', old_path: 'src/old.js', added: 5, removed: 2, binary: false, counts_available: true},
                {status: 'M', path: 'assets/data.bin', old_path: '', added: null, removed: null, binary: true, counts_available: true},
                {status: 'D', path: 'gone.txt', old_path: '', added: 0, removed: 4, binary: false, counts_available: true},
              ],
            });
            return jsonResponse({
               repo,
               scope_path: '',
               shallow_boundary: 'complete',
              sha: shaB,
              parents: [parentB],
              from_ref: parentB,
              to_ref: shaB,
              subject: 'Older ordinary change',
              message: 'Older ordinary change\\n\\nSecond body',
              authored_at: 1786845240,
              message_truncated: false,
              files_truncated: false,
              truncated: false,
              files: [
                {status: 'M', path: 'README.md', old_path: '', added: 2, removed: 1, binary: false, counts_available: true},
              ],
            });
          }
          if (url.pathname === '/api/fs/diff') return jsonResponse({
            repo,
            relative_path: 'src/new.js',
            from_ref: url.searchParams.get('from'),
            to_ref: url.searchParams.get('to'),
            diff: '@@ -1 +1 @@\\n-export const value = 1;\\n+export const value = 2;\\n',
            original: 'export const value = 1;\\n',
            working: 'export const value = 2;\\n',
          });
          if (url.pathname === '/static/locales/fr.json') return jsonResponse(frCatalog);
          return originalFetch(input, options);
        };
        const chooseFinderAction = async (path, label) => {
          closeFileContextMenu();
          const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="' + path + '"]');
          if (!row) throw new Error('Finder row missing: ' + path);
          row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
          const button = await waitFor(() => Array.from(document.querySelectorAll('.file-context-menu button')).find(
            candidate => candidate.textContent.trim() === label,
          ));
          if (button.disabled) throw new Error(label + ' disabled: ' + button.title);
          button.click();
        };
        const fieldVisibility = panel => {
          const shown = selector => getComputedStyle(panel.querySelector(selector)).display !== 'none';
          return {
            sha: shown('.git-diff-commit-sha'),
            date: shown('.git-diff-commit-date'),
            changes: shown('.git-diff-commit-changes'),
            author: shown('.git-diff-commit-author'),
            description: shown('.git-diff-commit-description'),
          };
        };
        (async () => {
          invalidateFileExplorerFsCaches();
          document.querySelector('#panel-__finder__ .file-tree-row[data-path="' + repo + '"]').click();
          await waitFor(() => document.querySelector('#panel-__finder__ .file-tree-row[data-path="' + nested + '"]'));

          await chooseFinderAction(repo, 'ΔShow Diff');
          const rootItem = gitDiffItemFor(repo);
          let rootPanel = await waitFor(() => {
            const panel = panelNodes.get(rootItem);
            return panel && panel.querySelectorAll('.git-diff-commit-row').length >= 2 ? panel : null;
          });
          const rootRows = Array.from(rootPanel.querySelectorAll('.git-diff-commit-row'));
          const commitOrder = rootRows.map(row => row.dataset.gitDiffCommit);
          const rootHistoryBody = rootPanel.querySelector('.git-diff-panel-body');
          const dirtySummary = rootHistoryBody.querySelector('.git-diff-dirty-summary');
          const repoSurface = {
            meta: rootPanel.querySelector('.git-diff-meta')?.textContent || '',
            dirtyCount: dirtySummary?.querySelector('.git-diff-dirty-count')?.textContent || '',
            dirtyEntries: Array.from(dirtySummary?.querySelectorAll('.git-diff-dirty-entry') || []).map(row => row.textContent),
            decorations: Array.from(rootRows[0].querySelectorAll('.git-diff-commit-decoration')).map(node => node.textContent),
            summaryImmediatelyBeforeCommits: Array.from(rootHistoryBody.children).indexOf(dirtySummary)
              === Array.from(rootHistoryBody.children).indexOf(rootHistoryBody.querySelector('.git-diff-commits')) - 1,
          };
          const rootState = gitDiffTabState.get(rootItem);
          const savedDirtyCount = rootState.dirtyCount;
          const savedDirtyEntries = rootState.dirtyEntries;
          rootState.dirtyCount = 0;
          rootState.dirtyEntries = [];
          renderGitDiffPanel(rootItem);
          const cleanSummaryText = rootPanel.querySelector('.git-diff-dirty-count')?.textContent || '';
          rootState.dirtyCount = savedDirtyCount;
          rootState.dirtyEntries = savedDirtyEntries;
          renderGitDiffPanel(rootItem);
          const fieldOrder = Array.from(rootRows[0].children).map(node => node.className.split(' ')[0]);
          const shaLink = rootRows[0].querySelector('.git-diff-commit-sha');
          const changeLink = rootRows[0].querySelector('.git-diff-change-link');
          changeLink.addEventListener('click', event => event.preventDefault(), {once: true});
          changeLink.click();
          await new Promise(resolve => requestAnimationFrame(resolve));
          const hostedLinks = {
            sha: shaLink?.href || '',
            change: changeLink?.href || '',
            expandedAfterLink: rootRows[0].getAttribute('aria-expanded'),
          };
          const summaryColors = {
            added: getComputedStyle(rootRows[0].querySelector('.git-diff-commit-added')).color,
            removed: getComputedStyle(rootRows[0].querySelector('.git-diff-commit-removed')).color,
          };
          const branchNode = rootPanel.querySelector('.git-diff-branch');
          const branchStyle = branchNode ? getComputedStyle(branchNode) : null;
          const branchColor = branchStyle?.color || '';
          const branchWeight = branchStyle?.fontWeight || '';
          rootPanel.style.width = '1200px';
          await new Promise(resolve => requestAnimationFrame(resolve));
          const alignedColumnVisibility = fieldVisibility(rootPanel);
          const firstDate = rootRows[0].querySelector('.git-diff-commit-date');
          const firstChanges = rootRows[0].querySelector('.git-diff-commit-changes');
          const dateTextRange = document.createRange();
          dateTextRange.selectNodeContents(firstDate);
          const changesTextRange = document.createRange();
          changesTextRange.selectNodeContents(firstChanges);
          const rowFontSize = Number.parseFloat(getComputedStyle(rootRows[0]).fontSize);
          const compactHistoryFields = {
            dateScale: Number((Number.parseFloat(getComputedStyle(firstDate).fontSize) / rowFontSize).toFixed(3)),
            changesScale: Number((Number.parseFloat(getComputedStyle(firstChanges).fontSize) / rowFontSize).toFixed(3)),
            dateToChangesGap: Number((changesTextRange.getBoundingClientRect().left - dateTextRange.getBoundingClientRect().right).toFixed(2)),
          };
          const columnStarts = Object.fromEntries([
            'sha',
            'date',
            'changes',
            'author',
            'description',
          ].map(field => [field, rootRows.map(row => Number(
            row.querySelector('.git-diff-commit-' + field).getBoundingClientRect().left.toFixed(2),
          ))]));
          const rowRects = rootRows.map(row => row.getBoundingClientRect());
          const rowDensity = {
            heights: rowRects.map(rect => Number(rect.height.toFixed(2))),
            gaps: rowRects.slice(1).map((rect, index) => Number(
              (rect.top - rowRects[index].bottom).toFixed(2),
            )),
          };
          rootPanel.style.width = '';
          await new Promise(resolve => requestAnimationFrame(resolve));
          rootRows[0].click();
          rootRows[0].dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true}));
          await waitFor(() => document.activeElement === rootRows[1]);
          const commitRoving = {
            focused: document.activeElement?.dataset?.gitDiffCommit || '',
            tabStops: rootRows.filter(row => row.tabIndex === 0).map(row => row.dataset.gitDiffCommit),
          };
          rootRows[1].dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true}));
          await waitFor(() => (
            rootPanel.querySelectorAll('.git-diff-commit-detail').length === 2
            && rootPanel.querySelectorAll('.git-diff-commit-detail .git-diff-file-tree').length === 2
             && Array.from(rootPanel.querySelectorAll('.git-diff-commit-row')).slice(0, 2).every(row => row.getAttribute('aria-expanded') === 'true')
          ));
          const details = Array.from(rootPanel.querySelectorAll('.git-diff-commit-detail'));
          const firstDetail = details.find(detail => detail.dataset.gitDiffCommitDetail === shaA);
          const secondDetail = details.find(detail => detail.dataset.gitDiffCommitDetail === shaB);
          const focusAfterAsync = document.activeElement?.dataset?.gitDiffCommit || '';
          rootPanel.style.width = '420px';
          const expandedMessage = firstDetail.querySelector('.git-diff-commit-message');
          const expandedRefs = [...firstDetail.querySelectorAll('.git-diff-commit-decoration')];
          const lineCount = node => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return new Set([...range.getClientRects()].map(rect => rect.top)).size;
          };
          const descriptionPlacement = {
            rowDescription: rootRows[0].querySelector('.git-diff-commit-description')?.textContent || '',
            refs: expandedRefs.map(node => node.textContent),
            refsFit: expandedRefs.every(node => node.scrollWidth <= node.clientWidth + 1),
            longRefWraps: expandedRefs.length > 0 && lineCount(expandedRefs.at(-1)) > 1,
            subjectWraps: lineCount(expandedMessage) > 4,
            messageFits: expandedMessage.scrollWidth <= expandedMessage.clientWidth + 1,
            changeLink: expandedMessage.querySelector('.git-diff-change-link')?.href || '',
          };
          rootPanel.style.width = '';
          const firstFileTree = firstDetail.querySelector('.git-diff-file-tree');
          const firstTreeRows = Array.from(firstFileTree.querySelectorAll('.file-tree-row[data-path]'));
          firstTreeRows[0].focus();
          firstTreeRows[0].dispatchEvent(new KeyboardEvent('keydown', {key: 'End', bubbles: true, cancelable: true}));
          await waitFor(() => document.activeElement === firstTreeRows[firstTreeRows.length - 1]);
          const fileRoving = {
            focused: document.activeElement?.dataset?.path || '',
            expected: firstTreeRows[firstTreeRows.length - 1].dataset.path,
            tabStops: firstTreeRows.filter(row => row.tabIndex === 0).map(row => row.dataset.path),
          };
          // Regression: collapsing then re-expanding a directory row inside a git-diff commit's file
          // tree must keep aria-expanded (and the child rows) in sync with the diff viewer's own
          // per-tab collapsedSet, not some unrelated global collapse tracker.
          const dirSelector = '.file-tree-row[data-path="' + nested + '"][data-kind="dir"]';
          const childSelector = '.file-tree-row[data-git-diff-commit-path="' + historicalPath + '"]';
          const dirRowBefore = firstFileTree.querySelector(dirSelector);
          if (!dirRowBefore) throw new Error('diff file-tree dir row missing: ' + nested);
          const dirToggle = {
            expandedBefore: dirRowBefore.getAttribute('aria-expanded'),
            childPresentBefore: firstFileTree.querySelector(childSelector) != null,
          };
          dirRowBefore.click();
          await waitFor(() => firstFileTree.querySelector(dirSelector)?.getAttribute('aria-expanded') === 'false');
          dirToggle.expandedAfterCollapse = firstFileTree.querySelector(dirSelector)?.getAttribute('aria-expanded') || '';
          dirToggle.childPresentAfterCollapse = firstFileTree.querySelector(childSelector) != null;
          firstFileTree.querySelector(dirSelector).click();
          await waitFor(() => firstFileTree.querySelector(childSelector) != null);
          dirToggle.expandedAfterReexpand = firstFileTree.querySelector(dirSelector)?.getAttribute('aria-expanded') || '';
          dirToggle.childPresentAfterReexpand = firstFileTree.querySelector(childSelector) != null;
          const changedRows = Object.fromEntries(Array.from(firstDetail.querySelectorAll('.file-tree-row[data-git-diff-commit-path]')).map(row => [
              row.dataset.gitDiffCommitPath,
              {
                text: row.textContent.replace(/\\s+/g, ' ').trim(),
                name: row.querySelector('.file-tree-name')?.textContent || '',
                status: row.querySelector('.file-tree-git-status')?.textContent || '',
                diff: row.querySelector('.file-tree-diff')?.textContent.replace(/\\s+/g, ' ').trim() || '',
            },
          ]));
          const renameRow = firstDetail.querySelector('.file-tree-row[data-git-diff-commit-path="' + historicalPath + '"]');
          if (!renameRow) throw new Error('renamed historical file row missing: ' + JSON.stringify({
            expected: historicalPath,
            rows: Array.from(firstDetail.querySelectorAll('.file-tree-row')).map(row => ({
              path: row.dataset.gitDiffCommitPath || '',
              kind: row.dataset.kind || '',
              text: row.textContent.replace(/\\s+/g, ' ').trim(),
            })),
          }));
          setFileState(historicalPath, {
            kind: 'text',
            original: 'working tree\\n',
            content: 'working tree dirty\\n',
            dirty: true,
            externalMissing: true,
          });
          const workingItem = fileEditorItemFor(historicalPath);
          addFileEditorTabItem(historicalPath, workingItem);
          applyLayoutSlots(layoutWithItems(layoutSlots, [workingItem], slotForItem(rootItem)), {focusSession: rootItem, prune: false});
          renameRow.click();

          const historicalItem = historicalFileEditorItemFor(historicalPath, parentA, shaA);
          const historicalPanel = await waitFor(() => {
            const panel = panelNodes.get(historicalItem);
            const state = fileEditorStateForItem(historicalPath, historicalItem);
            return panel
              && state?.diffLoaded === true
              && state.content === 'export const value = 2;\\n'
              && editorViewModeFor(historicalPath, historicalItem) === 'diff'
              ? panel
              : null;
          });
          const toolbarFit = await (async () => {
            const toolbar = historicalPanel.querySelector('.file-editor-toolbar');
            const pathLabel = historicalPanel.querySelector('.file-editor-path');
            pathLabel.textContent = '/home/test/repo/' + 'a-long-directory-name/'.repeat(12) + 'new.js';
            toolbar.style.width = '360px';
            toolbar.style.flex = '0 0 360px';
            updateFileEditorToolbarSeparators(historicalPanel);
            updateFileEditorToolbarModeLabels(historicalPanel, toolbar);
            await waitFor(() => toolbar.clientWidth > 0 && !toolbar.classList.contains('file-editor-toolbar-labels-fit'));
            const measure = () => {
              const controls = [...toolbar.querySelectorAll('.file-editor-toolbar-zone')].flatMap(zone =>
                zone.classList.contains('file-editor-toolbar-center') ? [zone] : [...zone.children],
              ).filter(node => node.getClientRects().length && getComputedStyle(node).display !== 'none');
              const boxes = controls.map(node => node.getBoundingClientRect());
              const overlaps = boxes.some((box, index) => boxes.slice(index + 1).some(other =>
                Math.min(box.right, other.right) - Math.max(box.left, other.left) > 1
                && Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) > 1,
              ));
              return {labels: [...toolbar.querySelectorAll('.file-editor-mode-label')].map(node => getComputedStyle(node).display),
                overflow: toolbar.scrollWidth > toolbar.clientWidth + 1, overlaps,
                controls: controls.map(node => ({className:node.className, left:node.getBoundingClientRect().left, right:node.getBoundingClientRect().right}))};
            };
            const narrow = measure();
            pathLabel.textContent = '/home/test/repo/src/new.js';
            toolbar.style.width = '1100px';
            toolbar.style.flex = '0 0 1100px';
            updateFileEditorToolbarSeparators(historicalPanel);
            updateFileEditorToolbarModeLabels(historicalPanel, toolbar);
            await waitFor(() => toolbar.classList.contains('file-editor-toolbar-labels-fit'));
            const wide = measure();
            return {narrow, wide};
          })();
          if (toolbarFit.narrow.labels.some(display => display !== 'none') || toolbarFit.narrow.overlaps) {
            throw new Error('narrow Differ toolbar does not fit cleanly: ' + JSON.stringify(toolbarFit.narrow));
          }
          if (toolbarFit.wide.labels.some(display => display === 'none') || toolbarFit.wide.overflow || toolbarFit.wide.overlaps) {
            throw new Error('wide Differ toolbar labels are hidden or controls do not fit: ' + JSON.stringify(toolbarFit.wide));
          }
          historicalPanel.querySelector('.file-editor-toolbar').style.width = '';
          historicalPanel.querySelector('.file-editor-toolbar').style.flex = '';
          const historicalState = fileEditorStateForItem(historicalPath, historicalItem);
          const editButton = historicalPanel.querySelector('[data-editor-mode="edit"]');
          const previewButton = historicalPanel.querySelector('[data-editor-mode="preview"]');
          const diffButton = historicalPanel.querySelector('.file-editor-diff-panel');
          const historicalTab = document.querySelector('[data-pane-tab="' + CSS.escape(historicalItem) + '"]');
          const historicalBeforePreview = {
            tabType: tabTypeForItem(historicalItem)?.key,
            mode: editorViewModeFor(historicalPath, historicalItem),
            comparison: historicalState.historicalComparisonKind,
            content: historicalState.content,
            from: historicalState.diffFromRef,
            to: historicalState.diffToRef,
            editDisabled: editButton?.disabled === true,
            diffSelected: diffButton?.getAttribute('aria-pressed') === 'true',
            dirtyChrome: historicalTab?.querySelector('.file-tab-dirty') != null,
            missingChrome: historicalTab?.classList.contains('file-missing') === true,
            missingAria: historicalTab?.getAttribute('aria-label')?.includes('Missing') === true,
            tabLabel: historicalTab?.querySelector('.session-button-dir')?.textContent || '',
          };
          previewButton.click();
          await waitFor(() => editorViewModeFor(historicalPath, historicalItem) === 'preview');
          editButton.click();
          const historicalAfterPreview = {
            mode: editorViewModeFor(historicalPath, historicalItem),
            content: fileEditorStateForItem(historicalPath, historicalItem)?.content,
            dirty: fileEditorStateForItem(historicalPath, historicalItem)?.dirty === true,
            previewSelected: previewButton.getAttribute('aria-pressed') === 'true',
            tabLabel: document.querySelector('[data-pane-tab="' + CSS.escape(historicalItem) + '"] .session-button-dir')?.textContent || '',
          };

          await editorNavBack();
          await waitFor(() => activeItemForSide(slotForItem(rootItem)) === rootItem);
          activatePaneTab(slotForItem(historicalItem), historicalItem, {userInitiated: true});
          await waitFor(() => activeItemForSide(slotForItem(historicalItem)) === historicalItem);

          let renamePromptCalls = 0;
          const originalPrompt = window.prompt;
          window.prompt = () => {
            renamePromptCalls += 1;
            return 'renamed.js';
          };
          historicalTab.dispatchEvent(new MouseEvent('dblclick', {bubbles: true, cancelable: true}));
          window.prompt = originalPrompt;
          const minimizeButtons = Array.from(document.querySelectorAll(
            '[data-pane-minimize="' + CSS.escape(historicalItem) + '"]'
          ));
          const minimizeButton = minimizeButtons.find(button => button.offsetParent !== null) || minimizeButtons[0];
          if (!minimizeButton) throw new Error('historical diff pane minimize control missing');
          minimizeButton.click();
          await waitFor(() => activeItemForSide(slotForItem(rootItem)) === rootItem);
          const historicalAfterMinimize = {
            stillInLayout: itemInLayout(historicalItem),
            activeItem: activeItemForSide(slotForItem(rootItem)),
            historicalState: fileEditorStateForItem(historicalPath, historicalItem) != null,
            workingContent: fileStateFor(historicalPath)?.content,
            workingDirty: fileStateFor(historicalPath)?.dirty === true,
          };

          activatePaneTab(slotForItem(historicalItem), historicalItem, {userInitiated: true});
          await waitFor(() => activeItemForSide(slotForItem(historicalItem)) === historicalItem);
          const dismissButton = document.querySelector(
            '[data-pane-tab="' + CSS.escape(historicalItem) + '"] [data-pane-tab-close]'
          );
          if (!dismissButton) throw new Error('historical diff tab dismiss control missing');
          dismissButton.click();
          await waitFor(() => !itemInLayout(historicalItem));
          const historicalAfterClose = {
            renamePromptCalls,
            stillInLayout: itemInLayout(historicalItem),
            activeItem: activeItemForSide(slotForItem(rootItem)),
            historicalState: fileEditorStateForItem(historicalPath, historicalItem) != null,
            workingContent: fileStateFor(historicalPath)?.content,
            workingDirty: fileStateFor(historicalPath)?.dirty === true,
          };

          if (!rootHistoryBody) throw new Error('root diff history body is missing');
          rootHistoryBody.scrollTop = rootHistoryBody.scrollHeight;
          rootHistoryBody.dispatchEvent(new Event('scroll'));
          await waitFor(() => rootPanel.querySelectorAll('.git-diff-commit-row').length === 3);
          const loadedOrder = Array.from(rootPanel.querySelectorAll('.git-diff-commit-row')).map(row => row.dataset.gitDiffCommit);

          rootPanel.style.width = '900px';
          await new Promise(resolve => requestAnimationFrame(resolve));
          const wideRetention = fieldVisibility(rootPanel);
          rootPanel.style.width = '700px';
          await new Promise(resolve => requestAnimationFrame(resolve));
          const mediumRetention = fieldVisibility(rootPanel);
          rootPanel.style.width = '500px';
          await new Promise(resolve => requestAnimationFrame(resolve));
          const narrowRetention = fieldVisibility(rootPanel);
          rootPanel.style.width = '';

          const darkPaint = getComputedStyle(rootPanel).backgroundColor;
          globalThemeMode = 'light';
          applyGlobalThemeMode({updateEditor: true});
          await new Promise(resolve => requestAnimationFrame(resolve));
          const lightPaint = getComputedStyle(rootPanel).backgroundColor;
          const lightSeparator = getComputedStyle(rootRows[0].closest('.git-diff-commit')).boxShadow;
          const lightSecondaryText = getComputedStyle(rootRows[0].querySelector('.git-diff-commit-date')).color;
          const lightColors = {
            branch: getComputedStyle(rootPanel.querySelector('.git-diff-branch')).color,
            sha: getComputedStyle(rootRows[0].querySelector('.git-diff-commit-sha')).color,
            added: getComputedStyle(rootRows[0].querySelector('.git-diff-commit-added')).color,
            removed: getComputedStyle(rootRows[0].querySelector('.git-diff-commit-removed')).color,
          };
          const lightClass = document.body.classList.contains('theme-light');
          globalThemeMode = 'dark';
          applyGlobalThemeMode({updateEditor: true});

          await applyLocale('fr');
          const french = {
            heading: rootPanel.querySelector('.git-diff-heading')?.textContent || '',
            meta: rootPanel.querySelector('.git-diff-meta')?.textContent || '',
          };
          await applyLocale('en');

          const frozenSnapshot = layoutUrlStateSnapshot();
          cleanupGitDiffTab(rootItem);
          applyLayoutUrlStateSeed(frozenSnapshot);
          resolveLayoutItem(rootItem);
          renderGitDiffPanel(rootItem);
          await waitFor(() => {
            const state = gitDiffTabState.get(rootItem);
            const firstDetail = state?.commitRecords.get(shaA)?.detail;
            const secondDetail = state?.commitRecords.get(shaB)?.detail;
            return state?.loaded === true
              && firstDetail?.sha === shaA
              && firstDetail.files.some(file => file.path === 'src/new.js')
              && secondDetail?.sha === shaB
              && secondDetail.files.some(file => file.path === 'README.md');
          });
          const restoredRootState = gitDiffTabState.get(rootItem);
          rootPanel = panelNodes.get(rootItem);
          if (!rootPanel) throw new Error('restored root diff panel is missing');
          const restoredSnapshot = {
            head: restoredRootState.head,
            snapshotCursor: restoredRootState.snapshotCursor,
            focusedSha: restoredRootState.focusedSha,
            expanded: Array.from(restoredRootState.expanded),
            tabStop: rootPanel.querySelector('.git-diff-commit-row[tabindex="0"]')?.dataset?.gitDiffCommit || '',
          };
          const restoredRootHistoryBody = rootPanel.querySelector('.git-diff-panel-body');
          restoredRootHistoryBody.scrollTop = restoredRootHistoryBody.scrollHeight;
          restoredRootHistoryBody.dispatchEvent(new Event('scroll'));
          await waitFor(() => rootPanel.querySelector('.git-diff-commit-row[data-git-diff-commit="' + 'f'.repeat(40) + '"]'));

          await selectSession(fileExplorerItemId, {userInitiated: true});
          const finderRepoRow = await waitFor(() => document.querySelector(
            '#panel-__finder__ .file-tree-row[data-path="' + repo + '"]',
          ));
              if (finderRepoRow.getAttribute('aria-expanded') !== 'true') finderRepoRow.click();
              if (finderRepoRow.getAttribute('aria-expanded') !== 'true') finderRepoRow.click();
          await waitFor(() => document.querySelector('#panel-__finder__ .file-tree-row[data-path="' + nested + '"]'));
          await chooseFinderAction(nested, 'ΔShow Diff');
          const nestedItem = gitDiffItemFor(nested);
          const nestedPanel = await waitFor(() => {
            const panel = panelNodes.get(nestedItem);
            return panel && panel.querySelectorAll('.git-diff-commit-row').length >= 2 ? panel : null;
          });
          const nestedHistoryBody = nestedPanel.querySelector('.git-diff-panel-body');
          nestedHistoryBody.scrollTop = nestedHistoryBody.scrollHeight;
          nestedHistoryBody.dispatchEvent(new Event('scroll'));
          await waitFor(() => nestedPanel.querySelector('.git-diff-commit-row[data-git-diff-commit="' + 'f'.repeat(40) + '"]'));
          const tabLabels = {
            root: document.querySelector('[data-pane-tab="' + CSS.escape(rootItem) + '"] .session-button-dir')?.textContent || '',
            nested: document.querySelector('[data-pane-tab="' + CSS.escape(nestedItem) + '"] .session-button-dir')?.textContent || '',
          };
          await chooseFinderAction(nested, 'ΔShow Diff');
          await waitFor(() => activeItemForSide(slotForItem(nestedItem)) === nestedItem);
          const tabs = paneTabs(slotForItem(nestedItem));
          done({
            rootItem,
            nestedItem,
            commitOrder,
            repoSurface,
            cleanSummaryText,
            loadedOrder,
            fieldOrder,
            hostedLinks,
            summaryColors,
            branchText: branchNode?.textContent || '',
            branchColor,
            branchWeight,
            alignedColumnVisibility,
            compactHistoryFields,
            columnStarts,
            rowDensity,
            commitRoving,
            focusAfterAsync,
            descriptionPlacement,
            fileRoving,
            dirToggle,
            expanded: Array.from(rootPanel.querySelectorAll('.git-diff-commit-row')).map(row => row.getAttribute('aria-expanded')),
            messages: [firstDetail, secondDetail].map(detail => detail.querySelector('.git-diff-commit-message')?.textContent || ''),
            refs: firstDetail.querySelector('.git-diff-commit-refs')?.textContent || '',
            detailRoles: details.map(detail => detail.getAttribute('role')),
            treeRoles: details.map(detail => detail.querySelector('.git-diff-file-tree')?.getAttribute('role')),
            changedRows,
            historicalItem,
            historicalBeforePreview,
            historicalAfterPreview,
            historicalAfterMinimize,
            historicalAfterClose,
            restoredSnapshot,
            backItem: rootItem,
            wideRetention,
            mediumRetention,
            narrowRetention,
            darkPaint,
            lightPaint,
            lightSeparator,
            lightSecondaryText,
            lightColors,
            lightClass,
            french,
            tabs,
            tabLabels,
            historyRequests: requests.filter(request => request.startsWith('/api/fs/git-history?') && !request.includes('worktree=only')),
            detailRequests: requests.filter(request => request.startsWith('/api/fs/git-commit')),
            diffRequests: requests.filter(request => request.startsWith('/api/fs/diff')),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })().catch(error => done({error: String(error?.stack || error), requests, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')})).finally(() => {
          window.fetch = originalFetch;
          const dirtyFixture = fileState.get(historicalPath);
          if (dirtyFixture) dirtyFixture.dirty = false;
        });
        """,
        repo,
        nested,
        sha_a,
        parent_a,
        second_parent,
        sha_b,
        parent_b,
        historical_path,
        fr_catalog,
    )
    assert not metrics.get("error"), metrics
    root_item = f"gitdiff:{quote(repo, safe='')}"
    nested_item = f"gitdiff:{quote(nested, safe='')}"
    historical_item = "filehistory:" + quote(
        json.dumps([historical_path, parent_a, sha_a], separators=(",", ":")),
        safe="-_.!~*'()",
    )
    assert metrics["rootItem"] == root_item and metrics["nestedItem"] == nested_item, metrics
    assert metrics["commitOrder"] == [sha_a, sha_b], metrics
    expected_refs = ["HEAD -> yo7110", "tag: v0.8.8", "origin/main", "tag: " + "long-tag-" * 20]
    subject = "Merge exact history #123 " + ("with a long description " * 12).strip()
    assert metrics["repoSurface"] == {
        "meta": "Branch: yo7110 · Scope: repository root · 2 newest commits",
        "dirtyCount": "2 dirty",
        "dirtyEntries": ["[ M]README.md", "[??]new file.txt"],
        "decorations": expected_refs,
        "summaryImmediatelyBeforeCommits": True,
    }, metrics
    assert metrics["cleanSummaryText"] == "clean", metrics
    assert metrics["loadedOrder"] == [sha_a, sha_b, "f" * 40], metrics
    assert metrics["fieldOrder"] == [
        "git-diff-commit-caret",
        "git-diff-commit-sha",
        "git-diff-commit-date",
        "git-diff-commit-changes",
        "git-diff-commit-author",
        "git-diff-commit-description",
    ], metrics
    assert metrics["hostedLinks"] == {
        "sha": f"https://github.com/example/project/commit/{sha_a}",
        "change": "https://github.com/example/project/pull/123",
        "expandedAfterLink": "false",
    }, metrics
    assert metrics["summaryColors"]["added"] != metrics["summaryColors"]["removed"], metrics
    assert metrics["branchText"] == "[yo7110]", metrics
    assert metrics["branchWeight"] == "800", metrics
    assert metrics["branchColor"] != metrics["summaryColors"]["added"] and metrics["branchColor"] != metrics["summaryColors"]["removed"], metrics
    assert all(metrics["alignedColumnVisibility"].values()), metrics["alignedColumnVisibility"]
    assert metrics["compactHistoryFields"]["dateScale"] == 0.8, metrics["compactHistoryFields"]
    assert metrics["compactHistoryFields"]["changesScale"] == 0.8, metrics["compactHistoryFields"]
    assert metrics["compactHistoryFields"]["dateToChangesGap"] <= 8, metrics["compactHistoryFields"]
    assert all(
        max(starts) - min(starts) <= 0.5 for starts in metrics["columnStarts"].values()
    ), metrics["columnStarts"]
    assert max(metrics["rowDensity"]["heights"]) <= 20.5, metrics["rowDensity"]
    assert max(metrics["rowDensity"]["gaps"], default=0) <= 0.5, metrics["rowDensity"]
    assert metrics["commitRoving"] == {"focused": sha_b, "tabStops": [sha_b]}, metrics
    assert metrics["focusAfterAsync"] == sha_b, metrics
    assert metrics["fileRoving"]["focused"] == metrics["fileRoving"]["expected"], metrics
    assert metrics["fileRoving"]["tabStops"] == [metrics["fileRoving"]["expected"]], metrics
    assert metrics["dirToggle"] == {
        "expandedBefore": "true",
        "childPresentBefore": True,
        "expandedAfterCollapse": "false",
        "childPresentAfterCollapse": False,
        "expandedAfterReexpand": "true",
        "childPresentAfterReexpand": True,
    }, metrics["dirToggle"]
    assert metrics["expanded"][:2] == ["true", "true"], metrics
    assert metrics["descriptionPlacement"] == {
        "rowDescription": "",
        "refs": expected_refs,
        "refsFit": True,
        "longRefWraps": True,
        "subjectWraps": True,
        "messageFits": True,
        "changeLink": "https://github.com/example/project/pull/123",
    }, metrics["descriptionPlacement"]
    assert metrics["messages"] == [subject + "\n\nBody text", "Older ordinary change\n\nSecond body"], metrics
    assert "FROM bbbbbbbbb" in metrics["refs"] and "TO aaaaaaaaa" in metrics["refs"] and "first parent" in metrics["refs"], metrics
    assert metrics["detailRoles"] == ["group", "group"] and metrics["treeRoles"] == ["tree", "tree"], metrics
    assert metrics["changedRows"][historical_path]["name"] == "src/old.js → src/new.js", metrics
    assert metrics["changedRows"][historical_path]["status"] == "R" and metrics["changedRows"][historical_path]["diff"] == "+5 -2", metrics
    assert metrics["changedRows"][f"{repo}/assets/data.bin"]["diff"] == "binary", metrics
    assert metrics["changedRows"][f"{repo}/gone.txt"]["name"] == "gone.txt", metrics
    assert metrics["changedRows"][f"{repo}/gone.txt"]["status"] == "D" and metrics["changedRows"][f"{repo}/gone.txt"]["diff"] == "-4", metrics
    assert metrics["historicalItem"] == historical_item, metrics
    assert metrics["historicalBeforePreview"] == {
        "tabType": "file-editor",
        "mode": "diff",
        "comparison": "merge-first-parent",
        "content": "export const value = 2;\n",
        "from": parent_a,
        "to": sha_a,
        "editDisabled": True,
        "diffSelected": True,
        "dirtyChrome": False,
        "missingChrome": False,
        "missingAria": False,
        "tabLabel": "Δnew.js;repo/src",
    }, metrics
    assert metrics["historicalAfterPreview"] == {
        "mode": "preview",
        "content": "export const value = 2;\n",
        "dirty": False,
        "previewSelected": True,
        "tabLabel": "Δnew.js;repo/src",
    }, metrics
    assert metrics["historicalAfterMinimize"] == {
        "stillInLayout": True,
        "activeItem": root_item,
        "historicalState": True,
        "workingContent": "working tree dirty\n",
        "workingDirty": True,
    }, metrics
    assert metrics["historicalAfterClose"] == {
        "renamePromptCalls": 0,
        "stillInLayout": False,
        "activeItem": root_item,
        "historicalState": False,
        "workingContent": "working tree dirty\n",
        "workingDirty": True,
    }, metrics
    assert metrics["restoredSnapshot"] == {
        "head": sha_a,
        "snapshotCursor": "snapshot-zero",
        "focusedSha": sha_b,
        "expanded": [sha_a, sha_b],
        "tabStop": sha_b,
    }, metrics
    assert metrics["wideRetention"] == {"sha": True, "date": True, "changes": True, "author": False, "description": True}, metrics
    assert metrics["mediumRetention"] == {"sha": True, "date": False, "changes": True, "author": False, "description": True}, metrics
    assert metrics["narrowRetention"] == {"sha": True, "date": False, "changes": False, "author": False, "description": True}, metrics
    assert metrics["darkPaint"] != metrics["lightPaint"] and metrics["lightClass"] is True, metrics
    assert metrics["lightSeparator"] != metrics["lightPaint"], metrics
    assert metrics["lightSecondaryText"] != metrics["lightPaint"], metrics
    assert metrics["french"]["heading"] == "ΔAfficher les différences" and metrics["french"]["meta"].startswith("Branche: yo7110 · Périmètre :"), metrics
    assert metrics["lightColors"] == {
        "branch": "rgb(0, 92, 197)",
        "sha": "rgb(0, 92, 197)",
        "added": "rgb(0, 128, 0)",
        "removed": "rgb(197, 34, 31)",
    }, metrics
    assert metrics["tabs"].count(root_item) == 1 and metrics["tabs"].count(nested_item) == 1, metrics
    assert metrics["tabLabels"] == {"root": "Δrepo", "nested": "Δrepo;src"}, metrics
    expected_history_requests = [
        f"/api/fs/git-history?path=%2Fhome%2Ftest%2Frepo&limit=22&worktree=0",
        f"/api/fs/git-history?path=%2Fhome%2Ftest%2Frepo&limit=27&cursor=page-2&worktree=0",
        f"/api/fs/git-history?path=%2Fhome%2Ftest%2Frepo&limit=22&cursor=snapshot-zero&worktree=0",
        f"/api/fs/git-history?path=%2Fhome%2Ftest%2Frepo%2Fsrc&limit=22&worktree=0",
        f"/api/fs/git-history?path=%2Fhome%2Ftest%2Frepo%2Fsrc&limit=27&cursor=page-2&worktree=0",
        f"/api/fs/git-history?path=%2Fhome%2Ftest%2Frepo&limit=27&cursor=page-2&worktree=0",
    ]
    assert sorted(metrics["historyRequests"]) == sorted(expected_history_requests), metrics
    assert len(metrics["detailRequests"]) == 4, metrics
    assert metrics["diffRequests"] == [
        f"/api/fs/diff?path=%2Fhome%2Ftest%2Frepo%2Fsrc%2Fnew.js&from={parent_a}&to={sha_a}"
    ], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_git_diff_stats_chunk_patches_only_changed_rows_in_chromium(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "repo", "kind": "dir"}]},
    )
    metrics = browser.execute_script(
        """
        const item = gitDiffItemFor('/home/test/repo');
        const commits = Array.from({length: 6}, (_, index) => ({
          sha: String(index + 1).padStart(40, '0'),
          short: String(index + 1).padStart(9, '0'),
          subject: `commit ${index + 1}`,
          authored_at: 1700000000 + index,
        }));
        const state = ensureGitDiffTabState(item, {
          path: '/home/test/repo', repo: '/home/test/repo', head: 'f'.repeat(40), shallowBoundary: 'complete', commits,
          visibleCommitCount: commits.length, loaded: true, loadAttempted: true,
        });
        state.commits = commits;
        const expandedSha = commits[5].sha;
        state.expanded.add(expandedSha);
        gitDiffCommitRecordFor(state, expandedSha).detail = {
          repo: '/home/test/repo', sha: expandedSha, parents: [], from_ref: '0'.repeat(40), to_ref: expandedSha,
          message: 'expanded unrelated commit', files: [{status: 'M', path: 'src/expanded.go'}],
          message_truncated: false, files_truncated: false, truncated: false,
        };
        const panel = createGitDiffPanel(item);
        panelNodes.set(item, panel);
        document.body.append(panel);
        renderGitDiffPanel(item, {panel});
        const fileRow = panel.querySelector('.git-diff-commit-detail .file-tree-row');
        const untouchedCountCell = panel.querySelector(`[data-git-diff-commit-group="${expandedSha}"] .git-diff-commit-changes`);
        applyGitDiffStatsPayload(item, state, {
          shallow_boundary: 'complete',
          commits: commits.slice(0, 4).map((commit, index) => ({
            ...commit, files: 1, added: index + 2, removed: 1, binary_files: 0,
            signature_status: index === 0 ? 'G' : '',
          })),
        });
        return {
          expandedTreeRowPreserved: panel.querySelector('.git-diff-commit-detail .file-tree-row') === fileRow,
          untouchedCountCellPreserved: panel.querySelector(`[data-git-diff-commit-group="${expandedSha}"] .git-diff-commit-changes`) === untouchedCountCell,
          changedCount: panel.querySelector(`[data-git-diff-commit-group="${commits[0].sha}"] .git-diff-commit-added`)?.textContent || '',
          changedSignature: panel.querySelector(`[data-git-diff-commit-group="${commits[0].sha}"] .git-diff-commit-signature`)?.textContent || '',
        };
        """
    )
    assert metrics == {
        "expandedTreeRowPreserved": True,
        "untouchedCountCellPreserved": True,
        "changedCount": "+2",
        "changedSignature": "G",
    }, metrics


def test_git_request_observer_records_real_network_when_resource_buffer_is_full(browser, tmp_path):
    load_static_html_fixture(browser, tmp_path, 'request-observer.html', '<!doctype html><title>Request observer</title>')
    page = serve_repo_fixture_page('git-stats-response.data', 'event: done\ndata: {"count":1}\n\n')
    url = fixture_page_url(page)
    try:
        result = browser.execute_async_script(
            """
            const url = arguments[0];
            const done = arguments[arguments.length - 1];
            window.__gitRequestObserver = (__RESOURCE_REQUEST_OBSERVER__)();
            performance.clearResourceTimings();
            performance.setResourceTimingBufferSize(0);
            (async () => {
              const response = await fetch(url, {cache: 'no-store'});
              const reader = response.body.getReader();
              const chunk = await reader.read();
              await reader.cancel('consumer processed completion');
              return {status: response.status, body: new TextDecoder().decode(chunk.value),
                snapshotObserved: performance.getEntriesByType('resource').some(entry => entry.name === url)};
            })().then(done, error => done({error: String(error?.stack || error)}));
            """.replace('__RESOURCE_REQUEST_OBSERVER__', resource_request_observer_source()),
            url,
        )
        assert 'error' not in result, result
        assert result == {'status': 200, 'body': 'event: done\ndata: {"count":1}\n\n', 'snapshotObserved': False}
        observed = WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return window.__gitRequestObserver.entries().filter(entry => entry.name === arguments[0]).map(entry => ({name:entry.name,initiator:entry.initiatorType,end:entry.responseEnd}));", url,
        ))
        assert len(observed) == 1, observed
        assert observed[0]['name'] == url and observed[0]['initiator'] == 'fetch' and observed[0]['end'] > 0, observed
        assert browser.execute_script("return window.__gitRequestObserver.entries().some(entry => entry.name === arguments[0]);", url + '?never-requested') is False
        assert browser.execute_script("return performance.getEntriesByType('resource').some(entry => entry.name === arguments[0]);", url) is False
    finally:
        browser.execute_script("window.__gitRequestObserver?.retire(); delete window.__gitRequestObserver; performance.setResourceTimingBufferSize(250);")


def test_git_stats_hold_tracks_completed_response_after_superseded_candidate(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=one&layout=left&tabs=left:one', sessions=['one'])
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const sources = [];
          const hold = (__GIT_STATS_DONE_HOLD__)(async () => {
            const source = {cancelled:false, controller:null};
            sources.push(source);
            source.response = new Response(new ReadableStream({
              start(controller) { source.controller = controller; },
              cancel() { source.cancelled = true; },
            }));
            return source.response;
          });
          const encode = text => new TextEncoder().encode(text);
          let first;
          let second;
          try {
            const firstUrl = '/api/fs/git-history-stats-stream?offset=0&batch_sizes=1';
            first = (await hold.fetch(firstUrl)).body.getReader();
            sources[0].controller.enqueue(encode('event: chunk\\ndata: {"commits":[]}\\n\\n'));
            await first.read();
            await first.cancel('superseded viewport range');
            const afterCancel = {...hold.state};
            const secondUrl = '/api/fs/git-history-stats-stream?offset=2&batch_sizes=1,2';
            second = (await hold.fetch(secondUrl)).body.getReader();
            sources[1].controller.enqueue(encode('event: do'));
            await second.read();
            const afterHeaderPrefix = {...hold.state};
            sources[1].controller.enqueue(encode('ne\\ndata: {"count":3}\\n'));
            await second.read();
            const beforeFrameEnd = {...hold.state};
            sources[1].controller.enqueue(encode('\\n'));
            await second.read();
            const held = {...hold.state};
            let eofObserved = false;
            const pendingRead = second.read().then(value => { eofObserved = value.done; });
            await new Promise(resolve => requestAnimationFrame(resolve));
            const beforeCancelEof = eofObserved;
            await second.cancel('consumer processed done');
            await pendingRead;
            await hold.retire();
            return {afterCancel, afterHeaderPrefix, beforeFrameEnd, held, beforeCancelEof,
              initialPath:new URL(held.firstRequestUrl).search, heldPath:new URL(held.heldRequestUrl).search, cancelled:sources.map(source => source.cancelled),
              sourceLocks:sources.map(source => source.response.body.locked)};
          } finally {
            await first?.cancel();
            await second?.cancel();
            await hold.retire();
          }
        })().then(done, error => done({error:String(error?.stack || error)}));
        """.replace('__GIT_STATS_DONE_HOLD__', git_stats_done_hold_source())
    )
    assert 'error' not in result, result
    assert result['afterCancel']['intercepted'] is True, result
    assert result['afterCancel']['doneHeldOpen'] is False, result
    assert result['afterHeaderPrefix']['doneHeldOpen'] is False, result
    assert result['beforeFrameEnd']['doneHeldOpen'] is False, result
    assert result['held']['doneHeldOpen'] is True, result
    assert result['initialPath'] == '?offset=0&batch_sizes=1', result
    assert result['heldPath'] == '?offset=2&batch_sizes=1,2', result
    assert result['beforeCancelEof'] is False, result
    assert result['cancelled'] == [True, True] and result['sourceLocks'] == [False, False], result


def test_git_stats_hold_retirement_excludes_late_response_headers(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=one&layout=left&tabs=left:one', sessions=['one'])
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          let releaseHeaders;
          const headers = new Promise(resolve => { releaseHeaders = resolve; });
          const hold = (__GIT_STATS_DONE_HOLD__)(() => headers);
          const pending = hold.fetch('/api/fs/git-history-stats-stream?offset=0&batch_sizes=1');
          await hold.retire();
          const original = new Response('event: done\\ndata: {"count":1}\\n\\n');
          releaseHeaders(original);
          const response = await pending;
          const text = await response.text();
          return {sameResponse:response === original, text, state:hold.state, locked:original.body.locked};
        })().then(done, error => done({error:String(error?.stack || error)}));
        """.replace('__GIT_STATS_DONE_HOLD__', git_stats_done_hold_source())
    )
    assert 'error' not in result, result
    assert result['sameResponse'] is True, result
    assert result['text'] == 'event: done\ndata: {"count":1}\n\n', result
    assert result['state']['intercepted'] is False and result['state']['doneHeldOpen'] is False, result
    assert result['state']['firstRequestUrl'].endswith('?offset=0&batch_sizes=1'), result
    assert result['state']['heldRequestUrl'] == '', result


@pytest.mark.parametrize('initial_outcome', ['late-headers', 'aborted-headers'])
def test_git_stats_hold_initial_request_precedes_response_order(browser, tmp_path, initial_outcome):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=one&layout=left&tabs=left:one', sessions=['one'])
    result = browser.execute_async_script(
        """
        const outcome = arguments[0];
        const done = arguments[arguments.length - 1];
        (async () => {
          let resolveInitial;
          let rejectInitial;
          const initialHeaders = new Promise((resolve, reject) => {
            resolveInitial = resolve; rejectInitial = reject;
          });
          const hold = (__GIT_STATS_DONE_HOLD__)(input => String(input).includes('offset=0&')
            ? initialHeaders : Promise.resolve(new Response('event: done\\ndata: {"count":3}\\n\\n')));
          const initial = hold.fetch('/api/fs/git-history-stats-stream?offset=0&batch_sizes=1')
            .then(response => response.text(), error => ({name:error.name}));
          let reader;
          try {
            const winner = await hold.fetch('/api/fs/git-history-stats-stream?offset=2&batch_sizes=1,2');
            reader = winner.body.getReader();
            await reader.read();
            if (outcome === 'aborted-headers') rejectInitial(new DOMException('superseded initial request', 'AbortError'));
            else resolveInitial(new Response('late initial response'));
            const initialResult = await initial;
            return {state:{...hold.state}, initialResult};
          } finally {
            await reader?.cancel();
            await hold.retire();
          }
        })().then(done, error => done({error:String(error?.stack || error)}));
        """.replace('__GIT_STATS_DONE_HOLD__', git_stats_done_hold_source()),
        initial_outcome,
    )
    assert 'error' not in result, result
    assert result['state']['firstRequestUrl'].endswith('?offset=0&batch_sizes=1'), result
    assert result['state']['heldRequestUrl'].endswith('?offset=2&batch_sizes=1,2'), result
    assert result['state']['doneHeldOpen'] is True, result
    assert result['initialResult'] == ({'name': 'AbortError'} if initial_outcome == 'aborted-headers' else 'late initial response'), result


def test_git_diff_stats_done_event_finishes_before_stream_eof_in_chromium(browser, tmp_path):
    repo = "/home/test/repo"
    head = "f" * 40
    commits = [
        {"sha": f"{index:040x}", "short": f"{index:09x}", "subject": f"commit {index}", "author": "Test", "authored_at": 0}
        for index in range(1, 2)
    ]
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "repo", "kind": "dir"}], repo: []},
    )
    metrics = browser.execute_async_script(
        """
        const repo = arguments[0];
        const head = arguments[1];
        const commits = arguments[2];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const requests = [];
        const jsonResponse = payload => new Response(JSON.stringify(payload), {headers: {'Content-Type': 'application/json'}});
        const eventFrame = (event, payload) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/git-history' && url.searchParams.get('worktree') === 'only') {
            return jsonResponse({path: repo, repository_identity: '', worktree_status: {available: true, dirty: false, entries: []}});
          }
          if (url.pathname === '/api/fs/git-history' && url.searchParams.get('worktree') === '0') {
            return jsonResponse({path: repo, repo, relative_path: '', shallow_boundary: 'complete', repository_identity: '', head,
              snapshot_cursor: 'snapshot-zero', next_cursor: '', truncated: false, commits});
          }
          if (url.pathname === '/api/fs/git-history-stats-stream') {
            const batchSizes = (url.searchParams.get('batch_sizes') || '').split(',').map(Number);
            const startOffset = Number(url.searchParams.get('offset'));
            requests.push(batchSizes.join(','));
            let offset = startOffset;
            const frames = [eventFrame('start', {path: repo, batch_sizes: batchSizes, offset: startOffset})];
            for (const size of batchSizes) {
              const batch = commits.slice(offset, offset + size).map(commit => ({
                ...commit, files: 1, added: 2, removed: 1, binary_files: 0, signature_status: 'N',
              }));
              frames.push(eventFrame('chunk', {path: repo, repo, relative_path: '', shallow_boundary: 'complete',
                repository_identity: '', head, snapshot_cursor: 'snapshot-zero', start_offset: offset,
                commits: batch, next_cursor: '', truncated: false}));
              offset += size;
            }
            frames.push(eventFrame('done', {count: offset - startOffset, next_cursor: ''}));
            const bytes = new TextEncoder().encode(frames.join(''));
            return new Response(new ReadableStream({
              start(controller) { controller.enqueue(bytes); },
            }), {headers: {'Content-Type': 'text/event-stream'}});
          }
          return originalFetch(input, options);
        };
        (async () => {
          const item = gitDiffItemFor(repo);
          openGitDiffTab(repo, {userInitiated: true});
          const deadline = performance.now() + 2000;
          let state = null;
          while (performance.now() < deadline) {
            state = gitDiffTabState.get(item);
            if (state?.statsStage >= 1 && state.commits.length === commits.length && !state.statsLoading) break;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          state = gitDiffTabState.get(item);
          done({
            requests,
            loaded: state?.loaded === true,
            statsLoading: state?.statsLoading === true,
            statsStage: state?.statsStage ?? -1,
            complete: state?.commits.filter(commit => Number.isSafeInteger(commit.files) && typeof commit.signature_status === 'string' && commit.signature_status).length ?? 0,
            error: state?.statsError?.error || state?.statsError?.user_message?.fallback || '',
            panelErrors: Array.from(document.querySelectorAll('.git-diff-state-error')).map(node => node.textContent),
          });
        })().catch(error => done({error: String(error?.stack || error), requests}))
          .finally(() => { window.fetch = originalFetch; });
        """,
        repo,
        head,
        commits,
    )
    assert not metrics.get("error"), metrics
    assert metrics["loaded"] is True, metrics
    assert metrics["requests"] == ["1"], metrics
    assert metrics["statsStage"] == 1 and metrics["statsLoading"] is False, metrics
    assert metrics["complete"] == len(commits), metrics
    assert metrics["error"] == "" and metrics["panelErrors"] == [], metrics


def test_finder_context_copy_image_fetches_bytes_and_writes_image_clipboard(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        fs_entries={"/home/test": [{"name": "diagram.png", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__finder__ .file-tree-row[data-path=\"/home/test/diagram.png\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const originalFetch = window.fetch;
        const writes = [];
        class FixtureClipboardItem { constructor(data) { this.data = data; } }
        Object.defineProperty(window, 'ClipboardItem', {configurable: true, value: FixtureClipboardItem});
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {write: async items => writes.push(items.map(item => Object.keys(item.data)))} });
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/raw') return new Response(new Blob(['image'], {type: 'image/png'}), {headers: {'Content-Type': 'image/png'}});
          return originalFetch(input, options);
        };
        const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/diagram.png"]');
        row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
        const deadline = performance.now() + 2000;
        const inspect = () => {
          const button = Array.from(document.querySelectorAll('.file-context-menu button')).find(node => node.textContent.trim() === 'Copy image');
          if (!button && performance.now() < deadline) return requestAnimationFrame(inspect);
          if (!button) return done({error: 'copy-image action missing', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          button.click();
          const waitForWrite = () => {
            if (writes.length) {
              window.fetch = originalFetch;
              return done({writes, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            }
            if (performance.now() >= deadline) return done({error: 'image clipboard write missing', writes, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            requestAnimationFrame(waitForWrite);
          };
          requestAnimationFrame(waitForWrite);
        };
        requestAnimationFrame(inspect);
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["writes"] == [[["image/png"]]], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_hidden_button_uses_the_real_click_path(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=left&tabs=left:files",
        fs_entries={"/home/test": [{"name": ".hidden", "kind": "file"}, {"name": "shown", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return document.querySelector('.file-explorer-hidden-toggle-panel') && document.querySelector('.file-tree-row[data-path=\"/home/test/shown\"]')"))
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const button = document.querySelector('.file-explorer-hidden-toggle-panel');
        const before = button.getAttribute('aria-pressed');
        button.click();
        const deadline = performance.now() + 2000;
        const inspect = () => {
          const hiddenVisible = Boolean(document.querySelector('.file-tree-row[data-path="/home/test/.hidden"]'));
          if (!hiddenVisible && performance.now() < deadline) {
            requestAnimationFrame(inspect);
            return;
          }
          done({
            before,
            pressed: document.querySelector('.file-explorer-hidden-toggle-panel')?.getAttribute('aria-pressed'),
            hiddenVisible,
            mode: fileExplorerRootModeValue(),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        };
        requestAnimationFrame(inspect);
        """
    )
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics
    assert metrics["before"] != metrics["pressed"] and metrics["hiddenVisible"] is True and metrics["mode"] == "fixed", metrics


def test_finder_context_relative_copy_uses_visible_root_and_fails_closed(browser, tmp_path):
    root = "/home/test/repo/docs"
    selected = f"{root}/note.md"
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        fs_entries={
            "/home/test": [{"name": "repo", "kind": "dir"}],
            "/home/test/repo": [{"name": "docs", "kind": "dir"}],
            root: [{"name": "note.md", "kind": "file"}],
        },
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('.file-explorer-path-inline') !== null")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
          const root = '/home/test/repo/docs';
          const selected = `${root}/note.md`;
          const copied = [];
          Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async text => copied.push(text)}});
          const originalFetch = window.fetch;
          let rejectRootInfo = false;
          window.fetch = async (input, options = {}) => {
            const url = new URL(String(input), location.href);
            if (url.pathname === '/api/fs/info') { const path = url.searchParams.get('path') || ''; return rejectRootInfo && path === root ? new Response(JSON.stringify({error: 'root info unavailable'}), {status: 503, headers: {'Content-Type': 'application/json'}}) : new Response(JSON.stringify({path, name: path.split('/').filter(Boolean).pop() || '/', kind: window.__fixtureFsEntries[path] ? 'dir' : 'file', realpath: `/resolved${path}`}), {headers: {'Content-Type': 'application/json'}}); }
            if (url.pathname !== '/api/fs/batch') return originalFetch(input, options);
            const requests = JSON.parse(options.body || '{}').requests || [];
            const responses = requests.map(request => {
              if (request.type === 'list') {
                return {id: request.id, ok: true, status: 200, payload: {path: request.path, entries: window.__fixtureFsEntries[request.path] || []}};
              }
              if (rejectRootInfo && request.path === root) return {id: request.id, ok: false, status: 503, error: 'root info unavailable'};
              return {id: request.id, ok: true, status: 200, payload: {
                path: request.path,
                name: request.path.split('/').filter(Boolean).pop() || '/',
                kind: window.__fixtureFsEntries[request.path] ? 'dir' : 'file',
                realpath: `/resolved${request.path}`,
              }};
            });
            return new Response(JSON.stringify({responses}), {headers: {'Content-Type': 'application/json'}});
          };
          try {
                await openFileExplorerManualRoot(root);
                const row = document.querySelector(`.file-tree-row[data-path="${selected}"]`);
                await showFileTreeContextMenu(row, selected, {kind: 'file', name: 'note.md'}, 32, 32);
                const copyRelative = await window.__yomuxTestWaitFor(() => {
                  const button = Array.from(document.querySelectorAll('.file-context-menu button')).find(button => /copy relative path/i.test(button.textContent));
                  return button && !button.disabled ? button : null;
                }, {timeoutMs: 5000, description: 'enabled Copy relative path after deferred metadata'});
                const enabled = !copyRelative.disabled;
            copyRelative?.click();
            await new Promise(resolve => requestAnimationFrame(resolve));
            closeFileContextMenu();

            rejectRootInfo = true;
            await showFileTreeContextMenu(row, selected, {kind: 'file', name: 'note.md'}, 32, 32);
            const unavailable = Array.from(document.querySelectorAll('.file-context-menu button')).find(button => /copy relative path/i.test(button.textContent));
            const disabledAfterRootFailure = Boolean(unavailable?.disabled);
            closeFileContextMenu();
            done({enabled, copied, disabledAfterRootFailure, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } finally {
            window.fetch = originalFetch;
          }
        })().catch(error => done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}));
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["enabled"] is True, metrics
    assert metrics["copied"] == ["note.md"], metrics
    assert metrics["disabledAfterRootFailure"] is True, metrics


@pytest.mark.parametrize("legacy_token", ["changes", "__changes__"])
def test_legacy_changes_url_opens_differ(browser, tmp_path, legacy_token):
    load_live_runtime_boot_fixture(browser, tmp_path, f"?layout=left&tabs=left:{legacy_token}")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('#panel-__differ__')?.dataset.fileExplorerMode === 'diff'"
        )
    )
    metrics = browser.execute_script(
        """
        const panel = document.querySelector('#panel-__differ__');
        const tree = panel.querySelector('.file-explorer-tree-panel');
        const changes = panel.querySelector('.file-explorer-changes-panel');
        const visible = selector => Array.from(panel.querySelectorAll(selector)).filter(node => node.getClientRects().length > 0);
        return {
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
          panelConnected: panel?.isConnected === true,
          panelMode: panel?.dataset.fileExplorerMode,
          noModeSwitcher: panel?.querySelector('.file-explorer-mode-switcher') === null,
          treeDisplay: getComputedStyle(tree).display,
          changesDisplay: getComputedStyle(changes).display,
          titleCount: panel.querySelectorAll('.file-explorer-panel-title').length,
          newFileAbsent: panel.querySelector('[data-file-explorer-new-file]') === null,
          visibleRootControls: visible('.file-explorer-root-mode-toggle-panel').length,
          visibleSessionSelects: visible('[data-session-files-session]').length,
          visibleSortSelects: visible('[data-file-explorer-tree-sort]').length,
          visibleDateButtons: visible('[data-file-explorer-tree-dates]').length,
          visibleReloadButtons: visible('[data-session-files-refresh], [data-file-explorer-refresh]').length,
          sessionOptionTexts: Array.from(panel.querySelectorAll('[data-session-files-session] option')).map(option => option.textContent.trim()),
          sessionFilesFetches: window.__bootFetches.filter(item => item.path === '/api/session-files' || item.path === '/api/session-files-stream').length,
        };
        """
    )
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["panelConnected"]
    assert metrics["panelMode"] == "diff"
    assert metrics["noModeSwitcher"]
    assert metrics["treeDisplay"] == "none"
    assert metrics["changesDisplay"] != "none"
    assert metrics["titleCount"] == 0
    assert metrics["newFileAbsent"]
    assert metrics["visibleRootControls"] == 0, metrics
    assert metrics["visibleSessionSelects"] == 1, metrics
    assert metrics["visibleSortSelects"] == 1, metrics
    assert metrics["visibleDateButtons"] == 1, metrics
    assert metrics["visibleReloadButtons"] == 1, metrics
    assert all(text != "1 1" for text in metrics["sessionOptionTexts"]), metrics
    assert metrics["sessionFilesFetches"] >= 1


def test_differ_controls_use_real_session_reload_sort_and_date_events(browser, tmp_path):
    payloads = {
        "1": {"session": "1", "loaded": True, "errors": [], "repos": [], "files": []},
        "2": {"session": "2", "loaded": True, "errors": [], "repos": [], "files": []},
    }
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:__changes__", sessions=["1", "2"], session_files_payloads=payloads)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return document.querySelector('#panel-__differ__ [data-session-files-session]')"))
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const panel = document.querySelector('#panel-__differ__');
        const fetches = () => window.__bootFetches.filter(item => item.path === '/api/session-files' || item.path === '/api/session-files-stream').length;
        const select = panel.querySelector('[data-session-files-session]');
        const before = fetches();
        select.value = '2';
        select.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
        const deadline = performance.now() + 2000;
        const wait = () => {
          if (fetches() <= before && performance.now() < deadline) return requestAnimationFrame(wait);
          const sort = panel.querySelector('[data-file-explorer-tree-sort]');
          sort.value = 'newest';
          sort.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
          panel.querySelector('[data-file-explorer-tree-dates]').click();
          panel.querySelector('[data-session-files-refresh]').click();
          requestAnimationFrame(() => requestAnimationFrame(() => done({
            session: fileExplorerSessionFilesTargetSession(),
            fetches: fetches(), before,
            sort: fileExplorerTreeSortModeForView('differ'),
            date: fileExplorerTreeDateModeForView('differ'),
            errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection'),
          })));
        };
        requestAnimationFrame(wait);
        """
    )
    assert metrics["session"] == "2" and metrics["fetches"] > metrics["before"], metrics
    assert metrics["sort"] == "newest" and metrics["date"] != "none", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_differ_repo_folder_and_global_collapse_controls_use_real_events(browser, tmp_path):
    payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/repo/app", "count": 2}],
        "files": [
            {"session": "1", "repo": "/repo/app", "path": "src/a.py", "abs_path": "/repo/app/src/a.py", "status": "M", "mtime": 100},
            {"session": "1", "repo": "/repo/app", "path": "docs/b.md", "abs_path": "/repo/app/docs/b.md", "status": "A", "mtime": 101},
        ],
    }
    load_live_runtime_boot_fixture(browser, tmp_path, "?layout=left&tabs=left:__changes__", sessions=["1"], session_files_payload=payload)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("const panel = document.querySelector('#panel-__differ__'); return panel?.querySelector('[data-changes-repo-toggle]') && panel.querySelector('[data-changes-folder-toggle]') && panel.querySelector('[data-file-tree-expand-collapse-all]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
        const panel = document.querySelector('#panel-__differ__');
        const pending = [];
        const originalRender = renderChangesGroups;
        const originalExpand = differTreeInteractionController.setExpanded;
        const expansionCalls = [];
        renderChangesGroups = (...args) => {
          const result = originalRender(...args);
          if (result?.then) pending.push(result);
          return result;
        };
        differTreeInteractionController.setExpanded = (...args) => {
          expansionCalls.push(args[2]);
          return originalExpand(...args);
        };
        try {
        const click = selector => panel.querySelector(selector).click();
        const repo = '/repo/app';
        const folder = '/repo/app/src';
        click('[data-changes-repo-toggle]');
        const repoCollapsed = changesRepoCollapsed.has(repo);
        click('[data-changes-repo-toggle]');
        const repoExpanded = !changesRepoCollapsed.has(repo);
        await Promise.all(pending.splice(0));
        click('[data-changes-folder-toggle="/repo/app/src"]');
        const folderCollapsed = changesFolderCollapsed.has(folder);
        click('[data-changes-folder-toggle="/repo/app/src"]');
        const bodyExpanded = !changesFolderCollapsed.has(folder);
        click('[data-changes-folder-toggle="/repo/app/src"] .file-tree-icon');
        const disclosureCollapsed = changesFolderCollapsed.has(folder);
        click('[data-changes-folder-toggle="/repo/app/src"] .file-tree-icon');
        const disclosureExpanded = !changesFolderCollapsed.has(folder);
        await Promise.all(pending.splice(0));
        const row = panel.querySelector('[data-changes-folder-toggle="/repo/app/src"]');
        row.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowLeft', bubbles:true, cancelable:true}));
        const keyboardCollapsed = changesFolderCollapsed.has(folder);
        row.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true, cancelable:true}));
        const keyboardExpanded = !changesFolderCollapsed.has(folder);
        await Promise.all(pending.splice(0));
        click('[data-file-tree-expand-collapse-all="collapse"]');
        const treesCollapsed = changesRepoCollapsed.has(repo) && changesFolderCollapsed.has(folder);
        click('[data-file-tree-expand-collapse-all="expand"]');
        await Promise.all(pending.splice(0));
        done({
          repoCollapsed, repoExpanded, folderCollapsed, bodyExpanded, disclosureCollapsed,
          disclosureExpanded, keyboardCollapsed, keyboardExpanded, expansionCalls, treesCollapsed,
          treesExpanded: !changesRepoCollapsed.size && !changesFolderCollapsed.size,
          errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection'),
        });
        } finally {
          renderChangesGroups = originalRender;
          differTreeInteractionController.setExpanded = originalExpand;
        }
        })().catch(error => done({error:String(error?.stack || error)}));
        """
    )
    assert metrics["repoCollapsed"] and metrics["repoExpanded"] and metrics["folderCollapsed"], metrics
    assert metrics["bodyExpanded"] and metrics["disclosureCollapsed"] and metrics["disclosureExpanded"], metrics
    assert metrics["keyboardCollapsed"] and metrics["keyboardExpanded"], metrics
    assert metrics["expansionCalls"] == [False, True, False, True, False, True], metrics
    assert metrics["treesCollapsed"] and metrics["treesExpanded"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_differ_ref_input_change_uses_its_own_repository_context(browser, tmp_path):
    repo = "/repo/app"
    payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "refs_by_repo": {repo: [{"ref": "abc123def456", "short": "abc123d", "subject": "older base"}]},
        "repos": [{"repo": repo, "count": 1}],
        "files": [{"session": "1", "repo": repo, "path": "src/a.py", "abs_path": "/repo/app/src/a.py", "status": "M", "mtime": 100}],
    }
    load_live_runtime_boot_fixture(browser, tmp_path, "?layout=left&tabs=left:__changes__", sessions=["1"], session_files_payload=payload)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__differ__ [data-diff-ref-controls][data-diff-ref-repo=\"/repo/app\"] [data-diff-ref-from]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const panel = document.querySelector('#panel-__differ__');
        const input = panel.querySelector('[data-diff-ref-controls][data-diff-ref-repo="/repo/app"] [data-diff-ref-from]');
        const before = window.__bootFetches.filter(item => item.path === '/api/session-files' || item.path === '/api/session-files-stream').length;
        input.value = 'abc123def456';
        input.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
        const deadline = performance.now() + 2000;
        const inspect = () => {
          const selected = diffRefsByRepo['/repo/app']?.from || '';
          const fetches = window.__bootFetches.filter(item => item.path === '/api/session-files' || item.path === '/api/session-files-stream').length;
          if (selected === 'abc123def456' && fetches > before) return done({selected, before, fetches, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          if (performance.now() >= deadline) return done({error: 'repo-scoped ref did not commit', selected, before, fetches, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          requestAnimationFrame(inspect);
        };
        requestAnimationFrame(inspect);
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["selected"] == "abc123def456" and metrics["fetches"] > metrics["before"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_differ_ref_change_preserves_finder_worktree_counts(browser, tmp_path):
    repo = "/repo/app"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,right)&tabs=left:finder,differ;right:1",
        sessions=["1"],
        session_files_payload={"session": "1", "loaded": True, "errors": [], "repos": [], "files": []},
        grid_width=1300,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=3)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return Boolean(panelNodes.get(finderItemId)?.querySelector('.file-explorer-tree-panel') && panelNodes.get(differItemId))"
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const repo = '/repo/app';
        const finderPanel = panelNodes.get(finderItemId);
        const differPanel = panelNodes.get(differItemId);
        const finderTree = finderPanel.querySelector('.file-explorer-tree-panel');
        const worktreePayload = {
          session: '1', loaded: true, from_ref: 'HEAD', to_ref: 'current', errors: [],
          repos: [{repo, count: 1, added: 2, removed: 1}],
          files: [{session: '1', repo, path: 'a.py', abs_path: `${repo}/a.py`, status: 'M', added: 2, removed: 1}],
        };
        const initialDifferPayload = {
          session: '1', loaded: true, from_ref: 'HEAD', to_ref: 'current', errors: [],
          refs_by_repo: {[repo]: [{ref: 'abc123def456', short: 'abc123d', subject: 'older base'}]},
          repos: [{repo, count: 1, added: 2, removed: 1}],
          files: [{session: '1', repo, path: 'a.py', abs_path: `${repo}/a.py`, status: 'M', added: 2, removed: 1}],
        };
        const repoEntries = [{name: 'app', kind: 'dir', is_repo: true, repo: {root: repo, name: 'app', branch: 'main'}}];
        setSessionFilesPayloadForDestination('finder', worktreePayload);
        setSessionFilesPayloadForDestination('differ', initialDifferPayload);
        renderTreeChildren(finderTree, '/repo', repoEntries);
        activatePaneTab(slotForItem(differItemId), differItemId, {userInitiated: true});
        renderFileExplorerChangesPanel(differPanel, {force: true});
        const finderDiff = () => panelNodes.get(finderItemId)?.querySelector('.file-tree-row[data-path="/repo/app"] > .file-tree-diff')?.textContent.replace(/\\s+/g, ' ').trim() || '';
        const differTotals = () => panelNodes.get(differItemId)?.querySelector('.changes-repo-totals')?.textContent.replace(/\\s+/g, ' ').trim() || '';
        const beforeFinder = finderDiff();
        window.__fixtureSessionFilesPayload = {
          session: '1', loaded: true, from_ref: 'HEAD', to_ref: 'current', errors: [],
          refs_by_repo: initialDifferPayload.refs_by_repo,
          repos: [{repo, from_ref: 'abc123def456', to_ref: 'current', count: 1, added: 12_345, removed: 555_000}],
          files: [{session: '1', repo, path: 'a.py', abs_path: `${repo}/a.py`, status: 'A', added: 12_345, removed: 555_000}],
        };
        await window.__yomuxTestWaitFor(
          () => differPanel.querySelector('[data-diff-ref-controls][data-diff-ref-repo="/repo/app"] [data-diff-ref-from]'),
          {timeoutMs: 5000, description: 'Differ repository ref input'},
        );
        const input = differPanel.querySelector('[data-diff-ref-controls][data-diff-ref-repo="/repo/app"] [data-diff-ref-from]');
        input.value = 'abc123def456';
        input.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
        const deadline = performance.now() + 2500;
        let finishing = false;
        const inspect = () => {
          const selected = diffRefsByRepo[repo]?.from || '';
          const differ = differTotals();
          if (!finishing && selected === 'abc123def456' && differ.includes('+12K') && differ.includes('-555K')) {
            finishing = true;
            activatePaneTab(slotForItem(finderItemId), finderItemId, {userInitiated: true});
            requestAnimationFrame(() => {
              const activeFinderTree = panelNodes.get(finderItemId).querySelector('.file-explorer-tree-panel');
              renderTreeChildren(activeFinderTree, '/repo', repoEntries);
              requestAnimationFrame(() => done({
                beforeFinder,
                afterFinder: finderDiff(),
                differ,
                finderFrom: fileExplorerFinderSessionFilesState.payload.from_ref,
                finderTo: fileExplorerFinderSessionFilesState.payload.to_ref,
                differFrom: fileExplorerSessionFilesState.payload.repos[0]?.from_ref || '',
                errors: jsDebugFailureEvents('error'),
                rejections: jsDebugFailureEvents('rejection'),
              }));
            });
            return;
          }
          if (performance.now() >= deadline) {
            return done({
              error: 'comparison did not settle',
              selected,
              differ,
              finder: finderDiff(),
              payload: fileExplorerSessionFilesState.payload,
              requests: window.__bootFetches.filter(item => item.path === '/api/session-files'),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          }
          requestAnimationFrame(inspect);
        };
        requestAnimationFrame(() => requestAnimationFrame(inspect));
        """
    )
    assert not metrics.get("error"), json.dumps(metrics, sort_keys=True)
    assert metrics["beforeFinder"] == "+2 -1", metrics
    assert metrics["afterFinder"] == "+2 -1", metrics
    assert "+12K" in metrics["differ"] and "-555K" in metrics["differ"], metrics
    assert metrics["finderFrom"] == "HEAD" and metrics["finderTo"] == "current", metrics
    assert metrics["differFrom"] == "abc123def456", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_differ_directory_context_expands_the_target_in_finder(browser, tmp_path):
    payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/repo/app", "count": 1}],
        "files": [{"session": "1", "repo": "/repo/app", "path": "src/a.py", "abs_path": "/repo/app/src/a.py", "status": "M", "mtime": 100}],
    }
    load_live_runtime_boot_fixture(browser, tmp_path, "?layout=left&tabs=left:__changes__", sessions=["1"], session_files_payload=payload, fs_entries={"/repo/app/src": [{"name": "a.py", "kind": "file"}]})
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return document.querySelector('#panel-__differ__ [data-open-change-directory=\"/repo/app/src\"]')")
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        const row = document.querySelector('#panel-__differ__ [data-open-change-directory="/repo/app/src"]');
        row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 32, clientY: 32}));
        const deadline = performance.now() + 2000;
        const inspect = () => {
              const button = Array.from(document.querySelectorAll('.file-context-menu button')).find(node => /expand/i.test(node.textContent));
          if (!button && performance.now() < deadline) return requestAnimationFrame(inspect);
          if (!button) return done({error: 'expand-in-Finder action missing', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          button.click();
          const waitForFinder = () => {
            if (itemInLayout(finderItemId) && currentFileExplorerRoot() === '/repo/app/src') {
              return done({finderOpen: true, root: currentFileExplorerRoot(), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            }
            if (performance.now() >= deadline) return done({error: 'Finder did not open the changed directory', root: currentFileExplorerRoot(), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
            requestAnimationFrame(waitForFinder);
          };
          requestAnimationFrame(waitForFinder);
        };
        requestAnimationFrame(inspect);
        """
    )
    assert not metrics.get("error"), metrics
    assert metrics["finderOpen"] is True and metrics["root"] == "/repo/app/src", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_finder_differ_directory_diff_counts_are_bare_numbers(browser, tmp_path):
    payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/repo/app", "count": 3, "added": 14, "removed": 5}],
        "files": [
            {"session": "1", "repo": "/repo/app", "path": "src/a.py", "abs_path": "/repo/app/src/a.py", "status": "M", "mtime": 100, "added": 2, "removed": 1},
            {"session": "1", "repo": "/repo/app", "path": "src/b.py", "abs_path": "/repo/app/src/b.py", "status": "M", "mtime": 110, "added": 3, "removed": 4},
            {"session": "1", "repo": "/repo/app", "path": "docs/only.md", "abs_path": "/repo/app/docs/only.md", "status": "A", "mtime": 120, "added": 9, "removed": 0},
            {"session": "1", "repo": "/repo/app", "path": "archive/old.md", "abs_path": "/repo/app/archive/old.md", "status": "D", "mtime": 130, "added": 0, "removed": 9},
        ],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?layout=left&tabs=left:__changes__",
        sessions=["1"],
        session_files_payload=payload,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
                "return Array.from(document.querySelectorAll('#panel-__differ__ .file-tree-dir-count:not([hidden])')).some(node => node.textContent.trim() === '2')"
        )
    )
    metrics = browser.execute_script(
        """
        const panel = document.querySelector('#panel-__differ__');
        const rows = Array.from(panel.querySelectorAll('.file-tree-row.kind-dir'));
        const records = rows.map(row => {
          const count = row.querySelector(':scope > .file-tree-dir-count');
          const diff = row.querySelector(':scope > .file-tree-diff');
          const signedCount = diff?.querySelector('.changes-diff-add, .changes-diff-remove');
          const label = diff?.querySelector('.changes-diff-file-label');
          return {
            path: row.dataset.path || '',
            text: row.textContent.trim().replace(/\\s+/g, ' '),
            diff: diff?.textContent.trim().replace(/\\s+/g, ' ') || '',
            count: count?.textContent.trim() || '',
            hidden: count?.hidden !== false,
            signedColor: signedCount ? getComputedStyle(signedCount).color : '',
            labelColor: label ? getComputedStyle(label).color : '',
          };
        });
        return {
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
          records,
          visibleCounts: records.filter(record => !record.hidden).map(record => record.count),
          hasFileChangedLabel: records.some(record => /\\bfiles? changed\\b/.test(record.text)),
        };
        """
    )
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert not metrics["hasFileChangedLabel"], metrics
    assert "2" in set(metrics["visibleCounts"]), metrics
    assert all(re.fullmatch(r"[0-9]+", count) for count in metrics["visibleCounts"]), metrics
    diff_by_path = {record["path"]: record["diff"] for record in metrics["records"]}
    records_by_path = {record["path"]: record for record in metrics["records"]}
    assert diff_by_path["/repo/app/docs"] == "+1 files", metrics
    assert diff_by_path["/repo/app/archive"] == "-1 files", metrics
    assert records_by_path["/repo/app/docs"]["hidden"] is True, metrics
    assert records_by_path["/repo/app/archive"]["hidden"] is True, metrics
    assert records_by_path["/repo/app/docs"]["signedColor"] != records_by_path["/repo/app/docs"]["labelColor"], metrics
    assert records_by_path["/repo/app/archive"]["signedColor"] != records_by_path["/repo/app/archive"]["labelColor"], metrics


def test_differ_expanded_directory_chevrons_follow_row_state_through_reload(browser, tmp_path):
    payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/repo/app", "count": 3}],
        "files": [
            {"session": "1", "repo": "/repo/app", "path": "widgetkit/fixtures/inputs/lark3_coder/one.yaml", "abs_path": "/repo/app/widgetkit/fixtures/inputs/lark3_coder/one.yaml", "status": "M", "mtime": 100},
            {"session": "1", "repo": "/repo/app", "path": "widgetkit/fixtures/inputs/lark3_coder/two.yaml", "abs_path": "/repo/app/widgetkit/fixtures/inputs/lark3_coder/two.yaml", "status": "M", "mtime": 101},
        ],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?layout=left&tabs=left:__changes__",
        sessions=["1"],
        session_files_payload=payload,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('.file-tree-row[data-path=\"/repo/app/widgetkit/fixtures/inputs/lark3_coder/one.yaml\"]') !== null"
        )
    )
    browser.refresh()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('.file-tree-row[data-path=\"/repo/app/widgetkit/fixtures/inputs/lark3_coder/one.yaml\"]') !== null"
        )
    )
    metrics = browser.execute_script(
        """
        const expandedRows = Array.from(document.querySelectorAll('.file-explorer-changes-panel .file-tree-row.kind-dir[aria-expanded="true"]'));
        const stateFor = row => {
          const icon = row.querySelector(':scope > .file-tree-icon.ui-disclosure-triangle');
          return {
            path: row.dataset.path,
            ariaExpanded: row.getAttribute('aria-expanded'),
            disclosureExpanded: icon?.dataset.disclosureExpanded || '',
            transform: icon ? getComputedStyle(icon).transform : '',
          };
        };
        const initial = expandedRows.map(stateFor);
        // A DOM restore can momentarily retain a previous icon data attribute. The row's semantic
        // expansion state must still keep the visible chevron aligned with its visible children.
        expandedRows.forEach(row => {
          row.querySelector(':scope > .file-tree-icon')?.setAttribute('data-disclosure-expanded', 'false');
        });
        return {
          initial,
          restored: expandedRows.map(stateFor),
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
        };
        """
    )
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert len(metrics["initial"]) >= 4, metrics
    assert all(row["ariaExpanded"] == "true" for row in metrics["initial"]), metrics
    assert all(row["disclosureExpanded"] == "true" for row in metrics["initial"]), metrics
    assert all(row["transform"] != "none" for row in metrics["initial"]), metrics
    assert all(row["transform"] != "none" for row in metrics["restored"]), metrics


@pytest.mark.parametrize("saved_shape", ["v2", "raw-legacy"])
@pytest.mark.parametrize("has_repository", [True, False], ids=["repository", "common-parent"])
def test_sync_finder_opens_one_root_for_thousand_touched_files(browser, tmp_path, has_repository, saved_shape):
    base = "/home/test/a/b"
    files = [{"path": f"{side}/branch{index}/file.txt", "abs_path": f"{base}/{side}/branch{index}/file.txt",
              **({"repo": base} if has_repository else {})}
             for side in ["c", "d"] for index in range(500)]
    payload = {"session": "1", "loaded": True, "errors": [], "repos": [{"repo": base}] if has_repository else [], "files": files}
    load_live_runtime_boot_fixture(
        browser, tmp_path, "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        settings={"file_explorer": {"root_mode": "fixed"}},
        transcript_current_path=f"{base}/c/nested", transcript_git_root=base if has_repository else "",
        session_files_payload=payload,
        fs_entries={
            "/home/test": [{"name": "a", "kind": "dir"}],
            "/home/test/a": [{"name": "b", "kind": "dir"}],
            base: [{"name": "c", "kind": "dir"}, {"name": "d", "kind": "dir"}],
            f"{base}/c": [{"name": "nested", "kind": "dir"}], f"{base}/c/nested": [], f"{base}/d": [],
        },
    )
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
        "return typeof fileExplorerSyncTargetExpansionSnapshot === 'function' && !!document.getElementById('panel-1');"
    ))
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1], repository = arguments[0], savedShape = arguments[1];
        (async () => {
          await fetchSessionFiles({destination:'finder',session:'1',force:true});
          if (!repository) {
            const info = transcriptMetadataState.payload.sessions['1'];
            transcriptMetadataState.payload.sessions['1'] = {...info, work_graph: {...info.work_graph,
              git_worktrees:{}, local_repositories:{}, local_branches:{}}};
          }
          const base = '/home/test/a/b', requests = [], original = fetchDirectory;
          fetchDirectory = (path, options) => { requests.push(path); return original(path, options); };
          try {
            setFileExplorerRootMode('sync', {sync:false});
            rememberFileExplorerExplicitSyncSession('1');
            const key = fileExplorerSyncTargetKey('1', '/home/test');
            const stale = ['/home/test/a', base, base+'/c', base+'/c/nested', base+'/d',
              ...Array.from({length:1000}, (_, index) => base+'/c/branch'+index)];
            if (savedShape === 'raw-legacy') {
              applyLayoutUrlStateSeed({v:1,finder:{root:'/home/test',rootMode:'sync',session:'1',expanded:stale}});
            } else {
              applyFileExplorerSyncUserExpansionState({version:2,activeTargetKey:key,selectedRepositories:[],
                targets:[{key,expandedPaths:stale,userExpansion:[],manualCollapsedPaths:[]}]});
            }
            await syncFileExplorerRootToActiveTmux('1', {force:true});
            const tree = document.querySelector('#panel-__finder__ .file-explorer-tree-panel');
            const expanded = [...tree.querySelectorAll('.file-tree-row[aria-expanded="true"]')].map(row=>row.dataset.path);
            return {plan:fileExplorerSyncPlan('1'), expanded, requests, watches:watchedFileExplorerDirectories(),
              c:tree.querySelector('.file-tree-row[data-path="'+base+'/c"]')?.getAttribute('aria-expanded'),
              d:tree.querySelector('.file-tree-row[data-path="'+base+'/d"]')?.getAttribute('aria-expanded')};
          } finally {fetchDirectory = original;}
        })().then(done, error=>done({error:String(error?.stack || error)}));
        """, has_repository, saved_shape,
    )
    assert "error" not in result, result
    assert result["plan"]["expandPaths"] == ["/home/test/a", base], result
    assert result["expanded"] == ["/home/test/a", base], result
    assert result["c"] == result["d"] == "false", result
    for demand in [result["requests"], result["watches"]]:
        assert not any(path.startswith(f"{base}/") for path in demand), result


def test_sync_mode_opens_common_repo_parent_and_expands_affected_dirs(browser, tmp_path):
    session_files_payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/vortex/repo-a"}, {"repo": "/home/test/vortex/repo-b"}],
        "files": [
            {"repo": "/home/test/vortex/repo-a", "path": "src/a.js", "abs_path": "/home/test/vortex/repo-a/src/a.js"},
            {"repo": "/home/test/vortex/repo-b", "path": "lib/b.py", "abs_path": "/home/test/vortex/repo-b/lib/b.py"},
        ],
    }
    updated_session_files_payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/vortex/repo-a"}, {"repo": "/home/test/vortex/repo-b"}, {"repo": "/home/test/vortex/repo-c"}],
        "files": [
            {"repo": "/home/test/vortex/repo-a", "path": "src/a.js", "abs_path": "/home/test/vortex/repo-a/src/a.js"},
            {"repo": "/home/test/vortex/repo-b", "path": "lib/b.py", "abs_path": "/home/test/vortex/repo-b/lib/b.py"},
            {"repo": "/home/test/vortex/repo-c", "path": "docs/c.md", "abs_path": "/home/test/vortex/repo-c/docs/c.md"},
        ],
    }
    fs_entries = {
        "/home/test": [{"name": "vortex", "kind": "dir"}],
        "/home/test/vortex": [{"name": "repo-a", "kind": "dir"}, {"name": "repo-b", "kind": "dir"}, {"name": "repo-c", "kind": "dir"}],
        "/home/test/vortex/repo-a": [{"name": "src", "kind": "dir"}],
        "/home/test/vortex/repo-a/src": [{"name": "a.js", "kind": "file"}],
        "/home/test/vortex/repo-b": [{"name": "lib", "kind": "dir"}],
        "/home/test/vortex/repo-b/lib": [{"name": "b.py", "kind": "file"}],
        "/home/test/vortex/repo-c": [{"name": "docs", "kind": "dir"}],
        "/home/test/vortex/repo-c/docs": [{"name": "c.md", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        settings={"file_explorer": {"root_mode": "sync"}},
        transcript_current_path="/home/test/vortex/repo-a/src",
        transcript_git_root="/home/test/vortex/repo-a",
        session_files_payload=session_files_payload,
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-1') !== null;
            """
        )
    )
    click_visible_panel(browser, "panel-1")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            const rows = new Map(Array.from(tree?.querySelectorAll('.file-tree-row') || []).map(row => [row.dataset.path, row]));
            return fileExplorerSyncState.inFlightSignature === ''
              && document.querySelector('.file-explorer-path-inline')?.value === '~'
              && rows.get('/home/test/vortex')?.getAttribute('aria-expanded') === 'true'
              && rows.get('/home/test/vortex/repo-a')?.getAttribute('aria-expanded') === 'true'
              && rows.get('/home/test/vortex/repo-b')?.getAttribute('aria-expanded') === 'false'
              && rows.has('/home/test/vortex/repo-a/src')
              && !rows.has('/home/test/vortex/repo-b/lib');
            """
        )
    )
    browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1], path = '/home/test/vortex/repo-a/src';
        const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="'+path+'"]');
        expandDirectoryRow(row, path, {manual:true}).then(() => done(true), error => done({error:String(error)}));
        """
    )
    metrics = browser.execute_script(
        """
        const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
	        const rows = Array.from(tree?.querySelectorAll('.file-tree-row') || []).map(row => ({
	          path: row.dataset.path,
	          kind: row.dataset.kind,
	          expanded: row.getAttribute('aria-expanded') === 'true',
	          classes: Array.from(row.classList),
	          syncStar: row.querySelector(':scope > .file-tree-sync-target')?.textContent || '',
	          syncStarHidden: row.querySelector(':scope > .file-tree-sync-target')?.hidden ?? true,
	          syncStarTitle: row.querySelector(':scope > .file-tree-sync-target')?.getAttribute('title') || '',
	          background: getComputedStyle(row).backgroundColor,
	          nameWeight: Number(getComputedStyle(row.querySelector(':scope > .file-tree-name')).fontWeight),
	        }));
        return {
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
          root: document.querySelector('.file-explorer-path-inline')?.value || '',
          rows,
          fetchedPaths: window.__bootFetches.filter(item => item.path === '/api/fs/list' || item.path === '/api/fs/fast/list' || item.path === '/api/fs/batch').length,
          plan: fileExplorerSyncPlan('1'),
          expandedSet: Array.from(fileExplorerExpanded),
        };
        """
    )
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["root"] == "~", metrics
    assert metrics["plan"]["root"] == "/home/test", metrics
    row_paths = {row["path"] for row in metrics["rows"]}
    assert {"/home/test/vortex/repo-a", "/home/test/vortex/repo-a/src", "/home/test/vortex/repo-b"}.issubset(row_paths), metrics
    expanded_paths = {row["path"] for row in metrics["rows"] if row["expanded"]}
    assert {"/home/test/vortex", "/home/test/vortex/repo-a", "/home/test/vortex/repo-a/src"}.issubset(expanded_paths), metrics
    rows_by_path = {row["path"]: row for row in metrics["rows"]}
    for path in ["/home/test/vortex/repo-a"]:
        assert "file-tree-row--sync-expanded" in rows_by_path[path]["classes"], metrics
        assert "file-tree-row--session-repo" not in rows_by_path[path]["classes"], metrics
        assert "file-tree-row--session-touched" not in rows_by_path[path]["classes"], metrics
        assert "file-tree-row--sync-target" in rows_by_path[path]["classes"], metrics
        assert rows_by_path[path]["syncStar"] == "★", metrics
        assert rows_by_path[path]["syncStarHidden"] is False, metrics
        assert "1" in rows_by_path[path]["syncStarTitle"], metrics
        assert rows_by_path[path]["background"] == "rgba(0, 0, 0, 0)", metrics
        assert rows_by_path[path]["nameWeight"] >= 700, metrics
    for path in ["/home/test/vortex/repo-a/src"]:
        assert "file-tree-row--sync-expanded" not in rows_by_path[path]["classes"], metrics
        assert "file-tree-row--session-repo" not in rows_by_path[path]["classes"], metrics
        assert "file-tree-row--session-touched" not in rows_by_path[path]["classes"], metrics
        assert "file-tree-row--sync-target" not in rows_by_path[path]["classes"], metrics
        assert rows_by_path[path]["syncStarHidden"] is True, metrics
        assert "file-tree-row--changed-ancestor" in rows_by_path[path]["classes"], metrics
        assert rows_by_path[path]["background"] == "rgba(0, 0, 0, 0)", metrics
        assert rows_by_path[path]["nameWeight"] >= 700, metrics
    hover_row = next(
        row
        for row in browser.find_elements(By.CSS_SELECTOR, '.file-tree-row[data-path="/home/test/vortex/repo-a"]')
        if row.is_displayed() and row.rect["width"] > 0 and row.rect["height"] > 0
    )
    browser.execute_script("arguments[0].scrollIntoView({block: 'center'});", hover_row)
    fast_pointer_actions(browser).move_to_element(hover_row).perform()
    hover_detail = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const text = document.getElementById('fileTreeRepoPopover')?.textContent || '';
            return text.includes('★') && text.includes('Modified by 1') ? text : '';
            """
        )
        or False
    )
    assert "★" in hover_detail and "Modified by 1" in hover_detail, hover_detail
    assert metrics["fetchedPaths"] >= 1, metrics
    manual_collapse = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
        const row = tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a"]');
        row.click();
        requestAnimationFrame(() => {
          scheduleFileExplorerActiveTabSync();
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const current = tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a"]');
            done({
              expanded: current?.getAttribute('aria-expanded'),
              childVisible: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a/src"]') !== null,
              syncStar: current?.querySelector(':scope > .file-tree-sync-target')?.textContent || '',
              syncStarHidden: current?.querySelector(':scope > .file-tree-sync-target')?.hidden ?? true,
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
            });
          }));
        });
        """
    )
    assert manual_collapse["root"] == "~", manual_collapse
    assert manual_collapse["expanded"] == "false", manual_collapse
    assert manual_collapse["childVisible"] is False, manual_collapse
    assert manual_collapse["syncStar"] == "★", manual_collapse
    assert manual_collapse["syncStarHidden"] is False, manual_collapse
    payload_change = browser.execute_async_script(
        """
        const updatedPayload = arguments[0];
        const done = arguments[arguments.length - 1];
        window.__fixtureSessionFilesPayload = updatedPayload;
        fetchSessionFiles({destination: 'finder', session: '1', force: true, silent: true}).then(() => {
          rememberFileExplorerExplicitSyncSession('1');
          return syncFileExplorerRootToActiveTmux('1');
        }).then(() => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            done({
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              plan: fileExplorerSyncPlan('1'),
              repoAExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a"]')?.getAttribute('aria-expanded') || '',
              repoAChildVisible: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a/src"]') !== null,
              repoCExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-c"]')?.getAttribute('aria-expanded') || '',
              repoCChildVisible: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-c/docs"]') !== null,
              repoCStar: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-c/docs"] > .file-tree-sync-target')?.textContent || '',
              repoCStarHidden: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-c/docs"] > .file-tree-sync-target')?.hidden ?? true,
              manualCollapsed: Array.from(fileExplorerSyncManualCollapsedPaths),
            });
          }));
        }).catch(error => done({error: String(error)}));
        """,
        updated_session_files_payload,
    )
    assert payload_change["root"] == "~", payload_change
    assert payload_change["plan"]["root"] == "/home/test", payload_change
    assert payload_change["plan"]["expandPaths"] == [
        "/home/test/vortex",
        "/home/test/vortex/repo-a",
    ], payload_change
    assert payload_change["repoAExpanded"] == "false", payload_change
    assert payload_change["repoAChildVisible"] is False, payload_change
    assert payload_change["repoCExpanded"] == "false", payload_change
    assert payload_change["repoCChildVisible"] is False, payload_change
    assert payload_change["repoCStar"] == "", payload_change
    assert payload_change["repoCStarHidden"] is True, payload_change
    assert "/home/test/vortex/repo-a" in payload_change["manualCollapsed"], payload_change
    click_visible_selector(browser, '.file-tree-row[data-path="/home/test/vortex/repo-a"]')
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
        """
        const tree = document.querySelector('#panel-__finder__ .file-explorer-tree-panel');
        const parent = tree?.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a"]');
        const row = tree?.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a/src"]');
        if (fileExplorerSyncState.inFlightSignature || parent?.getAttribute('aria-expanded') !== 'true'
            || row?.getAttribute('aria-expanded') !== 'true' || !row.getClientRects().length) return false;
        // A revalidation may replace rows between WebDriver commands; click the current row in this turn.
        row.click();
        return true;
        """
    ))
    collapsed_starred = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const tree = document.querySelector('#panel-__finder__ .file-explorer-tree-panel');
        syncFileExplorerRootToActiveTmux('1').then(() => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const current = tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a/src"]');
            done({
              expanded: current?.getAttribute('aria-expanded') || '',
              childVisible: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a/src/a.js"]') !== null,
              syncStar: current?.querySelector(':scope > .file-tree-sync-target')?.textContent || '',
              syncStarHidden: current?.querySelector(':scope > .file-tree-sync-target')?.hidden ?? true,
              manualCollapsed: Array.from(fileExplorerSyncManualCollapsedPaths),
            });
          }));
        }).catch(error => done({error: String(error)}));
        """
    )
    assert collapsed_starred["expanded"] == "false", collapsed_starred
    assert collapsed_starred["childVisible"] is False, collapsed_starred
    assert collapsed_starred["syncStarHidden"] is True, collapsed_starred
    assert "/home/test/vortex/repo-a/src" in collapsed_starred["manualCollapsed"], collapsed_starred
    browser.execute_script("setFileExplorerRootMode('fixed', {sync: false});")
    cleared = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const rows = Array.from(document.querySelectorAll('.file-tree-row')).map(row => ({
              path: row.dataset.path,
              hasExpanded: row.classList.contains('file-tree-row--sync-expanded'),
              hasRepo: row.classList.contains('file-tree-row--session-repo'),
              hasTouched: row.classList.contains('file-tree-row--session-touched'),
            }));
            return rows.some(row => row.hasExpanded || row.hasRepo || row.hasTouched) ? false : rows;
            """
        )
    )
    assert not any(row["hasExpanded"] or row["hasRepo"] or row["hasTouched"] for row in cleared), cleared


def test_sync_mode_active_file_reveal_keeps_manual_collapse(browser, tmp_path):
    """Deterministic guard for the ~5%-under-load flake in
    test_sync_mode_opens_common_repo_parent_and_expands_affected_dirs.

    When the active tab's path is inside a repo the user just manually collapsed, the deferred
    "reveal active file" auto-expand walked every ancestor and resurrected the collapsed repo,
    leaving manualCollapsed intact but the directory re-expanded. The fix routes the auto-reveal
    ancestor expansion through the same fileExplorerSyncPathSuppressed predicate the sync expand-loop
    and remembered-state restore already use. Here we collapse repo-a, then fire the reveal for a
    file inside repo-a directly (no contention needed) and assert repo-a stays collapsed.
    """
    session_files_payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/vortex/repo-a"}, {"repo": "/home/test/vortex/repo-b"}],
        "files": [
            {"repo": "/home/test/vortex/repo-a", "path": "src/a.js", "abs_path": "/home/test/vortex/repo-a/src/a.js"},
            {"repo": "/home/test/vortex/repo-b", "path": "lib/b.py", "abs_path": "/home/test/vortex/repo-b/lib/b.py"},
        ],
    }
    fs_entries = {
        "/home/test": [{"name": "vortex", "kind": "dir"}],
        "/home/test/vortex": [{"name": "repo-a", "kind": "dir"}, {"name": "repo-b", "kind": "dir"}],
        "/home/test/vortex/repo-a": [{"name": "src", "kind": "dir"}],
        "/home/test/vortex/repo-a/src": [{"name": "a.js", "kind": "file"}],
        "/home/test/vortex/repo-b": [{"name": "lib", "kind": "dir"}],
        "/home/test/vortex/repo-b/lib": [{"name": "b.py", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        settings={"file_explorer": {"root_mode": "sync"}},
        transcript_current_path="/home/test/vortex/repo-a/src",
        transcript_git_root="/home/test/vortex/repo-a",
        session_files_payload=session_files_payload,
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value) && document.getElementById('panel-1') !== null;"
        )
    )
    click_visible_panel(browser, "panel-1")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            const row = tree?.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a"]');
            return fileExplorerSyncState.inFlightSignature === ''
              && row?.getAttribute('aria-expanded') === 'true'
              && row.getBoundingClientRect().height > 0
              && tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a/src"]') !== null;
            """
        )
    )
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const repoA = '/home/test/vortex/repo-a';
        const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
        tree.querySelector('.file-tree-row[data-path="' + repoA + '"]').click();
        const collapseDeadline = performance.now() + 2000;
        const waitForCollapse = () => {
          const collapsedAfterClick = tree.querySelector('.file-tree-row[data-path="' + repoA + '"]')?.getAttribute('aria-expanded') || '';
          const manualHasA = fileExplorerSyncManualCollapsedPaths.has(repoA);
          if (collapsedAfterClick !== 'false' || !manualHasA) {
            if (performance.now() >= collapseDeadline) {
              done({collapsedAfterClick, manualHasA, repoAExpanded: collapsedAfterClick, manualHasA_after: manualHasA});
            } else {
              setTimeout(waitForCollapse, 10);
            }
            return;
          }
          scheduleFileExplorerActiveFileReveal('/home/test/vortex/repo-a/src/a.js');
          renderCachedFileExplorerSyncPlan(
            {session: '1', root: '/home/test', expandPaths: [repoA + '/src']},
            ['/home/test/vortex', repoA, repoA + '/src'],
            new Map([
              ['/home/test', [{name: 'vortex', kind: 'dir'}]],
              ['/home/test/vortex', [{name: 'repo-a', kind: 'dir'}, {name: 'repo-b', kind: 'dir'}]],
              [repoA, [{name: 'src', kind: 'dir'}]],
              [repoA + '/src', [{name: 'a.js', kind: 'file'}]],
            ]),
            {preserveState: true},
          );
          const cachedExpanded = tree.querySelector('.file-tree-row[data-path="' + repoA + '"]')?.getAttribute('aria-expanded') || '';
          const revealDeadline = performance.now() + 500;
          let revealExpanded = false;
          const observeReveal = () => {
            const expanded = tree.querySelector('.file-tree-row[data-path="' + repoA + '"]')?.getAttribute('aria-expanded') || '';
            revealExpanded ||= expanded === 'true';
            if (performance.now() < revealDeadline) {
              setTimeout(observeReveal, 10);
              return;
            }
            done({
              collapsedAfterClick,
              manualHasA,
              cachedExpanded,
              repoAExpanded: revealExpanded ? 'true' : expanded,
              manualHasA_after: fileExplorerSyncManualCollapsedPaths.has(repoA),
            });
          };
          observeReveal();
        };
        waitForCollapse();
        """
    )
    # Preconditions: the click collapsed repo-a and recorded the manual collapse.
    assert result["collapsedAfterClick"] == "false", result
    assert result["manualHasA"] is True, result
    assert result["cachedExpanded"] == "false", result
    # The fix: the active-file reveal must not resurrect the manually-collapsed ancestor...
    assert result["repoAExpanded"] == "false", result
    # ...and the manual-collapse record is left intact (matching the original flake's signature).
    assert result["manualHasA_after"] is True, result


def test_fetch_file_entry_status_succeeds_for_existing_preview_sample(browser, tmp_path):
    fs_entries = {
        "/home/test/yolomux.dev3/examples": [
            {"name": "03-mixed.md", "kind": "file", "size": 128, "mtime_ns": 1781300000000000000},
        ],
    }
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", fs_entries=fs_entries)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const fetchStart = window.__bootFetches.length;
        const path = '/home/test/yolomux.dev3/examples/03-mixed.md';
        fetchFileEntryStatus(path)
          .then(result => {
            setFileExplorerFsResourceValue('list', '/home/test/yolomux.dev3/examples', [
              {name: '03-mixed.md', kind: 'file', size: 129, mtime: 1781300001, mtime_ns: 1781300001000000000},
            ]);
            const newer = freshCachedFileEntryStatus(path);
            done({
            entry: result.entry,
            missing: result.missing,
            lookupError: result.error,
            network: result.network,
            newerListMtime: newer?.entry?.mtime,
            fsFetches: window.__bootFetches.slice(fetchStart)
              .filter(item => item.path === '/api/fs/info' || item.path === '/api/fs/list' || item.path === '/api/fs/fast/list' || item.path === '/api/fs/batch')
              .map(item => ({path: item.path, body: item.body, search: item.search})),
            });
          })
          .catch(error => done({error: String(error), stack: String(error?.stack || '')}));
        """
        )
    print('Sync supersession repro metrics:', metrics)
    assert "error" not in metrics, metrics
    assert metrics["entry"] is not None, metrics
    assert metrics["entry"]["name"] == "03-mixed.md", metrics
    assert metrics["entry"]["kind"] == "file", metrics
    assert metrics["missing"] is False, metrics
    assert metrics["network"] is False, metrics
    assert metrics["lookupError"] is None, metrics
    assert metrics["newerListMtime"] == 1781300001, metrics
    assert all(item["path"] == "/api/fs/info" for item in metrics["fsFetches"]), metrics


def test_sync_finder_follows_clicked_editor_file_to_repo(browser, tmp_path):
    path = "/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning/table.py"
    session_files_payload = {
        "session": "2",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/vortex/parser-toolkits"}],
        "files": [{"repo": "/home/test/vortex/parser-toolkits", "path": "acceptance/utils/tests/check/reasoning/table.py", "abs_path": path}],
    }
    fs_entries = {
        "/home/test": [{"name": "vortex", "kind": "dir"}],
        "/home/test/vortex": [{"name": "parser-toolkits", "kind": "dir"}],
        "/home/test/vortex/parser-toolkits": [{"name": "acceptance", "kind": "dir"}],
        "/home/test/vortex/parser-toolkits/acceptance": [{"name": "utils", "kind": "dir"}],
        "/home/test/vortex/parser-toolkits/acceptance/utils": [{"name": "tests", "kind": "dir"}],
        "/home/test/vortex/parser-toolkits/acceptance/utils/tests": [{"name": "check", "kind": "dir"}],
        "/home/test/vortex/parser-toolkits/acceptance/utils/tests/check": [{"name": "reasoning", "kind": "dir"}],
        "/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning": [{"name": "table.py", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1,2" + "&layout=row@35(slot1,left)" + f"&tabs=slot1:files;left:file:{path}",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["1", "2"],
        transcript_sessions={
            "1": {"current_path": "/home/test/yolomux.dev", "git_root": "/home/test/yolomux.dev"},
            "2": {"current_path": "/home/test/vortex/parser-toolkits", "git_root": "/home/test/vortex/parser-toolkits"},
        },
        session_files_payload=session_files_payload,
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.querySelector('.file-editor-panel[data-file-path="/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning/table.py"]');
            """
        )
    )
    hold_finder_startup_root_open(browser, fs_entries['/home/test'])
    click_visible_selector(browser, f'.file-editor-panel[data-file-path="{path}"]')
    try:
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                """
                const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
                return document.querySelector('.file-explorer-path-inline')?.value === '~'
                  && tree.querySelector('.file-tree-row[data-path="/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning/table.py"]') !== null;
                """
            )
        )
    except TimeoutException as error:
        diagnostic = browser.execute_script(
            """
            const path = '/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning/table.py';
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            const leafDirectory = dirnameOf(path);
            const leafListing = cachedFileExplorerFsResourceValue('list', leafDirectory);
            const treeContainers = fileExplorerTreeContainers();
            return {
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              mode: fileExplorerRootModeValue(),
              plan: fileExplorerSyncPlanForFile(path),
              generation: fileExplorerSyncState.generation,
              inFlightSignature: fileExplorerSyncState.inFlightSignature,
              visibleSyncSession: fileExplorerVisibleSyncSession,
              explicitSyncTarget: fileExplorerExplicitSyncSessionTarget(),
              fileVisible: Boolean(tree?.querySelector(`.file-tree-row[data-path="${path}"]`)),
              expanded: Array.from(fileExplorerExpanded),
              browser: {
                viewport: {width: innerWidth, height: innerHeight, visualWidth: visualViewport?.width, visualHeight: visualViewport?.height},
                userAgent: navigator.userAgent,
                maxTouchPoints: navigator.maxTouchPoints,
                coarsePointer: matchMedia('(pointer: coarse)').matches,
              },
              layout: {
                activeItems: activePaneItems(),
                finderInLayout: itemInLayout(finderItemId),
                finderPanelCount: document.querySelectorAll('.panel.file-explorer-panel').length,
              },
              render: {
                epoch: fileTreeRenderEpoch,
                transaction: fileExplorerSyncState.renderTransaction
                  ? {epoch: fileExplorerSyncState.renderTransaction.epoch, completed: fileExplorerSyncState.renderTransaction.completed}
                  : null,
                trees: treeContainers.map(container => {
                  const rect = container.getBoundingClientRect();
                  const owner = fileTreeRenderOwners.get(container);
                  return {
                    className: String(container.className || ''),
                    connected: container.isConnected,
                    visible: clientElementIsVisible(container),
                    rect: {width: rect.width, height: rect.height},
                    childCount: container.childElementCount,
                    hasTarget: Boolean(container.querySelector(`.file-tree-row[data-path="${path}"]`)),
                    owner: owner ? {epoch: owner.epoch, renderOwner: String(owner.renderOwner || '')} : null,
                  };
                }),
                leafListing: Array.isArray(leafListing)
                  ? leafListing.map(entry => ({name: entry.name, kind: entry.kind}))
                  : null,
              },
              listings: window.__bootFetches.filter(item => ['/api/fs/list', '/api/fs/fast/list', '/api/fs/batch'].includes(item.path))
                .map(item => ({path: item.path, search: item.search || '', body: item.body || null})),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            };
            """
        )
        raise AssertionError(f"Finder did not converge to the clicked editor file: {diagnostic}") from error
    settle_finder_startup_root_open(browser)
    metrics = browser.execute_script(
        """
        const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
        const path = '/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning/table.py';
        return {
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
          root: document.querySelector('.file-explorer-path-inline')?.value || '',
          mode: fileExplorerRootModeValue(),
          plan: fileExplorerSyncPlanForFile(path),
          fileVisible: tree.querySelector(`.file-tree-row[data-path="${path}"]`) !== null,
          fileCurrent: tree.querySelector(`.file-tree-row[data-path="${path}"]`)?.classList.contains('current-file') || false,
          expandedSet: Array.from(fileExplorerExpanded),
          listedPaths: window.__bootFetches.filter(item => item.path === '/api/fs/list' || item.path === '/api/fs/fast/list' || item.path === '/api/fs/batch')
            .flatMap(item => item.path === '/api/fs/list' || item.path === '/api/fs/fast/list' ? [new URLSearchParams(item.search || '').get('path')]
              : (item.body?.requests || []).filter(request => request.type === 'list').map(request => request.path)),
        };
        """
    )
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["root"] == "~", metrics
    assert metrics["mode"] == "sync", metrics
    assert metrics["plan"]["root"] == "/home/test", metrics
    assert metrics["plan"]["session"] == "2", metrics
    parent = "/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning"
    assert metrics["plan"]["expandPaths"] == metrics["plan"]["affectedDirs"] == [parent], metrics
    assert metrics["fileVisible"] is True, metrics
    assert metrics["fileCurrent"] is True, metrics
    assert path not in metrics["listedPaths"] and parent in metrics["listedPaths"], metrics
    assert "/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning" in metrics["expandedSet"], metrics

    collapsed = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
        tree.querySelector('.file-tree-row[data-path="/home/test/vortex/parser-toolkits/acceptance"]').click();
        requestAnimationFrame(() => requestAnimationFrame(() => done({
          acceptanceExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/parser-toolkits/acceptance"]')?.getAttribute('aria-expanded') || '',
          manualCollapsed: Array.from(fileExplorerSyncManualCollapsedPaths),
        })));
        """
    )
    assert collapsed["acceptanceExpanded"] == "false", collapsed
    assert "/home/test/vortex/parser-toolkits/acceptance" in collapsed["manualCollapsed"], collapsed
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return fileExplorerSyncState.inFlightSignature === '';"),
    )
    held = browser.execute_script(
        """
        const path = arguments[0], root = fileExplorerSyncPlanForFile(path).root;
        const state = {originalFetch: fetchDirectory, release: null, released: false};
        invalidateFileExplorerRoots([root]);
        fetchDirectory = (directory, options) => {
          if (directory !== root || state.release) return state.originalFetch(directory, options);
          return new Promise(resolve => {state.release = () => {
            if (state.released) return;
            state.released = true;
            resolve(state.originalFetch(directory, options));
          };});
        };
        window.__editorRevealHeldSync = state;
        state.promise = syncFileExplorerRootToActiveFile(path, {force: true});
        return {held: Boolean(state.release), generation: fileExplorerSyncState.generation, signature: fileExplorerSyncState.inFlightSignature};
        """,
        path,
    )
    try:
        assert held["held"] and held["signature"], held
        click_visible_selector(browser, f'.file-editor-panel[data-file-path="{path}"]')
        reveal_state = browser.execute_script(
            "return {manualCollapsed: Array.from(fileExplorerSyncManualCollapsedPaths), userExpansion: Array.from(fileExplorerSyncUserExpansionState.keys()), sync: {...fileExplorerSyncState}};"
        )
        assert "/home/test/vortex/parser-toolkits/acceptance" not in reveal_state["manualCollapsed"], reveal_state
        assert path not in reveal_state["userExpansion"], reveal_state
        assert reveal_state["sync"]["generation"] > held["generation"], reveal_state
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                """
                const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
                return tree.querySelector('.file-tree-row[data-path="/home/test/vortex/parser-toolkits/acceptance"]')?.getAttribute('aria-expanded') === 'true'
                  && tree.querySelector('.file-tree-row[data-path="/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning/table.py"]') !== null;
                """
            )
        )
        browser.execute_async_script(
            "const done = arguments[0], state = window.__editorRevealHeldSync; state.release(); state.promise.then(() => done(), error => done(String(error)));"
        )
        assert browser.execute_script(
            "return document.querySelector('.file-tree-row[data-path=\"/home/test/vortex/parser-toolkits/acceptance/utils/tests/check/reasoning/table.py\"]') !== null;"
        ), "the released old same-signature transaction must not clobber the explicit reveal"
    finally:
        browser.execute_async_script(
            "const done = arguments[0], state = window.__editorRevealHeldSync; if (!state) return done(); fetchDirectory = state.originalFetch; state.release?.(); Promise.resolve(state.promise).finally(() => {delete window.__editorRevealHeldSync; done();});"
        )


def test_sync_mode_remembers_collapsed_parent_directory(browser, tmp_path):
    session_files_payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/vortex/repo-a"}, {"repo": "/home/test/yolomux.dev"}],
        "files": [
            {"repo": "/home/test/vortex/repo-a", "path": "src/a.js", "abs_path": "/home/test/vortex/repo-a/src/a.js"},
            {"repo": "/home/test/yolomux.dev", "path": "static/app.js", "abs_path": "/home/test/yolomux.dev/static/app.js"},
        ],
    }
    fs_entries = {
        "/home/test": [{"name": "vortex", "kind": "dir"}, {"name": "yolomux.dev", "kind": "dir"}],
        "/home/test/vortex": [{"name": "repo-a", "kind": "dir"}],
        "/home/test/vortex/repo-a": [{"name": "src", "kind": "dir"}],
        "/home/test/vortex/repo-a/src": [{"name": "a.js", "kind": "file"}],
        "/home/test/yolomux.dev": [{"name": "static", "kind": "dir"}],
        "/home/test/yolomux.dev/static": [{"name": "app.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@35(slot1,left)&tabs=slot1:files;left:1",
        settings={"file_explorer": {"root_mode": "sync"}},
        transcript_current_path="/home/test/vortex/repo-a/src",
        transcript_git_root="/home/test/vortex/repo-a",
        session_files_payload=session_files_payload,
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-1') !== null;
            """
        )
    )
    click_visible_panel(browser, "panel-1")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            return document.querySelector('.file-explorer-path-inline')?.value === '~'
              && tree.querySelector('.file-tree-row[data-path="/home/test/vortex"]')?.getAttribute('aria-expanded') === 'true'
              && tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a"]')?.getAttribute('aria-expanded') === 'true'
              && tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev"]')?.getAttribute('aria-expanded') === 'false';
            """
        )
    )
    collapsed_parent = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
        const row = tree.querySelector('.file-tree-row[data-path="/home/test/vortex"]');
        setExplicitPaneFocusItem('', {allowInactive: true, clearTmux: true});
        row.click();
        syncFileExplorerRootToActiveTmux('1').then(() => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const current = tree.querySelector('.file-tree-row[data-path="/home/test/vortex"]');
            done({
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              plan: fileExplorerSyncPlan('1'),
              visibleSession: fileExplorerVisibleSyncSession,
              manualCollapsed: Array.from(fileExplorerSyncManualCollapsedPaths),
              vortexExpanded: current?.getAttribute('aria-expanded') || '',
              repoVisible: tree.querySelector('.file-tree-row[data-path="/home/test/vortex/repo-a"]') !== null,
              yomuxExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev"]')?.getAttribute('aria-expanded') || '',
            });
          }));
        }).catch(error => done({error: String(error)}));
        """
    )
    assert collapsed_parent["root"] == "~", collapsed_parent
    assert set(collapsed_parent["plan"]["expandPaths"]) == {
        "/home/test/vortex",
        "/home/test/vortex/repo-a",
    }, collapsed_parent
    assert collapsed_parent["visibleSession"] == "1", collapsed_parent
    assert "/home/test/vortex" in collapsed_parent["manualCollapsed"], collapsed_parent
    assert collapsed_parent["vortexExpanded"] == "false", collapsed_parent
    assert collapsed_parent["repoVisible"] is False, collapsed_parent
    assert collapsed_parent["yomuxExpanded"] == "false", collapsed_parent


def test_sync_mode_typed_manual_path_disables_sync_before_slow_listing(browser, tmp_path):
    session_files_payload = {
        "session": "5",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/yolomux.dev"}],
        "files": [],
    }
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev", "kind": "dir"}],
        "/home/test/yolomux.dev": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev/src": [{"name": "main.js", "kind": "file"}],
        "/tmp": [{"name": "scratch.txt", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5&layout=row@35(slot1,left)&tabs=slot1:files;left:5",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev/src", "git_root": "/home/test/yolomux.dev"},
        },
        session_files_payload=session_files_payload,
        session_files_payloads={"5": session_files_payload},
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-5') !== null;
            """
        )
    )
    click_visible_panel(browser, "panel-5")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.file-explorer-path-inline')?.value === '~'
              && currentFileExplorerRoot() === '/home/test';
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const input = document.querySelector('.file-explorer-path-inline');
        const realFetchDirectory = fetchDirectory;
        let releaseTmp = null;
        let notifyTmpListingStarted = null;
        const tmpListingStarted = new Promise(resolve => { notifyTmpListingStarted = resolve; });
        fetchDirectory = (path, options = {}) => {
          if (path === '/tmp') {
            return new Promise(resolve => {
              releaseTmp = () => resolve([{name: 'scratch.txt', kind: 'file'}]);
              notifyTmpListingStarted();
            });
          }
          return realFetchDirectory(path, options);
        };
        input.focus();
        input.value = '/tmp';
        const openPromise = commitFileExplorerPathInput(input);
        tmpListingStarted.then(() => {
          const duringTree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
          const duringOpen = {
            path: document.querySelector('.file-explorer-path-inline')?.value || '',
            mode: fileExplorerRootModeValue(),
            syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
            manual: fileExplorerManualSelectionActive,
            currentRoot: currentFileExplorerRoot(),
            oldPathVisible: duringTree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev"], .file-tree-row[data-path="/home/test/yolomux.dev/src"]') !== null,
            searchingVisible: duringTree.querySelector('.file-tree-status-searching .file-tree-searching-dots') !== null,
            treeText: duringTree.textContent.trim(),
          };
          scheduleFileExplorerActiveTabSync('5', {explicit: true});
          requestAnimationFrame(() => {
            const afterTree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            const afterSyncAttempt = {
              path: document.querySelector('.file-explorer-path-inline')?.value || '',
              mode: fileExplorerRootModeValue(),
              syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
              manual: fileExplorerManualSelectionActive,
              currentRoot: currentFileExplorerRoot(),
              oldPathVisible: afterTree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev"], .file-tree-row[data-path="/home/test/yolomux.dev/src"]') !== null,
              searchingVisible: afterTree.querySelector('.file-tree-status-searching .file-tree-searching-dots') !== null,
              treeText: afterTree.textContent.trim(),
            };
            releaseTmp();
            openPromise.then(opened => {
              requestAnimationFrame(() => requestAnimationFrame(() => {
                fetchDirectory = realFetchDirectory;
                const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
                done({
                  opened,
                  duringOpen,
                  afterSyncAttempt,
                  final: {
                    path: document.querySelector('.file-explorer-path-inline')?.value || '',
                    mode: fileExplorerRootModeValue(),
                    syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
                    manual: fileExplorerManualSelectionActive,
                    currentRoot: currentFileExplorerRoot(),
                    tmpFileVisible: tree.querySelector('.file-tree-row[data-path="/tmp/scratch.txt"]') !== null,
                    searchingVisible: tree.querySelector('.file-tree-status-searching') !== null,
                  },
                });
              }));
            }).catch(error => {
              fetchDirectory = realFetchDirectory;
              done({error: String(error)});
            });
          });
        });
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["duringOpen"] == {
        "path": "/tmp",
        "mode": "fixed",
        "syncPressed": "false",
        "manual": True,
        "currentRoot": "/home/test",
        "oldPathVisible": False,
        "searchingVisible": True,
        "treeText": "searching...",
    }, metrics
    assert metrics["afterSyncAttempt"] == metrics["duringOpen"], metrics
    assert metrics["opened"] is True, metrics
    assert metrics["final"] == {
        "path": "/tmp",
        "mode": "fixed",
        "syncPressed": "false",
        "manual": True,
        "currentRoot": "/tmp",
        "tmpFileVisible": True,
        "searchingVisible": False,
    }, metrics


def test_sync_finder_remembers_same_root_cursor_without_stealing_browser_focus(browser, tmp_path):
    root = "/home/test"
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1,2&layout=row@35(slot1,left)&tabs=slot1:files;left:1,2",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["1", "2"],
        fs_entries={root: [{"name": "one.txt", "kind": "file"}, {"name": "two.txt", "kind": "file"}]},
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('.file-tree-row[data-path=\"/home/test/one.txt\"]') !== null;"
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
        const root = '/home/test';
            const plan = session => ({session, root, expandPaths: [], affectedDirs: [root]});
            const sentinel = document.createElement('button');
            sentinel.type = 'button';
            sentinel.textContent = 'focus sentinel';
            document.body.append(sentinel);
            await syncFileExplorerRootToPlan(plan('1'), '1', {force: true});
            selectFileTreePath(`${root}/one.txt`);
            await syncFileExplorerRootToPlan(plan('2'), '2', {force: true});
            selectFileTreePath(`${root}/two.txt`);
            sentinel.focus();
            await syncFileExplorerRootToPlan(plan('1'), '1', {force: true});
            const tree = document.querySelector('.file-explorer-tree-panel');
            const first = tree?.querySelector('.file-tree-row[data-path="/home/test/one.txt"]');
            const firstState = {
              lead: fileExplorerSelectionLead,
              activeDescendant: tree?.getAttribute('aria-activedescendant') || '',
              rowId: first?.id || '',
              focusPreserved: document.activeElement === sentinel,
            };
            await syncFileExplorerRootToPlan(plan('2'), '2', {force: true});
            const second = tree?.querySelector('.file-tree-row[data-path="/home/test/two.txt"]');
            done({
              first: firstState,
              second: {
                lead: fileExplorerSelectionLead,
                activeDescendant: tree?.getAttribute('aria-activedescendant') || '',
                rowId: second?.id || '',
                focusPreserved: document.activeElement === sentinel,
              },
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["first"] == {
        "lead": "/home/test/one.txt",
        "activeDescendant": metrics["first"]["rowId"],
        "rowId": metrics["first"]["rowId"],
        "focusPreserved": True,
    }, metrics
    assert metrics["second"] == {
        "lead": "/home/test/two.txt",
        "activeDescendant": metrics["second"]["rowId"],
        "rowId": metrics["second"]["rowId"],
        "focusPreserved": True,
    }, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_sync_mode_stale_session_root_open_cannot_override_typed_manual_path(browser, tmp_path):
    session_files_payload = {
        "session": "8002",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/yolomux.dev2"}],
        "files": [],
    }
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev1", "kind": "dir"}, {"name": "yolomux.dev2", "kind": "dir"}],
        "/home/test/yolomux.dev1": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev2": [{"name": "src", "kind": "dir"}],
        "/tmp": [{"name": "scratch.txt", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5,8002&layout=row@35(slot1,left)&tabs=slot1:files;left:5,8002",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5", "8002"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev1/src", "git_root": "/home/test/yolomux.dev1"},
            "8002": {"current_path": "/home/test/yolomux.dev2/src", "git_root": "/home/test/yolomux.dev2"},
        },
        session_files_payload=session_files_payload,
        session_files_payloads={"8002": session_files_payload},
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-5') !== null;
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const input = document.querySelector('.file-explorer-path-inline');
        const realFetchDirectory = fetchDirectory;
        let releaseDev2 = null;
        let releaseTmp = null;
        let notifyDev2ListingStarted = null;
        let notifyTmpListingStarted = null;
        const dev2ListingStarted = new Promise(resolve => { notifyDev2ListingStarted = resolve; });
        const tmpListingStarted = new Promise(resolve => { notifyTmpListingStarted = resolve; });
        const snapshot = () => {
          const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
          const searchingRow = tree.querySelector('.file-tree-status-searching');
          return {
            path: document.querySelector('.file-explorer-path-inline')?.value || '',
            mode: fileExplorerRootModeValue(),
            syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
            manual: fileExplorerManualSelectionActive,
            currentRoot: currentFileExplorerRoot(),
            searchingVisible: Boolean(searchingRow?.querySelector('.file-tree-searching-dots')),
            dev2Visible: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev2/src"]') !== null,
            tmpFileVisible: tree.querySelector('.file-tree-row[data-path="/tmp/scratch.txt"]') !== null,
            searchingText: searchingRow?.textContent.trim() || '',
          };
        };
        fetchDirectory = (path, options = {}) => {
          if (path === '/home/test/yolomux.dev2') {
            return new Promise(resolve => {
              releaseDev2 = () => resolve([{name: 'src', kind: 'dir'}]);
              notifyDev2ListingStarted();
            });
          }
          if (path === '/tmp') {
            return new Promise(resolve => {
              releaseTmp = () => resolve([{name: 'scratch.txt', kind: 'file'}]);
              notifyTmpListingStarted();
            });
          }
          return realFetchDirectory(path, options);
        };
        const staleSyncPromise = syncFileExplorerRootToPlan({
          session: '8002',
          root: '/home/test/yolomux.dev2',
          expandPaths: [],
          affectedDirs: ['/home/test/yolomux.dev2'],
        }, '8002', {force: true});
        dev2ListingStarted.then(() => {
          input.focus();
          input.value = '/tmp';
          const manualOpenPromise = commitFileExplorerPathInput(input);
          tmpListingStarted.then(() => {
            const duringManual = snapshot();
            releaseDev2();
            staleSyncPromise.then(staleOpened => {
              requestAnimationFrame(() => {
                const afterStaleSync = snapshot();
                releaseTmp();
                manualOpenPromise.then(manualOpened => {
                  requestAnimationFrame(() => requestAnimationFrame(() => {
                    fetchDirectory = realFetchDirectory;
                    done({
                      staleOpened,
                      manualOpened,
                      duringManual,
                      afterStaleSync,
                      final: snapshot(),
                    });
                  }));
                }).catch(error => {
                  fetchDirectory = realFetchDirectory;
                  done({error: String(error)});
                });
              });
            }).catch(error => {
              fetchDirectory = realFetchDirectory;
              done({error: String(error)});
            });
          });
        });
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["duringManual"] == {
        "path": "/tmp",
        "mode": "fixed",
        "syncPressed": "false",
        "manual": True,
        "currentRoot": "/home/test",
        "searchingVisible": True,
        "dev2Visible": False,
        "tmpFileVisible": False,
        "searchingText": "searching...",
    }, metrics
    assert metrics["staleOpened"] is False, metrics
    assert metrics["afterStaleSync"] == metrics["duringManual"], metrics
    assert metrics["manualOpened"] is True, metrics
    assert metrics["final"] == {
        "path": "/tmp",
        "mode": "fixed",
        "syncPressed": "false",
        "manual": True,
        "currentRoot": "/tmp",
        "searchingVisible": False,
        "dev2Visible": False,
        "tmpFileVisible": True,
        "searchingText": "",
    }, metrics


def test_sync_mode_user_select_session_8002_opens_transcript_root(browser, tmp_path):
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev1", "kind": "dir"}, {"name": "yolomux.dev2", "kind": "dir"}],
        "/home/test/yolomux.dev1": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev2": [{"name": "src", "kind": "dir"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5,8002&layout=row@35(slot1,row@50(left,slot2))&tabs=slot1:files;left:5;slot2:8002",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5", "8002"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev1/src", "git_root": "/home/test/yolomux.dev1"},
            "8002": {"current_path": "/home/test/yolomux.dev2/src", "git_root": "/home/test/yolomux.dev2"},
        },
        session_files_payload={"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
        session_files_payloads={
            "5": {"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
            "8002": {"session": "8002", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev2"}], "files": []},
        },
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-5') !== null
              && document.getElementById('panel-8002') !== null;
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const realPushConnected = clientPushConnectedForData;
        const realUserActive = fileExplorerUserIsActive;
        const realFetchDirectory = fetchDirectory;
        let releaseDev2 = null;
        clientPushConnectedForData = () => true;
        fileExplorerUserIsActive = () => false;
        fetchDirectory = (path, options = {}) => {
          if (path === '/home/test/yolomux.dev2') {
            return new Promise(resolve => {
              releaseDev2 = () => resolve([{name: 'src', kind: 'dir'}]);
            });
          }
          return realFetchDirectory(path, options);
        };
        const restore = () => {
          clientPushConnectedForData = realPushConnected;
          fileExplorerUserIsActive = realUserActive;
          fetchDirectory = realFetchDirectory;
        };
        const finderSessionSelect = Array.from(document.querySelectorAll('#panel-__finder__ [data-session-files-session]')).find(select => select.getClientRects().length > 0);
        finderSessionSelect.value = '8002';
        finderSessionSelect.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
        Promise.resolve().then(() => {
          let attempts = 0;
          const waitForPending = () => {
            attempts += 1;
            const root = document.querySelector('.file-explorer-path-inline')?.value || '';
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            const pending = {
              root,
              mode: fileExplorerRootModeValue(),
              manual: fileExplorerManualSelectionActive,
              explicitSession: fileExplorerExplicitSyncSessionTarget(),
              targetSession: fileExplorerSessionFilesTargetSession(),
              currentPath: terminalCurrentPath('8002'),
              gitRoot: sessionWorkSummary('8002', transcriptMetadataState.payload.sessions?.['8002'] || {}).git?.root || '',
              planRoot: fileExplorerSyncPlan('8002').root,
              searchingVisible: tree.querySelector('.file-tree-status-searching .file-tree-searching-dots') !== null,
              dev2Visible: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev2/src"]') !== null,
              heldFetch: releaseDev2 !== null,
            };
            if (pending.root === '~' && releaseDev2) {
              releaseDev2();
              let finalAttempts = 0;
              const waitForFinal = () => {
                finalAttempts += 1;
                const finalRoot = document.querySelector('.file-explorer-path-inline')?.value || '';
                const finalTree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
                if (
                  (
                    finalTree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev2/src"]')
                    && fileExplorerSyncState.inFlightSignature === ''
                  )
                  || finalAttempts > 180
                ) {
                  const plan = fileExplorerSyncPlan('8002');
                  const result = {
                    pending,
                    final: {
                      root: finalRoot,
                      mode: fileExplorerRootModeValue(),
                      manual: fileExplorerManualSelectionActive,
                      explicitSession: fileExplorerExplicitSyncSessionTarget(),
                      targetSession: fileExplorerSessionFilesTargetSession(),
                      currentPath: terminalCurrentPath('8002'),
                      gitRoot: sessionWorkSummary('8002', transcriptMetadataState.payload.sessions?.['8002'] || {}).git?.root || '',
                      planRoot: plan.root,
                      syncInFlight: fileExplorerSyncState.inFlightSignature,
                      appliedKey: fileExplorerSyncState.appliedPlanKey,
                      searchingVisible: finalTree.querySelector('.file-tree-status-searching') !== null,
                      dev2Visible: finalTree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev2/src"]') !== null,
                    },
                  };
                  restore();
                  done(result);
                  return;
                }
                requestAnimationFrame(waitForFinal);
              };
              requestAnimationFrame(waitForFinal);
              return;
            }
            if (attempts > 180) {
              const plan = fileExplorerSyncPlan('8002');
              restore();
              done({
                error: 'session 8002 did not claim Finder before held directory listing resolved',
                pending,
                syncInFlight: fileExplorerSyncState.inFlightSignature,
                appliedKey: fileExplorerSyncState.appliedPlanKey,
                planRoot: plan.root,
              });
              return;
            }
            requestAnimationFrame(waitForPending);
          };
          requestAnimationFrame(waitForPending);
        }).catch(error => {
          restore();
          done({error: String(error)});
        });
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["pending"] == {
        "root": "~",
        "mode": "sync",
        "manual": False,
        "explicitSession": "8002",
        "targetSession": "8002",
        "currentPath": "/home/test/yolomux.dev2/src",
        "gitRoot": "/home/test/yolomux.dev2",
        "planRoot": "/home/test",
        "searchingVisible": False,
        "dev2Visible": False,
        "heldFetch": True,
    }, metrics
    assert metrics["final"] == {
        "root": "~",
        "mode": "sync",
        "manual": False,
        "explicitSession": "8002",
        "targetSession": "8002",
        "currentPath": "/home/test/yolomux.dev2/src",
        "gitRoot": "/home/test/yolomux.dev2",
        "planRoot": "/home/test",
        "syncInFlight": "",
        "appliedKey": "8002\x1f/home/test\x1f/home/test/yolomux.dev2",
        "searchingVisible": False,
        "dev2Visible": True,
    }, metrics


def test_fixed_finder_session_dropdown_change_does_not_move_root(browser, tmp_path):
    # Requirement 3: with Sync OFF (fixed mode), changing the Finder Session dropdown must NOT move
    # the Finder path/root. The tree's root change happens ONLY via the dropdown when Sync is ON;
    # the companion test_sync_mode_user_select_session_8002_opens_transcript_root covers the Sync-ON
    # case. The guard lives in scheduleFileExplorerActiveTabSync (mode !== 'sync' early-returns).
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev1", "kind": "dir"}, {"name": "yolomux.dev2", "kind": "dir"}],
        "/home/test/yolomux.dev1": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev2": [{"name": "src", "kind": "dir"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5,8002&layout=row@35(slot1,row@50(left,slot2))&tabs=slot1:files;left:5;slot2:8002",
        settings={"file_explorer": {"root_mode": "fixed"}},
        sessions=["5", "8002"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev1/src", "git_root": "/home/test/yolomux.dev1"},
            "8002": {"current_path": "/home/test/yolomux.dev2/src", "git_root": "/home/test/yolomux.dev2"},
        },
        session_files_payloads={
            "5": {"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
            "8002": {"session": "8002", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev2"}], "files": []},
        },
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return !!Array.from(document.querySelectorAll('#panel-__finder__ [data-session-files-session]'))"
            ".find(s => s.getClientRects().length > 0) && document.querySelector('.file-explorer-path-inline') !== null;"
        )
    )
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const before = {
          root: document.querySelector('.file-explorer-path-inline')?.value || '',
          mode: fileExplorerRootModeValue(),
        };
        const sel = Array.from(document.querySelectorAll('#panel-__finder__ [data-session-files-session]'))
          .find(s => s.getClientRects().length > 0);
        sel.value = '8002';
        sel.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
        // Let any (incorrectly) scheduled sync settle before asserting the root did not move.
        setTimeout(() => {
          done({
            before,
            after: {
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              mode: fileExplorerRootModeValue(),
            },
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        }, 600);
        """
    )
    assert result["errors"] == [], result
    assert result["rejections"] == [], result
    assert result["before"]["mode"] == "fixed", result
    assert result["after"]["mode"] == "fixed", result
    # Sync OFF: the Session-dropdown change must leave the path/root exactly where it was.
    assert result["after"]["root"] == result["before"]["root"], result


def test_sync_mode_typed_manual_path_does_not_snap_back_until_explicit_input(browser, tmp_path):
    session_files_payload = {
        "session": "5",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/yolomux.dev"}],
        "files": [],
    }
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev", "kind": "dir"}, {"name": "scratch", "kind": "dir"}],
        "/home/test/yolomux.dev": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev/src": [{"name": "main.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5&layout=row@35(slot1,left)&tabs=slot1:files;left:5",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev/src", "git_root": "/home/test/yolomux.dev"},
        },
        session_files_payload=session_files_payload,
        session_files_payloads={"5": session_files_payload},
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-5') !== null;
            """
        )
    )
    sync_root_metrics = browser.execute_script(
        """
        return {
          mode: fileExplorerRootModeValue(),
          syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
        };
        """
    )
    assert sync_root_metrics == {
        "mode": "sync",
        "syncPressed": "true",
    }, sync_root_metrics
    click_visible_panel(browser, "panel-5")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('.file-explorer-path-inline')?.value === '~'"
        )
    )
    manual_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const input = document.querySelector('.file-explorer-path-inline');
        const realCommitFileExplorerPathInput = commitFileExplorerPathInput;
        let commitPromise = null;
        commitFileExplorerPathInput = target => {
          commitFileExplorerPathInput = realCommitFileExplorerPathInput;
          commitPromise = realCommitFileExplorerPathInput(target);
          return commitPromise;
        };
        input.focus();
        input.value = '/home/test';
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
        Promise.resolve(commitPromise).then(() => {
          scheduleFileExplorerActiveTabSync();
          setSessionFilesPayloadForDestination('finder', {session: '5', loaded: true, errors: [], repos: [{repo: '/home/test/yolomux.dev'}], files: []});
          requestAnimationFrame(() => requestAnimationFrame(() => {
            done({
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              manual: fileExplorerManualSelectionActive,
              mode: fileExplorerRootModeValue(),
              explicitSession: fileExplorerExplicitSyncSessionTarget(),
              planRoot: fileExplorerSyncPlan('5').root,
              syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
                });
              }));
        }).catch(error => {
          commitFileExplorerPathInput = realCommitFileExplorerPathInput;
          done({error: String(error)});
        });
        """
    )
    assert "error" not in manual_metrics, manual_metrics
    assert manual_metrics["root"] == "~", manual_metrics
    assert manual_metrics["manual"] is True, manual_metrics
    assert manual_metrics["mode"] == "fixed", manual_metrics
    assert manual_metrics["explicitSession"] == "5", manual_metrics
    assert manual_metrics["planRoot"] == "/home/test", manual_metrics
    assert manual_metrics["syncPressed"] == "false", manual_metrics
    browser.execute_script(
        """
        setFocusedTerminal('5', {userInitiated: true});
        setFocusedPanelItem('5', {userInitiated: true});
        document.getElementById('panel-5')?.click();
        """
    )
    unchanged_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        requestAnimationFrame(() => requestAnimationFrame(() => {
          done({
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              mode: fileExplorerRootModeValue(),
              syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
            });
          }));
        """
    )
    assert unchanged_metrics == {
        "root": "~",
        "mode": "fixed",
        "syncPressed": "false",
    }, unchanged_metrics
    browser.execute_script(
        "document.querySelector('.file-explorer-root-mode-toggle-panel')?.click();"
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.file-explorer-path-inline')?.value === '~'
              && fileExplorerRootModeValue() === 'sync'
              && fileExplorerManualSelectionActive === false
              && document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') === 'true';
            """
        )
    )


def test_sync_mode_does_not_follow_hovered_tmux_session(browser, tmp_path):
    session_files_payloads = {
        "5": {
            "session": "5",
            "loaded": True,
            "errors": [],
            "repos": [{"repo": "/home/test/yolomux.dev"}],
            "files": [],
        },
        "6": {
            "session": "6",
            "loaded": True,
            "errors": [],
            "repos": [{"repo": "/home/test/other.dev"}],
            "files": [
                {"repo": "/home/test/other.dev", "path": "other/touched.js", "abs_path": "/home/test/other.dev/other/touched.js"},
            ],
        },
    }
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev", "kind": "dir"}, {"name": "other.dev", "kind": "dir"}],
        "/home/test/yolomux.dev": [{"name": "src", "kind": "dir"}, {"name": "other", "kind": "dir"}],
        "/home/test/yolomux.dev/src": [{"name": "main.js", "kind": "file"}],
        "/home/test/yolomux.dev/other": [{"name": "touched.js", "kind": "file"}],
        "/home/test/other.dev": [{"name": "other", "kind": "dir"}],
        "/home/test/other.dev/other": [{"name": "touched.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5,6&layout=row@35(slot1,row@50(left,slot2))&tabs=slot1:files;left:5;slot2:6",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5", "6"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev/src", "git_root": "/home/test/yolomux.dev"},
            "6": {"current_path": "/home/test/other.dev/other", "git_root": "/home/test/other.dev"},
        },
        session_files_payload=session_files_payloads["5"],
        session_files_payloads=session_files_payloads,
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-5') !== null
              && document.getElementById('panel-6') !== null;
            """
        )
    )
    wait_for_visible_panel(browser, "panel-6")
    click_visible_panel(browser, "panel-5")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('.file-explorer-path-inline')?.value === '~'"
        )
    )
    click_visible_selector(browser, '.file-explorer-panel .file-tree-row[data-path="/home/test/yolomux.dev/other"]')
    expanded_before_switch = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            const row = tree?.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other"]');
            const result = {
              expanded: row.getAttribute('aria-expanded'),
              childVisible: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other/touched.js"]') !== null,
              expandedSet: Array.from(fileExplorerExpanded),
            };
            return result.expanded === 'true' && result.childVisible ? result : false;
            """
        )
    )
    assert expanded_before_switch["expanded"] == "true", expanded_before_switch
    assert expanded_before_switch["childVisible"] is True, expanded_before_switch
    assert "/home/test/yolomux.dev/other" in expanded_before_switch["expandedSet"], expanded_before_switch
    click_visible_selector(browser, '.file-explorer-panel .file-tree-row[data-path="/home/test/yolomux.dev/other/touched.js"]')
    pinned_before_refresh = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            const row = tree?.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other/touched.js"]');
            return fileExplorerManualSelectionActive && row?.getAttribute('aria-selected') === 'true' ? {
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              expanded: Array.from(fileExplorerExpanded),
              selected: Array.from(fileExplorerSelectedPaths),
            } : false;
            """
        )
    )
    assert pinned_before_refresh["root"] == "~", pinned_before_refresh
    move_to_visible_panel(browser, "panel-6")
    hover_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        setFocusedTerminal('6');
        applySessionMetadataPayload(transcriptMetadataState.payload, {
          refreshAuto: false,
          refreshActivity: false,
          refreshContext: false,
        }).then(() => requestAnimationFrame(() => requestAnimationFrame(() => {
          const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
          const plan = fileExplorerSyncPlan();
          done({
            root: document.querySelector('.file-explorer-path-inline')?.value || '',
            manual: fileExplorerManualSelectionActive,
            selected: Array.from(fileExplorerSelectedPaths),
            expanded: Array.from(fileExplorerExpanded),
            activeTmux: activeTmuxDirectoryPath(),
            planSession: plan.session,
            planRoot: plan.root,
            otherVisible: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other"]') !== null,
            otherRepoVisible: tree.querySelector('.file-tree-row[data-path="/home/test/other.dev"]') !== null,
            otherExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other"]')?.getAttribute('aria-expanded') || '',
          });
        }))).catch(error => done({error: String(error)}));
        """
    )
    assert hover_metrics["root"] == "~", hover_metrics
    assert hover_metrics["manual"] is True, hover_metrics
    assert hover_metrics["selected"] == ["/home/test/yolomux.dev/other/touched.js"], hover_metrics
    assert hover_metrics["expanded"] == pinned_before_refresh["expanded"], hover_metrics
    assert hover_metrics["activeTmux"] == "/home/test/yolomux.dev/src", hover_metrics
    assert hover_metrics["planSession"] == "5", hover_metrics
    assert hover_metrics["planRoot"] == "/home/test", hover_metrics
    assert hover_metrics["otherVisible"] is True, hover_metrics
    assert hover_metrics["otherRepoVisible"] is True, hover_metrics
    assert hover_metrics["otherExpanded"] == "true", hover_metrics
    focus_report_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        terminals.get('6')?.term?._onData?.('\\x1b[I');
        requestAnimationFrame(() => requestAnimationFrame(() => {
          done({
            target: fileExplorerSessionFilesTargetSession(),
            activeTmux: activeTmuxDirectoryPath(),
            planSession: fileExplorerSyncPlan().session,
            planRoot: fileExplorerSyncPlan().root,
            payloadSession: fileExplorerSessionFilesState.payload?.session || '',
            differVisible: fileExplorerSessionFilesPaneIsVisible(),
          });
        }));
        """
    )
    assert focus_report_metrics["target"] == "5", focus_report_metrics
    assert focus_report_metrics["activeTmux"] == "/home/test/yolomux.dev/src", focus_report_metrics
    assert focus_report_metrics["planSession"] == "5", focus_report_metrics
    assert focus_report_metrics["planRoot"] == "/home/test", focus_report_metrics
    # The explicit click on pane 5 may synchronize Differ to 5. The later hover and focus
    # report from pane 6 must not replace that explicit target.
    assert focus_report_metrics["payloadSession"] == "5", focus_report_metrics
    assert focus_report_metrics["differVisible"] is False, focus_report_metrics
    passive_select_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        selectSession('6');
        fetchSessionFiles({destination: 'finder', silent: true, force: true}).then(() => {
          scheduleFileExplorerActiveTabSync();
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            done({
              root: document.querySelector('.file-explorer-path-inline')?.value || '',
              target: fileExplorerSessionFilesTargetSession(),
              payloadSession: fileExplorerSessionFilesState.payload?.session || '',
              finderPayloadSession: fileExplorerFinderSessionFilesState.payload?.session || '',
              differVisible: fileExplorerSessionFilesPaneIsVisible(),
              activeTmux: activeTmuxDirectoryPath(),
              planRoot: fileExplorerSyncPlan().root,
              otherExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other"]')?.getAttribute('aria-expanded') || '',
            });
          }));
        }).catch(error => done({error: String(error)}));
        """
    )
    assert passive_select_metrics["root"] == "~", passive_select_metrics
    assert passive_select_metrics["target"] == "5", passive_select_metrics
    assert passive_select_metrics["payloadSession"] == "5" and passive_select_metrics["differVisible"] is False, passive_select_metrics
    assert passive_select_metrics["finderPayloadSession"] == "5", passive_select_metrics
    assert passive_select_metrics["activeTmux"] == "/home/test/yolomux.dev/src", passive_select_metrics
    assert passive_select_metrics["planRoot"] == "/home/test", passive_select_metrics
    assert passive_select_metrics["otherExpanded"] == "true", passive_select_metrics
    typed_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        document.getElementById('term-6')?.dispatchEvent(new KeyboardEvent('keydown', {key: 'x', bubbles: true}));
        terminals.get('6')?.term?._onData?.('x');
        setTimeout(() => {
          done({
            target: fileExplorerSessionFilesTargetSession(),
            activeTmux: activeTmuxDirectoryPath(),
            planSession: fileExplorerSyncPlan().session,
          });
        }, 0);
        """
    )
    assert typed_metrics["target"] == "6", typed_metrics
    assert typed_metrics["activeTmux"] == "/home/test/other.dev/other", typed_metrics
    assert typed_metrics["planSession"] == "6", typed_metrics
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return document.querySelector('.file-explorer-path-inline')?.value === '~'"
        )
    )
    browser.execute_script(
        """
        document.getElementById('term-5')?.dispatchEvent(new KeyboardEvent('keydown', {key: 'y', bubbles: true}));
        terminals.get('5')?.term?._onData?.('y');
        """
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            return document.querySelector('.file-explorer-path-inline')?.value === '~'
              && fileExplorerVisibleSyncSession === '5'
              && fileExplorerSyncState.inFlightSignature === ''
              && fileExplorerExpanded.has('/home/test/yolomux.dev/other')
              && tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other"]')?.getAttribute('aria-expanded') === 'true'
              && tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other/touched.js"]') !== null;
            """
        )
    )
    restored_metrics = browser.execute_script(
        """
        const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
        return {
          root: document.querySelector('.file-explorer-path-inline')?.value || '',
          target: fileExplorerSessionFilesTargetSession(),
          activeTmux: activeTmuxDirectoryPath(),
          planSession: fileExplorerSyncPlan().session,
          rememberedExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other"]')?.getAttribute('aria-expanded') || '',
          childVisible: tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev/other/touched.js"]') !== null,
          expandedSet: Array.from(fileExplorerExpanded),
        };
        """
    )
    assert restored_metrics["root"] == "~", restored_metrics
    assert restored_metrics["target"] == "5", restored_metrics
    assert restored_metrics["activeTmux"] == "/home/test/yolomux.dev/src", restored_metrics
    assert restored_metrics["planSession"] == "5", restored_metrics
    assert restored_metrics["rememberedExpanded"] == "true", restored_metrics
    assert restored_metrics["childVisible"] is True, restored_metrics
    assert "/home/test/yolomux.dev/other" in restored_metrics["expandedSet"], restored_metrics


def test_sync_mode_explicit_pane_change_wins_over_stale_sync_open(browser, tmp_path):
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev1", "kind": "dir"}, {"name": "yolomux.dev2", "kind": "dir"}],
        "/home/test/yolomux.dev1": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev1/src": [{"name": "main.js", "kind": "file"}],
        "/home/test/yolomux.dev2": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev2/src": [{"name": "main.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5,6&layout=row@35(slot1,row@50(left,slot2))&tabs=slot1:files;left:5;slot2:6",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5", "6"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev1/src", "git_root": "/home/test/yolomux.dev1"},
            "6": {"current_path": "/home/test/yolomux.dev2/src", "git_root": "/home/test/yolomux.dev2"},
        },
        session_files_payload={"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
        session_files_payloads={
            "5": {"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
            "6": {"session": "6", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev2"}], "files": []},
        },
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.getElementById('panel-5') !== null
              && document.getElementById('panel-6') !== null;
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        openFileExplorerAt('/home/test', {syncSelection: true}).then(() => {
          invalidateFileExplorerRoots(['/home/test/yolomux.dev1', '/home/test/yolomux.dev2']);
          resetFileExplorerAppliedSyncPlan();
              const realFetchDirectory = fetchDirectory;
              const fetchCalls = [];
              let releaseDev1 = null;
              fetchDirectory = (path, options = {}) => {
                fetchCalls.push(path);
                if (path === '/home/test/yolomux.dev1' && !releaseDev1) {
              return new Promise(resolve => {
                releaseDev1 = () => realFetchDirectory(path, options).then(resolve);
              });
            }
            return realFetchDirectory(path, options);
          };
          setFocusedTerminal('5', {userInitiated: true});
          let holdAttempts = 0;
          const waitForHeldSync = () => {
            if (!releaseDev1) {
              holdAttempts += 1;
              if (holdAttempts > 180) {
                done({
                  error: 'dev1 sync did not reach held fetch',
                  root: document.querySelector('.file-explorer-path-inline')?.value || '',
                  explicitSession: fileExplorerExplicitSyncSessionTarget(),
                  plan5: fileExplorerSyncPlan('5').root,
                  plan6: fileExplorerSyncPlan('6').root,
                });
                return;
              }
              requestAnimationFrame(waitForHeldSync);
              return;
            }
            setFocusedTerminal('6', {userInitiated: true});
            releaseDev1();
            let dev2Attempts = 0;
            const waitForDev2 = () => {
              dev2Attempts += 1;
              if (dev2Attempts > 180) {
                done({
                  error: 'dev2 sync did not win',
                  root: document.querySelector('.file-explorer-path-inline')?.value || '',
                      explicitSession: fileExplorerExplicitSyncSessionTarget(),
                      manual: fileExplorerManualSelectionActive,
                      planRoot: fileExplorerSyncPlan('6').root,
                      currentRoot: currentFileExplorerRoot(),
                      visibleTarget: {session:fileExplorerVisibleSyncSession, root:fileExplorerVisibleSyncRoot},
                      syncState: {...fileExplorerSyncState},
                      fetchCalls,
                    });
                return;
              }
            const root = document.querySelector('.file-explorer-path-inline')?.value || '';
            const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
            if (root === '~' && tree.querySelector('.file-tree-row[data-path="/home/test/yolomux.dev2/src"]')) {
              done({
                root,
                explicitSession: fileExplorerExplicitSyncSessionTarget(),
                manual: fileExplorerManualSelectionActive,
                planRoot: fileExplorerSyncPlan('6').root,
              });
              return;
            }
            requestAnimationFrame(waitForDev2);
            };
            requestAnimationFrame(waitForDev2);
          };
          requestAnimationFrame(waitForHeldSync);
        }).catch(error => done({error: String(error)}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics == {
        "root": "~",
        "explicitSession": "6",
        "manual": False,
        "planRoot": "/home/test",
    }, metrics


@pytest.mark.parametrize("activation", ["inactive-tab", "already-active-tab"])
def test_sync_finder_session_selector_tracks_native_tab_before_listing(browser, tmp_path, activation):
    yo_root = "/home/test/yo7111"
    search = (
        "?sessions=files,1,yo7111&layout=row@35(slot1,row@50(left,slot2))&tabs=slot1:files;left:1;slot2:yo7111"
        if activation == "already-active-tab" else
        "?sessions=files,1,yo7111&layout=row@35(slot1,left)&tabs=slot1:files;left:1,yo7111"
    )
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        search,
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["1", "yo7111"],
        transcript_sessions={
            "1": {"current_path": "/home/test/first/src", "git_root": "/home/test/first"},
            "yo7111": {"current_path": f"{yo_root}/src", "git_root": yo_root},
        },
        session_files_payloads={
            session: {"session": session, "loaded": True, "errors": [], "repos": [{"repo": root}], "files": []}
            for session, root in [("1", "/home/test/first"), ("yo7111", yo_root)]
        },
        fs_entries={
            "/home/test": [{"name": "first", "kind": "dir"}, {"name": "yo7111", "kind": "dir"}],
            "/home/test/first": [{"name": "src", "kind": "dir"}],
            "/home/test/first/src": [],
            yo_root: [{"name": "src", "kind": "dir"}],
            f"{yo_root}/src": [],
        },
    )
    select_selector = '#panel-__finder__ [data-session-files-session]'
    tab_selector = '.dockview-pane-tab[data-pane-tab="yo7111"]'
    wait_for_visible_selector(browser, select_selector)
    click_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="1"]')
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
        "return fileExplorerExplicitSyncSessionTarget() === '1' && !fileExplorerSyncState.inFlightSignature;"
    ))
    browser.execute_script(
        """
        const select = document.querySelector(arguments[0]);
        if (select.value !== '1') throw new Error(`initial Finder Session is ${select.value}`);
        const original = fetchDirectory;
        const state = {original, releases: [], requested: []};
        invalidateFileExplorerRoots(['/home/test/yo7111', '/home/test/yo7111/src']);
        fetchDirectory = (path, options) => {
          if (!path.startsWith('/home/test/yo7111')) return original(path, options);
          state.requested.push(path);
          return new Promise(resolve => state.releases.push(() => original(path, options).then(resolve)));
        };
        window.__heldFinderSessionSelector = state;
        """,
        select_selector,
    )
    try:
        click_visible_selector(browser, tab_selector)
        immediate = browser.execute_script(
            """
            return {
              selected: document.querySelector(arguments[0]).value,
              model: fileExplorerFinderTargetSession(),
              explicit: fileExplorerExplicitSyncSessionTarget(),
              mode: fileExplorerRootMode,
            };
            """,
            select_selector,
        )
        assert immediate == {"selected": "yo7111", "model": "yo7111", "explicit": "yo7111", "mode": "sync"}, immediate
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return window.__heldFinderSessionSelector.requested.length > 0;"
        ))
        assert browser.execute_script("return document.querySelector(arguments[0]).value", select_selector) == "yo7111"
    finally:
        browser.execute_script(
            """
            const state = window.__heldFinderSessionSelector;
            fetchDirectory = state.original;
            state.releases.forEach(release => release());
            delete window.__heldFinderSessionSelector;
            """
        )
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            "return !fileExplorerSyncState.inFlightSignature;"
        ))


def test_sync_mode_session_switch_uses_transcript_root_before_session_files_refresh(browser, tmp_path):
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev1", "kind": "dir"}, {"name": "yolomux.dev2", "kind": "dir"}],
        "/home/test/yolomux.dev1": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev1/src": [{"name": "main.js", "kind": "file"}],
        "/home/test/yolomux.dev2": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev2/src": [{"name": "main.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5,6&layout=row@35(slot1,row@50(left,slot2))&tabs=slot1:files;left:5;slot2:6",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5", "6"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev1/src", "git_root": "/home/test/yolomux.dev1"},
            "6": {"current_path": "/home/test/yolomux.dev2/src", "git_root": "/home/test/yolomux.dev2"},
        },
        session_files_payload={"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
        session_files_payloads={
            "5": {"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
            "6": {"session": "6", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev2"}], "files": []},
        },
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.file-explorer-path-inline') !== null
              && document.querySelector('#panel-__finder__ .file-explorer-tree-panel') !== null
              && document.getElementById('panel-5') !== null
              && document.getElementById('panel-6') !== null;
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const {frame} = window.__yomuxTestHelpers;
        (async () => {
          try {
            switchFileExplorerFinderSession('5');
            await fetchSessionFiles({destination: 'finder', session: '5', force: true});
            await openFileExplorerAt('/home/test/yolomux.dev1', {syncSelection: true});
            resetFileExplorerAppliedSyncPlan();
            fileExplorerFinderSessionFilesCache.delete(sessionFilesCacheKey('6', 'finder'));
            await frame();
            const originalFetch = window.fetch;
            let heldFetch = false;
            let releaseFetch = null;
            window.fetch = (input, options = {}) => {
              const url = new URL(String(input), location.href);
              if (['/api/session-files', '/api/session-files-stream'].includes(url.pathname) && url.searchParams.get('session') === '6') {
                heldFetch = true;
                return new Promise(resolve => {
                  releaseFetch = () => originalFetch(input, options).then(resolve);
                });
              }
              return originalFetch(input, options);
            };
            const changed = switchFileExplorerFinderSession('6');
            let attempts = 0;
            const wait = () => {
              attempts += 1;
              const root = document.querySelector('.file-explorer-path-inline')?.value || '';
              if (heldFetch && root === '~') {
                const result = {
                  changed,
                  heldFetch,
                  root,
                  explicitSession: fileExplorerExplicitSyncSessionTarget(),
                  payloadSession: fileExplorerFinderSessionFilesState.payload?.session || '',
                  loading: fileExplorerFinderSessionFilesState.loading,
                  planRoot: fileExplorerSyncPlan('6').root,
                };
                window.fetch = originalFetch;
                releaseFetch?.();
                done(result);
                return;
              }
              if (attempts > 180) {
                window.fetch = originalFetch;
                releaseFetch?.();
                done({
                  error: 'session switch waited for session-files instead of transcript root',
                  changed,
                  heldFetch,
                  root,
                  explicitSession: fileExplorerExplicitSyncSessionTarget(),
                  payloadSession: fileExplorerFinderSessionFilesState.payload?.session || '',
                  loading: fileExplorerFinderSessionFilesState.loading,
                  planRoot: fileExplorerSyncPlan('6').root,
                });
                return;
              }
              requestAnimationFrame(wait);
            };
            requestAnimationFrame(wait);
          } catch (error) {
            done({error: String(error)});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics == {
        "changed": True,
        "heldFetch": True,
        "root": "~",
        "explicitSession": "6",
        "payloadSession": "6",
        "loading": True,
        "planRoot": "/home/test",
    }, metrics


def test_sync_mode_session_switch_uses_cached_payload_before_refresh(browser, tmp_path):
    fs_entries = {
        "/home/test": [{"name": "yolomux.dev1", "kind": "dir"}, {"name": "yolomux.dev2", "kind": "dir"}],
        "/home/test/yolomux.dev1": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev1/src": [{"name": "main.js", "kind": "file"}],
        "/home/test/yolomux.dev2": [{"name": "src", "kind": "dir"}],
        "/home/test/yolomux.dev2/src": [{"name": "main.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,5,6&layout=row@35(slot1,row@50(left,slot2))&tabs=slot1:files;left:5;slot2:6",
        settings={"file_explorer": {"root_mode": "sync"}},
        sessions=["5", "6"],
        transcript_sessions={
            "5": {"current_path": "/home/test/yolomux.dev1/src", "git_root": "/home/test/yolomux.dev1"},
            "6": {"current_path": "/home/test/yolomux.dev2/src", "git_root": "/home/test/yolomux.dev2"},
        },
        session_files_payload={"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
        session_files_payloads={
            "5": {"session": "5", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev1"}], "files": []},
            "6": {"session": "6", "loaded": True, "errors": [], "repos": [{"repo": "/home/test/yolomux.dev2"}], "files": []},
        },
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.file-explorer-path-inline') !== null
              && document.querySelector('#panel-__finder__ .file-explorer-tree-panel') !== null
              && document.getElementById('panel-5') !== null
              && document.getElementById('panel-6') !== null;
            """
        )
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const {frame} = window.__yomuxTestHelpers;
        (async () => {
          try {
            switchFileExplorerFinderSession('5');
            await fetchSessionFiles({destination: 'finder', session: '5', force: true});
            await openFileExplorerAt('/home/test/yolomux.dev1', {syncSelection: true});
            resetFileExplorerAppliedSyncPlan();
            await frame();
            const payload6 = {session: '6', loaded: true, errors: [], refs_by_repo: {}, repos: [{repo: '/home/test/yolomux.dev2'}], files: []};
            fileExplorerFinderSessionFilesCache.set(sessionFilesCacheKey('6', 'finder'), {
              payload: payload6,
              signature: sessionFilesPayloadSignatureForPayload(payload6),
            });
            const originalFetch = window.fetch;
            let heldFetch = false;
            let releaseFetch = null;
            window.fetch = (input, options = {}) => {
              const url = new URL(String(input), location.href);
              if (['/api/session-files', '/api/session-files-stream'].includes(url.pathname) && url.searchParams.get('session') === '6') {
                heldFetch = true;
                return new Promise(resolve => {
                  releaseFetch = () => originalFetch(input, options).then(resolve);
                });
              }
              return originalFetch(input, options);
            };
            const changed = switchFileExplorerFinderSession('6');
            let attempts = 0;
            const wait = () => {
              attempts += 1;
              const root = document.querySelector('.file-explorer-path-inline')?.value || '';
              if (heldFetch && root === '~') {
                const result = {
                  changed,
                  heldFetch,
                  root,
                  explicitSession: fileExplorerExplicitSyncSessionTarget(),
                  payloadSession: fileExplorerFinderSessionFilesState.payload?.session || '',
                  loading: fileExplorerFinderSessionFilesState.loading,
                  planRoot: fileExplorerSyncPlan('6').root,
                };
                window.fetch = originalFetch;
                releaseFetch?.();
                done(result);
                return;
              }
              if (attempts > 180) {
                window.fetch = originalFetch;
                releaseFetch?.();
                done({
                  error: 'cached session switch did not open cached root before refresh resolved',
                  changed,
                  heldFetch,
                  root,
                  explicitSession: fileExplorerExplicitSyncSessionTarget(),
                  payloadSession: fileExplorerFinderSessionFilesState.payload?.session || '',
                  loading: fileExplorerFinderSessionFilesState.loading,
                  planRoot: fileExplorerSyncPlan('6').root,
                });
                return;
              }
              requestAnimationFrame(wait);
            };
            requestAnimationFrame(wait);
          } catch (error) {
            done({error: String(error)});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics == {
        "changed": True,
        "heldFetch": True,
        "root": "~",
        "explicitSession": "6",
        "payloadSession": "6",
        "loading": False,
        "planRoot": "/home/test",
    }, metrics


def test_fixed_finder_reveals_clicked_editor_file_without_changing_root(browser, tmp_path):
    fs_entries = {
        "/home/test": [{"name": "repo-a", "kind": "dir"}, {"name": "repo-b", "kind": "dir"}],
        "/home/test/repo-a": [{"name": "src", "kind": "dir"}],
        "/home/test/repo-a/src": [{"name": "a.md", "kind": "file"}],
        "/home/test/repo-b": [{"name": "other", "kind": "dir"}],
        "/home/test/repo-b/other": [{"name": "b.md", "kind": "file"}],
    }
    item_a = "file:/home/test/repo-a/src/a.md"
    item_b = "file:/home/test/repo-b/other/b.md"
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files" + "&layout=row@35(slot1,row@50(left,slot2))" + f"&tabs=slot1:files;left:{item_a};slot2:{item_b}",
        settings={"general": {"auto_focus": True}, "file_explorer": {"root_mode": "fixed"}},
        sessions=[],
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && document.querySelector('.file-editor-panel[data-file-path="/home/test/repo-a/src/a.md"]')
              && document.querySelector('.file-editor-panel[data-file-path="/home/test/repo-b/other/b.md"]');
            """
        )
    )
    hold_finder_startup_root_open(browser, fs_entries['/home/test'])
    click_visible_selector(browser, '.file-editor-panel[data-file-path="/home/test/repo-a/src/a.md"]')
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.file-explorer-panel .file-explorer-tree-panel .file-tree-row[data-path="/home/test/repo-a/src/a.md"]') !== null;
            """
        )
    )
    settle_finder_startup_root_open(browser)
    click_a_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
          done({
            root: document.querySelector('.file-explorer-path-inline')?.value || '',
            mode: fileExplorerRootModeValue(),
            syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
            repoAExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/repo-a"]')?.getAttribute('aria-expanded') || '',
            fileAVisible: tree.querySelector('.file-tree-row[data-path="/home/test/repo-a/src/a.md"]') !== null,
          });
        }));
        """
    )
    assert click_a_metrics == {
        "root": "~",
        "mode": "fixed",
        "syncPressed": "false",
        "repoAExpanded": "true",
        "fileAVisible": True,
    }, click_a_metrics
    move_to_visible_selector(browser, '.file-editor-panel[data-file-path="/home/test/repo-b/other/b.md"]')
    hover_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        scheduleFileExplorerActiveTabSync();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
          done({
            root: document.querySelector('.file-explorer-path-inline')?.value || '',
            repoBExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/repo-b"]')?.getAttribute('aria-expanded') || '',
            otherVisible: tree.querySelector('.file-tree-row[data-path="/home/test/repo-b/other"]') !== null,
          });
        }));
        """
    )
    assert hover_metrics["root"] == "~", hover_metrics
    assert hover_metrics["repoBExpanded"] == "false", hover_metrics
    assert hover_metrics["otherVisible"] is False, hover_metrics
    click_visible_selector(browser, '.file-editor-panel[data-file-path="/home/test/repo-b/other/b.md"]')
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.file-explorer-panel .file-explorer-tree-panel .file-tree-row[data-path="/home/test/repo-b/other/b.md"]') !== null;
            """
        )
    )
    click_b_metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const tree = document.querySelector('.file-explorer-panel .file-explorer-tree-panel');
          done({
            root: document.querySelector('.file-explorer-path-inline')?.value || '',
            mode: fileExplorerRootModeValue(),
            syncPressed: document.querySelector('.file-explorer-root-mode-toggle-panel')?.getAttribute('aria-pressed') || '',
            repoBExpanded: tree.querySelector('.file-tree-row[data-path="/home/test/repo-b"]')?.getAttribute('aria-expanded') || '',
            fileBVisible: tree.querySelector('.file-tree-row[data-path="/home/test/repo-b/other/b.md"]') !== null,
          });
        }));
        """
    )
    assert click_b_metrics == {
        "root": "~",
        "mode": "fixed",
        "syncPressed": "false",
        "repoBExpanded": "true",
        "fileBVisible": True,
    }, click_b_metrics


def test_sync_mode_empty_session_opens_home_not_stale_payload(browser, tmp_path):
    session_files_payload = {
        "session": "old",
        "loaded": True,
        "errors": [],
        "repos": [{"repo": "/home/test/stale"}],
        "files": [{"repo": "/home/test/stale", "path": "old.js", "abs_path": "/home/test/stale/old.js"}],
    }
    fs_entries = {
        "/home/test": [{"name": "stale", "kind": "dir"}, {"name": "fresh.txt", "kind": "file"}],
        "/home/test/stale": [{"name": "old.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "sync"}},
        transcript_current_path="",
        session_files_payload=session_files_payload,
        fs_entries=fs_entries,
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return ['/home/test', '~'].includes(document.querySelector('.file-explorer-path-inline')?.value)
              && Array.from(document.querySelectorAll('.file-tree-row')).some(row => row.dataset.path === '/home/test/stale');
            """
        )
    )
    metrics = browser.execute_script(
        """
        const rows = Array.from(document.querySelectorAll('.file-tree-row')).map(row => ({
          path: row.dataset.path,
          hasRepo: row.classList.contains('file-tree-row--session-repo'),
          hasTouched: row.classList.contains('file-tree-row--session-touched'),
        }));
        return {
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
          root: document.querySelector('.file-explorer-path-inline')?.value || '',
          rows,
          fetchedPaths: window.__bootFetches.filter(item => item.path === '/api/fs/list' || item.path === '/api/fs/fast/list' || item.path === '/api/fs/batch').map(item => item.path),
        };
        """
    )
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["root"] == "~", metrics
    assert "/home/test/stale" in {row["path"] for row in metrics["rows"]}, metrics
    assert not any(row["hasRepo"] or row["hasTouched"] for row in metrics["rows"]), metrics


def test_finder_panel_paints_initial_path_under_push_without_sync(browser, tmp_path):
    # Regression for the reported bug: a Finder PANEL whose tree has not yet painted must list the
    # current path (~ -> home) on a no-entries refresh under the live client-push transport,
    # regardless of Sync. createFileExplorerPanel ends with `refreshFileExplorerPanelTree(panel)`
    # (no entries); before the fix that call early-returned under clientPushCanSupplyData() before
    # the first paint (deferring to a filesystem push that only covers registered watch roots), so
    # the tree stayed empty until Sync was pressed. This test drives that exact gated path: it
    # empties the tree, then calls the no-entries panel refresh with push active and Sync OFF, and
    # asserts the rows render. It fails against the old early-return and passes with the first-paint fix.
    fs_entries = {
        "/home/test": [{"name": "alpha", "kind": "dir"}, {"name": "readme.txt", "kind": "file"}],
        "/home/test/alpha": [{"name": "inner.js", "kind": "file"}],
    }
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?layout=left&tabs=left:files",
        settings={"file_explorer": {"root_mode": "fixed"}},
        transcript_current_path="",
        fs_entries=fs_entries,
    )
    # Wait for the panel to exist, then reproduce an un-painted panel-refresh under push.
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return !!document.querySelector('.file-explorer-finder .file-explorer-tree-panel');"
        )
    )
    setup = browser.execute_script(
        """
        const panel = document.querySelector('.file-explorer-finder');
        const tree = panel.querySelector('.file-explorer-tree-panel');
        tree.innerHTML = '';  // simulate a freshly-created, not-yet-painted panel tree
        const pushActive = typeof clientPushCanSupplyData === 'function' && clientPushCanSupplyData() === true;
        // Drive the exact gated call from createFileExplorerPanel (no entries, no force).
        refreshFileExplorerPanelTree(panel);
        return {
          pushActive,
          rootMode: typeof fileExplorerRootMode !== 'undefined' ? fileExplorerRootMode : null,
          emptiedTo: tree.childElementCount,
        };
        """
    )
    assert setup["pushActive"] is True, setup
    assert setup["rootMode"] == "fixed", setup
    assert setup["emptiedTo"] == 0, setup
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return Array.from(document.querySelectorAll('.file-explorer-finder .file-tree-row')).some("
            "row => row.dataset.path === '/home/test/alpha' || row.dataset.path === '/home/test/readme.txt');"
        )
    )
    metrics = browser.execute_script(
        """
        return {
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
          root: document.querySelector('.file-explorer-finder .file-explorer-path-inline')?.value || '',
          rows: Array.from(document.querySelectorAll('.file-explorer-finder .file-tree-row')).map(row => row.dataset.path),
        };
        """
    )
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["root"] == "~", metrics
    row_paths = set(metrics["rows"])
    assert "/home/test/alpha" in row_paths, metrics
    assert "/home/test/readme.txt" in row_paths, metrics


@pytest.mark.parametrize("warm", [False, True])
@pytest.mark.parametrize("producer", ["push", "restore", "initial", "panel", "refresh"])
def test_sync_finder_keeps_pending_leaf_when_root_watch_push_publishes(browser, tmp_path, warm, producer):
    root = '/home/test'
    load_live_runtime_boot_fixture(
        browser, tmp_path, '?sessions=files,1&layout=left&tabs=left:files',
        settings={'file_explorer': {'root_mode': 'fixed'}},
        transcript_sessions={'1': {'current_path': root}},
        fs_entries={root: [{'name': 'a', 'kind': 'dir'}, {'name': 'saved', 'kind': 'dir'}],
                    f'{root}/saved': [{'name':'saved.txt','kind':'file'}],
                    f'{root}/a': [{'name': 'deep', 'kind': 'dir'}],
                    f'{root}/a/deep': [{'name': 'old.txt', 'kind': 'file'}]},
    )
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
        "return typeof syncFileExplorerRootToPlan === 'function' && liveDirectoryRows('/home/test/a', null).length > 0"
    ))
    browser.execute_script("""
      const root = '/home/test';
      const state = {originalFetch: globalThis.fetch, originalSet: fileTreeRenderOwners.set, owners: [], done: false};
      fileTreeRenderOwners.set = function(container, owner) {
        state.owners.push({parent:container.dataset.parent || '', connected:container.isConnected,
          previous:this.get(container)?.epoch, next:owner.epoch, stack:new Error().stack});
        return state.originalSet.call(this, container, owner);
      };
      globalThis.fetch = (url, options) => {
        const parsed = new URL(String(url), location.href);
        if (parsed.pathname === '/api/fs/fast/list' && parsed.searchParams.get('path') === `${root}/a/deep`) {
          return new Promise(resolve => {state.release = () => resolve(new Response(
            JSON.stringify({path:`${root}/a/deep`,entries:[{name:'late.txt',kind:'file'}]}),
            {status:200,headers:{'Content-Type':'application/json'}}));});
        }
        return state.originalFetch(url, options);
      };
      if (arguments[0]) {
        for (const [path, entries] of [[root,[{name:'a',kind:'dir'},{name:'saved',kind:'dir'}]],[`${root}/a`,[{name:'deep',kind:'dir'}]],[`${root}/a/deep`,[{name:'old.txt',kind:'file'}]]]) {
          setFileExplorerFsResourceValue('list', path, entries);
          recordDirectorySignature(path, entries);
        }
      };

      fileExplorerRootMode = 'sync';
      setFileExplorerVisibleSyncTarget('1', root);
      window.__syncPushOwner = state;
      state.promise = syncFileExplorerRootToPlan({session:'1',root,expandPaths:[`${root}/a/deep`],affectedDirs:[root,`${root}/a`,`${root}/a/deep`]}, '1', {force:true})
        .then(result => {state.result = result; state.done = true;}, error => {state.error=String(error);state.done=true;});
    """, warm)
    try:
        WebDriverWait(browser, 8).until(lambda driver: driver.execute_script('return !!window.__syncPushOwner.release'))
        pushed = browser.execute_async_script("""
          const done=arguments[arguments.length-1];
          const root='/home/test', entries=[{name:'a',kind:'dir'},{name:'saved',kind:'dir'}];
          const updates = {
            push: () => refreshFileExplorerFromPush({token:'sync-owner-root-push',directories:[{path:root,ok:true,data:{entries}}]}),
            restore: () => {
              setFileExplorerSyncUserExpansion(`${root}/saved`, true);
              return restoreFileExplorerExpandedPaths([`${root}/saved`], root);
            },
            initial: () => openFileExplorerAt(root, {syncSelection:true}),
            panel: () => refreshFileExplorerPanelTree(document.querySelector('.panel.file-explorer-panel'), {root,entries}),
            refresh: () => refreshFileExplorerTreesInPlace({root,entries,entriesByDir:new Map([[root,entries]])}),
          };
          updates[arguments[0]]().then(()=>done(true),error=>done({error:String(error)}));
        """, producer)
        assert pushed is True, pushed
        browser.execute_script('window.__syncPushOwner.release()')
        WebDriverWait(browser, 8).until(lambda driver: driver.execute_script(
            "return window.__syncPushOwner.done && !!document.querySelector('.panel.file-explorer-panel .file-tree-row[data-path=\"/home/test/a/deep/late.txt\"]')"
        ))
        result = browser.execute_script("""
          const state=window.__syncPushOwner;
          return {result:state.result,error:state.error || null,owners:state.owners,
            visible:!!document.querySelector('.panel.file-explorer-panel .file-tree-row[data-path="/home/test/a/deep/late.txt"]'),
            trees:fileExplorerTreeContainers().map(tree=>({id:tree.id,saved:!!tree.querySelector('.file-tree-row[data-path="/home/test/saved/saved.txt"]'),complete:!!tree.querySelector('.file-tree-row[data-path="/home/test/a/deep/late.txt"]')})),
            expanded:[...fileExplorerExpanded],inFlight:fileExplorerSyncState.inFlightSignature};
        """)
        assert result['error'] is None and result['result'] is True and result['visible'], result
        if producer == 'restore':
            assert all(tree['saved'] for tree in result['trees']), result
        assert not result['inFlight'], result
        assert len(result['trees']) >= 2 and all(tree['complete'] for tree in result['trees']), result
    finally:
        browser.execute_async_script("""
          const done=arguments[arguments.length-1];
          const state=window.__syncPushOwner;
          if(!state){done();return;}
          state.release?.();
          const restore=()=>{globalThis.fetch=state.originalFetch;fileTreeRenderOwners.set=state.originalSet;delete window.__syncPushOwner;done();};
          state.promise.then(restore,restore);
        """)


def test_finder_sync_context_expansion_and_rejected_watch_recovery(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=files,1,2&layout=left&tabs=left:files', fs_entries={
        '/home/test': [{'name': 'dev', 'kind': 'dir'}],
        '/home/test/dev': [{'name': 'yomux', 'kind': 'dir'}, {'name': 'parser-toolkits', 'kind': 'dir'}],
        '/home/test/dev/yomux': [{'name': 'yo7111', 'kind': 'dir'}],
        '/home/test/dev/yomux/yo7111': [{'name': 'src', 'kind': 'dir'}],
        '/home/test/dev/yomux/yo7111/src': [{'name': 'nested', 'kind': 'dir'}],
        '/home/test/dev/yomux/yo7111/src/nested': [],
        '/home/test/dev/parser-toolkits': [{'name': 'parser-toolkits__251-qualification__ABC-3006', 'kind': 'dir'}],
        '/home/test/dev/parser-toolkits/parser-toolkits__251-qualification__ABC-3006': [],
    })
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("return typeof syncFileExplorerRootToPlan === 'function' && Boolean(document.querySelector('#grid'))"))
    result = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      (async () => {
        const root = '/home/test', yo = root + '/dev/yomux/yo7111';
        const qualification = root + '/dev/parser-toolkits/parser-toolkits__251-qualification__ABC-3006';
        setFileExplorerRootMode('sync', {sync:false});
        const plan = session => ({session,root,expandPaths:session === '1' ? [root+'/dev',root+'/dev/yomux',yo] : [root+'/dev',root+'/dev/parser-toolkits',qualification],affectedDirs:[]});
        await syncFileExplorerRootToPlan(plan('2'), '2', {force:true});
        setFileExplorerSyncUserExpansion(qualification, true);
        rememberFileExplorerSyncExpandedState();
        const originalFetch = window.fetch, requests = [];
        window.fetch = (url, options) => {requests.push(String(url));return originalFetch(url, options);};
        await syncFileExplorerRootToPlan(plan('1'), '1', {force:true});
        if (fileExplorerExpanded.has(qualification)) throw new Error('qualification expansion leaked');
        if (requests.some(url => decodeURIComponent(url).includes('parser-toolkits'))) throw new Error('qualification listing leaked');
        const src = yo + '/src', nested = src + '/nested';
        setFileExplorerSyncUserExpansion(src,true);
        setFileExplorerSyncUserExpansion(nested,true);
        fileExplorerExpanded.add(src);fileExplorerExpanded.add(nested);
        rememberFileExplorerSyncManualCollapse(src);
        fileExplorerExpanded.delete(src);
        rememberFileExplorerSyncExpandedState();
        const saved = fileExplorerSyncTargetExpansionSnapshot();
        applyFileExplorerSyncUserExpansionState(saved);
        await syncFileExplorerRootToPlan(plan('1'), '1', {force:true});
        const hidden = watchedFileExplorerDirectories();
        if (hidden.includes(src) || hidden.includes(nested)) throw new Error('collapsed descendant watched');
        forgetFileExplorerSyncManualCollapse(src);
        fileExplorerExpanded.add(src);
        await restoreFileExplorerExpandedPaths([...fileExplorerExpanded], root);
        if (!fileExplorerExpanded.has(nested)) throw new Error('latent descendant lost');
        let watchCalls = 0;
        fileExplorerFilesystemWatchToken = 'fixture-existing-token';
        const eventSource = clientEventTransportState.source;
        clientEventTransportState.source = {readyState:1};
        window.fetch = (url, options) => {
          if (String(url) !== '/api/watch/roots') return originalFetch(url, options);
          watchCalls += 1;
          return Promise.resolve(new Response(JSON.stringify(watchCalls === 1 ? {error:'list exceeds 128 entries'} : {ok:true}), {status:watchCalls === 1 ? 400 : 200,headers:{'Content-Type':'application/json'}}));
        };
        try {
          await syncServerWatchRootsNow({force:true,user:true});
          if (serverWatchRootsState.registered) throw new Error('rejected registration accepted');
          const error = [...document.querySelectorAll('.attention-alerts .command-notice')].at(-1)?.textContent || '';
          if (!error.includes('128 entries')) throw new Error('missing concrete error: ' + error);
          await syncServerWatchRootsNow({force:true});
          if (watchCalls !== 1) throw new Error('invalid descriptor resubmitted');
          await syncServerWatchRootsNow({force:true,user:true});
          if (!serverWatchRootsState.registered) throw new Error('retry did not register');
          if (document.getElementById('status').textContent.includes('128 entries')) throw new Error('stale error badge');
        } finally {window.fetch=originalFetch;clientEventTransportState.source=eventSource;}
        return {watchCalls,qualificationClosed:!fileExplorerExpanded.has(qualification),latentRestored:fileExplorerExpanded.has(nested)};
      })().then(done, error => done({error:error.stack || String(error)}));
    """)
    assert 'error' not in result, result
    assert result == {'watchCalls': 2, 'qualificationClosed': True, 'latentRestored': True}
    consume_only_expected_js_debug_api_error(browser, path='/api/watch/roots', status=400, method='POST', query={})


@pytest.mark.parametrize('theme', ['dark', 'light'])
def test_move_and_shared_decision_dialog_colors_are_readable(browser, tmp_path, theme):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=1', sessions=['1'], settings={'appearance': {'theme': theme}})
    browser.execute_script("window.__moveColorDecision=confirmFinderMove(['/home/tester/dev/notes/w5k/2025.md'],'/home/tester/dev/notes/w5k/w5k')")
    WebDriverWait(browser, 5).until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '.finder-move-dialog [role="dialog"]'))
    comparison = browser.execute_script("""
      const source=document.querySelector('.finder-move-source'),target=document.querySelector('.finder-move-target'),arrow=document.querySelector('.finder-move-arrow');
      return source && target && arrow ? {source:source.textContent,target:target.textContent,
        changed:[...target.querySelectorAll('strong')].map(node=>node.textContent),
        label:document.querySelector('.finder-move-from').textContent,
        separateLines:source.getBoundingClientRect().bottom<=arrow.getBoundingClientRect().top
          && arrow.getBoundingClientRect().bottom<=target.getBoundingClientRect().top} : null;
    """)
    assert comparison == {'source': '/home/tester/dev/notes/w5k/2025.md',
                          'target': '/home/tester/dev/notes/w5k/w5k/2025.md', 'changed': ['w5k'],
                          'label': 'Move from:', 'separateLines': True}

    def assert_dialog_contrast():
        colors = browser.execute_script("""
          const dialog=document.querySelector('.file-editor-dialog');
          return [...dialog.querySelectorAll('.file-editor-dialog-title,.file-editor-dialog-body,.file-editor-dialog-action')].map(node=>{
            const paint=getComputedStyle(node);
            return {label:node.className,color:paint.color,background:paint.backgroundColor==='rgba(0, 0, 0, 0)' ? getComputedStyle(dialog).backgroundColor : paint.backgroundColor};
          });
        """)
        for paint in colors:
            assert wcag_contrast_ratio(paint['color'], paint['background']) >= 4.5, paint

    assert_dialog_contrast()
    browser.find_element(By.CSS_SELECTOR, '[data-dialog-action="no"]').click()
    assert browser.execute_async_script('window.__moveColorDecision.then(arguments[arguments.length-1])') is False
    original_size = browser.get_window_size()
    try:
        browser.set_window_size(540, 720)
        paths = ['/home/test/<img src=x>.md', '/home/test/sibling file.md']
        destination = '/home/test/' + '/'.join(['destination-folder'] * 14)
        browser.execute_script('window.__moveBatchDecision=confirmFinderMove(arguments[0],arguments[1])', paths, destination)
        geometry = browser.execute_script("""
          const dialog=document.querySelector('.finder-move-dialog [role="dialog"]');
          const body=dialog.querySelector('.file-editor-dialog-body'),rect=dialog.getBoundingClientRect();
          return {sources:[...dialog.querySelectorAll('.finder-move-source')].map(node=>node.textContent),
            targets:[...dialog.querySelectorAll('.finder-move-target')].map(node=>node.textContent),
            changes:[...dialog.querySelectorAll('.finder-move-target strong')].map(node=>({text:node.textContent,weight:getComputedStyle(node).fontWeight})),
            contained:rect.left>=0 && rect.right<=innerWidth && body.scrollWidth<=body.clientWidth+1,
            actionsVisible:dialog.querySelector('.file-editor-dialog-actions').getBoundingClientRect().bottom<=innerHeight,
            images:dialog.querySelectorAll('img').length};
        """)
        assert geometry['sources'] == paths, geometry
        assert geometry['targets'] == [destination + '/<img src=x>.md', destination + '/sibling file.md'], geometry
        assert all(change['text'] == '/'.join(['destination-folder'] * 14) and int(change['weight']) >= 700 for change in geometry['changes']), geometry
        assert len(geometry['changes']) == 2 and geometry['images'] == 0, geometry
        assert geometry['contained'] and geometry['actionsVisible'], geometry
        browser.find_element(By.CSS_SELECTOR, '.finder-move-dialog [data-dialog-action="no"]').click()
        assert browser.execute_async_script('window.__moveBatchDecision.then(arguments[arguments.length-1])') is False
    finally:
        try:
            browser.execute_script("document.querySelector('.finder-move-dialog [data-dialog-action=\"no\"]')?.click()")
            browser.execute_async_script('Promise.resolve(window.__moveBatchDecision).then(arguments[arguments.length-1])')
        finally:
            browser.set_window_size(original_size['width'], original_size['height'])
    browser.execute_script("window.__dangerColorDecision=showFileEditorDecisionDialog({title:'Delete item',message:'This action cannot be undone',messageVariant:'danger',actions:[{id:'cancel',label:'Cancel'},{id:'delete',label:'Delete',variant:'danger'}]})")
    assert_dialog_contrast()
    browser.find_element(By.CSS_SELECTOR, '[data-dialog-action="cancel"]').click()
    assert browser.execute_async_script('window.__dangerColorDecision.then(arguments[arguments.length-1])') == 'cancel'


@pytest.mark.parametrize("mode", ["advanced", "normal"])
def test_finder_drag_move_yes_no_and_theme_guides(browser, tmp_path, mode):
    load_live_runtime_boot_fixture(
        browser, tmp_path, '?sessions=files,1&layout=left&tabs=left:files',
        settings={'general': {'default_tabber_mode': mode}},
        fs_entries={
            '/home/test': [{'name': 'move.txt', 'kind': 'file'}, {'name': 'destination', 'kind': 'dir'}],
            '/home/test/destination': [],
        },
    )
    if mode == 'normal':
        browser.execute_async_script('''
          const done = arguments[0];
          storeTabberNormalSelections([finderItemId]);
          applyTabberNormalSelections(finderItemId).then(() => done(true), error => done({error: String(error)}));
        ''')
    source_selector = '#panel-__finder__ .file-tree-row[data-path="/home/test/move.txt"]'
    target_selector = '#panel-__finder__ .file-tree-row[data-path="/home/test/destination"]'
    WebDriverWait(browser, 10).until(lambda driver: driver.find_elements(By.CSS_SELECTOR, target_selector))
    browser.execute_script('''
      window.__finderMoveRequests = [];
      const original = window.fetch;
      window.fetch = async (input, options = {}) => {
        if (new URL(String(input), location.href).pathname !== '/api/fs/move') return original(input, options);
        const body = JSON.parse(options.body);
        window.__finderMoveRequests.push(body);
        window.__fixtureFsEntries['/home/test'] = [{name: 'destination', kind: 'dir'}];
        window.__fixtureFsEntries['/home/test/destination'] = [{name: 'move.txt', kind: 'file'}];
        return new Response(JSON.stringify({complete: true, moved: [{old_path: '/home/test/move.txt', path: '/home/test/destination/move.txt'}]}), {headers: {'Content-Type': 'application/json'}});
      };
    ''')
    for decision in ('no', 'escape', 'yes'):
        source = browser.find_element(By.CSS_SELECTOR, source_selector)
        target = browser.find_element(By.CSS_SELECTOR, target_selector)
        ActionChains(browser).move_to_element(source).click_and_hold().move_to_element(target).pause(0.2).perform()
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
            'return document.querySelector(arguments[0]).classList.contains("finder-move-drop-target")', target_selector))
        assert browser.execute_script('return window.__finderMoveRequests.length') == 0
        ActionChains(browser).release().perform()
        modal = WebDriverWait(browser, 5).until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.finder-move-dialog [role="dialog"]'))
        assert '/home/test/move.txt' in modal.text and '/home/test/destination' in modal.text
        assert browser.execute_script('return document.activeElement.dataset.dialogAction') == 'no'
        assert browser.execute_script('return window.__finderMoveRequests.length') == 0
        if decision == 'escape':
            browser.switch_to.active_element.send_keys(Keys.ESCAPE)
        else:
            browser.find_element(By.CSS_SELECTOR, f'.finder-move-dialog [data-dialog-action="{decision}"]').click()
        WebDriverWait(browser, 5).until(lambda driver: not driver.find_elements(By.CSS_SELECTOR, '.finder-move-dialog'))
        if decision != 'yes':
            assert browser.execute_script('return window.__finderMoveRequests.length') == 0
            assert browser.find_elements(By.CSS_SELECTOR, source_selector)
    WebDriverWait(browser, 10).until(lambda driver: not driver.find_elements(By.CSS_SELECTOR, source_selector))
    assert browser.execute_script('return window.__finderMoveRequests') == [
        {'paths': ['/home/test/move.txt'], 'destination': '/home/test/destination', 'resolutions': {}}]
    metrics = browser.execute_async_script('''
      const done = arguments[0];
      (async () => {
        const row = document.querySelector('#panel-__finder__ .file-tree-row[data-path="/home/test/destination"]');
        await expandDirectoryRow(row, row.dataset.path, {manual: true, user: true});
        const tree = row.closest('.file-explorer-tree-panel');
        const child = tree.querySelector('.file-tree-children');
        const capture = () => {
          const guide = getComputedStyle(child, '::before');
          let surface = tree;
          while (surface && (getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)' || getComputedStyle(surface).backgroundColor === 'transparent')) surface = surface.parentElement;
          const probe = document.createElement('span');
          probe.style.color = 'var(--active-accent-bright)';
          child.appendChild(probe);
          const accent = getComputedStyle(probe).color;
          probe.style.color = 'color-mix(in srgb, var(--active-accent-bright) 50%, var(--panel))';
          const blended = getComputedStyle(probe).color;
          probe.remove();
          return {accent, blended, color: guide.borderInlineStartColor, width: guide.borderInlineStartWidth, background: surface ? getComputedStyle(surface).backgroundColor : 'rgb(0, 0, 0)', left: guide.left};
        };
        const wasLight = document.body.classList.contains('theme-light');
        const wasResolvedLight = document.body.classList.contains('theme-resolved-light');
        document.body.classList.remove('theme-light', 'theme-resolved-light');
        applyActiveColor('green');
        const dark = capture();
        applyActiveColor('blue');
        const darkBlue = capture();
        document.body.classList.add('theme-light', 'theme-resolved-light');
        applyActiveColor('blue');
        const light = capture();
        applyActiveColor('purple');
        const lightPurple = capture();
        document.body.classList.toggle('theme-light', wasLight);
        document.body.classList.toggle('theme-resolved-light', wasResolvedLight);
        applyActiveColor(initialSetting('appearance.active_color', 'green'));
        done({dark, darkBlue, light, lightPurple, moved: !!tree.querySelector('[data-path="/home/test/destination/move.txt"]'), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
      })().catch(error => done({error: String(error)}));
    ''')
    assert not metrics.get('error'), metrics
    assert metrics['moved'], metrics
    assert metrics['errors'] == [] and metrics['rejections'] == [], metrics
    assert metrics['dark']['width'] == metrics['light']['width'] == '1px', metrics
    assert metrics['dark']['left'] == metrics['light']['left'], metrics
    for theme in ('dark', 'darkBlue', 'light', 'lightPurple'):
        assert metrics[theme]['color'] == metrics[theme]['blended'], metrics
        assert metrics[theme]['color'] != metrics[theme]['accent'], metrics
    assert metrics['dark']['color'] != metrics['darkBlue']['color'], metrics
    assert metrics['light']['color'] != metrics['lightPurple']['color'], metrics


def load_repo_diff_interaction_fixture(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=files,1&layout=left&tabs=left:files')
    browser.execute_script(r"""
      const repo='/home/test/scroll-repo', sha='a'.repeat(40), parent='b'.repeat(40), item=gitDiffItemFor(repo);
      const hostedRemote={provider:'github',base_url:'https://github.com/example/scroll-repo'};
      const commits=[{sha,short:sha.slice(0,9),subject:'Long release commit',authored_at:1700000000,
        files:64,added:72,removed:2,binary_files:0,signature_status:'N'}];
      const worktree={available:true,dirty:true,files:2,added:2,removed:0,binary_files:0,modified_at:1700000000,
        status_counts:{M:2},entries:[{status:'M',path:'dirty/one.go',added:1,removed:0},{status:'M',path:'dirty/two.go',added:1,removed:0}]};
      const state=ensureGitDiffTabState(item,{path:repo,repo,head:sha,repositoryIdentity:'fixture-repo',shallowBoundary:'complete',
        relativePath:'',hostedRemote,commits,visibleCommitCount:commits.length,loaded:true,loadAttempted:true,
        snapshotCursor:'snapshot',nextCursor:'',worktreeStatus:worktree,worktreeStatusExpanded:true});
      state.expanded.add(sha);state.focusedSha=sha;
      gitDiffCommitRecordFor(state,sha).detail={repo,sha,parents:[parent],from_ref:parent,to_ref:sha,
        repository_identity:'fixture-repo',shallow_boundary:'complete',authored_at:1700000000,
        message:Array.from({length:100},(_,i)=>`Release story line ${i}: preserve the workspace and every scroll position.`).join('\n'),
        files:Array.from({length:64},(_,i)=>({status:'M',path:`${i<32?'src':'docs'}/file-${String(i).padStart(2,'0')}.go`,added:1,removed:0})),
        message_truncated:false,files_truncated:false,truncated:false};
      const panel=createGitDiffPanel(item);panelNodes.set(item,panel);
      panel.style.cssText='position:fixed;inset:64px 20px 20px;z-index:2000;width:auto;height:auto';
      document.body.append(panel);renderGitDiffPanel(item,{panel});
      const originalFetch=window.fetch;
      window.fetch=(input,options)=>{
        const url=new URL(String(input),location.href);
        if(url.pathname==='/api/fs/git-history'){
          const payload=url.searchParams.get('worktree')==='only'
            ? {repository_identity:'fixture-repo',worktree_status:worktree}
            : {path:repo,repo,relative_path:'',hosted_remote:hostedRemote,head:sha,repository_identity:'fixture-repo',shallow_boundary:'complete',
               snapshot_cursor:'snapshot',next_cursor:'',commits,worktree_status:worktree};
          return Promise.resolve(new Response(JSON.stringify(payload),{headers:{'Content-Type':'application/json'}}));
        }
        return originalFetch(input,options);
      };
      const message=panel.querySelector('.git-diff-commit-message');
      message.scrollIntoView({block:'center'});
      window.__repoDiffInteraction={item,panel,state,message,originalFetch};
    """)
    return browser.find_element(By.CSS_SELECTOR, '.git-diff-commit-message')


def repo_diff_interaction_snapshot(browser):
    result = browser.execute_script("""
      const p=window.__repoDiffInteraction;
      return {message:p.panel.querySelector('.git-diff-commit-message')===p.message,
        scroll:p.panel.querySelector('.git-diff-commit-message').scrollTop,
        bodyScroll:p.panel.querySelector('.git-diff-panel-body').scrollTop,
        expectedBodyScroll:p.expectedBodyScroll,focused:document.activeElement===p.focused,
        focusedPath:document.activeElement?.dataset?.path||'',selection:String(getSelection()),expectedSelection:p.selection,
        worktree:p.panel.querySelector('.git-diff-worktree-status')===p.worktree,
        file:p.focused?.isConnected===true};
    """)
    print('Repo Diff interaction:', json.dumps(result, sort_keys=True))
    return result


def scroll_repo_diff_message(browser, message):
    body_scroll = browser.execute_script(
        "return window.__repoDiffInteraction.panel.querySelector('.git-diff-panel-body').scrollTop"
    )
    ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(message), 0, 160).perform()
    WebDriverWait(browser, 5).until(lambda d: d.execute_script("""
      const p=window.__repoDiffInteraction;
      return p.message.scrollTop === 0 && p.panel.querySelector('.git-diff-panel-body').scrollTop > arguments[0] + 40;
    """, body_scroll))


def finish_repo_diff_interaction_fixture(browser):
    browser.execute_script("""
      const p=window.__repoDiffInteraction;if(!p)return;
      window.fetch=p.originalFetch;cleanupGitDiffTab(p.item);p.panel.remove();panelNodes.delete(p.item);delete window.__repoDiffInteraction;
    """)


def test_repo_diff_rows_have_no_separators_in_either_theme(browser, tmp_path):
    load_repo_diff_interaction_fixture(browser, tmp_path)
    try:
        styles = browser.execute_script("""
          const {panel} = window.__repoDiffInteraction;
          const originalTheme = globalThemeMode;
          try {
            return ['dark', 'light'].map(theme => {
              globalThemeMode = theme;
              applyGlobalThemeMode();
              const dirty = panel.querySelector('.git-diff-worktree-summary');
              const commits = [...panel.querySelectorAll('.git-diff-commit')];
              return {
                theme: document.body.classList.contains('theme-' + theme),
                commits: commits.length,
                separators: [dirty, ...commits].map(row => {
                  const style = getComputedStyle(row);
                  return [style.boxShadow, style.borderBottomWidth];
                }),
              };
            });
          } finally {
            globalThemeMode = originalTheme;
            applyGlobalThemeMode();
          }
        """)
        for result in styles:
            assert result['theme'] and result['commits'] >= 2, result
            assert all(style == ['none', '0px'] for style in result['separators']), result
    finally:
        finish_repo_diff_interaction_fixture(browser)


def test_repo_diff_disclosure_keeps_pane_scroll_position(browser, tmp_path):
    message = load_repo_diff_interaction_fixture(browser, tmp_path)
    try:
        scroll_repo_diff_message(browser, message)
        browser.execute_script("""
          const p=window.__repoDiffInteraction;
          p.focused=p.panel.querySelector('.git-diff-commit-detail .file-tree-row[data-kind="dir"]');
          p.focused.scrollIntoView({block:'center'});
          p.expectedBodyScroll=p.panel.querySelector('.git-diff-panel-body').scrollTop;
          p.worktree=p.panel.querySelector('.git-diff-worktree-status');
        """)
        browser.find_element(By.CSS_SELECTOR, '.git-diff-commit-detail .file-tree-row[data-kind="dir"]').click()
        immediate = repo_diff_interaction_snapshot(browser)
        browser.execute_async_script('const done=arguments[arguments.length-1];requestAnimationFrame(()=>requestAnimationFrame(done));')
        settled = repo_diff_interaction_snapshot(browser)
        for result in [immediate, settled]:
            assert result['message'] is True, result
            assert result['scroll'] == 0, result
            assert result['focused'] is True and result['file'] is True, result
            assert abs(result['bodyScroll'] - result['expectedBodyScroll']) <= 1, result
    finally:
        finish_repo_diff_interaction_fixture(browser)


@pytest.mark.parametrize('refresh', ['render', 'history', 'worktree', 'stats'])
@pytest.mark.parametrize('focus_surface', ['commit', 'worktree', 'commit-link'])
def test_repo_diff_passive_render_preserves_live_interaction(browser, tmp_path, refresh, focus_surface):
    message = load_repo_diff_interaction_fixture(browser, tmp_path)
    try:
        scroll_repo_diff_message(browser, message)
        browser.execute_script("""
          const p=window.__repoDiffInteraction;
          p.focused=p.panel.querySelector(arguments[0]==='worktree'
            ? '.git-diff-worktree-status .file-tree-row[data-kind="dir"]'
            : arguments[0]==='commit-link' ? '.git-diff-commit-row .git-diff-commit-sha[href]'
            : '.git-diff-commit-detail .file-tree-row[data-kind="dir"]');
          p.focused.focus({preventScroll:true});
          const range=document.createRange();range.setStart(p.message.firstChild,0);range.setEnd(p.message.firstChild,32);
          getSelection().removeAllRanges();getSelection().addRange(range);p.selection=String(getSelection());
          p.expectedBodyScroll=p.panel.querySelector('.git-diff-panel-body').scrollTop;
          p.worktree=p.panel.querySelector('.git-diff-worktree-status');
        """, focus_surface)
        assert browser.execute_script('return document.activeElement === window.__repoDiffInteraction.focused'), focus_surface
        stages = browser.execute_async_script("""
          const done=arguments[arguments.length-1],refresh=arguments[0],p=window.__repoDiffInteraction;
          (async()=>{
            if(refresh==='history') await refreshGitDiffHistory(p.item,{refresh:true});
            else if(refresh==='worktree') await refreshGitDiffWorktree(p.item);
            else if(refresh==='stats') applyGitDiffStatsPayload(p.item,p.state,{shallow_boundary:'complete',
              commits:[{...p.state.commits[0],added:p.state.commits[0].added+1}]});
            else renderGitDiffPanel(p.item);
            await window.__yomuxTestWaitFor(()=>!p.state.worktreeController,{timeoutMs:5000});
          })().then(()=>done(true),error=>done(String(error.stack||error)));
        """, refresh)
        assert stages is True, stages
        immediate = repo_diff_interaction_snapshot(browser)
        browser.execute_async_script('const done=arguments[arguments.length-1];requestAnimationFrame(()=>requestAnimationFrame(done));')
        settled = repo_diff_interaction_snapshot(browser)
        for result in [immediate, settled]:
            assert result['message'] is True, result
            assert result['scroll'] == 0, result
            assert abs(result['bodyScroll'] - result['expectedBodyScroll']) <= 1, result
            assert result['focused'] is True and result['file'] is True, result
            assert result['selection'] == result['expectedSelection'], result
            assert result['worktree'] is True, result
    finally:
        finish_repo_diff_interaction_fixture(browser)


def test_shared_child_reconciliation_keeps_live_focus_and_selection(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, '?sessions=1')
    result = browser.execute_script("""
      const parent=document.createElement('div'),obsolete=document.createElement('header'),live=document.createElement('div');
      const button=document.createElement('button'),text=document.createElement('pre');
      button.textContent='Active control';text.textContent='Keep the selected text connected';live.append(button,text);
      parent.append(obsolete,live);document.body.append(parent);button.focus();
      const range=document.createRange();range.setStart(text.firstChild,0);range.setEnd(text.firstChild,8);
      getSelection().removeAllRanges();getSelection().addRange(range);const selection=String(getSelection());
      const moves=[];const insert=parent.insertBefore.bind(parent);
      parent.insertBefore=(node,before)=>{moves.push(node===live?'live':'other');return insert(node,before);};
      try{
        reconcileChildNodes(parent,[live]);
        return {focused:document.activeElement===button,selection:String(getSelection()),expected:selection,
          same:parent.firstElementChild===live,count:parent.children.length,moves};
      }finally{getSelection().removeAllRanges();parent.remove();}
    """)
    assert result == {'focused': True, 'selection': result['expected'], 'expected': result['expected'],
                    'same': True, 'count': 1, 'moves': []}, result
    assert result['expected'] == 'Keep the', result


@pytest.mark.parametrize('next_cursor', ['', 'after-loaded-tail'])
def test_repo_diff_same_snapshot_refresh_keeps_loaded_reading_window(browser, tmp_path, next_cursor):
    load_repo_diff_interaction_fixture(browser, tmp_path)
    try:
        browser.execute_script("""
          const p=window.__repoDiffInteraction,s=p.state,first=s.commits[0];
          const detail=s.commitRecords.get(first.sha).detail;
          s.commits=Array.from({length:40},(_,i)=>({...first,sha:i===0?first.sha:i.toString(16).padStart(40,'0'),subject:`Commit ${i}`}));
          const tail=s.commits.at(-1).sha;
          s.visibleCommitCount=40;s.nextCursor=arguments[0];s.expanded.clear();s.expanded.add(tail);s.focusedSha=tail;
          gitDiffCommitRecordFor(s,tail).detail={...detail,sha:tail,to_ref:tail};
          renderGitDiffPanel(p.item);
          const priorFetch=window.fetch;
          window.fetch=(input,options)=>{
            const url=new URL(String(input),location.href);
            if(url.pathname==='/api/fs/git-history'&&url.searchParams.get('worktree')!=='only'){
              return Promise.resolve(new Response(JSON.stringify({path:s.path,repo:s.repo,relative_path:s.relativePath,
                hosted_remote:s.hostedRemote,head:s.head,repository_identity:s.repositoryIdentity,shallow_boundary:s.shallowBoundary,
                snapshot_cursor:s.snapshotCursor,next_cursor:'after-first-page',commits:[first],worktree_status:s.worktreeStatus}),
                {headers:{'Content-Type':'application/json'}}));
            }
            return priorFetch(input,options);
          };
          p.message=p.panel.querySelector('.git-diff-commit-message');p.message.scrollIntoView({block:'center'});
          p.focused=p.panel.querySelector('.git-diff-commit-detail .file-tree-row[data-kind="dir"]');
          p.focused.focus({preventScroll:true});p.worktree=p.panel.querySelector('.git-diff-worktree-status');
        """, next_cursor)
        message = browser.find_element(By.CSS_SELECTOR, '.git-diff-commit-message')
        scroll_repo_diff_message(browser, message)
        browser.execute_script("""
          const p=window.__repoDiffInteraction;
          p.expectedBodyScroll=p.panel.querySelector('.git-diff-panel-body').scrollTop;
          const range=document.createRange();range.setStart(p.message.firstChild,0);range.setEnd(p.message.firstChild,32);
          getSelection().removeAllRanges();getSelection().addRange(range);p.selection=String(getSelection());
        """)
        result = browser.execute_async_script("""
          const done=arguments[arguments.length-1],p=window.__repoDiffInteraction;
          refreshGitDiffHistory(p.item,{refresh:true}).then(()=>done({commits:p.state.commits.length,
            visible:p.state.visibleCommitCount,next:p.state.nextCursor}),error=>done(String(error.stack||error)));
        """)
        assert result == {'commits': 40, 'visible': 40, 'next': next_cursor}, result
        for _ in range(2):
            snapshot = repo_diff_interaction_snapshot(browser)
            assert snapshot['message'] and snapshot['file'] and snapshot['focused'], snapshot
            assert snapshot['scroll'] == 0, snapshot
            assert abs(snapshot['bodyScroll'] - snapshot['expectedBodyScroll']) <= 1, snapshot
            assert snapshot['selection'] == snapshot['expectedSelection'], snapshot
            browser.execute_async_script('const done=arguments[arguments.length-1];requestAnimationFrame(()=>requestAnimationFrame(done));')
    finally:
        finish_repo_diff_interaction_fixture(browser)


@pytest.mark.browser
def test_finder_replace_reconfirms_changed_destination(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('replace-changed-destination')
    request.addfinalizer(lambda: browser.get('about:blank'))
    root = server.paths.workspace_dir
    destination = root / 'destination'
    destination.mkdir()
    source = root / 'note.txt'
    target = destination / source.name
    source.write_bytes(b'incoming')
    target.write_bytes(b'original target')
    browser.get(server.base_url + '/?layout=left&tabs=left:__finder__')
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return typeof confirmFinderMove === 'function' && initialAppShellPainted"))
    browser.execute_script('window.__replaceMove = confirmFinderMove([arguments[0]], arguments[1]);', str(source), str(destination))
    wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.finder-move-dialog [data-dialog-action="yes"]')).click()
    replace_selector = '.finder-move-conflict-dialog [data-dialog-action="replace"]'
    first = wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, replace_selector))
    target.rename(destination / 'prior-target.txt')
    target.mkdir()
    child = target / 'keep.txt'
    child.write_bytes(b'new target data')
    first.click()
    second = wait.until(lambda driver: (button := driver.find_element(By.CSS_SELECTOR, replace_selector)) != first and button)
    assert source.read_bytes() == b'incoming'
    assert child.read_bytes() == b'new target data'
    second.click()
    assert browser.execute_async_script('window.__replaceMove.then(arguments[arguments.length-1])') is True
    assert not source.exists()
    assert target.read_bytes() == b'incoming'
    assert (destination / 'prior-target.txt').read_bytes() == b'original target'
    consume_only_expected_js_debug_api_errors(browser, [{'path': '/api/fs/move', 'status': 409, 'ok': False, 'method': 'POST'}] * 2)


@pytest.mark.browser
def test_finder_keep_both_apply_all_moves_duplicate_basenames(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('keep-both-batch')
    request.addfinalizer(lambda: browser.get('about:blank'))
    root = server.paths.workspace_dir
    destination = root / 'destination'
    sources = [root / 'one' / 'a.txt', root / 'two' / 'a.txt']
    for directory in [destination, *(source.parent for source in sources)]:
        directory.mkdir()
    original = destination / 'a.txt'
    for index, path in enumerate([original, *sources]):
        path.write_bytes(str(index).encode())
    browser.get(server.base_url + '/?layout=left&tabs=left:__finder__')
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script("return typeof confirmFinderMove === 'function' && initialAppShellPainted"))
    browser.execute_script("""
      const original = apiFetchJson;
      window.__batchMoveReceipts = [];
      apiFetchJson = async (...args) => {
        const result = await original(...args);
        if (args[0] === '/api/fs/move') window.__batchMoveReceipts.push(result);
        return result;
      };
      window.__batchMove = confirmFinderMove(arguments[0], arguments[1]);
    """, [str(path) for path in sources], str(destination))
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '.finder-move-dialog [data-dialog-action="yes"]'))
    browser.find_element(By.CSS_SELECTOR, '.finder-move-dialog [data-dialog-action="yes"]').click()
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-move-apply-all]'))
    browser.find_element(By.CSS_SELECTOR, '[data-move-apply-all]').click()
    browser.find_element(By.CSS_SELECTOR, '[data-dialog-action="keep_both"]').click()
    assert browser.execute_async_script('window.__batchMove.then(arguments[arguments.length-1])') is True
    receipts = browser.execute_script('return window.__batchMoveReceipts')
    assert len(receipts) == 1, receipts
    moved = receipts[0]['moved']
    assert receipts[0]['complete'] is True
    for index, name in enumerate(['a.txt', 'a copy.txt', 'a copy 2.txt']):
        target = destination / name
        assert target.read_bytes() == str(index).encode()
        if index:
            assert moved[index - 1]['old_path'] == str(sources[index - 1])
            assert moved[index - 1]['path'] == str(target)
            assert not sources[index - 1].exists()
    consume_only_expected_js_debug_api_error(browser, path='/api/fs/move', status=409, method='POST', query={})
