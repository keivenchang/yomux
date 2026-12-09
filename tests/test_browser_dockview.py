import json
import os
import shlex
import time
from urllib.parse import quote
from urllib.parse import urlencode
from urllib.parse import parse_qs

from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
import trio

from tests.browser_helpers.browser_console import acknowledge_and_consume_only_expected_js_debug_failures
from tests.browser_helpers.browser_console import consume_only_expected_js_debug_api_error
from tests.browser_helpers.browser_layout import *  # noqa: F401,F403
from tests.browser_helpers.browser_layout import _reset_browser_state  # noqa: F401
from tests.browser_helpers.native_keyboard import native_logical_key
from tests.browser_helpers.native_keyboard import native_logical_text
from tests.gate_harness import assert_fixture_client_event_demand_claimed
from tests.gate_harness import claim_fixture_client_event_demand
from tests.gate_harness import release_fixture_client_event_demand
from tests.tmux_runtime import run_isolated_tmux
from tests.helpers.timing_budget import assert_timing


def run_traced_main_thread_tasks(browser, run, start_mark, end_mark):
    """Run `run` under a Chrome trace and return its result plus the page main-thread tasks between two marks.

    Long-task entries report wall time, which includes time the renderer waits for a CPU while other
    browser workers run. Trace thread time (`tdur`) counts only the work the task itself performed.
    """
    async def traced():
        async with browser.bidi_connection() as connection:
            devtools, session = connection.devtools, connection.session
            await session.execute(devtools.tracing.start(
                trace_config=devtools.tracing.TraceConfig(included_categories=['toplevel', 'blink.user_timing']),
                transfer_mode='ReturnAsStream'))
            chunks = []
            try:
                return await trio.to_thread.run_sync(run), chunks
            finally:
                async with session.wait_for(devtools.tracing.TracingComplete) as complete:
                    await session.execute(devtools.tracing.end())
                stream = complete.value.stream
                eof = False
                while not eof:
                    _, data, eof = await session.execute(devtools.io.read(stream))
                    chunks.append(data)
                await session.execute(devtools.io.close(stream))

    result, chunks = trio.run(traced)
    trace = json.loads(''.join(chunks))
    events = trace['traceEvents'] if isinstance(trace, dict) else trace
    marks = {event['name']: event for event in events if event.get('name') in {start_mark, end_mark}}
    if set(marks) != {start_mark, end_mark}:
        return result, None
    start, end = marks[start_mark], marks[end_mark]
    # User timing marks are emitted on the page main thread, which identifies the thread to inspect.
    tasks = [event for event in events if event.get('ph') == 'X' and event.get('name') == 'ThreadControllerImpl::RunTask'
             and (event['pid'], event['tid']) == (start['pid'], start['tid'])
             and event['ts'] < end['ts'] and event['ts'] + event['dur'] > start['ts']]
    assert tasks, 'No main-thread tasks between the trace marks'
    # Chrome omits thread time on some short tasks. Their wall time is an upper bound on their CPU time.
    return result, [{'wallMs': task['dur'] / 1000, 'cpuMs': task.get('tdur', task['dur']) / 1000} for task in tasks]


def file_new_permission_choice_snapshot(browser, labels):
    return browser.execute_script("""
      const menu=document.querySelector('[data-app-menu="file"]');
      const popover=menu?.querySelector(':scope > .app-menu-popover');
      const open=menu?.classList.contains('open')===true;
      const opacity=popover?getComputedStyle(popover).opacity:'0';
      const buttons=[...(menu?.querySelectorAll('.app-menu-command') || [])];
      const choices=arguments[0].map(label=>{
        const button=buttons.find(button=>button.querySelector('.app-menu-label')?.textContent.trim()===label);
        if(!button) return {label,visible:false,enabled:false,selector:null};
        const rect=button.getBoundingClientRect(),style=getComputedStyle(button);
        return {label,visible:rect.width>0 && rect.height>0 && style.visibility==='visible',enabled:!button.disabled,
          selector:'[data-app-menu="file"].open .app-menu-command[aria-label="'+CSS.escape(button.getAttribute('aria-label'))+'"]'};
      });
      return {open,opacity,ready:open && opacity==='1' && choices.every(choice=>choice.selector),choices};
    """, labels)


@pytest.mark.parametrize('agent,dangerous', [('claude', False), ('claude', True), ('codex', False), ('codex', True)])
def test_file_new_always_offers_explicit_agent_permission_choices(browser, tmp_path, agent, dangerous):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, '?sessions=1&layout=left&tabs=left:1', sessions=['1'],
        available_agents=['claude', 'codex', 'term'], dangerously_yolo=False,
        agent_auth={'claude': {'installed': True, 'logged_in': True}, 'codex': {'installed': True, 'logged_in': True}},
        settings={'general': {'default_tabber_mode': 'advanced'}},
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script("return typeof newTmuxSessionItems === 'function' && !!document.querySelector('[data-app-menu=\"file\"] > .app-menu-button')"))
    browser.execute_script("window.__fixtureCreateSessionRoster = ['1', '2'];")
    try:
        click_visible_selector(browser, '[data-app-menu="file"] > .app-menu-button')
        labels = [f'new {agent.title()}', f'new {agent.title()} (dangerously auto approve)']
        snapshot = wait.until(lambda driver: (state if (state := file_new_permission_choice_snapshot(driver, labels))['ready'] else False))
        for choice in snapshot['choices']:
            assert choice['visible'] and choice['enabled'], snapshot
        click_visible_selector(browser, snapshot['choices'][int(dangerous)]['selector'])
        request = wait.until(lambda driver: driver.execute_script("return window.__bootFetches.find(request => request.path === '/api/create-session') || null;"))
        query = parse_qs(request['search'].lstrip('?'))
        assert request['method'] == 'POST'
        assert query['agent'] == [agent]
        assert query['dangerously_yolo'] == ['1' if dangerous else '0']
    finally:
        browser.execute_script("if (typeof closeAppMenus === 'function') closeAppMenus();")


def test_file_new_permission_choices_wait_for_opening_paint(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, '?sessions=1&layout=left&tabs=left:1', sessions=['1'],
        available_agents=['claude', 'codex', 'term'], dangerously_yolo=False,
        agent_auth={'claude': {'installed': True, 'logged_in': True}, 'codex': {'installed': True, 'logged_in': True}},
        settings={'general': {'default_tabber_mode': 'advanced'}},
    )
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
        "return typeof newTmuxSessionItems === 'function' && !!document.querySelector('[data-app-menu=\"file\"] > .app-menu-button')"))
    browser.execute_script("""
      window.__fileMenuPriorAutoFocus=autoFocusEnabled;
      autoFocusEnabled=false;
      closeAppMenus();
      const button=document.querySelector('[data-app-menu="file"] > .app-menu-button');
      const popover=button.parentElement.querySelector(':scope > .app-menu-popover');
      for(const animation of popover.getAnimations()) animation.finish();
      getComputedStyle(popover).opacity;
      window.__fileMenuOpeningAnimations=[];
      button.addEventListener('pointerdown',()=>{
        for(const animation of popover.getAnimations()){
          if(animation.transitionProperty!=='opacity') continue;
          animation.pause();animation.currentTime=0;
          window.__fileMenuOpeningAnimations.push(animation);
        }
      },{once:true});
    """)
    try:
        click_visible_selector(browser, '[data-app-menu="file"] > .app-menu-button')
        probe = browser.execute_script("""
          const menu=document.querySelector('[data-app-menu="file"]');
          const popover=menu.querySelector(':scope > .app-menu-popover');
          return {open:menu.classList.contains('open'),opacity:getComputedStyle(popover).opacity,
            held:window.__fileMenuOpeningAnimations.length,
            labels:[...menu.querySelectorAll('.app-menu-label')].map(node=>node.textContent.trim())};
        """)
        assert probe['open'] and probe['opacity'] == '0' and probe['held'] == 1, probe
        labels = ['new Claude', 'new Claude (dangerously auto approve)']
        assert all(label in probe['labels'] for label in labels), probe
        pending = file_new_permission_choice_snapshot(browser, labels)
        assert pending['open'] and not pending['ready'] and pending['opacity'] == '0', pending
        assert [choice['label'] for choice in pending['choices']] == labels, pending
        browser.execute_script('for(const animation of window.__fileMenuOpeningAnimations) animation.finish()')
        painted = WebDriverWait(browser, 10).until(lambda driver: (state if (state := file_new_permission_choice_snapshot(driver, labels))['ready'] else False))
        assert all(choice['visible'] and choice['enabled'] for choice in painted['choices']), painted
    finally:
        browser.execute_script("""
          for(const animation of window.__fileMenuOpeningAnimations || []) animation.finish();
          autoFocusEnabled=window.__fileMenuPriorAutoFocus;
          delete window.__fileMenuPriorAutoFocus;delete window.__fileMenuOpeningAnimations;closeAppMenus();
        """)


@pytest.mark.parametrize('platform, modifier', [('mac', '⌘'), ('pc', 'Ctrl')])
def test_file_menu_shortcuts_and_surface_labels_follow_mode(browser, tmp_path, platform, modifier):
    load_dockview_runtime_boot_fixture(browser, tmp_path, f'?platform={platform}&sessions=one&layout=left&tabs=left:one',
        sessions=['one'], grid_width=1500, settings={'general': {'default_tabber_mode': 'normal', 'enable_experimental_features': True}})
    set_browser_visual_profile(browser, theme='dark')
    for mode in ['normal', 'advanced', 'normal']:
        toggle = next(control for control in browser.find_elements('css selector', '[data-tabber-advanced]') if control.is_displayed())
        if toggle.is_selected() != (mode == 'advanced'):
            toggle.click()
        WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
            "return !pendingLayoutRender && !pendingLayoutRenderFrame && !runtimeState.pendingLayoutMutationGeneration"))
        browser.find_element('css selector', '.app-menu[data-app-menu="file"] > .app-menu-button').click()
        finder = 'Finder' if platform == 'mac' else 'File Explorer'
        expected = f'{finder} / Differ / Tabber' if mode == 'advanced' else f'{finder} / Tabber'
        WebDriverWait(browser, 10).until(lambda driver: driver.find_element('css selector',
            '.app-menu[data-app-menu="file"] [data-menu-target-item="__finder__"] .app-menu-label').text == expected)
        group = browser.find_element('css selector', '.app-menu[data-app-menu="file"] [data-menu-target-item="__finder__"]')
        assert group.find_element('css selector', '.app-menu-label').text == expected
        assert group.find_element('css selector', '.app-menu-detail').text == modifier + '+B'
        prefs = browser.find_element('css selector', '.app-menu[data-app-menu="file"] [data-menu-target-item="__prefs__"]')
        assert prefs.find_element('css selector', '.app-menu-detail').text == modifier + '+,'
        shortcuts = browser.execute_script("""
          return [...document.querySelectorAll('.app-menu[data-app-menu="file"] .app-menu-command')]
            .filter(button => button.querySelector('.app-menu-detail')?.textContent.startsWith(arguments[0]))
            .map(button => {
              const label = button.querySelector('.app-menu-line').getBoundingClientRect();
              const shortcut = button.querySelector('.app-menu-detail').getBoundingClientRect();
              return {text: button.textContent, gap: shortcut.left - label.right,
                centerOffset: Math.abs(shortcut.y + shortcut.height / 2 - label.y - label.height / 2),
                right: shortcut.right};
            });
        """, modifier)
        assert len(shortcuts) == 4, shortcuts
        assert all(shortcut['gap'] > 0 and shortcut['centerOffset'] <= 1 for shortcut in shortcuts), shortcuts
        assert max(shortcut['right'] for shortcut in shortcuts) - min(shortcut['right'] for shortcut in shortcuts) <= 1, shortcuts
        assert browser.execute_script("return keyboardShortcutsHtml().includes('Differ')") == (mode == 'advanced')
        browser.find_element('css selector', '.app-menu[data-app-menu="file"] > .app-menu-button').send_keys(Keys.ESCAPE)


def test_command_palette_searches_compound_new_session_menu_items(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        '?platform=mac&sessions=one&layout=left&tabs=left:one',
        sessions=['one'],
        available_agents=['claude', 'codex', 'term'],
        agent_auth={'claude': {'installed': True, 'logged_in': True}, 'codex': {'installed': True, 'logged_in': True}},
        terminal_commands=['bash', 'zsh'],
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script("return typeof newTmuxSessionItems === 'function'"))
    browser.execute_script("""
      const originalFetch = window.fetch.bind(window);
      window.__quickOpenSearchCalls = [];
      window.fetch = async (input, options = {}) => {
        const url = new URL(String(input), location.href);
        if (url.pathname.includes('/api/fs/search')) window.__quickOpenSearchCalls.push({path: url.pathname, query: url.searchParams.get('query') || ''});
        if (url.pathname === '/api/fs/search-stream') {
          const root = url.searchParams.get('root') || '/home/test/yolomux.dev';
          const files = [
            {name: 'working_empty_prompt_n_e_w__claude.yaml', path: `${root}/working_empty_prompt_n_e_w__claude.yaml`, relative_path: 'working_empty_prompt_n_e_w__claude.yaml', kind: 'file', mtime_ns: 1},
            {name: 'working_empty_prompt_n_e_w_claude_notes.yaml', path: `${root}/working_empty_prompt_n_e_w_claude_notes.yaml`, relative_path: 'working_empty_prompt_n_e_w_claude_notes.yaml', kind: 'file', mtime_ns: 2},
          ];
          const events = [
            ['start', {root}],
            ['chunk', {files}],
            ['done', {terminal: true, summary: {terminal: true}}],
          ];
          const body = events.map(([event, payload]) => `event: ${event}\\ndata: ${JSON.stringify(payload)}\\n\\n`).join('');
          return new Response(body, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
        }
        if (url.pathname === '/api/fs/search') {
          return new Response(JSON.stringify({root: '/home/test/yolomux.dev', files: [
            {name: 'working_empty_prompt_n_e_w__claude.yaml', path: '/home/test/yolomux.dev/working_empty_prompt_n_e_w__claude.yaml', relative_path: 'working_empty_prompt_n_e_w__claude.yaml', kind: 'file', mtime_ns: 1},
            {name: 'working_empty_prompt_n_e_w_claude_notes.yaml', path: '/home/test/yolomux.dev/working_empty_prompt_n_e_w_claude_notes.yaml', relative_path: 'working_empty_prompt_n_e_w_claude_notes.yaml', kind: 'file', mtime_ns: 2},
          ]}), {status: 200, headers: {'Content-Type': 'application/json'}});
        }
        return originalFetch(input, options);
      };
    """)

    def search_palette(mode, query):
        browser.execute_script('openCommandPalette();' if mode == 'command' else 'openFileQuickOpen();')
        input_node = browser.find_element('css selector', '.command-palette-input')
        native_logical_text(browser, query)
        wait.until(lambda driver: driver.execute_script("return commandPaletteState.query === arguments[0]", query))
        return browser.execute_script("return [...document.querySelectorAll('.command-palette-row .command-palette-title')].map(node => node.textContent.trim())")

    command_mode = search_palette('command', 'new claude')
    assert any('new claude' in label.lower() for label in command_mode), command_mode

    file_mode = search_palette('files', 'new clau')
    try:
        wait.until(lambda driver: driver.execute_script("return fileQuickOpenState.candidates.length > 0 || Boolean(fileQuickOpenState.error)"))
    except TimeoutException as error:
        state = browser.execute_script("return {calls: window.__quickOpenSearchCalls, root: fileQuickOpenState.root, loading: fileQuickOpenState.loading, error: fileQuickOpenState.error, candidates: fileQuickOpenState.candidates}")
        raise AssertionError(f'file-search fixture did not return the decoy files: {state}') from error
    ranked_file_mode = browser.execute_script("""
      return commandPaletteState.items.map(item => ({category: item.category, label: item.label, path: item.path}));
    """)
    assert any(item['category'] == 'file' and item['path'].endswith('working_empty_prompt_n_e_w__claude.yaml') for item in ranked_file_mode), ranked_file_mode
    assert 'new claude' in ranked_file_mode[0]['label'].lower(), ranked_file_mode
    assert sum(item['category'] == 'command' and 'new claude' in item['label'].lower() for item in ranked_file_mode) >= 2, ranked_file_mode
    assert any(item['category'] == 'file' for item in ranked_file_mode), ranked_file_mode
    native_logical_key(browser, 'Enter')
    create_request = wait.until(lambda driver: driver.execute_script(
        "return window.__bootFetches.find(request => request.path === '/api/create-session') || null;"))
    assert 'agent=claude' in create_request['search'], create_request

    command_mode_marker = search_palette('files', '> new clau')
    assert any('new claude' in label.lower() for label in command_mode_marker), command_mode_marker

    command_row = search_palette('files', '> bash')
    assert any(label.lower().endswith('/ bash') for label in command_row), command_row

    def search_shortcut(modifiers, expected_mode, query):
        browser.execute_script('closeCommandPalette(); document.activeElement?.blur();')
        native_logical_key(browser, 'p', modifiers)
        wait.until(lambda driver: driver.execute_script(
            "return commandPaletteMode === arguments[0] && commandPaletteState.node && !commandPaletteState.node.hidden",
            expected_mode,
        ))
        input_node = browser.find_element('css selector', '.command-palette-input')
        native_logical_text(browser, query)
        wait.until(lambda driver: driver.execute_script("return commandPaletteState.query === arguments[0]", query))
        return browser.execute_script("return [...document.querySelectorAll('.command-palette-row .command-palette-title')].map(node => node.textContent.trim())")

    shortcut_command_mode = search_shortcut(['meta', 'shift'], 'command', 'new claude')
    assert any('new claude' in label.lower() for label in shortcut_command_mode), shortcut_command_mode

    shortcut_file_mode = search_shortcut(['meta'], 'files', 'new claude')
    assert any('new claude' in label.lower() for label in shortcut_file_mode), shortcut_file_mode


def test_experimental_features_preference_controls_file_and_tabs_menus(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, '?sessions=one&layout=left&tabs=left:one',
        sessions=['one'], grid_width=1500, settings={'general': {'default_tabber_mode': 'advanced'}})
    browser.execute_async_script("selectSession(prefsItemId,{userInitiated:true}).then(arguments[0])")
    wait = WebDriverWait(browser, 10)
    toggle = wait.until(lambda driver: driver.execute_script("const node=document.querySelector('[data-setting-path=\"general.enable_experimental_features\"]');return node?{checked:node.checked}:null"))
    assert not toggle['checked']
    assert browser.execute_script("return preferenceSections().at(-1).items.at(-1).path") == 'general.enable_experimental_features'
    for enabled in [False, True, False]:
        checked = browser.execute_script("return document.querySelector('[data-setting-path=\"general.enable_experimental_features\"]').checked")
        if checked != enabled:
            click_visible_selector(browser, '[data-setting-path="general.enable_experimental_features"]')
        wait.until(lambda driver: driver.execute_script("return initialSetting('general.enable_experimental_features',false) === arguments[0]", enabled))
        result = browser.execute_script("""
          const ids=[chatItemId,yoagentItemId,infoItemId];
          const file=fileMenuPanelCommands().map(item=>item.targetItem);
          const tabs=flattenMenuCommands(tabMenuItems(ids)).map(item=>item.targetItem);
          const palette=commandPaletteCommandItems().map(item=>item.targetItem);
          return {file:ids.map(id=>file.includes(id)),tabs:ids.map(id=>tabs.includes(id)),palette:ids.map(id=>palette.includes(id))};
        """)
        assert result == {'file': [enabled] * 3, 'tabs': [enabled] * 3, 'palette': [enabled] * 3}
        browser.execute_async_script("selectSession(tabberItemId,{userInitiated:true}).then(arguments[0])")
        wait.until(lambda driver: driver.execute_script("return !!document.querySelector('.file-explorer-panel[data-file-explorer-view=tabber]')"))
        tabber = browser.execute_script("const rows=new Set(Array.from(document.querySelectorAll('.file-tree-row[data-tabber-item]'),row=>row.dataset.tabberItem));return ['__chat__','__yoagent__','__info__'].map(item=>rows.has(item))")
        assert tabber == [enabled] * 3, ('Tabber follows Experimental', enabled, tabber)
        browser.execute_async_script("selectSession(prefsItemId,{userInitiated:true}).then(arguments[0])")
        wait.until(lambda driver: bool(driver.find_elements('css selector', '[data-setting-path="general.enable_experimental_features"]')))
        for menu in ['file', 'tabs']:
            selector = f'.app-menu[data-app-menu="{menu}"]'
            click_visible_selector(browser, selector + ' > .app-menu-button')
            wait.until(lambda driver: driver.find_element('css selector', selector).get_attribute('class').endswith('open'))
            for item in ['__chat__', '__yoagent__', '__info__']:
                entries = browser.find_elements('css selector', selector + f' [data-menu-target-item="{item}"]')
                assert bool(entries) == enabled, (menu, item, enabled)
                if enabled:
                    wait.until(lambda driver: driver.find_element('css selector', selector + f' [data-menu-target-item="{item}"]').is_displayed())
            browser.find_element('css selector', selector + ' > .app-menu-button').send_keys(Keys.ESCAPE)


def test_advanced_mode_navigation_and_balanced_transition(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=one,two,three&layout=left&tabs=left:one",
        sessions=["one", "two", "three"], grid_width=1800, grid_height=800,
        settings={"general": {"default_tabber_mode": "normal"}},
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script("return typeof setTabberMode === 'function' && !!dockviewLayoutState.api"))
    browser.execute_script("setTabberMode('normal'); setFocusedPanelItem('one'); window.__advancedRetainedTerminal = terminals.get('one');")
    wait.until(lambda driver: driver.execute_script("return document.body.classList.contains('tabber-mode-normal')"))
    normal_chrome = browser.execute_script("""
      const display = selector => getComputedStyle(document.querySelector(selector)).display;
      const toggle = document.querySelector('#topbarTabberToggle');
      return {brand: display('.topbar .brand-cell'), menus: display('.topbar .app-menu-bar'),
        search: display('.topbar .topbar-search'), languageWidth: document.querySelector('.topbar .topbar-language')?.getBoundingClientRect().width,
        activity: display('.topbar .topbar-right-tools'), latency: display('.topbar .actions'),
        toggleVisible: Boolean(toggle && toggle.getBoundingClientRect().width > 0)};
    """)
    assert normal_chrome['brand'] != 'none' and normal_chrome['menus'] != 'none', normal_chrome
    assert normal_chrome['search'] != 'none' and normal_chrome['languageWidth'] > 0, normal_chrome
    assert normal_chrome['activity'] != 'none' and normal_chrome['latency'] != 'none', normal_chrome
    assert normal_chrome['toggleVisible'] is True, normal_chrome
    checkbox = wait.until(lambda driver: driver.find_element('css selector', '.dockview-pane-header-actions [data-tabber-advanced]'))
    assert checkbox.is_displayed()
    assert browser.execute_script("return !document.querySelector('.tabber-toolbar [data-tabber-advanced]')")
    checkbox.click()
    wait.until(lambda driver: driver.execute_script("return tabberIsAdvanced() && activePaneItems().includes('__finder__') && activePaneItems().filter(isTmuxSession).length === 2"))
    metrics = browser.execute_script("""
      const content = layoutSlotKeys().filter(slot => !slotIsSidePane(slot));
      const panes = content.map(slot => document.getElementById(panelDomId(activeItemForSide(slot))).getBoundingClientRect());
      const control = document.querySelector('[data-tabber-advanced]').closest('label').getBoundingClientRect();
      const minimize = document.querySelector('[data-tabber-advanced]').closest('.dockview-pane-header-actions').querySelector('[data-pane-minimize]').getBoundingClientRect();
      return {counts: content.map(slot => paneTabs(slot).length), widths: panes.map(rect => rect.width),
        controlBeforeMinimize: control.right <= minimize.left + 1,
        retained: terminals.get('one') === window.__advancedRetainedTerminal};
    """)
    assert metrics['counts'] == [2, 1], metrics
    assert abs(metrics['widths'][0] - metrics['widths'][1]) <= 3, metrics
    assert metrics['controlBeforeMinimize'] and metrics['retained'], metrics
    dark = browser.execute_script("return getComputedStyle(document.querySelector('.tabber-advanced-control')).color")
    set_browser_visual_profile(browser, theme='light')
    assert browser.find_element('css selector', '[data-tabber-advanced]').is_selected()
    light = browser.execute_script("return getComputedStyle(document.querySelector('.tabber-advanced-control')).color")
    assert dark != light, {'dark': dark, 'light': light}
    browser.find_element('css selector', '[data-tabber-advanced]').click()
    wait.until(lambda driver: driver.execute_script("return !tabberIsAdvanced() && activePaneItems().filter(isTmuxSession).length <= 1"))
    assert browser.find_element('css selector', '[data-tabber-advanced]').is_displayed()


def test_startup_tip_navigation_glyphs_are_centered_in_their_buttons(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, settings={"general": {"startup_tips": True}})
    alignment = browser.execute_script("""
      const toast = showStartupHelperTip();
      const group = toast.querySelector('.startup-helper-nav');
      try {
        return [...group.querySelectorAll('button')].map(button => {
          const buttonRect = button.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(button);
          const textRect = range.getBoundingClientRect();
          return {justify: getComputedStyle(button).justifyContent,
            offset: textRect.left + textRect.width / 2 - (buttonRect.left + buttonRect.width / 2)};
        });
      } finally {
        closeStartupHelperToast(toast);
      }
    """)
    assert len(alignment) == 2, alignment
    assert all(button['justify'] == 'center' and abs(button['offset']) <= 1 for button in alignment), alignment


def test_advanced_toggle_keeps_tabber_selected_when_it_was_active(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=one,two&layout=left&tabs=left:__tabber__",
        sessions=["one", "two"], grid_width=1800, grid_height=800,
        settings={"general": {"default_tabber_mode": "normal"}},
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script("return typeof setTabberMode === 'function' && !!dockviewLayoutState.api"))
    browser.execute_script("setTabberMode('normal')")
    wait.until(lambda driver: driver.execute_script("return activePaneItems().includes('__tabber__')"))
    browser.find_element('css selector', '.dockview-pane-header-actions [data-tabber-advanced]').click()
    wait.until(lambda driver: driver.execute_script("return tabberIsAdvanced() && activePaneItems().includes('__tabber__')"))


def test_narrow_normal_tabber_opens_in_the_single_content_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=one&layout=left&tabs=left:one", sessions=["one"],
        grid_width=1200, grid_height=800, settings={"general": {"default_tabber_mode": "normal"}},
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script("return typeof setTabberMode === 'function' && !!dockviewLayoutState.api"))
    browser.execute_script("setTabberMode('normal');")
    browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 1, "mobile": False})
    try:
        wait.until(lambda driver: driver.execute_script("return !tabberSidebarCanFit() && !tabberSidebarVisible && layoutSlotKeys().filter(slot => !slotIsSidePane(slot)).length === 1"))
        wait.until(lambda driver: driver.execute_script("const button=document.getElementById('topbarTabberToggle'); return Boolean(button && button.getBoundingClientRect().width > 0)"))
        browser.execute_script("document.getElementById('topbarTabberToggle').click()")
        wait.until(lambda driver: driver.execute_script("return tabberSidebarSinglePane && activePaneItems().length === 1 && activePaneItems()[0] === '__tabber__'"))
        label = browser.execute_script("return document.querySelector('.dockview-pane-tab[data-pane-tab=\"__tabber__\"] .pane-tab-core')?.innerText || ''")
        assert 'Tabber' not in label, label
        order = browser.execute_script("const actions=document.querySelector('.dockview-pane-header-actions'); const control=actions.querySelector('[data-tabber-advanced]'); const minimize=actions.querySelector('[data-pane-minimize]'); return Boolean(control && minimize && control.getBoundingClientRect().width > 0 && control.getAttribute('aria-label') === 'Advanced' && (control.closest('label').compareDocumentPosition(minimize) & Node.DOCUMENT_POSITION_FOLLOWING))")
        assert order is True
        assert browser.execute_script("return document.getElementById('topbarTabberToggle').getAttribute('aria-pressed')") == 'true'
        browser.execute_script("document.getElementById('topbarTabberToggle').click()")
        wait.until(lambda driver: driver.execute_script("return !tabberSidebarSinglePane && activePaneItems().some(isTmuxSession)"))
    finally:
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})


def test_normal_mode_keeps_global_topbar_and_tabber_launchers(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=one&layout=left&tabs=left:one", sessions=["one"],
        grid_width=1600, grid_height=800, settings={"general": {"default_tabber_mode": "normal"}},
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script("return typeof setTabberMode === 'function' && !!dockviewLayoutState.api"))
    browser.execute_script("setTabberMode('normal')")
    wait.until(lambda driver: driver.execute_script("return document.body.classList.contains('tabber-mode-normal')"))
    chrome = browser.execute_script("""
      const hidden = selector => getComputedStyle(document.querySelector(selector)).display === 'none';
      const language = document.querySelector('.topbar-language');
      const toggle = document.querySelector('#topbarTabberToggle');
      return {brand: !hidden('.topbar .brand-cell'), menus: !hidden('.topbar .app-menu-bar'),
        search: !hidden('.topbar .topbar-search'), language: Boolean(language?.getClientRects().length),
        activity: !hidden('.topbar .topbar-right-tools'), latency: !hidden('.topbar .actions'),
        tabberToggle: Boolean(toggle?.getClientRects().length)};
    """)
    assert chrome == {"brand": True, "menus": True, "search": True, "language": True,
                      "activity": True, "latency": True, "tabberToggle": True}, chrome
    topbar_controls = browser.execute_script("""
      const names = [...document.querySelectorAll('.app-menu-button')].map(button => button.textContent.trim());
      return {names, refresh: Boolean(document.querySelector('#refreshMeta')?.getClientRects().length),
        logout: Boolean(document.querySelector('#logoutButton')?.getClientRects().length)};
    """)
    assert all(name in topbar_controls['names'] for name in ['File', 'View', 'tmux', 'Tabs', 'Help']), topbar_controls
    assert topbar_controls['refresh'] and topbar_controls['logout'], topbar_controls
    new_chat = wait.until(lambda driver: driver.execute_script(
        "return panelNodes.get(tabberItemId)?.querySelector('[data-tabber-new-chat]') || null"
    ))
    browser.execute_script("availableAgents.add('claude'); availableAgents.add('codex'); arguments[0].click()", new_chat)
    wait.until(lambda driver: driver.execute_script("""
      const launcher = panelNodes.get(tabberItemId)?.querySelector('.tabber-new-chat-menu');
      const popover = launcher?.querySelector(':scope > .tabber-new-chat-popover');
      return Boolean(launcher?.classList.contains('open')
        && !document.querySelector('.app-menu[data-app-menu="file"].open')
        && popover?.getClientRects().length && getComputedStyle(popover).visibility === 'visible');
    """))
    wait.until(lambda driver: driver.execute_script("""
      const popover = panelNodes.get(tabberItemId)?.querySelector('.tabber-new-chat-popover');
      return Boolean(popover?.contains(document.activeElement));
    """))
    browser.execute_script("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))")
    wait.until(lambda driver: driver.execute_script("""
      return !panelNodes.get(tabberItemId)?.querySelector('.tabber-new-chat-menu.open')
        && document.activeElement?.matches('[data-tabber-new-chat], #topbarTabberToggle');
    """))
    new_chat = wait.until(lambda driver: driver.execute_script(
        "return panelNodes.get(tabberItemId)?.querySelector('[data-tabber-new-chat]') || null"
    ))
    browser.execute_script("arguments[0].click()", new_chat)
    wait.until(lambda driver: driver.execute_script("""
      return panelNodes.get(tabberItemId)?.querySelector('.tabber-new-chat-popover .app-menu-command')?.getClientRects().length > 0;
    """))
    browser.execute_script("panelNodes.get(tabberItemId)?.querySelector('.tabber-new-chat-popover .app-menu-command')?.focus()")
    wait.until(lambda driver: driver.execute_script("return document.activeElement?.matches('.tabber-new-chat-popover .app-menu-command')"))
    browser.execute_script("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))")
    wait.until(lambda driver: driver.execute_script("""
      return !document.querySelector('.app-menu.open')
        && document.activeElement?.matches('[data-tabber-new-chat], #topbarTabberToggle');
    """))
    browser.execute_script("closeAppMenus()")
    browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 1, "mobile": False})
    try:
        wait.until(lambda driver: driver.execute_script("""
          const toggle = document.getElementById('topbarTabberToggle');
          return !tabberSidebarVisible && !tabberSidebarCanFit() && !tabberSidebarResizeFrame
            && toggle?.getClientRects().length > 0;
        """))
        focus_state = browser.execute_script("""
          const toggle = document.getElementById('topbarTabberToggle');
          toggle?.focus();
          return {
            focused: document.activeElement === toggle,
            toggle: toggle ? {
              hidden: toggle.hidden,
              disabled: toggle.disabled,
              visibility: getComputedStyle(toggle).visibility,
              display: getComputedStyle(toggle).display,
              tabIndex: toggle.tabIndex,
            } : null,
            activeElement: document.activeElement ? {
              id: document.activeElement.id,
              tagName: document.activeElement.tagName,
              className: String(document.activeElement.className || ''),
            } : null,
          };
        """)
        assert focus_state["focused"], focus_state
    finally:
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})
    browser.execute_script("setTabberMode('advanced')")
    wait.until(lambda driver: driver.execute_script("""
      return tabberIsAdvanced() && !document.body.classList.contains('tabber-mode-normal')
        && document.querySelector('.topbar-search')?.getBoundingClientRect().width > 0;
    """))


def test_tabber_new_chat_menu_escapes_its_clipped_panel(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=one&layout=left&tabs=left:tabber,one", sessions=["one"],
        grid_width=762, grid_height=900, settings={"general": {"default_tabber_mode": "advanced"}},
        dangerously_yolo=True,
    )
    browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width": 762, "height": 900, "deviceScaleFactor": 1, "mobile": False})
    try:
        wait = WebDriverWait(browser, 10)
        wait.until(lambda driver: driver.execute_script("return typeof setTabberMode === 'function' && !!dockviewLayoutState.api"))
        browser.execute_script("setTabberMode('advanced')")
        prior_agents = browser.execute_script("return {claude: availableAgents.has('claude'), codex: availableAgents.has('codex')}")
        launcher = wait.until(lambda driver: driver.execute_script(
            "return panelNodes.get(tabberItemId)?.querySelector('[data-tabber-new-chat]') || null"
        ))
        browser.execute_script("availableAgents.add('claude'); availableAgents.add('codex'); arguments[0].click()", launcher)
        wait.until(lambda driver: driver.execute_script("""
          const popover = panelNodes.get(tabberItemId)?.querySelector('.tabber-new-chat-popover');
          return popover?.getClientRects().length && getComputedStyle(popover).visibility === 'visible';
        """))
        geometry = browser.execute_script("""
          const panel = panelNodes.get(tabberItemId);
          const popover = panel?.querySelector('.tabber-new-chat-popover');
          const rect = popover?.getBoundingClientRect();
          return {topLayer: Boolean(popover?.matches(':popover-open')),
            viewport: {width: innerWidth, height: innerHeight},
            panel: panel?.getBoundingClientRect().toJSON(), popover: rect?.toJSON()};
        """)
        assert geometry["topLayer"], geometry
        assert geometry["viewport"]["width"] == 762, geometry
        assert geometry["popover"]["right"] > geometry["panel"]["right"], geometry
        assert geometry["popover"]["left"] >= 0 and geometry["popover"]["right"] <= geometry["viewport"]["width"], geometry
        browser.execute_script("closeAppMenus()")
        wait.until(lambda driver: driver.execute_script("""
          return !panelNodes.get(tabberItemId)?.querySelector('.tabber-new-chat-popover')?.matches(':popover-open');
        """))
    finally:
        browser.execute_script("""
          if (typeof closeAppMenus === 'function') closeAppMenus();
          if (typeof availableAgents !== 'undefined' && !arguments[0].claude) availableAgents.delete('claude');
          if (typeof availableAgents !== 'undefined' && !arguments[0].codex) availableAgents.delete('codex');
        """, locals().get("prior_agents", {"claude": False, "codex": False}))
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})


@pytest.mark.parametrize("window_count", [1, 2])
def test_normal_tabber_context_menu_kill_actions_follow_window_count(browser, tmp_path, window_count):
    panes = [
        {"window": str(index), "window_id": f"@{index}", "window_name": name,
         "command": name, "window_active": index == 0}
        for index, name in enumerate(["bash", "codex"][:window_count])
    ]
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=1&layout=row@34(left,right)&tabs=left:__tabber__;right:1",
        sessions=["1"], settings={"general": {"default_tabber_mode": "normal"}},
        transcript_sessions={"1": {"panes": panes}},
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script(
        "return typeof tabberIsAdvanced === 'function' && document.querySelector('.file-explorer-panel[data-file-explorer-view=tabber] .file-tree-row[data-tabber-type=normal]')"
    ))
    browser.execute_script("setTabberMode('normal')")
    row = browser.find_element("css selector", '.file-explorer-panel[data-file-explorer-view="tabber"] .file-tree-row[data-tabber-type="normal"]')
    result = browser.execute_script("""
      const row = arguments[0];
      const rect = row.getBoundingClientRect();
      const event = new MouseEvent('contextmenu', {bubbles:true, cancelable:true, clientX:rect.left+8, clientY:rect.top+8});
      row.dispatchEvent(event);
      const menu = document.querySelector('.session-context-menu');
      return {prevented: event.defaultPrevented, labels:[...menu.querySelectorAll('button')].map(button=>button.textContent.trim())};
    """, row)
    assert result["prevented"] is True, result
    if window_count == 1:
        assert "Kill tmux session" in result["labels"], result
        assert not any(label.startswith("Kill bash in tmux session") for label in result["labels"]), result
        assert not any(label.startswith("Kill entire tmux session") for label in result["labels"]), result
    else:
        assert "Kill bash in tmux session" in result["labels"], result
        assert "Kill entire tmux session (2 windows)" in result["labels"], result
        assert "Kill tmux session '1'" not in result["labels"], result


def test_terminal_pane_header_has_no_close_and_tab_kill_matches_menu(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2",
        sessions=["1", "2"], settings={"general": {"default_tabber_mode": "advanced"}},
    )
    wait_for_dockview(browser, min_tabs=2)
    header = '.dv-groupview:has([data-pane-tab="1"]) .dv-right-actions-container'
    order = browser.execute_script("""
      const header = document.querySelector(arguments[0]);
      return [...header.querySelectorAll('button')].filter(button => button.getClientRects().length)
        .map(button => Object.keys(button.dataset).find(key => ['paneExpand', 'paneMinimize', 'paneClose'].includes(key)))
        .filter(Boolean);
    """, header)
    assert order == ["paneExpand", "paneMinimize"]
    tab = '.dockview-pane-tab[data-pane-tab="1"]'
    controls = browser.execute_script("""
      const tab = document.querySelector(arguments[0]);
      const minimize = tab.querySelector('[data-pane-tab-minimize]');
      const close = tab.querySelector('[data-pane-tab-close]');
      return minimize && close && minimize.getBoundingClientRect().right <= close.getBoundingClientRect().left
        && minimize.getClientRects().length > 0 && close.getClientRects().length > 0;
    """, tab)
    assert controls, "The inline minimize control precedes the kill control"
    close = f'{tab} [data-pane-tab-close]'
    click_visible_selector(browser, close)
    alert = WebDriverWait(browser, 10).until(lambda driver: driver.switch_to.alert)
    try:
        tab_prompt = alert.text
    finally:
        alert.dismiss()
    browser.find_element("css selector", close).send_keys(Keys.ENTER)
    alert = WebDriverWait(browser, 10).until(lambda driver: driver.switch_to.alert)
    try:
        assert alert.text == tab_prompt
    finally:
        alert.dismiss()
    browser.execute_script("showTabContextMenu('1', 80, 80)")
    click_visible_selector(browser, '.session-context-menu button:has(svg[data-menu-icon="delete"])')
    alert = WebDriverWait(browser, 10).until(lambda driver: driver.switch_to.alert)
    try:
        assert alert.text == tab_prompt
        assert "Kill" in tab_prompt and "1" in tab_prompt
    finally:
        alert.dismiss()
    assert browser.execute_script("""
      return sessions.includes('1') && itemInLayout('1')
        && !window.__bootFetches.some(request => request.path === '/api/kill-session');
    """)


@pytest.mark.parametrize(("mode", "surface"), [("advanced", "pane"), ("normal", "pane"), ("advanced", "tab")])
def test_repo_diff_minimize_retains_tabber_row_and_close_removes_it(browser, tmp_path, mode, surface):
    repository = "/home/test/yolomux.dev"
    item = "gitdiff:" + quote(repository, safe="")
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=tabber&layout=left&tabs=left:tabber", sessions=["1"],
        settings={"general": {"default_tabber_mode": mode}},
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script(
        "return typeof openGitDiffTab === 'function' && !!document.querySelector('#panel-__tabber__')"
    ))
    browser.execute_script("openGitDiffTab(arguments[0], {userInitiated: true})", repository)
    row = f'#panel-__tabber__ [data-tabber-item="{item}"]'
    if surface == "tab":
        controls = f'.dockview-pane-tab[data-pane-tab="{item}"]'
        minimize, close = (f'{controls} [data-pane-tab-{action}]' for action in ("minimize", "close"))
    else:
        minimize = f'.dv-right-actions-container [data-pane-minimize="{item}"]'
        close = '.session-context-menu button:has(svg[data-menu-icon="close"])'
    click_visible_selector(browser, minimize)
    wait.until(lambda driver: driver.execute_script("""
      return !itemIsActivePaneTab(arguments[0]) && gitDiffTabState.has(arguments[0])
        && !!document.querySelector(arguments[1]);
    """, item, row))
    click_visible_selector(browser, row)
    if surface == "pane":
        browser.execute_script("showTabContextMenu(arguments[0], 80, 80)", item)
    click_visible_selector(browser, close)
    wait.until(lambda driver: driver.execute_script("""
      return !itemInLayout(arguments[0]) && !isLayoutItem(arguments[0])
        && !gitDiffTabState.has(arguments[0]) && !document.querySelector(arguments[1]);
    """, item, row))


@pytest.mark.parametrize(('theme', 'tint', 'alphas'), [
    ('dark', [0, 0, 0], (0, .10512, .11362, .4, .7)),
    ('light', [165, 165, 165], (0, .18, .19067, .40244, .5)),
])
def test_inactive_pane_opacity_applies_to_repo_diff(browser, tmp_path, theme, tint, alphas):
    repository = '/home/test/yolomux.dev'
    item = 'gitdiff:' + quote(repository, safe='')
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, '?sessions=1', sessions=['1'],
        settings={'general': {'default_tabber_mode': 'advanced'}, 'appearance': {'theme': theme, 'inactive_pane_opacity': 83}},
    )
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.execute_script('return typeof openGitDiffTab === "function"'))
    browser.execute_script("openGitDiffTab(arguments[0], {userInitiated: true})", repository)
    wait.until(lambda driver: driver.execute_script('return !!panelNodes.get(arguments[0])', item))
    browser.execute_script("""
      const slots = emptyLayoutSlots();
      slots.left = paneStateWithTabs([arguments[0]], arguments[0]);
      slots.right = paneStateWithTabs([prefsItemId], prefsItemId);
      slots[layoutTreeKey] = splitNode('row', leafNode('left'), leafNode('right'), 50);
      applyLayoutSlots(slots, {focusSession:prefsItemId, forceFull:true});
    """, item)
    wait.until(lambda driver: driver.execute_script("""
      return !!panelNodes.get(arguments[0])?.isConnected
        && !!document.querySelector('[data-setting-path="appearance.inactive_pane_dim_opacity"]');
    """, item))
    click_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__prefs__"]')
    wait.until(lambda driver: driver.execute_script("""
      return document.body.classList.contains(`theme-${arguments[1]}`)
        && !panelNodes.get(arguments[0]).classList.contains('focused-pane');
    """, item, theme))
    slider = '[data-setting-path="appearance.inactive_pane_dim_opacity"]'
    section = browser.find_element(By.CSS_SELECTOR, '[data-preference-section-toggle="colors"]')
    if section.get_attribute('aria-expanded') == 'false':
        click_visible_selector(browser, '[data-preference-section-toggle="colors"]')
    control = wait.until(lambda driver: (
        element if (element := driver.find_element(By.CSS_SELECTOR, slider)).is_displayed() else False
    ))
    assert control.get_property('value') == '12'
    assert control.get_property('step') == '1'
    control.send_keys(Keys.ARROW_RIGHT)
    wait.until(lambda driver: driver.execute_script("""
      return window.__settingsPayload?.settings?.appearance?.inactive_pane_dim_opacity === 13;
    """))
    control = browser.find_element(By.CSS_SELECTOR, slider)
    fast_pointer_actions(browser).move_to_element(control).click_and_hold().move_by_offset(25, 0).perform()
    try:
        dragged = int(control.get_property('value'))
        assert 50 < dragged < 100
    finally:
        fast_pointer_actions(browser).release().perform()
    wait.until(lambda driver: driver.execute_script("""
      return window.__settingsPayload?.settings?.appearance?.inactive_pane_dim_opacity === arguments[0];
    """, dragged))
    measure = """
      const [item, value] = arguments;
      const control = document.querySelector('[data-setting-path="appearance.inactive_pane_dim_opacity"]');
      control.value = value;
      control.dispatchEvent(new Event('input', {bubbles:true}));
      const panel = panelNodes.get(item), body = panel.querySelector('.git-diff-panel-body');
      const overlay = body.closest('.panel-overlay-root');
      if (!overlay) return {missingOverlay:true};
      const style = getComputedStyle(overlay, '::after');
      const components = style.backgroundColor.match(/[0-9.]+/g).map(Number);
      return {alpha: components[3] ?? 1, tint:components.slice(0,3), focused: panel.classList.contains('focused-pane'),
        pointerEvents:style.pointerEvents, rootOverflow:getComputedStyle(overlay).overflowY, bodyOverflow:getComputedStyle(body).overflowY};
    """
    for value, alpha in zip((0, 12, 13, 50, 100), alphas, strict=True):
        assert browser.execute_script(measure, item, value) == {
            # Chromium serializes alpha after 8-bit color quantization.
            'alpha': pytest.approx(alpha, abs=.0025),
            'tint': tint, 'focused': False, 'pointerEvents': 'none', 'rootOverflow': 'hidden', 'bodyOverflow': 'auto',
        }
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const overlay = panel.querySelector('.panel-overlay-root');
      overlay.paneFadeSamples = [];
      overlay.addEventListener('transitionend', event => {
        if (event.target === overlay && event.pseudoElement === '::after' && event.propertyName === 'opacity') {
          overlay.paneFadeSamples.push([event.elapsedTime, Number(getComputedStyle(overlay, '::after').opacity)]);
        }
      });
    """, item)
    # A transition reversed partway is shortened, so start from a settled overlay to time full fades.
    wait.until(lambda driver: driver.execute_script("""
      const overlay = panelNodes.get(arguments[0]).querySelector('.panel-overlay-root');
      return !document.getAnimations().some(animation => animation.effect?.target === overlay
        && animation.effect.pseudoElement === '::after' && animation.playState === 'running');
    """, item))
    browser.execute_script("panelNodes.get(arguments[0]).querySelector('.panel-overlay-root').paneFadeSamples = [];", item)
    click_visible_selector(browser, '.git-diff-panel-body')
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return panel.classList.contains('focused-pane') &&
        panel.querySelector('.panel-overlay-root').paneFadeSamples.length === 1;
    """, item))
    click_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__prefs__"]')
    samples = wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const samples = panel.querySelector('.panel-overlay-root').paneFadeSamples;
      return !panel.classList.contains('focused-pane') && samples.length === 2 && samples;
    """, item))
    assert samples == [[.2, 0], [.8, 1]]


def test_repo_diff_close_retires_pending_open(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"],
        settings={"general": {"default_tabber_mode": "advanced"}},
    )
    wait_for_dockview(browser, min_tabs=1)
    result = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      const item = openGitDiffTab('/home/test/closing', {userInitiated: true});
      const opened = gitDiffTabState.has(item);
      closeLayoutTabItem(item);
      requestAnimationFrame(() => done({
        opened,
        inLayout: itemInLayout(item),
        registered: isLayoutItem(item),
        retained: gitDiffTabState.has(item),
      }));
    """)
    assert result == {"opened": True, "inLayout": False, "registered": False, "retained": False}


def test_advanced_finder_reload_restores_expanded_directory_children(browser, tmp_path):
    root = '/home/test'
    dev = f'{root}/dev'
    load_live_runtime_boot_fixture(
        browser, tmp_path,
        '?sessions=files,one&layout=left&tabs=left:__finder__;right:one',
        transcript_sessions={'one': {'current_path': root, 'git_root': root, 'branch': '', 'panes': []}},
        fs_entries={
            root: [{'name': 'dev', 'kind': 'dir'}],
            dev: [{'name': 'project-a', 'kind': 'dir'}, {'name': 'project-b', 'kind': 'dir'}],
        },
    )
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.execute_script(
        "return typeof setTabberMode === 'function' && typeof currentFileExplorerRoot === 'function';"
    ))
    browser.execute_script("setTabberMode('advanced')")
    wait.until(lambda driver: driver.execute_script("return fileExplorerRootModeValue() === 'sync';"))
    selector = f'#panel-__finder__ .file-tree-row[data-path="{dev}"]'
    wait.until(lambda driver: driver.find_elements('css selector', selector))
    browser.find_element('css selector', selector).click()
    wait.until(lambda driver: driver.execute_script(
        "const row=document.querySelector(arguments[0]); const children=childContainerForRow(row,arguments[1]);"
        "return row?.getAttribute('aria-expanded')==='true' && children?.querySelectorAll('.file-tree-row[data-path]').length===2;",
        selector, dev,
    ))
    wait.until(lambda driver: driver.execute_script(
        "return JSON.parse(new URLSearchParams(location.search).get('state')||'{}').finder?.expanded?.includes(arguments[0])===true;",
        dev,
    ))

    browser.refresh()
    wait.until(lambda driver: driver.execute_script(
        "return typeof currentFileExplorerRoot === 'function' && document.querySelector(arguments[0]) !== null;",
        selector,
    ))
    restored = browser.execute_async_script("""
      const done=arguments[arguments.length-1], selector=arguments[0], dev=arguments[1];
      const deadline=performance.now()+8000;
      const read=()=>{
        const row=document.querySelector(selector), children=childContainerForRow(row,dev);
        const childPaths=[...document.querySelectorAll(`#panel-__finder__ .file-tree-row[data-path^="${dev}/"]`)].map(node=>node.dataset.path);
        const state={ready:row?.getAttribute('aria-expanded')==='true' && childPaths.length===2,
          advanced:tabberIsAdvanced(), root:currentFileExplorerRoot(), rowExpanded:row?.getAttribute('aria-expanded'),
          childPaths, pending:[...fileExplorerPendingExpansions], expanded:[...fileExplorerExpanded],
          savedExpanded:JSON.parse(new URLSearchParams(location.search).get('state')||'{}').finder?.expanded||[],
          errors:jsDebugFailureEvents('error'), rejections:jsDebugFailureEvents('rejection')};
        if (state.ready || performance.now()>=deadline) return done(state);
        setTimeout(read,25);
      };
      read();
    """, selector, dev)
    assert restored['ready'], restored
    assert browser.execute_script("return tabberIsAdvanced() && !document.body.classList.contains('tabber-mode-normal')")


def test_dockview_representative_light_retina_visual_profile(browser, tmp_path):
    """Keep one real Dockview render covered outside the default dark/DPR=1 profile."""
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    dark = browser.execute_script(
        """
        const tab = document.querySelector('.dockview-pane-tab');
        return {page: getComputedStyle(document.body).backgroundColor, tab: getComputedStyle(tab).backgroundColor};
        """
    )
    profile = set_browser_visual_profile(browser, theme="light", dpr=2)
    light = WebDriverWait(browser, 5).until(
        lambda driver: (
            metrics
            if (metrics := driver.execute_script(
                """
                const tab = document.querySelector('.dockview-pane-tab');
                const rect = tab?.getBoundingClientRect();
                return {
                  light: document.body.classList.contains('theme-light'),
                  dpr: window.devicePixelRatio,
                  page: getComputedStyle(document.body).backgroundColor,
                  tab: getComputedStyle(tab).backgroundColor,
                  visible: Boolean(rect && rect.width > 40 && rect.height > 12),
                  errors: jsDebugFailureEvents('error'),
                };
                """
            ))["light"] and metrics["dpr"] >= 1.9
            else False
        )
    )
    assert "theme-light" in profile["theme"] and profile["dpr"] >= 1.9, profile
    assert light["visible"] is True and light["errors"] == [], light
    assert light["page"] != dark["page"] or light["tab"] != dark["tab"], {"dark": dark, "light": light}


def test_touch_tap_on_tab_minimize_dismisses_once_without_a_click(browser, tmp_path):
    # iOS Safari may never synthesize the click for a tap on a small tab control.
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const waitFor = window.__yomuxTestWaitFor;
        const tabs = () => [...document.querySelectorAll('.pane-tab[data-pane-tab]')].map(tab => tab.dataset.paneTab);
        (async () => {
          const button = await waitFor(() => document.querySelector('.pane-tab[data-pane-tab="1"] [data-pane-tab-minimize]'));
          const rect = button.getBoundingClientRect();
          const init = {bubbles: true, cancelable: true, composed: true, pointerId: 7, pointerType: 'touch', isPrimary: true,
            button: 0, buttons: 1, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
          button.dispatchEvent(new PointerEvent('pointerdown', init));
          button.dispatchEvent(new PointerEvent('pointerup', {...init, buttons: 0}));
          await waitFor(() => !tabs().includes('1'));
          const afterTap = tabs();
          const stray = document.querySelector('.pane-tab[data-pane-tab="2"] [data-pane-tab-minimize]');
          stray?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: init.clientX, clientY: init.clientY}));
          await new Promise(resolve => setTimeout(resolve, 200));
          done({afterTap, afterClick: tabs()});
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert result["afterTap"] == ["2"], result
    assert result["afterClick"] == [], result


def test_touch_taps_choose_a_diff_ref_suggestion_and_toggle_tab_yo_without_clicks(browser, tmp_path):
    # Both controls cancel pointerdown to keep focus, which makes iOS Safari drop the tap's click.
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const touchTap = (node, id) => {
          const r = node.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
          const init = {bubbles: true, cancelable: true, composed: true, pointerId: id, pointerType: 'touch', button: 0, isPrimary: true, clientX: x, clientY: y};
          node.dispatchEvent(new PointerEvent('pointerdown', {...init, buttons: 1}));
          node.dispatchEvent(new PointerEvent('pointerup', {...init, buttons: 0}));
          return init;
        };
        (async () => {
          const chosen = [];
          chooseDiffRefPopoverOption = index => { chosen.push(index); return true; };
          const popover = ensureDiffRefPopover();
          popover.innerHTML = '<button type="button" data-diff-ref-option-index="0">main</button><button type="button" data-diff-ref-option-index="1">dev</button>';
          popover.style.cssText = 'left:10px;top:10px;width:200px';
          popover.hidden = false;
          const option = popover.querySelector('[data-diff-ref-option-index="1"]');
          const refInit = touchTap(option, 41);
          const chosenOnRelease = chosen.slice();
          option.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: refInit.clientX, clientY: refInit.clientY}));
          popover.hidden = true;

          const toggled = [];
          toggleAutoApprove = async session => { toggled.push(session); };
          const tab = createPaneTab('left', '1');
          tab.style.cssText = 'position:fixed;left:10px;top:200px';
          const yo = document.createElement('span');
          yo.dataset.autoSession = '1';
          yo.dataset.action = 'pane-tab-auto-approve';
          yo.textContent = 'YO';
          tab.appendChild(yo);
          document.body.appendChild(tab);
          const yoInit = touchTap(yo, 42);
          await settle();
          const toggledOnRelease = toggled.slice();
          yo.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: yoInit.clientX, clientY: yoInit.clientY}));
          await settle();
          tab.remove();
          done({chosenOnRelease, chosen, toggledOnRelease, toggled});
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert result == {"chosenOnRelease": [1], "chosen": [1], "toggledOnRelease": ["1"], "toggled": ["1"]}, result


def test_ipad_590px_view_layout_explains_single_column_split_limit(browser, tmp_path):
    original_user_agent = browser.execute_script("return navigator.userAgent")
    browser.execute_cdp_cmd(
        "Network.setUserAgentOverride",
        {"userAgent": "Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1"},
    )
    browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": True})
    browser.execute_cdp_cmd(
        "Emulation.setDeviceMetricsOverride",
        {"width": 590, "height": 884, "deviceScaleFactor": 1, "mobile": False},
    )
    try:
        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=1,2&layout=left&tabs=left:1,2",
            sessions=["1", "2"],
            grid_width=590,
            grid_height=700,
        )
        layout_rows = WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                """
                if (!narrowSingleColumnMode()) return false;
                const view = document.querySelector('.app-menu[data-app-menu="view"]');
                const button = view?.querySelector(':scope > .app-menu-button');
                button?.click();
                const layout = Array.from(view?.querySelectorAll(':scope > .app-menu-popover > .app-menu-submenu-wrap') || [])
                  .find(node => node.querySelector(':scope > .app-menu-command')?.textContent.trim().startsWith('Layout'));
                layout?.querySelector(':scope > .app-menu-command')?.click();
                const rows = Array.from(layout?.querySelectorAll(':scope > .app-submenu-popover > .app-menu-command') || []);
                return rows.length === 3 ? rows.map(row => ({
                  label: row.querySelector('.app-menu-label')?.textContent.trim() || '',
                  disabled: row.disabled,
                  detail: row.querySelector('.app-menu-detail')?.textContent.trim() || '',
                })) : false;
                """
            )
        )
        assert layout_rows == [
            {"label": "Single pane", "disabled": True, "detail": "Widen the window to split panes"},
            {"label": "Split", "disabled": True, "detail": "Widen the window to split panes"},
            {"label": "Grid", "disabled": True, "detail": "Widen the window to split panes"},
        ], layout_rows
    finally:
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})
        browser.execute_cdp_cmd("Network.setUserAgentOverride", {"userAgent": original_user_agent})


def test_dockview_active_tab_switch_uses_mounted_panel_without_layout_reload(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        const api = dockviewLayoutState.api;
        const originalFromJson = api.fromJSON.bind(api);
        let fromJsonCalls = 0;
        api.fromJSON = (...args) => {
          fromJsonCalls += 1;
          return originalFromJson(...args);
        };
        const firstPanel = panelNodes.get('1');
        const secondPanel = panelNodes.get('2');
        const started = performance.now();
        activatePaneTab('left', '2');
        requestAnimationFrame(() => requestAnimationFrame(() => {
          done({
            active: activeItemForSide('left'),
            fromJsonCalls,
            firstPanelPreserved: panelNodes.get('1') === firstPanel,
            secondPanelPreserved: panelNodes.get('2') === secondPanel,
            secondPanelConnected: secondPanel?.isConnected === true,
            elapsedMs: performance.now() - started,
          });
        }));
        """
    )
    assert result["active"] == "2", result
    assert result["fromJsonCalls"] == 0, result
    assert result["firstPanelPreserved"] is True and result["secondPanelPreserved"] is True and result["secondPanelConnected"] is True, result
    assert_timing(result["elapsedMs"] < 300, result)


def test_dockview_native_click_leaves_only_one_tab_active_in_its_group(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)

    initial = browser.execute_script(
        """
        return {
          active: activeItemForSide('left'),
        };
        """
    )
    target = "2" if initial["active"] == "1" else "1"
    for index in range(20):
        point = browser.execute_script(
            """
            const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${arguments[0]}"]`);
            const rect = tab.getBoundingClientRect();
            return {x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2)};
            """,
            target,
        )
        browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": point["x"], "y": point["y"], "button": "none"})
        browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mousePressed", "x": point["x"], "y": point["y"], "button": "left", "buttons": 1, "clickCount": 1})
        browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": point["x"], "y": point["y"], "button": "left", "buttons": 0, "clickCount": 1})
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return activeItemForSide('left') === arguments[0]", target))
        result = browser.execute_script(
            """
            const group = document.querySelector('.dv-groupview');
            const tabs = [...(group?.querySelectorAll('.dockview-pane-tab') || [])].map(tab => ({
              item: tab.dataset.paneTab,
              shellActive: tab.classList.contains('active'),
              dockviewActive: tab.closest('.dv-tab')?.classList.contains('dv-active-tab') === true,
            }));
            return {active: activeItemForSide('left'), tabs};
            """
        )
        assert result["active"] == target, {"index": index, **result}
        assert [tab["item"] for tab in result["tabs"] if tab["shellActive"]] == [target], {"index": index, **result}
        assert [tab["item"] for tab in result["tabs"] if tab["dockviewActive"]] == [target], {"index": index, **result}
        target = "1" if target == "2" else "2"


def test_dockview_clicking_xterm_tab_mounts_visible_terminal(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)

    click_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="2"]')
    metrics = browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
          try {
            const result = await window.__yomuxTestWaitFor(() => {
              const panel = document.getElementById('panel-2');
              const container = document.getElementById('term-2');
              const surface = container?.querySelector('.xterm');
              const rect = surface?.getBoundingClientRect();
              if (!(activeItemForSide('left') === '2'
                && panel?.isConnected === true
                && panel?.classList.contains('active-pane') === true
                && container?.isConnected === true
                && surface
                && terminals.get('2')?.term
                && terminalIsVisible('2', container)
                && rect?.width > 40
                && rect?.height > 40)) return false;
              const style = getComputedStyle(surface);
              return {
                active: activeItemForSide('left'),
                panelConnected: panel.isConnected === true,
                panelActive: panel.classList.contains('active-pane') === true,
                containerConnected: container.isConnected === true,
                xterm: true,
                terminal: true,
                visible: terminalIsVisible('2', container),
                surfaceVisible: style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0',
                layout: dockviewLayoutState.api?.toJSON?.(),
              };
            }, {timeoutMs: 5000, description: 'Dockview xterm tab mount'});
            done(result);
          } catch (error) {
            done({error: String(error?.stack || error)});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["active"] == "2" and metrics["panelActive"] and metrics["xterm"] and metrics["terminal"] and metrics["visible"] and metrics["surfaceVisible"], {
        key: metrics[key] for key in ("active", "panelConnected", "panelActive", "containerConnected", "xterm", "terminal", "visible", "surfaceVisible")
    }








def test_dockview_tmux_menu_retargets_after_terminal_tab_click(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    click_visible_selector(browser, '#term-1')
    click_visible_selector(browser, '#term-2')
    click_visible_selector(browser, '[data-app-menu="tmux"] > .app-menu-button')
    result = browser.execute_script(
        """
        const rename = Array.from(document.querySelectorAll('[data-app-menu="tmux"] .app-menu-command'))
          .find(node => node.textContent.trim().startsWith('Rename'));
        return {target: currentTmuxMenuTarget(), label: rename?.textContent.trim() || ''};
        """
    )
    assert result == {"target": "2", "label": "Rename tmux session '2'"}, result


def test_dockview_tab_click_captures_editor_scroll_before_dockview_detach(browser, tmp_path):
    path = "/home/test/yolomux.dev/IMMEDIATE-SCROLL.md"
    item = f"file:{path}"
    source = "# Immediate scroll\n\n" + "\n".join(f"- row {index}" for index in range(1800))
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions=1&layout=right&tabs=right:{quote(item, safe='')}*,__prefs__",
        sessions=["1"],
        fs_entries={os.path.dirname(path): [{"name": os.path.basename(path), "kind": "file", "content": source}]},
    )
    wait_for_dockview(browser, min_tabs=2)
    setup = browser.execute_async_script(
        """
        const item = arguments[0];
        const done = arguments[arguments.length - 1];
        (async () => {
          const panel = panelNodes.get(item);
          const path = fileItemPath(item);
          await window.__yomuxTestWaitFor(() => fileStateFor(path)?.content.includes('row 1799'),
            {description: 'fixture file read'});
          setFileEditorViewMode(path, 'preview', item);
          renderFileEditorPanel(panel, item);
          await window.__yomuxTestWaitFor(() => panel._pmView && !fileStateFor(fileItemPath(item))?.loading,
            {description: 'real fixture Markdown loaded'});
          const preview = panel.querySelector('.file-editor-preview-pane-panel');
          preview.scrollTop = 100;
          capturePaneViewState(item, panel);
          preview.scrollTop = 1000;
          const actualBeforeSwitch = preview.scrollTop;
          done({actualBeforeSwitch, baselineSaved: paneViewState.get(item)?.scrollContainers?.[0]?.scrollTop || 0});
        })().catch(error => done({error: String(error?.stack || error)}));
        """,
        item,
    )
    assert setup.get("error") is None, setup
    assert setup["actualBeforeSwitch"] == 1000 and setup["baselineSaved"] == 100, setup
    click_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__prefs__"]')
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return activeItemForSide('right') === '__prefs__';"))
    click_visible_selector(browser, f'.dockview-pane-tab[data-pane-tab="{item}"]')
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return activeItemForSide('right') === arguments[0];", item))
    result = browser.execute_async_script(
        """
        const item = arguments[0];
        const done = arguments[arguments.length - 1];
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const panel = panelNodes.get(item);
          const preview = panel?.querySelector('.file-editor-preview-pane-panel');
          done({restored: preview?.scrollTop || 0, saved: paneViewState.get(item)?.scrollContainers?.[0]?.scrollTop || 0});
        }));
        """,
        item,
    )
    assert result["restored"] == 1000 and result["saved"] == 1000, result


def test_dockview_quick_open_keeps_distinct_notes_files_open(browser, tmp_path):
    """Cmd-P must retain separate tabs for separate paths, even in the same directory."""
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    w5k_path = "/home/test/vortex/notes/w5k/w5k.md"
    year_path = "/home/test/vortex/notes/w5k/2026.md"
    w5k_item = f"file:{w5k_path}"
    year_item = f"file:{year_path}"
    metrics = browser.execute_async_script(
        """
        const w5kPath = arguments[0];
        const yearPath = arguments[1];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), 'https://localhost');
          if (url.pathname === '/api/fs/search' || url.pathname === '/api/batch/search') {
            const query = url.searchParams.get('query') || '';
            const files = query.includes('2026')
              ? [{name: '2026.md', path: yearPath, relative_path: 'w5k/2026.md', size: 140250, mtime_ns: 2}]
              : [{name: 'w5k.md', path: w5kPath, relative_path: 'w5k/w5k.md', size: 79334, mtime_ns: 1}];
            return new Response(JSON.stringify({root: '/home/test/vortex/notes', files}), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          if (url.pathname === '/api/fs/info') {
            const path = url.searchParams.get('path') || '';
            if (path !== w5kPath && path !== yearPath) {
              return new Response(JSON.stringify({error: 'unexpected fixture path'}), {status: 404, headers: {'Content-Type': 'application/json'}});
            }
            return new Response(JSON.stringify({
              path,
              name: path.split('/').filter(Boolean).pop() || '/',
              kind: 'file',
              realpath: path,
              repo_root: '/home/test/vortex/notes',
              relative_path: path === w5kPath ? 'w5k/w5k.md' : 'w5k/2026.md',
            }), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          if (url.pathname === '/api/fs/read') {
            const path = url.searchParams.get('path') || '';
            return new Response(JSON.stringify({
              path,
              content: path === w5kPath ? '# w5k\\n' : '# 2026\\n',
              size: path === w5kPath ? 79334 : 140250,
              mtime: path === w5kPath ? 1 : 2,
              mtime_ns: path === w5kPath ? 1 : 2,
              realpath: path,
              file_id: path === w5kPath ? 'dev:10:ino:w5k' : 'dev:10:ino:2026',
            }), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        const openPath = async (query, path) => {
          openFileQuickOpen();
          const input = document.querySelector('.command-palette-input');
          input.value = query;
          input.dispatchEvent(new Event('input', {bubbles: true}));
          await waitFor(() => commandPaletteState.items.some(item => item.path === path), {description: `Quick Open result for ${query}`});
          const row = Array.from(document.querySelectorAll('.command-palette-row')).find(node => Number(node.dataset.commandIndex) === commandPaletteState.items.findIndex(item => item.path === path));
          row.click();
          await waitFor(() => fileStateFor(path)?.content && slotForItem(fileEditorItemFor(path)) === 'left', {description: `editor bytes for ${query}`});
        };
        (async () => {
          await openPath('w5k.md', w5kPath);
          await openPath('2026.md', yearPath);
          done({
            tabs: paneTabs('left'),
            active: activeItemForSide('left'),
            w5kState: fileStateFor(w5kPath)?.content || '',
            yearState: fileStateFor(yearPath)?.content || '',
            renderedTabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
            errors: jsDebugFailureEvents('error'),
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        w5k_path,
        year_path,
    )
    assert metrics.get("error") is None, metrics
    assert w5k_item in metrics["tabs"], metrics
    assert year_item in metrics["tabs"], metrics
    assert metrics["active"] == year_item, metrics
    assert metrics["w5kState"] == "# w5k\n", metrics
    assert metrics["yearState"] == "# 2026\n", metrics
    assert w5k_item in metrics["renderedTabs"], metrics
    assert year_item in metrics["renderedTabs"], metrics
    assert metrics["errors"] == [], metrics


def test_dockview_quick_open_hides_stale_rows_for_a_queued_new_query(browser, tmp_path):
    """A queued answer for `w5k.md` must not present the prior `w5k` ranking as its result."""
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    stale_path = "/home/test/vortex/queues/DOIT.w1.e5.backend-lifetime-supervision.md"
    current_path = "/home/test/vortex/notes/w5k/w5k.md"
    metrics = browser.execute_async_script(
        """
        const stalePath = arguments[0];
        const currentPath = arguments[1];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        let releaseCurrent = null;
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), 'https://localhost');
          if (url.pathname !== '/api/fs/search' && url.pathname !== '/api/batch/search') return originalFetch(input, options);
          const query = url.searchParams.get('query') || '';
          if (query === 'w5k.md') return new Promise(resolve => { releaseCurrent = resolve; });
          return new Response(JSON.stringify({
            root: '/home/test/vortex',
            files: [{name: 'DOIT.w1.e5.backend-lifetime-supervision.md', path: stalePath, relative_path: 'queues/DOIT.w1.e5.backend-lifetime-supervision.md', size: 1, mtime_ns: 1}],
          }), {status: 200, headers: {'Content-Type': 'application/json'}});
        };
        const type = value => {
          const input = document.querySelector('.command-palette-input');
          input.value = value;
          input.dispatchEvent(new Event('input', {bubbles: true}));
        };
        (async () => {
          openFileQuickOpen();
          type('w5k');
          await waitFor(() => commandPaletteState.items.some(item => item.path === stalePath), {description: 'initial stale Quick Open row'});
          type('w5k.md');
          await waitFor(() => fileQuickOpenState.loading && commandPaletteState.query === 'w5k.md', {description: 'queued longer Quick Open query'});
          await waitFor(() => !commandPaletteState.items.some(item => item.path === stalePath), {description: 'stale row cleared before queued answer'});
          const duringQueue = {
            staleVisible: Array.from(document.querySelectorAll('.command-palette-row')).some(row => (row.textContent || '').includes('backend-lifetime-supervision')),
            status: document.querySelector('.command-palette-status')?.textContent || '',
          };
          releaseCurrent(new Response(JSON.stringify({
            root: '/home/test/vortex',
            files: [{name: 'w5k.md', path: currentPath, relative_path: 'notes/w5k/w5k.md', size: 1, mtime_ns: 2}],
          }), {status: 200, headers: {'Content-Type': 'application/json'}}));
          await waitFor(() => commandPaletteState.items.some(item => item.path === currentPath), {description: 'queued Quick Open answer'});
          done({duringQueue, finalPaths: commandPaletteState.items.map(item => item.path), errors: jsDebugFailureEvents('error')});
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        stale_path,
        current_path,
    )
    assert metrics.get("error") is None, metrics
    assert metrics["duringQueue"]["staleVisible"] is False, metrics
    assert "Searching files" in metrics["duringQueue"]["status"], metrics
    assert metrics["finalPaths"] == [current_path], metrics
    assert metrics["errors"] == [], metrics


def test_dockview_quick_open_highlights_contiguous_path_match(browser, tmp_path):
    """A contiguous directory match must not highlight an earlier scattered subsequence."""
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    path = "/home/test/vortex/notes/w5k/2026.md"
    metrics = browser.execute_async_script(
        """
        const path = arguments[0];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), 'https://localhost');
          if (url.pathname === '/api/fs/search' || url.pathname === '/api/batch/search') {
            return new Response(JSON.stringify({
              root: '/home/test/vortex/notes',
              files: [{name: '2026.md', path, relative_path: 'w5k/2026.md', size: 1, mtime_ns: 1}],
            }), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        (async () => {
          openFileQuickOpen();
          const input = document.querySelector('.command-palette-input');
          input.value = 'w5k';
          input.dispatchEvent(new Event('input', {bubbles: true}));
          await waitFor(() => commandPaletteState.items.some(item => item.path === path), {description: 'contiguous Quick Open path result'});
          const row = Array.from(document.querySelectorAll('.command-palette-row')).find(node => Number(node.dataset.commandIndex) === commandPaletteState.items.findIndex(item => item.path === path));
          done({
            detailHtml: row?.querySelector('.command-palette-detail')?.innerHTML || '',
            errors: jsDebugFailureEvents('error'),
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        path,
    )
    assert metrics.get("error") is None, metrics
    assert 'notes/<mark class="fuzzy-match">w5k</mark>/2026.md' in metrics["detailHtml"], metrics
    assert metrics["errors"] == [], metrics


def test_dockview_quick_open_ranks_command_word_prefixes_before_scattered_files(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path, "?sessions=1&layout=left&tabs=left:1",
        available_agents=["claude", "codex"],
        agent_auth={'claude': {'installed': True, 'logged_in': True}, 'codex': {'installed': True, 'logged_in': True}},
    )
    wait_for_dockview(browser, min_tabs=1)
    metrics = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      (async () => {
        const waitFor = window.__yomuxTestWaitFor;
        const root = '/home/test/yolomux.dev';
        const candidates = [
          'working_empty_prompt_below_counter__claude-code-2.1.186_20260623.yaml',
          'network_escalation__codex-cli-synthetic_20260620.yaml',
          'renewal_calendar.md',
          'interrupted_what_should_claude_do_instead__claude-code-2.1.185_20260621.yaml',
          'static/vendor/pdfjs/web/images/secondaryToolbarButton-documentProperties.svg',
          'static/vendor/pdfjs/web/images/secondaryToolbarButton-scrollWrapped.svg',
          'test_browser_finder.py',
        ].map(name => ({name: name.split('/').at(-1), path: `${root}/${name}`, relative_path: name, kind: 'file', size: 1, mtime_ns: 1}));
        for (const candidate of candidates.slice(0, 2)) {
          setFileState(candidate.path, {kind: 'text', content: '', original: '', dirty: false, language: 'text'});
        }
        openFileQuickOpen();
        fileQuickOpenState.root = root;
        fileQuickOpenState.candidates = candidates;
        fileQuickOpenState.loading = false;
        const input = document.querySelector('.command-palette-input');
        const rowsFor = async query => {
          commandPaletteState.query = query;
          input.value = query;
          renderCommandPaletteResults();
          await waitFor(() => document.querySelectorAll('.command-palette-row').length === commandPaletteState.items.length
            && commandPaletteState.items.length > 0, {description: `Quick Open results for ${query}`});
          return commandPaletteState.items.map(item => ({label: item.label, category: item.category, path: item.path || ''}));
        };
        const newCode = await rowsFor('new code');
        const newClaude = await rowsFor('new clau');
        const newWithBoundary = await rowsFor('new ');
        const newWithoutBoundary = await rowsFor('new');
        const filename = await rowsFor('test_browser_fin');
        done({newCode, newClaude, newWithBoundary, newWithoutBoundary, filename, errors: jsDebugFailureEvents('error')});
      })().catch(error => done({error: String(error && error.stack || error)}));
    """)
    assert metrics.get("error") is None, metrics
    assert any(row["label"].startswith("working_empty_prompt_below_counter") for row in metrics["newCode"]), metrics
    assert any(row["label"].startswith("network_escalation") for row in metrics["newCode"]), metrics
    assert [row["label"] for row in metrics["newCode"][:2]] == [
        "File / new Codex", "File / new Codex (dangerously auto approve)",
    ], metrics
    assert metrics["newClaude"][0]["label"] == "File / new Claude", metrics
    expected_new_commands = [
        "File / new Claude", "File / new Claude (dangerously auto approve)",
        "File / new Codex", "File / new Codex (dangerously auto approve)",
    ]
    assert [row["label"] for row in metrics["newWithBoundary"][:4]] == expected_new_commands, metrics
    assert [row["label"] for row in metrics["newWithoutBoundary"][:4]] == [
        "File / new Codex", "File / new Claude",
        "File / new Codex (dangerously auto approve)", "File / new Claude (dangerously auto approve)",
    ], metrics
    assert next(index for index, row in enumerate(metrics["newWithBoundary"]) if row["label"] == "renewal_calendar.md") >= 4, metrics
    assert next(index for index, row in enumerate(metrics["newWithBoundary"]) if row["label"].startswith("network_escalation")) >= 4, metrics
    assert metrics["filename"][0]["path"] == "/home/test/yolomux.dev/test_browser_finder.py", metrics
    assert metrics["errors"] == [], metrics


def test_dockview_quick_open_matches_nested_slash_path_terms(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    path = "/home/test/vortex/notes/meetings/yo7110/2026-meeting.md"
    metrics = browser.execute_async_script(
        """
        const path = arguments[0];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), 'https://localhost');
          if (url.pathname === '/api/fs/search' || url.pathname === '/api/batch/search') {
            return new Response(JSON.stringify({
              root: '/home/test/vortex/notes',
              files: [{name: '2026-meeting.md', path, relative_path: 'meetings/yo7110/2026-meeting.md', size: 1, mtime_ns: 1}],
            }), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        (async () => {
          openFileQuickOpen();
          const input = document.querySelector('.command-palette-input');
          const visibleQueries = [];
          for (const query of ['meetings/', 'meet/', 'meet/06', 'meet/2026', 'meeti/20', '2026/meetings']) {
            input.value = query;
            input.dispatchEvent(new Event('input', {bubbles: true}));
            await waitFor(() => !fileQuickOpenState.loading
              && fileQuickOpenState.activeSearchQuery === query
              && fileQuickOpenState.candidates.some(file => file.path === path), {description: `Quick Open result for ${query}`});
            const index = commandPaletteState.items.findIndex(item => item.path === path);
            const row = Array.from(document.querySelectorAll('.command-palette-row')).find(node => Number(node.dataset.commandIndex) === index);
            if (!row || row.getBoundingClientRect().height <= 0) throw new Error(`Quick Open did not visibly render ${query}`);
            visibleQueries.push(query);
          }
          const index = commandPaletteState.items.findIndex(item => item.path === path);
          const row = Array.from(document.querySelectorAll('.command-palette-row')).find(node => Number(node.dataset.commandIndex) === index);
          done({
            visibleQueries,
            text: row?.textContent || '',
            errors: jsDebugFailureEvents('error'),
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        path,
    )
    assert metrics.get("error") is None, metrics
    assert metrics["visibleQueries"] == ["meetings/", "meet/", "meet/06", "meet/2026", "meeti/20", "2026/meetings"], metrics
    assert "2026-meeting.md" in metrics["text"], metrics
    assert metrics["errors"] == [], metrics


def test_dockview_quick_open_path_prefix_finds_entries_past_listing_limit(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    path = "/tmp/yo7110.md"
    metrics = browser.execute_async_script(
        """
        const path = arguments[0];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        const waitFor = window.__yomuxTestWaitFor;
        const requests = [];
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), 'https://localhost');
          if (url.pathname === '/api/fs/fast/list' && url.searchParams.get('path') === '/tmp') {
            const nameQuery = url.searchParams.get('name_query') || '';
            requests.push(nameQuery);
            const entries = nameQuery
              ? [{name: 'yo7110.md', kind: 'file', size: 3754, mtime_ns: 1}]
              : [{name: 'unrelated.txt', kind: 'file', size: 1, mtime_ns: 1}];
            return new Response(JSON.stringify({path: '/tmp', entries, truncated: nameQuery === '', entry_limit: 1000}), {
              status: 200,
              headers: {'Content-Type': 'application/json'},
            });
          }
          return originalFetch(input, options);
        };
        const type = async value => {
          const input = document.querySelector('.command-palette-input');
          input.value = value;
          input.dispatchEvent(new Event('input', {bubbles: true}));
          const prefix = value.slice('/tmp/'.length);
          const directory = value.endsWith('/') ? value : value.slice(0, value.lastIndexOf('/'));
          const identity = `path:${directory}\n${prefix}`;
          await waitFor(() => !fileQuickOpenState.loading && fileQuickOpenState.candidateQueryIdentity === identity, {description: `Quick Open query ${value}`});
        };
        (async () => {
          openFileQuickOpen();
          await type('/tmp/');
          await type('/tmp/yo711');
          await waitFor(() => commandPaletteState.items.some(item => item.path === path), {description: 'prefix-matched file beyond the ordinary directory listing limit'});
          const item = commandPaletteState.items.find(candidate => candidate.path === path);
          done({requests, item: item ? {label: item.label, detail: item.detail} : null, errors: jsDebugFailureEvents('error')});
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        path,
    )
    assert metrics.get("error") is None, metrics
    assert metrics["requests"] == ["", "yo711"], metrics
    assert metrics["item"] == {"label": "yo7110.md", "detail": "/tmp/yo7110.md"}, metrics
    assert metrics["errors"] == [], metrics


def test_dockview_empty_tab_strip_context_menu_uses_active_session(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    result = browser.execute_script(
        """
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
        const tabsContainer = tab?.closest('.dv-tabs-container');
        const rect = tabsContainer?.getBoundingClientRect();
        const event = new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: Math.max(rect.left + 2, rect.right - 4),
          clientY: rect.top + (rect.height / 2),
        });
        tabsContainer.dispatchEvent(event);
        const menu = document.querySelector('.session-context-menu');
        return {
          prevented: event.defaultPrevented,
          menuOpen: Boolean(menu),
          labels: Array.from(menu?.querySelectorAll('button') || []).map(button => button.textContent.trim()),
        };
        """
    )
    assert result["prevented"] is True, result
    assert result["menuOpen"] is True, result
    assert any(label.startswith("Pin Tab") for label in result["labels"]), result
    assert "Rename tmux session '1'" in result["labels"], result
    assert "Transcript for session '1'" in result["labels"], result
    assert "Kill tmux session '1'" in result["labels"], result


def test_dockview_tab_view_actions_are_not_checkbox_controls(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    result = browser.execute_script(
        """
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
        const rect = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.bottom),
        }));
        return [...document.querySelectorAll('.session-context-menu button')]
          .filter(button => /^(Transcript|YO!Summary|Event log) for session/.test(button.textContent.trim()))
          .map(button => ({
            label: button.textContent.trim(),
            role: button.getAttribute('role'),
            checked: button.getAttribute('aria-checked'),
            checkbox: Boolean(button.querySelector('.context-menu-check')),
            icon: button.querySelector('.file-context-menu-icon-svg')?.dataset.menuIcon || '',
          }));
        """
    )
    assert [row["label"].split(" for session")[0] for row in result] == ["Transcript", "YO!Summary", "Event log"], result
    assert all(row["role"] == "menuitem" and row["checked"] is None and row["checkbox"] is False for row in result), result
    assert [row["icon"] for row in result] == ["transcript", "summary", "event"], result


def test_dockview_editor_and_differ_tabs_close_from_right_click_menu(browser, tmp_path):
    path = "/home/test/yolomux.dev/CONTEXT-CLOSE.md"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1,differ",
        sessions=["1"],
        fs_entries={"/home/test/yolomux.dev": [{"name": "CONTEXT-CLOSE.md", "kind": "file"}]},
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const path = arguments[0];
        const waitFor = window.__yomuxTestWaitFor;
        const rightClick = tab => {
          const rect = tab.getBoundingClientRect();
          const event = new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true,
            clientX: Math.round(rect.left + rect.width / 2),
            clientY: Math.round(rect.bottom),
          });
          tab.dispatchEvent(event);
          return {prevented: event.defaultPrevented, labels: Array.from(document.querySelectorAll('.session-context-menu button')).map(button => button.textContent.trim())};
        };
        (async () => {
          let tab = document.querySelector('.dockview-pane-tab[data-pane-tab="__differ__"]');
          if (!tab) throw new Error('Differ tab is missing');
          const differMenu = rightClick(tab);
          const differClose = Array.from(document.querySelectorAll('.session-context-menu button')).find(button => button.textContent.trim() === 'Close');
          if (!differClose) throw new Error(`Differ close action missing: ${JSON.stringify(differMenu)}`);
          differClose.click();
          await waitFor(() => !itemInLayout(differItemId), {description: 'Differ closed from tab context menu'});

          const originalFetch = window.fetch.bind(window);
          window.fetch = async (input, init = {}) => {
            const url = new URL(String(input), 'https://localhost');
            if (url.pathname === '/api/fs/read') {
              return new Response(JSON.stringify({path, content: 'original source\\n', size: 15, mtime: 1, mtime_ns: 1, realpath: path, file_id: 'context-close:1', git_tracked: false, git_history: [], git_has_history: false}), {status: 200, headers: {'Content-Type': 'application/json'}});
            }
            return originalFetch(input, init);
          };
          fileEditorAutosaveEnabled = false;
          const fileItem = await openFileInEditor(path, {name: 'CONTEXT-CLOSE.md'}, {userInitiated: true, viewMode: 'edit'});
          await waitFor(() => document.querySelector(`.dockview-pane-tab[data-pane-tab="${CSS.escape(fileItem)}"]`), {description: 'editor tab rendered'});
          const view = await waitFor(() => panelNodes.get(fileItem)?._cmView, {description: 'editor view ready'});
          view.dispatch({changes: {from: 0, insert: 'unsaved edit '}});
          await waitFor(() => fileState.get(path)?.dirty, {description: 'unsaved editor content'});
          document.querySelector(`.dockview-pane-tab[data-pane-tab="${CSS.escape(fileItem)}"] [data-pane-tab-close]`).click();
          const dialog = await waitFor(() => document.querySelector('.file-editor-close-dialog'), {description: 'tab X opens dirty-file confirmation'});
          const tabDialogText = dialog.textContent;
          dialog.querySelector('[data-dialog-action="cancel"]').click();
          await waitFor(() => !dialog.isConnected, {description: 'cancelled tab close'});
          if (!itemInLayout(fileItem) || !fileState.get(path)?.dirty) throw new Error('Cancelled tab close lost editor state');
          tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${CSS.escape(fileItem)}"]`);
          const editorMenu = rightClick(tab);
          const editorClose = Array.from(document.querySelectorAll('.session-context-menu button')).find(button => button.textContent.trim().startsWith('Close '));
          if (!editorClose) throw new Error(`Editor close action missing: ${JSON.stringify(editorMenu)}`);
          editorClose.click();
          const menuDialog = await waitFor(() => document.querySelector('.file-editor-close-dialog'), {description: 'right-click opens dirty-file confirmation'});
          if (menuDialog.textContent !== tabDialogText) throw new Error('Tab X and menu use different close confirmations');
          menuDialog.querySelector('[data-dialog-action="discard"]').click();
          await waitFor(() => !itemInLayout(fileItem), {description: 'editor closed from tab context menu'});
          done({differMenu, editorMenu, differClosed: !itemInLayout(differItemId), editorClosed: !itemInLayout(fileItem)});
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        path,
    )
    assert result.get("error") is None, result
    assert result["differMenu"]["prevented"] is True, result
    assert "Close" in result["differMenu"]["labels"], result
    assert result["editorMenu"]["prevented"] is True, result
    assert any(label.startswith("Close ") for label in result["editorMenu"]["labels"]), result
    assert result["differClosed"] is True, result
    assert result["editorClosed"] is True, result


def test_dockview_editor_tab_menu_uses_finder_actions_and_delete_closes_tab(browser, tmp_path):
    path = "/home/test/yolomux.dev/TAB-CONTEXT-MENU.md"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        fs_entries={"/home/test/yolomux.dev": [{"name": "TAB-CONTEXT-MENU.md", "kind": "file"}]},
    )
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const path = arguments[0];
        const waitFor = window.__yomuxTestWaitFor;
        const originalFetch = window.fetch.bind(window);
        const originalConfirm = window.confirm;
        window.confirm = () => true;
        window.fetch = async (input, init = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/read') {
            return new Response(JSON.stringify({path, content: '# Context menu\\n', size: 14, mtime: 1, mtime_ns: 1, realpath: path, file_id: 'tab-context:1', git_tracked: false, git_history: [], git_has_history: false}), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          if (url.pathname === '/api/fs/delete') {
            return new Response(JSON.stringify({path: JSON.parse(init.body || '{}').path}), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, init);
        };
        (async () => {
          const item = await openFileInEditor(path, {name: 'TAB-CONTEXT-MENU.md'}, {userInitiated: true});
          const selector = `.dockview-pane-tab[data-pane-tab="${CSS.escape(item)}"]`;
          let tab = await waitFor(() => document.querySelector(selector), {description: 'editor tab rendered'});
          const rect = tab.getBoundingClientRect();
          const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.bottom});
          tab.dispatchEvent(event);
          const menu = await waitFor(() => document.querySelector('.session-context-menu'), {description: 'editor tab menu opened'});
          const labels = [...menu.querySelectorAll('button')].map(button => button.textContent.trim());
          const required = ['Get Info', 'Rename', 'Copy relative path', 'Copy full path', 'Copy image', 'Download', 'Delete'];
          const deleteButton = [...menu.querySelectorAll('button')].find(button => button.textContent.trim() === 'Delete');
          if (!deleteButton) throw new Error(`Editor tab Delete action missing: ${JSON.stringify(labels)}`);
          deleteButton.click();
          await waitFor(() => !itemInLayout(item) && !document.querySelector(selector), {description: 'deleted editor tab closed'});
          window.fetch = originalFetch;
          window.confirm = originalConfirm;
          done({prevented: event.defaultPrevented, labels, required, closed: !itemInLayout(item), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        })().catch(error => {
          window.fetch = originalFetch;
          window.confirm = originalConfirm;
          done({error: String(error && error.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        });
        """,
        path,
    )
    assert result.get("error") is None, result
    assert result["prevented"] is True, result
    assert all(label in result["labels"] for label in result["required"]), result
    assert not any("Edit in new tab" in label or "Preview in new tab" in label or "index" in label.lower() for label in result["labels"]), result
    assert result["closed"] is True, result
    assert result["errors"] == [] and result["rejections"] == [], result


def test_dockview_empty_pane_close_removes_only_selected_placeholder(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        const slots = emptyLayoutSlots();
        slots.left = paneStateWithTabs(['1'], '1');
        slots.rightTop = emptyPlaceholderPaneState();
        slots.rightMiddle = emptyPlaceholderPaneState();
        slots.rightBottom = emptyPlaceholderPaneState();
        slots[layoutTreeKey] = splitNode(
          'row',
          leafNode('left'),
          splitNode('column', leafNode('rightTop'), splitNode('column', leafNode('rightMiddle'), leafNode('rightBottom'), 50), 33),
          50,
        );
        applyLayoutSlots(slots, {focusSession: '1', preservePlaceholderSlots: true, prune: false});
        const timeout = setTimeout(() => done({timeout: true, tree: layoutSlots[layoutTreeKey]}), 4000);
        const waitForPlaceholders = () => {
          const panes = Array.from(document.querySelectorAll('.empty-pane-panel'));
          const controls = Array.from(document.querySelectorAll('.empty-pane-panel [data-empty-pane-close]:not(:disabled)'));
          if (panes.length !== 3 || controls.length !== 3) return requestAnimationFrame(waitForPlaceholders);
          const middle = panes.find(panel => panel.dataset.slot === 'rightMiddle');
          const terminal = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview');
          if (!middle || !terminal) return requestAnimationFrame(waitForPlaceholders);
          const before = {
            middle: middle.getBoundingClientRect(),
            middleFill: middle.querySelector('.empty-pane-fill')?.getBoundingClientRect(),
            middleClose: middle.querySelector('[data-empty-pane-close]')?.getBoundingClientRect(),
            middleCloseCount: middle.querySelectorAll('[data-empty-pane-close]:not(:disabled)').length,
            terminal: terminal.getBoundingClientRect(),
            closeLabels: controls.map(button => button.textContent.trim()),
          };
          middle.querySelector('[data-empty-pane-close]')?.click();
            const waitForClose = () => {
              const remaining = Array.from(document.querySelectorAll('.empty-pane-panel'));
              const remainingSlots = remaining.map(panel => panel.dataset.slot).sort();
              const terminalAfter = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview');
              const terminalRect = terminalAfter?.getBoundingClientRect();
              if (remaining.length !== 2 || remainingSlots.includes('rightMiddle') || !terminalRect || terminalRect.width <= 100 || terminalRect.height <= 100) return requestAnimationFrame(waitForClose);
            clearTimeout(timeout);
            const finalSlots = layoutLeafSlots(layoutSlots[layoutTreeKey]);
            const last = emptyPlaceholderLayoutSlots('last');
            applyLayoutSlots(last, {preservePlaceholderSlots: true, prune: false});
            requestAnimationFrame(() => {
              const lastPane = document.querySelector('.empty-pane-panel');
              done({
                before,
                remainingSlots,
                finalSlots,
                terminalAfter: terminalRect,
                lastPaneHasClose: Boolean(lastPane?.querySelector('[data-empty-pane-close]:not(:disabled)')),
                lastPaneCloseResult: closeEmptyPaneFromLayout('last'),
                lastSlots: layoutLeafSlots(layoutSlots[layoutTreeKey]),
              });
            });
          };
          waitForClose();
        };
        waitForPlaceholders();
        """
    )
    assert result.get("timeout") is not True, result
    assert result["remainingSlots"] == ["rightBottom", "rightTop"], result
    assert result["finalSlots"] == ["left", "rightTop", "rightBottom"], result
    assert result["before"]["closeLabels"] == ["Close pane"] * 3, result
    assert result["before"]["middleCloseCount"] == 1, result
    assert result["before"]["middle"]["height"] > 80, result
    assert result["before"]["middleClose"]["top"] >= result["before"]["middle"]["top"], result
    assert result["before"]["middleClose"]["right"] <= result["before"]["middle"]["right"], result
    assert result["terminalAfter"]["width"] > 100 and result["terminalAfter"]["height"] > 100, result
    assert result["lastPaneHasClose"] is False and result["lastPaneCloseResult"] is False, result


def test_dockview_empty_pane_add_tab_opens_file_quick_open_for_that_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        const slots = emptyLayoutSlots();
        slots.left = paneStateWithTabs(['1'], '1');
        slots.right = emptyPlaceholderPaneState();
        slots[layoutTreeKey] = splitNode('row', leafNode('left'), leafNode('right'), 50);
        applyLayoutSlots(slots, {preservePlaceholderSlots: true, prune: false});
        const poll = () => {
          const add = document.querySelector('.empty-pane-panel[data-slot="right"] .empty-pane-add');
          if (!add) return requestAnimationFrame(poll);
          add.click();
          requestAnimationFrame(() => {
            const palette = document.querySelector('.command-palette-dialog');
            done({
              mode: commandPaletteMode,
              targetSlot: commandPaletteState.targetSlot,
              open: Boolean(palette && !palette.closest('.command-palette')?.hidden),
              title: add.title,
              ariaLabel: add.getAttribute('aria-label'),
              firstGroups: Array.from(palette?.querySelectorAll('.command-palette-group') || []).slice(0, 4).map(node => node.textContent.trim()),
            });
          });
        };
        poll();
        """
    )
    assert result["mode"] == "files" and result["targetSlot"] == "right", result
    assert result["open"] is True, result
    assert "P" in result["title"] and "Shift" not in result["title"] and result["ariaLabel"] == "Quick open", result


def test_dockview_advanced_tabber_keeps_toolbar_and_flat_rows(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@34(left,right)&tabs=left:tabber;right:1",
        sessions=["1"],
        transcript_sessions={
            "1": {
                "current_path": "/repo/tabber",
                "git_root": "/repo/tabber",
                "panes": [{"window": "0", "pane": "0", "window_name": "codex", "process_label": "codex", "window_active": True, "active": True}],
            },
        },
    )
    wait_for_dockview(browser, min_tabs=1)
    browser.execute_async_script("const done = arguments[0]; setTabberMode('advanced'); dockviewActivateUserTerminalTab(tabberItemId); requestAnimationFrame(() => requestAnimationFrame(() => done(true))); ")
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        let panel = document.querySelector('.file-explorer-panel[data-file-explorer-view="tabber"]');
        const wait = () => {
          const toolbar = panel?.querySelector('.tabber-toolbar');
          const lookback = toolbar?.querySelector('[data-tabber-lookback]');
          const sort = toolbar?.querySelector('[data-file-explorer-tree-sort]');
          const dates = toolbar?.querySelector('[data-file-explorer-tree-dates]');
          if (!toolbar || !lookback || !sort || !dates) return requestAnimationFrame(wait);
          tabberActivityPayload = {activity: {'1': {active_recency_ts: 100}}, agents: [], agent_windows: {}};
          transcriptMetadataState.payload.sessions['1'] = {
            panes: [{window: '0', pane: '0', window_name: 'codex', process_label: 'codex', window_active: true, active: true}],
          };
          refreshTabberPanels();
          panel = document.querySelector('.file-explorer-panel[data-file-explorer-view="tabber"]');
              let currentToolbar = panel.querySelector('.tabber-toolbar');
              let currentLookback = currentToolbar.querySelector('[data-tabber-lookback]');
              currentLookback.value = '48';
              currentLookback.dispatchEvent(new Event('change', {bubbles: true}));
              panel = document.querySelector('.file-explorer-panel[data-file-explorer-view="tabber"]');
              currentToolbar = panel.querySelector('.tabber-toolbar');
              const currentSort = currentToolbar.querySelector('[data-file-explorer-tree-sort]');
              const sortOptions = Array.from(currentSort.options).map(option => option.text);
              const sortWidth = currentSort.getBoundingClientRect().width;
              const sortMetrics = {select: currentSort.getBoundingClientRect().toJSON(), toolbar: currentToolbar.getBoundingClientRect().toJSON(),
                panel: panel.getBoundingClientRect().toJSON(), display: getComputedStyle(currentSort).display,
                visibility: getComputedStyle(currentSort).visibility, cssWidth: getComputedStyle(currentSort).width,
                parentDisplay: getComputedStyle(currentSort.parentElement).display};
          const rowData = Array.from(panel.querySelectorAll('.file-tree-row[data-tabber-type]')).map(row => ({
            type: row.dataset.tabberType,
            kind: row.dataset.kind,
            disclosure: Boolean(row.querySelector(':scope > .file-tree-icon.ui-disclosure-triangle')),
            primary: Boolean(row.querySelector('.tabber-normal-primary')),
            description: Boolean(row.querySelector('.tabber-normal-description')),
          }));
          done({
            lookback: tabberSessionFileLookbackHours,
            sort: currentSort.value,
            sortOptions,
                sortWidth,
                sortMetrics,
            dates: fileExplorerTreeDateModeForView('tabber'),
            settings: JSON.parse(JSON.stringify(fileExplorerViewSettings)),
            expandCollapseControls: currentToolbar.querySelectorAll('[data-file-tree-expand-collapse-all], [data-file-tree-expand-all], [data-file-tree-collapse-all]').length,
            rowData,
            panelView: panel.dataset.fileExplorerView,
          });
        };
        wait();
        """
    )
    assert result["lookback"] == 48, result
    assert result["sort"] in {"az", "za", "newest", "oldest"}, result
    assert result["sortWidth"] > 0 and len(result["sortOptions"]) >= 4, result
    assert result["panelView"] == "tabber", result
    assert result["expandCollapseControls"] == 0, result
    assert result["rowData"] and all(row["kind"] != "dir" and not row["disclosure"] for row in result["rowData"]), result
    assert all(row["primary"] and row["description"] for row in result["rowData"]), result


def test_dockview_tab_actions_preserve_target_focus_and_readable_description(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_script(
        """
        activatePaneTab('left', '1');
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const rect = tab.getBoundingClientRect();
        const event = new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.bottom),
        });
        tab.dispatchEvent(event);
        const menu = document.querySelector('.session-context-menu');
        const menuWidth = menu?.getBoundingClientRect().width || 0;
        const initial = Array.from(menu?.querySelectorAll('button') || []).map(button => button.textContent.trim());
        const actionIcons = Array.from(menu?.querySelectorAll('button:not(.tab-split-action)') || []).map(button => ({
          label: button.textContent.trim(),
          icon: button.querySelector('.file-context-menu-icon-svg')?.dataset.menuIcon || '',
          leadingIcon: Boolean(button.querySelector('.context-menu-icon')),
          actionIconCenter: (() => {
            const container = button.querySelector('.context-menu-icon');
            const icon = Array.from(container?.children || []).find(child => !child.classList.contains('context-menu-check'));
            const iconRect = icon?.getBoundingClientRect();
            return iconRect ? iconRect.left + iconRect.width / 2 : 0;
          })(),
          checked: button.getAttribute('aria-checked'),
          danger: button.classList.contains('danger'),
          labelLeft: button.querySelector('.context-menu-label')?.getBoundingClientRect().left || 0,
        }));
        const description = menu?.querySelector('.tab-action-description')?.textContent.trim() || '';
        const descriptionNode = menu?.querySelector('.tab-action-description');
        const descriptionStyle = descriptionNode ? (() => {
          const style = getComputedStyle(descriptionNode);
          return {whiteSpace: style.whiteSpace, textOverflow: style.textOverflow, overflow: style.overflow};
        })() : null;
        const menuRow = menu?.querySelector('button:not(.tab-split-action) .context-menu-line');
        const menuIcon = menu?.querySelector('button:not(.tab-split-action) .context-menu-icon');
        const menuFontSize = menuRow ? parseFloat(getComputedStyle(menuRow.closest('button')).fontSize) : 0;
        const iconColumnWidth = menuRow ? parseFloat(getComputedStyle(menuRow).gridTemplateColumns) : 0;
        const menuIconWidth = menuIcon?.getBoundingClientRect().width || 0;
        const button = menuRow?.closest('button');
        const originalButtonFontSize = button?.style.fontSize || '';
        if (button) button.style.fontSize = `${menuFontSize * 1.5}px`;
        const enlargedIconColumnWidth = menuRow ? parseFloat(getComputedStyle(menuRow).gridTemplateColumns) : 0;
        if (button) button.style.fontSize = originalButtonFontSize;
        const label = descriptionNode?.querySelector('.context-menu-label');
        const labelFits = label ? label.scrollWidth <= label.clientWidth + 1 : false;
        descriptionNode?.click();
        const detailPopover = document.querySelector('.tab-description-popover');
        const descriptionOpensDetail = Boolean(
          !document.querySelector('.session-context-menu')
          && detailPopover?.classList.contains('popover-open')
          && detailPopover?.textContent?.trim()
        );
        focusTerminalFromUserAction('2');
        const detailClosesOnTerminalEngagement = !detailPopover?.isConnected;
        const keyEvent = new KeyboardEvent('keydown', {bubbles: true, cancelable: true, key: 'F10', shiftKey: true});
        tab.dispatchEvent(keyEvent);
        const keyboardMenu = document.querySelector('.session-context-menu');
        return {
          prevented: event.defaultPrevented,
          keyboardPrevented: keyEvent.defaultPrevented,
          active: activeItemForSide('left'),
          initial,
          iconRows: menu?.classList.contains('context-menu-icon-rows') === true,
          actionIcons,
          menuWidth,
          description,
          descriptionStyle,
          menuFontSize,
          iconColumnWidth,
          menuIconWidth,
          enlargedIconColumnWidth,
          labelFits,
          viewportWidth: innerWidth,
          descriptionTag: descriptionNode?.tagName || '',
          descriptionOpensDetail,
          detailClosesOnTerminalEngagement,
          directionalLabels: Array.from(keyboardMenu?.querySelectorAll('.tab-split-action') || []).map(button => button.getAttribute('aria-label') || ''),
          directionalGeometry: Array.from(keyboardMenu?.querySelectorAll('.tab-split-actions') || []).map(group => ({
            title: (() => { const rect = group.querySelector('.tab-directional-actions-title')?.getBoundingClientRect(); return {left: rect?.left || 0, right: rect?.right || 0, top: rect?.top || 0, bottom: rect?.bottom || 0}; })(),
            actions: Object.fromEntries(Array.from(group.querySelectorAll('.tab-split-action')).map(button => {
              const rect = button.getBoundingClientRect();
              const icon = button.querySelector('.tab-directional-action-icon');
              const iconRect = icon?.getBoundingClientRect();
              const iconStyle = icon ? getComputedStyle(icon) : null;
              const paneStyle = icon ? getComputedStyle(icon, '::after') : null;
              return [button.dataset.direction, {
                iconClass: icon?.className || '',
                iconWidth: iconRect?.width || 0,
                iconHeight: iconRect?.height || 0,
                iconBorderWidth: iconStyle?.borderTopWidth || '',
                iconBorderRadius: iconStyle?.borderTopLeftRadius || '',
                paneBorderRadius: paneStyle?.borderTopLeftRadius || '',
                left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
              }];
            })),
          })),
          keyboardDescription: keyboardMenu?.querySelector('.tab-action-description')?.textContent.trim() || '',
        };
        """
    )
    assert result["prevented"] is True, result
    assert result["keyboardPrevented"] is True and result["keyboardDescription"].startswith("More desc: 2"), result
    assert result["active"] == "1", result
    assert result["description"].startswith("More desc: 2"), result
    description_index = result["initial"].index(result["description"])
    expand_label = next((label for label in result["initial"] if label in {"Expand pane", "Restore pane"}), None)
    if expand_label:
        expand_index = result["initial"].index(expand_label)
        assert expand_index == description_index + 1, result
        rename_index = next(index for index, label in enumerate(result["initial"]) if label.startswith("Rename tmux session"))
        assert rename_index == expand_index - 1, result
    assert result["iconRows"] is True, result
    description_action = next(action for action in result["actionIcons"] if action["label"].startswith("More desc:"))
    rename_action = next(action for action in result["actionIcons"] if action["label"].startswith("Rename tmux session"))
    assert description_action["icon"] == "info", result
    assert rename_action["icon"] == "rename", result
    label_positions = [action["labelLeft"] for action in result["actionIcons"] if action["labelLeft"]]
    assert max(label_positions) - min(label_positions) <= 1, result
    icon_centers = [action["actionIconCenter"] for action in result["actionIcons"] if action["actionIconCenter"]]
    assert max(icon_centers) - min(icon_centers) <= 1, result
    kill_action = next(action for action in result["actionIcons"] if action["label"].startswith("Kill tmux session"))
    assert kill_action["danger"] is True and kill_action["icon"] == "delete", result
    assert all(action["leadingIcon"] for action in result["actionIcons"]), result
    assert 0 < result["menuWidth"] <= result["viewportWidth"], result
    assert result["iconColumnWidth"] / result["menuFontSize"] < 3, result
    assert result["menuIconWidth"] / result["menuFontSize"] < 2.5, result
    assert abs(result["enlargedIconColumnWidth"] / result["iconColumnWidth"] - 1.5) < 0.05, result
    assert result["labelFits"] is True, result
    assert result["descriptionTag"] == "BUTTON" and result["descriptionOpensDetail"] is True, result
    assert result["detailClosesOnTerminalEngagement"] is True, result
    assert result["descriptionStyle"] == {"whiteSpace": "normal", "textOverflow": "clip", "overflow": "visible"}, result
    assert "details" not in result["initial"], result
    hover_point = browser.execute_script("const rect=document.querySelector('.session-context-menu .tab-action-description').getBoundingClientRect(); return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};")
    browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": hover_point["x"], "y": hover_point["y"]})
    hover_color = browser.execute_script("return getComputedStyle(document.querySelector('.session-context-menu .tab-action-description')).color")
    assert hover_color == "rgb(231, 236, 243)", f"Info Description hover must retain readable chrome text, got {hover_color}"
    assert all(f"Split {zone}" in result["directionalLabels"] for zone in ("left", "right", "top", "bottom")), result
    assert all(f"Swap {zone}" in result["directionalLabels"] for zone in ("left", "right", "top", "bottom")), result
    assert len(result["directionalGeometry"]) == 2, result
    for geometry in result["directionalGeometry"]:
        assert geometry["title"]["bottom"] <= min(geometry["actions"][zone]["top"] for zone in ("left", "right", "top", "bottom")), geometry
        for zone in ("left", "right", "top", "bottom"):
            assert f"tab-directional-action-icon--{zone}" in geometry["actions"][zone]["iconClass"], geometry
            assert geometry["actions"][zone]["iconWidth"] > geometry["actions"][zone]["iconHeight"] > 0, geometry
            assert geometry["actions"][zone]["iconBorderWidth"] == "2px", geometry
            assert geometry["actions"][zone]["iconBorderRadius"] == "4px", geometry
            assert geometry["actions"][zone]["paneBorderRadius"] == "2px", geometry
        assert max(geometry["actions"][zone]["top"] for zone in ("left", "right", "top", "bottom")) - min(geometry["actions"][zone]["top"] for zone in ("left", "right", "top", "bottom")) <= 1, geometry
        assert geometry["actions"]["left"]["left"] < geometry["actions"]["right"]["left"] < geometry["actions"]["top"]["left"] < geometry["actions"]["bottom"]["left"], geometry


def test_dockview_tab_rename_sits_before_expand_with_finder_style_rows(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_script(
        """
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const rect = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.bottom),
        }));
        const menu = document.querySelector('.session-context-menu');
        const buttons = Array.from(menu.querySelectorAll('button'));
        const labels = buttons.map(button => button.textContent.trim());
        const action = label => buttons.find(button => button.textContent.trim() === label);
        const rename = buttons.find(button => button.textContent.trim().startsWith('Rename tmux session'));
        const expand = action('Expand pane');
        const kill = buttons.find(button => button.textContent.trim().startsWith('Kill tmux session'));
        return {
          labels,
          sharedRows: menu.classList.contains('context-menu-icon-rows'),
          renameIcon: rename?.querySelector('.file-context-menu-icon-svg')?.dataset.menuIcon || '',
          expandIcon: expand?.querySelector('.file-context-menu-icon-svg')?.dataset.menuIcon || '',
          killIcon: kill?.querySelector('.file-context-menu-icon-svg')?.dataset.menuIcon || '',
          killDanger: kill?.classList.contains('danger') === true,
        };
        """
    )
    rename_index = next(index for index, label in enumerate(result["labels"]) if label.startswith("Rename tmux session"))
    assert result["labels"][rename_index + 1] == "Expand pane", result
    assert result["sharedRows"] is True, result
    assert result["renameIcon"] == "rename", result
    assert result["expandIcon"] == "expand", result
    assert result["killIcon"] == "delete" and result["killDanger"] is True, result


def test_dockview_touch_long_press_opens_sheet_without_activating_tab(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    with trusted_touch_emulation(browser):
        browser.execute_script("activatePaneTab('left', '1');")
        # A trusted CDP long-press (not a synthetic PointerEvent) opens the action sheet; the
        # shared helper re-resolves the tab and asserts the pointerdown is a trusted touch.
        trusted_touch_long_press(
            browser,
            '.dockview-pane-tab[data-pane-tab="2"]',
            until=lambda driver: driver.execute_script(
                "return Boolean(document.querySelector('.session-context-menu')?.classList.contains('tab-action-sheet'));"
            ),
        )
        result = browser.execute_script(
            """
            const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
            const rect = tab.getBoundingClientRect();
            const menu = document.querySelector('.session-context-menu');
            const sheetRect = menu?.getBoundingClientRect();
            return {
              active: activeItemForSide('left'),
              sheet: menu?.classList.contains('tab-action-sheet') === true,
              description: menu?.querySelector('.tab-action-description')?.textContent.trim() || '',
              sheetWidth: sheetRect?.width || 0,
              viewportWidth: innerWidth,
              tabBottom: rect.bottom,
              sheetTop: sheetRect?.top || 0,
              viewportHeight: window.innerHeight,
            };
            """
        )
    assert result["active"] == "1", result
    assert result["sheet"] is True and result["description"].startswith("More desc: 2"), result
    assert 0 < result["sheetWidth"] <= result["viewportWidth"], result
    assert result["sheetTop"] >= result["tabBottom"] and result["sheetTop"] - result["tabBottom"] <= 12, result


def test_ipad_touch_long_press_split_action_creates_a_wide_local_pane_and_is_absent_narrow(browser, tmp_path):
    ipad_user_agent = "Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1"
    split_right = '.session-context-menu .tab-move-action[aria-label="Split right"]'

    def open_action_sheet(width):
        browser.execute_cdp_cmd(
            "Emulation.setDeviceMetricsOverride",
            {"width": width, "height": 884, "deviceScaleFactor": 1, "mobile": False},
        )
        browser.execute_script("dispatchEvent(new Event('resize'))")
        wait_for_dockview(browser, min_tabs=2)
        trusted_touch_long_press(
            browser,
            '.dockview-pane-tab[data-pane-tab="2"]',
            until=lambda driver: driver.execute_script(
                "return Boolean(document.querySelector('.session-context-menu')?.classList.contains('tab-action-sheet'));"
            ),
            timeout=2,
        )

    with trusted_touch_emulation(browser, user_agent=ipad_user_agent):
        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=1,2&layout=left&tabs=left:1,2",
            sessions=["1", "2"],
            grid_width=1366,
            grid_height=700,
        )
        open_action_sheet(1366)
        # Re-resolve the split action from the live sheet by selector each time instead of
        # holding a Selenium WebElement that a legitimate sheet repaint would turn stale.
        wait_for_dockview_pointer_target(browser, split_right)
        assert browser.execute_script("return document.querySelector(arguments[0])?.disabled === false;", split_right)
        browser.execute_script("document.querySelector(arguments[0]).click();", split_right)
        wide = WebDriverWait(browser, 3).until(
            lambda driver: driver.execute_script(
                """
                const tree = layoutSlots[layoutTreeKey];
                return tree?.split === 'row' && slotForItem('2') !== 'left'
                  ? {tree, slot: slotForItem('2'), single: narrowSingleColumnMode()}
                  : false;
                """
            )
        )
        assert wide["single"] is False, wide

        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=1,2&layout=left&tabs=left:1,2",
            sessions=["1", "2"],
            grid_width=590,
            grid_height=700,
        )
        open_action_sheet(590)
        narrow = browser.execute_script(
            """
            const menu = document.querySelector('.session-context-menu');
            return {
              single: narrowSingleColumnMode(),
              splitButtons: menu?.querySelectorAll('.tab-split-action').length || 0,
              splitRight: Array.from(menu?.querySelectorAll('button') || []).some(button => button.getAttribute('aria-label') === 'Split right'),
            };
            """,
        )
        assert narrow == {"single": True, "splitButtons": 0, "splitRight": False}, narrow


def test_dockview_touch_tap_cancels_long_press_after_tab_activation(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const rect = tab.getBoundingClientRect();
        const touch = {bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 29, button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
        tab.dispatchEvent(new PointerEvent('pointerdown', touch));
        activatePaneTab('left', '2');
        document.dispatchEvent(new PointerEvent('pointerup', touch));
        setTimeout(() => done({active: activeItemForSide('left'), sheet: document.querySelector('.tab-action-sheet') !== null}), tabTouchLongPressDelayMs + 80);
        """
    )
    assert result == {"active": "2", "sheet": False}, result


def test_dockview_touch_tab_drag_cancels_long_press_sheet(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const rect = tab.getBoundingClientRect();
        const base = {bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 18, button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
        tab.dispatchEvent(new PointerEvent('pointerdown', base));
        tab.dispatchEvent(new PointerEvent('pointermove', {...base, clientX: base.clientX + tabTouchLongPressMoveThresholdPx + 2}));
        setTimeout(() => done({sheet: document.querySelector('.tab-action-sheet') !== null}), tabTouchLongPressDelayMs + 80);
        """
    )
    assert result["sheet"] is False, result


def test_dockview_tab_action_move_creates_a_local_split_for_the_pressed_tmux_tab(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const rect = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.bottom}));
        const action = Array.from(document.querySelectorAll('.tab-move-action')).find(button => button.getAttribute('aria-label') === 'Split left');
        action?.click();
        const wait = () => {
          const oneSlot = slotForItem('1');
          const twoSlot = slotForItem('2');
          if (!oneSlot || !twoSlot || oneSlot === twoSlot) return requestAnimationFrame(wait);
          const one = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview')?.getBoundingClientRect();
          const two = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]')?.closest('.dv-groupview')?.getBoundingClientRect();
          done({oneSlot, twoSlot, oneLeft: one?.left, twoLeft: two?.left, tree: layoutSlots[layoutTreeKey]});
        };
        wait();
        """
    )
    assert result["oneSlot"] != result["twoSlot"], result
    assert result["twoLeft"] < result["oneLeft"], result
    assert result["tree"]["split"] == "row", result


def test_dockview_tab_action_move_and_swap_use_the_directional_neighbor(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2",
        sessions=["1", "2"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=2)
    moved = browser.execute_async_script(
        """
        const done = arguments[0];
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
        const rect = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.bottom}));
        Array.from(document.querySelectorAll('.tab-move-action')).find(button => button.getAttribute('aria-label') === 'Move right')?.click();
        const wait = () => {
          if (slotForItem('1') !== 'right' || !paneIsPlaceholder('left')) return requestAnimationFrame(wait);
          done({left: paneStateForLayoutSlot('left'), right: paneStateForLayoutSlot('right'), tree: layoutSlots[layoutTreeKey]});
        };
        wait();
        """
    )
    assert moved["left"]["placeholder"] is True, moved
    assert moved["right"]["tabs"] == ["1", "2"], moved
    assert moved["tree"]["split"] == "row", moved

    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2",
        sessions=["1", "2"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=2)
    swapped = browser.execute_async_script(
        """
        const done = arguments[0];
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
        const rect = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.bottom}));
        Array.from(document.querySelectorAll('.tab-swap-action')).find(button => button.getAttribute('aria-label') === 'Swap right')?.click();
        const wait = () => {
          const left = paneStateForLayoutSlot('left');
          const right = paneStateForLayoutSlot('right');
          if (left.tabs?.[0] !== '2' || right.tabs?.[0] !== '1') return requestAnimationFrame(wait);
          done({left, right, tree: layoutSlots[layoutTreeKey]});
        };
        wait();
        """
    )
    assert swapped["left"]["tabs"] == ["2"], swapped
    assert swapped["right"]["tabs"] == ["1"], swapped
    assert swapped["tree"]["split"] == "row", swapped


def test_dockview_tab_action_splits_inside_docked_finder_content(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@30(left,content)&tabs=left:files;content:1",
        sessions=["1"],
        grid_width=1400,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
        const rect = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.bottom}));
        const moveLeft = Array.from(document.querySelectorAll('.tab-move-action')).find(button => button.getAttribute('aria-label') === 'Split left');
        const moveRight = Array.from(document.querySelectorAll('.tab-move-action')).find(button => button.getAttribute('aria-label') === 'Split right');
        const enabled = {left: moveLeft?.disabled === false, right: moveRight?.disabled === false};
        moveLeft?.click();
        const finish = () => {
          const empty = document.querySelector('.empty-pane-panel')?.getBoundingClientRect();
          const finder = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]')?.closest('.dv-groupview')?.getBoundingClientRect();
          const terminal = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview')?.getBoundingClientRect();
          if (!empty || !finder || !terminal) return requestAnimationFrame(finish);
          done({enabled, empty, finder, terminal, tree: layoutSlots[layoutTreeKey]});
        };
        finish();
        """
    )
    assert result["enabled"] == {"left": True, "right": True}, result
    assert result["empty"]["width"] > 100 and result["empty"]["height"] > 100, result
    assert result["finder"]["right"] <= result["terminal"]["left"] + 2, result
    assert result["terminal"]["right"] <= result["empty"]["left"] + 2, result


def test_dockview_tab_action_vertical_move_splits_only_the_selected_leaf(browser, tmp_path):
    for zone in ("top", "bottom"):
        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2",
            sessions=["1", "2"],
            grid_width=1200,
            grid_height=700,
        )
        wait_for_dockview(browser, min_tabs=2)
        result = browser.execute_async_script(
            """
            const zone = arguments[0];
            const done = arguments[arguments.length - 1];
            let settled = false;
            const finish = value => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              done(value);
            };
            const sourceSlot = slotForItem('1');
            let moveAction = null;
            const timeout = setTimeout(() => finish({timeout: true, tree: layoutSlots[layoutTreeKey]}), 3000);
            const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
            const tabRect = tab.getBoundingClientRect();
            tab.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: tabRect.left + tabRect.width / 2, clientY: tabRect.bottom}));
            moveAction = Array.from(document.querySelectorAll('.tab-move-action')).find(button => button.getAttribute('aria-label') === `Split ${zone}`);
            moveAction?.click();
            const wait = () => {
              const root = layoutSlots[layoutTreeKey];
              if (root?.split !== 'row' || root.children?.[0]?.split !== 'column') return requestAnimationFrame(wait);
              const itemSlot = slotForItem('1');
              const one = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview')?.getBoundingClientRect();
              const two = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]')?.closest('.dv-groupview')?.getBoundingClientRect();
              const empty = document.querySelector('.empty-pane-panel')?.getBoundingClientRect();
              finish({root, itemSlot, leftPlaceholder: paneIsPlaceholder('left'), one, two, empty});
            };
            wait();
            """,
            zone,
        )
        assert result.get("timeout") is not True, (zone, result)
        assert result["itemSlot"] != "left", (zone, result)
        assert result["leftPlaceholder"] is True, (zone, result)
        assert result["root"]["children"][0]["split"] == "column", (zone, result)
        assert result["empty"]["width"] > 100 and result["empty"]["height"] > 100, (zone, result)
        assert result["one"]["bottom"] - result["one"]["top"] < result["two"]["bottom"] - result["two"]["top"] - 20, (zone, result)
        if zone == "top":
            assert result["one"]["top"] < result["two"]["top"] + 2, result
            assert result["one"]["bottom"] < result["two"]["bottom"] - 20, result
        else:
            assert result["one"]["top"] > result["two"]["top"] + 20, result
            assert result["one"]["bottom"] > result["two"]["bottom"] - 2, result


def test_dockview_tab_directional_actions_use_rendered_geometry_and_reject_ambiguous_targets(browser, tmp_path):
    fixture_kwargs = {"sessions": ["1", "2", "3", "4"], "grid_width": 1200, "grid_height": 700}
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4&layout=col@50(row@50(a,b),row@50(c,d))&tabs=a:1;b:2;c:3;d:4",
        **fixture_kwargs,
    )
    wait_for_dockview(browser, min_tabs=4)
    rows_then_columns = browser.execute_script(
        "return tabDirectionalActionCapabilities('1', slotForItem('1'));"
    )

    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4&layout=row@50(col@50(a,c),col@50(b,d))&tabs=a:1;b:2;c:3;d:4",
        **fixture_kwargs,
    )
    wait_for_dockview(browser, min_tabs=4)
    columns_then_rows = browser.execute_script(
        "return tabDirectionalActionCapabilities('1', slotForItem('1'));"
    )
    assert rows_then_columns == columns_then_rows
    assert rows_then_columns == {
        "move": {"left": False, "right": True, "top": False, "bottom": True},
        "swap": {"left": False, "right": True, "top": False, "bottom": True},
        "targets": {"left": None, "right": "b", "top": None, "bottom": "c"},
    }

    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=row@50(left,col@50(upper,lower))&tabs=left:1;upper:2;lower:3",
        sessions=["1", "2", "3"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=3)
    ambiguous = browser.execute_script(
        "return tabDirectionalActionCapabilities('1', slotForItem('1'));"
    )
    assert ambiguous["move"]["right"] is False
    assert ambiguous["swap"]["right"] is False
    assert ambiguous["targets"]["right"] is None


@pytest.mark.parametrize("response_order", ["status-first", "activity-first", "overlap"])
def test_dockview_tabber_switch_uses_one_lightweight_sync_and_meets_activation_budget(browser, tmp_path, response_order):
    sessions = [str(index) for index in range(1, 13)]
    transcript_sessions = {
        session: {
            "panes": [
                {"target": f"{session}:0.0", "window": 0, "window_name": "codex", "window_active": True, "active": True, "process_label": "codex"},
                {"target": f"{session}:1.0", "window": 1, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
            ],
            "agents": [{"kind": "codex", "pane_target": f"{session}:0.0"}],
        }
        for session in sessions
    }
    file_item = "file:/home/test/yolomux.dev/PERF.md"
    encoded_file = "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2FPERF.md"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions=1,2,3,4,{encoded_file}&layout=row@50(left,right)&tabs=left:1,2,{encoded_file};right:3,4",
        sessions=sessions,
        transcript_sessions=transcript_sessions,
        # The 31-row workload includes the three experimental utility tabs.
        settings={"general": {"enable_experimental_features": True}},
    )
    wait_for_dockview(browser, min_tabs=5)
    # Preserve this existing tree-heavy activation workload as an Advanced-mode check.
    browser.execute_script("setTabberMode('advanced');")
    browser.execute_async_script(
        """
        const done = arguments[0];
        openTabberActivityOverview()
          .then(async () => {
            // Opening the pane does not settle the startup status/activity refresh that owns its tree.
            await Promise.all([loadAutoStatuses.request, tabberActivityState.request]);
          })
          .then(() => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
          .catch(error => done(String(error)));
        """
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return itemInLayout(tabberItemId) && document.querySelectorAll('#panel-__tabber__ [data-tabber-tree] .file-tree-row[data-tabber-type=normal]').length >= 24"
        )
    )
    wait_for_dockview_tab_geometry(browser, min_tabs=6, min_width=45)
    try:
        ownership = claim_fixture_client_event_demand(browser)
        assert ownership["bound"]["sourceOrigin"] == ownership["bound"]["pageOrigin"]
        for session in ("1", "2"):
            click_visible_selector(browser, f'.dockview-pane-tab[data-pane-tab="{session}"]')
            WebDriverWait(browser, 12).until(
                lambda driver: driver.execute_script(
                    "return terminals.get(arguments[0])?.socket?.readyState === WebSocket.OPEN;",
                    session,
                )
            )
        prepared = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            (async () => {
              await Promise.all([loadAutoStatuses.request, tabberActivityState.request]);
              const originalApiFetchJson = apiFetchJson;
              const state = window.__tabSwitchActivity = {heldCalls: 0, heldStatusCalls: 0, pollBefore: runtimeIntervalDiagnostics('auto-approve')[0].lastStartedAtMs, nextStatusRevision: 41, responseRevisions: [], activityPayload: JSON.parse(JSON.stringify(tabberActivityPayload))};
              state.barrier = new Promise(resolve => { state.release = resolve; });
              state.statusBarrier = new Promise(resolve => { state.releaseStatus = resolve; });
              const originalRefreshAutoStatuses = refreshAutoStatuses;
              refreshAutoStatuses = (...args) => {
                const callback = originalRefreshAutoStatuses(...args);
                if (!state.statusTimerCallback && runtimeIntervalDiagnostics('auto-approve')[0].lastStartedAtMs > state.pollBefore) {
                  state.statusTimerCallback = Promise.resolve(callback);
                  state.statusTimerCalls = (state.statusTimerCalls || 0) + 1;
                }
                return callback;
              };
              state.restore = async () => {
                apiFetchJson = originalApiFetchJson;
                state.release();
                state.releaseStatus();
                refreshAutoStatuses = originalRefreshAutoStatuses;
                try { await Promise.all([state.promise, loadAutoStatuses.request]); }
                finally { delete window.__tabSwitchActivity; }
              };
              // Go auto-approval snapshots and Tabber activity are separate owners. Hold both routes
              // until the timer proves it entered the status refresh path.
              // Hold the publication owner before its transport deadline starts. Native
              // pointer orchestration can outlast a real request's 15s budget.
              apiFetchJson = async (...args) => {
                const input = args[0];
                const url = new URL(typeof input === 'string' ? input : input.url, location.href);
                if (url.pathname === '/api/activity') {
                  state.heldCalls += 1;
                  await state.barrier;
                }
                if (url.pathname === '/api/auto-approve' && (args[1]?.method || input?.method || 'GET').toUpperCase() === 'GET') {
                  state.heldStatusCalls += 1;
                  await state.statusBarrier;
                }
                let payload = await originalApiFetchJson.apply(window, args);
                if (url.pathname === '/api/activity' || url.pathname === '/api/auto-approve') {
                  if (url.pathname === '/api/activity') {
                    payload = JSON.parse(JSON.stringify(state.activityPayload));
                    payload.agent_window_snapshot_revision = 41;
                    state.responseRevisions.push({producer: 'activity-response', revision: payload.agent_window_snapshot_revision});
                  } else {
                    delete payload.status;
                    payload.topology_generation = tmuxTopologyGeneration;
                    payload.agent_window_snapshot_revision = state.nextStatusRevision;
                    payload.sessions['1'].enabled = state.nextStatusRevision === 41;
                    payload.sessions['1'].agent_window_snapshot_revision = state.nextStatusRevision;
                    state.responseRevisions.push({producer: 'status-response', revision: payload.agent_window_snapshot_revision});
                  }
                  return payload;
                }
                return payload;
              };
              state.promise = fetchTabberActivity({visible: true, allowHidden: true});
              state.request = tabberActivityState.request;
              return true;
            })().then(done, error => done({error: String(error)}));
            """
        )
        assert prepared is True, prepared
        WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
            "const state=window.__tabSwitchActivity; return state?.heldCalls === 1 && state.heldStatusCalls === 1"
            " && runtimeIntervalDiagnostics('auto-approve')[0].lastStartedAtMs > state.pollBefore"
            " && tabberActivityState.request === state.request;"
        ))
        setup = browser.execute_script(
            """
            clearClientPerfCounters();
            const activationStartedAt = new Map();
            const originalCommit = dockviewCommitPanelActivation;
            const api = dockviewLayoutState.api;
            const originalFromJson = api.fromJSON;
            let fromJsonCalls = 0;
            const originalRefresh = refreshTabberPanels;
            const originalReservations = dockviewSyncHeaderActionReservations;
            const originalTabRefreshes = new Map();
            let tabRefreshCalls = 0;
            let reservationCalls = 0;
            let fullRefreshCalls = 0;
            const fullRefreshStacks = window.__tabSwitchRefreshHistory = [];
            const firstPanel = panelNodes.get('1');
            const secondPanel = panelNodes.get('2');
            firstPanel.__tabSwitchSentinel = 'first';
            secondPanel.__tabSwitchSentinel = 'second';
            const perf = window.__tabSwitchPerf = {samples: [], commitSamples: [], commitWorkSamples: [], commitChromeCalls: [], immediate: [], fromJsonCalls: () => fromJsonCalls, fullRefreshCalls: () => fullRefreshCalls, tabRefreshCalls: () => tabRefreshCalls, reservationCalls: () => reservationCalls, fullRefreshStacks, firstPanel, secondPanel};
            for (const tab of document.querySelectorAll('.dockview-pane-tab')) {
              const original = tab.__yomuxDockviewRefresh;
              if (typeof original !== 'function') continue;
              originalTabRefreshes.set(tab, original);
              tab.__yomuxDockviewRefresh = (...args) => {
                tabRefreshCalls += 1;
                return original.apply(tab, args);
              };
            }
            const measurePointer = event => {
              const tab = event.target.closest?.('.dockview-pane-tab[data-pane-tab]');
              const item = tab?.dataset?.paneTab || '';
              if (!['1', '2'].includes(item)) return;
              const slot = slotForItem(item);
              const started = performance.now();
              activationStartedAt.set(item, started);
              requestAnimationFrame(() => {
                const active = activeItemForSide(slot) === item;
                const activeClass = tab.classList.contains('active') || tab.closest('.dv-tab')?.classList.contains('dv-active-tab') === true;
                perf.samples.push(performance.now() - started);
                perf.immediate.push(active && activeClass);
              });
            };
            perf.restore = () => {
              dockviewCommitPanelActivation = originalCommit;
              api.fromJSON = originalFromJson;
              dockviewSyncHeaderActionReservations = originalReservations;
              for (const [tab, refresh] of originalTabRefreshes) tab.__yomuxDockviewRefresh = refresh;
              refreshTabberPanels = originalRefresh;
              document.removeEventListener('pointerdown', measurePointer, true);
              delete firstPanel.__tabSwitchSentinel;
              delete secondPanel.__tabSwitchSentinel;
              delete window.__tabSwitchPerf;
            };
            dockviewCommitPanelActivation = (item, options) => {
              const started = activationStartedAt.get(String(item || ''));
              const commitStarted = performance.now();
              const chromeBefore = [tabRefreshCalls, reservationCalls, fullRefreshCalls];
              const result = originalCommit(item, options);
              if (started !== undefined) {
                perf.commitSamples.push(performance.now() - started);
                perf.commitWorkSamples.push(performance.now() - commitStarted);
                perf.commitChromeCalls.push([tabRefreshCalls - chromeBefore[0], reservationCalls - chromeBefore[1], fullRefreshCalls - chromeBefore[2]]);
                activationStartedAt.delete(String(item || ''));
              }
              return result;
            };
            api.fromJSON = (...args) => {
              fromJsonCalls += 1;
              return originalFromJson.apply(api, args);
            };
            refreshTabberPanels = (...args) => {
              fullRefreshCalls += 1;
              fullRefreshStacks.push({producer:args[0]?.producer || 'unattributed', requestGeneration:args[0]?.requestGeneration, revision:args[0]?.revision, stack:new Error().stack});
              return originalRefresh(...args);
            };
            dockviewSyncHeaderActionReservations = (...args) => {
              reservationCalls += 1;
              return originalReservations(...args);
            };
            document.addEventListener('pointerdown', measurePointer, true);
            return {
              initial: activeItemForSide(slotForItem('1')),
              rows: document.querySelectorAll('[data-tabber-tree] .file-tree-row').length,
              windowRows: document.querySelectorAll('[data-tabber-tree] .file-tree-row[data-tabber-window]').length,
              virtualRows: document.querySelectorAll('[data-tabber-tree] .file-tree-row[data-tabber-type="tab"]').length,
              fileRow: Boolean(document.querySelector(`[data-tabber-item="${CSS.escape(arguments[0])}"]`)),
            };
            """,
            file_item,
        )
        assert setup["rows"] >= 31 and setup["windowRows"] >= 24, setup
        assert setup["virtualRows"] >= 1 and setup["fileRow"] is True, setup

        status_published = browser.execute_async_script("""
            const done = arguments[arguments.length - 1], state = window.__tabSwitchActivity;
            if (arguments[0] !== 'status-first') { done(true); return; }
            state.releaseStatus();
            Promise.resolve(state.statusTimerCallback).then(
              () => done({completed: true, timerCalls: state.statusTimerCalls, responseRevisions: state.responseRevisions,
                statusRevision: agentWindowSnapshotRevision(autoApproveStates.get('1'))}),
              error => done({error: String(error)}),
            );
        """, response_order)
        if response_order == "status-first":
            assert status_published["completed"] and status_published["timerCalls"] == 1, status_published
            assert status_published["statusRevision"] == 41, status_published
        browser.execute_script("window.__tabSwitchPerf.activationRefreshBaseline = window.__tabSwitchPerf.fullRefreshCalls();")
        browser.execute_script("window.__tabSwitchPerf.layoutSyncBaseline = clientPerfSummary().find(counter => counter.name === 'tabberLayoutSync')?.count || 0;")

        target = "2" if setup["initial"] == "1" else "1"
        for index in range(30):
            point = browser.execute_script(
                """
                const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${arguments[0]}"]`);
                const rect = tab.getBoundingClientRect();
                return {x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2)};
                """,
                target,
            )
            browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": point["x"], "y": point["y"], "button": "none"})
            browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mousePressed", "x": point["x"], "y": point["y"], "button": "left", "buttons": 1, "clickCount": 1})
            browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": point["x"], "y": point["y"], "button": "left", "buttons": 0, "clickCount": 1})
            expected_samples = index + 1
            try:
                WebDriverWait(browser, 2).until(
                    lambda driver: driver.execute_script(
                        "return window.__tabSwitchPerf.samples.length >= arguments[0] && activeItemForSide(slotForItem(arguments[1])) === arguments[1]",
                        expected_samples,
                        target,
                    )
                )
            except TimeoutException as exc:
                diagnostic = browser.execute_script(
                    """
                    const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${arguments[0]}"]`);
                    const rect = tab?.getBoundingClientRect();
                    const hit = document.elementFromPoint(arguments[1], arguments[2]);
                    return {
                      target: arguments[0],
                      active: activeItemForSide(slotForItem(arguments[0])),
                      samples: window.__tabSwitchPerf.samples.length,
                      hitClass: hit?.className || '',
                      hitItem: hit?.closest?.('[data-pane-tab]')?.dataset?.paneTab || '',
                      tabRect: rect ? {left: rect.left, top: rect.top, width: rect.width, height: rect.height} : null,
                      scrollY: window.scrollY,
                      documentScrollTop: document.documentElement.scrollTop,
                      visiblePopovers: document.querySelectorAll('.pane-tab-detached-popover.popover-open').length,
                    };
                    """,
                    target,
                    point["x"],
                    point["y"],
                )
                raise AssertionError({"index": index, "point": point, **diagnostic}) from exc
            target = "1" if target == "2" else "2"

        result = browser.execute_script(
            """
            const samples = window.__tabSwitchPerf.samples.slice().sort((left, right) => left - right);
            const p95 = samples[Math.min(samples.length - 1, Math.floor((samples.length - 1) * 0.95))];
            const commitSamples = window.__tabSwitchPerf.commitSamples.slice().sort((left, right) => left - right);
            const commitP95 = commitSamples[Math.min(commitSamples.length - 1, Math.floor((commitSamples.length - 1) * 0.95))];
            const commitMax = commitSamples.at(-1) || 0;
            const commitWorkSamples = window.__tabSwitchPerf.commitWorkSamples.slice().sort((left, right) => left - right);
            const commitWorkP95 = commitWorkSamples[Math.min(commitWorkSamples.length - 1, Math.floor((commitWorkSamples.length - 1) * 0.95))];
            const commitWorkMax = commitWorkSamples.at(-1) || 0;
            const longTasks = clientPerfLongTaskSummary();
            const counters = Object.fromEntries(clientPerfSummary().map(counter => [counter.name, counter]));
            const attributableMax = Math.max(commitWorkMax, counters.tabberLayoutSync?.maxMs || 0);
            return {
              samples,
              p95,
              commitSamples,
              commitP95,
              commitMax,
              commitWorkSamples,
              commitWorkP95,
              commitWorkMax,
              commitChromeCalls: window.__tabSwitchPerf.commitChromeCalls,
              longTasks,
              attributableMax,
              max: samples.at(-1),
              immediate: window.__tabSwitchPerf.immediate.every(Boolean),
              fromJsonCalls: window.__tabSwitchPerf.fromJsonCalls(),
              fullRefreshCalls: window.__tabSwitchPerf.fullRefreshCalls(),
              activationFullRefreshCalls: window.__tabSwitchPerf.fullRefreshCalls() - window.__tabSwitchPerf.activationRefreshBaseline,
              fullRefreshStacks: window.__tabSwitchPerf.fullRefreshStacks,
              layoutSyncs: (counters.tabberLayoutSync?.count || 0) - window.__tabSwitchPerf.layoutSyncBaseline,
              activationPaints: counters.tabActivationPaint?.count || 0,
              activationPaintMax: counters.tabActivationPaint?.maxMs || 0,
              firstPanelPreserved: panelNodes.get('1') === window.__tabSwitchPerf.firstPanel && panelNodes.get('1').__tabSwitchSentinel === 'first',
              secondPanelPreserved: panelNodes.get('2') === window.__tabSwitchPerf.secondPanel && panelNodes.get('2').__tabSwitchSentinel === 'second',
            };
            """
        )
        print('Tabber activation metrics:', {key: result[key] for key in (
            "p95", "commitP95", "commitWorkP95", "commitWorkMax", "commitWorkSamples", "commitChromeCalls",
            "layoutSyncs", "fromJsonCalls", "activationFullRefreshCalls", "activationPaintMax", "longTasks", "immediate",
        )})
        assert result["fromJsonCalls"] == 0, result
        print('Tabber full refresh producers:', result["fullRefreshStacks"])
        assert result["activationFullRefreshCalls"] == 0, result
        assert all(calls == [0, 0, 0] for calls in result["commitChromeCalls"]), result
        assert result["layoutSyncs"] <= 30, result
        # This fixture has no xterm render events; the real-xterm native journey owns paint completion.
        assert result["activationPaints"] == 0, result
        assert len(result["commitSamples"]) == 30, result
        assert len(result["commitWorkSamples"]) == 30, result
        assert_timing(result["commitWorkP95"] < 50, result)
        assert result["immediate"] is True, result
        assert result["firstPanelPreserved"] is True and result["secondPanelPreserved"] is True, result
        browser.execute_async_script("const done=arguments[arguments.length-1]; requestAnimationFrame(() => requestAnimationFrame(() => done(true))); ")
        deferred = browser.execute_script("return {tabs: window.__tabSwitchPerf.tabRefreshCalls(), reservations: window.__tabSwitchPerf.reservationCalls()};")
        assert deferred == {"tabs": 0, "reservations": 0}, deferred
        pending = browser.execute_script("window.__tabSwitchPaintOwner = dockviewLayoutState.tabActivationPerf; return {activation: Boolean(window.__tabSwitchPaintOwner), items: dockviewLayoutState.deferredTabRefreshItems.size};")
        assert pending["activation"] and pending["items"] > 0, pending
        # This fixture cannot emit terminal paint. Explicitly retire that owner;
        # its normal drain must enrich headers exactly once without a lost item.
        assert browser.execute_script("if (dockviewLayoutState.tabActivationPerf !== window.__tabSwitchPaintOwner) return false; dockviewClearTabActivationPerf(); delete window.__tabSwitchPaintOwner; return true;")
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return !dockviewLayoutState.tabActivationPerf && !dockviewLayoutState.deferredTabRefreshItems.size && !dockviewLayoutState.deferredTabRefreshFrame && !dockviewLayoutState.deferredMetadataTabStripTimer && window.__tabSwitchPerf.tabRefreshCalls() > 0 && window.__tabSwitchPerf.reservationCalls() > 0;"))
        deferred = browser.execute_script("return {tabs: window.__tabSwitchPerf.tabRefreshCalls(), reservations: window.__tabSwitchPerf.reservationCalls()};")
        assert deferred["tabs"] > 0 and deferred["reservations"] > 0, deferred
        assert_fixture_client_event_demand_claimed(browser)
        if os.environ.get("PYTEST_XDIST_WORKER"):
            # Shared browser workers can deschedule a renderer after pointerdown but before Dockview's
            # activation callback, just as they can before requestAnimationFrame. Keep that end-to-end
            # wall time diagnostic and attribute the fixed ceiling to work inside the callback plus its
            # deferred layout sync; immediate state and operation counts still catch delayed/repeated work.
            assert_timing(result["attributableMax"] < 500, result)
        else:
            # Keep the tighter single-worker ceiling on product-owned activation and layout-sync work;
            # raw animation-frame wall time remains diagnostic because host scheduling is not product work.
            assert_timing(result["commitP95"] < 50, result)
            assert_timing(result["attributableMax"] < 100, result)

        released = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1], state = window.__tabSwitchActivity;
            (async () => {
              if (arguments[0] === 'overlap') state.releaseStatus();
              state.release();
              await state.promise;
              state.releaseStatus();
              await state.statusTimerCallback;
              const beforeDuplicate = window.__tabSwitchPerf.fullRefreshCalls();
              await fetchTabberActivity({visible:true, allowHidden:true});
              const afterDuplicate = window.__tabSwitchPerf.fullRefreshCalls();
              state.nextStatusRevision = 42;
              await refreshAutoStatuses({force:true});
              return {beforeDuplicate, afterDuplicate, fullRefreshCalls:window.__tabSwitchPerf.fullRefreshCalls(),
                producers:window.__tabSwitchPerf.fullRefreshStacks,
                timerActive:runtimeIntervalActive('auto-approve'),
                timerCalls:state.statusTimerCalls,
                statusRevision:agentWindowSnapshotRevision(autoApproveStates.get('1')),
                statusEnabled:autoApproveStates.get('1')?.enabled,
                activityRevision:agentWindowSnapshotRevision(tabberActivityPayload),
                changedSessions:loadAutoStatuses.lastResult?.changedSessions || [],
                responseRevisions:state.responseRevisions};
            })().then(done, error => done({error:String(error)}));
            """, response_order,
        )
        print('Tabber release refresh producers:', released)
        assert released['timerActive'], released
        assert released['beforeDuplicate'] == released['afterDuplicate'], released
        assert released['fullRefreshCalls'] == released['afterDuplicate'] + 1, released
        expected_shared_revision_refreshes = 2 if response_order == 'activity-first' else 1
        assert len(released['producers']) == expected_shared_revision_refreshes + 1, released
        assert released['beforeDuplicate'] == expected_shared_revision_refreshes, released
        assert sum(row['producer'] == 'activity-response' and row['revision'] == 41 for row in released['producers']) + sum(row['producer'] == 'status-response' and isinstance(row['revision'], list) and 41 in row['revision'] for row in released['producers']) == expected_shared_revision_refreshes, released
        assert released['statusRevision'] == 42 and released['statusEnabled'] is False, released
        assert released['activityRevision'] == 41, released
        assert released['changedSessions'] == ['1'], released
        assert released['timerCalls'] == 1 and released['timerActive'], released
        assert {row['revision'] for row in released['responseRevisions']} == {41, 42}, released
        assert all(isinstance(row['requestGeneration'], int) and row['requestGeneration'] > 0 for row in released['producers']), released
        assert any(row['producer'] == 'status-response' and isinstance(row['revision'], list) and 42 in row['revision'] for row in released['producers']), released
        assert all(row['producer'] in ('activity-response', 'status-response') for row in released['producers']), released
    finally:
        try:
            restored = browser.execute_async_script(
                """
                const done = arguments[arguments.length - 1];
                (async () => {
                  try { window.__tabSwitchPerf?.restore?.(); }
                  finally { await window.__tabSwitchActivity?.restore?.(); }
                  return true;
                })().then(done, error => done({error: String(error)}));
                """
            )
            assert restored is True, restored
        finally:
            release_fixture_client_event_demand(browser)


def test_dockview_app_activation_updates_header_targets_before_deferred_refresh(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_script(
        """
        const group = document.querySelector('.dv-groupview');
        const header = group?.querySelector('.dockview-pane-header-actions');
        const targets = () => Array.from(header?.querySelectorAll('button') || []).map(button => ({
          tab: button.dataset.tab || '',
          windowSession: button.dataset.windowSession || '',
          detailToggle: button.dataset.detailToggle || '',
          paneMinimize: button.dataset.paneMinimize || '',
        }));
        const before = targets();
        const activated = dockviewActivateUserTerminalTab('2', {userInitiated: true});
        return {
          activated,
          active: activeItemForSide('left'),
          before,
          after: targets(),
          deferredRefreshPending: dockviewLayoutState.deferredTabRefreshFrame !== 0,
        };
        """
    )
    assert result["activated"] is True and result["active"] == "2", result
    assert result["before"] and any(target == "1" for row in result["before"] for target in row.values()), result
    assert result["after"] and all(target in {"", "2"} for row in result["after"] for target in row.values()), result
    assert result["deferredRefreshPending"] is True, result


def test_dockview_tab_switch_updates_selection_before_deferred_side_sync(browser, tmp_path):
    """The active tab and logical focus update in the click frame; session-side work waits through paint."""
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    # Everything up to the `return` runs in one synchronous script — no animation frame or timeout can
    # fire between activatePaneTab and the DOM read, so this observes exactly the input frame.
    frame = browser.execute_script(
        """
        const previous = activeItemForSide('left');
        const target = previous === '1' ? '2' : '1';
        window.__phaseTwo = [];
        const original = noteFileExplorerChangesSessionInteraction;
        noteFileExplorerChangesSessionInteraction = (...args) => {
          window.__phaseTwo.push(String(args[0] || ''));
          return original(...args);
        };
        window.__restorePhaseTwo = () => { noteFileExplorerChangesSessionInteraction = original; };
        window.__yomuxTabSwitchPhaseTwoDelayMs = 300;
        activatePaneTab('left', target, {userInitiated: true});
        const activeTab = document.querySelector('.dv-tab.dv-active-tab .dockview-pane-tab')?.dataset?.paneTab || '';
        const targetTab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${target}"]`);
        const highlightFlipped = targetTab?.classList.contains('active') === true
          || targetTab?.closest('.dv-tab')?.classList.contains('dv-active-tab') === true;
        const previousTab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${previous}"]`);
        const previousStillHighlighted = previousTab?.classList.contains('active') === true
          || previousTab?.closest('.dv-tab')?.classList.contains('dv-active-tab') === true;
        return {
          previous,
          target,
          activeItem: activeItemForSide('left'),
          activeTab,
          highlightFlipped,
          previousStillHighlighted,
          focusedTerminal,
          focusedPanelItem,
          phaseTwoCallsInInputFrame: window.__phaseTwo.length,
        };
        """
    )
    assert frame["activeItem"] == frame["target"], frame
    # Highlight first: the new tab is highlighted synchronously in the input frame.
    assert frame["highlightFlipped"] is True and frame["activeTab"] == frame["target"], frame
    # Old content never lingers under the new highlight: the previous tab is no longer highlighted.
    assert frame["previousStillHighlighted"] is False, frame
    # Terminal focus is immediate; side synchronization remains deferred.
    assert frame["focusedTerminal"] == frame["target"] and frame["focusedPanelItem"] == frame["target"], frame
    assert frame["phaseTwoCallsInInputFrame"] == 0, frame
    # Phase 2 runs after a paint opportunity (slowed by the test hook), for the target only.
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return window.__phaseTwo.length >= 1"))
    after = browser.execute_script(
        "const rows = window.__phaseTwo.slice(); window.__restorePhaseTwo(); delete window.__yomuxTabSwitchPhaseTwoDelayMs; return rows;"
    )
    assert after == [frame["target"]], after


def test_dockview_rapid_tab_cycling_coalesces_side_sync_to_final_target(browser, tmp_path):
    """Rapid tab selection and focus stay immediate; deferred session-side work settles on the final target."""
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        window.__phaseTwo = [];
        const original = noteFileExplorerChangesSessionInteraction;
        noteFileExplorerChangesSessionInteraction = (...args) => { window.__phaseTwo.push(String(args[0] || '')); return original(...args); };
        const order = ['2', '3', '1', '2', '3'];
        const highlightSteps = [];
        for (const item of order) {
          activatePaneTab('left', item, {userInitiated: true});
          const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${item}"]`);
          const flipped = tab?.classList.contains('active') === true
            || tab?.closest('.dv-tab')?.classList.contains('dv-active-tab') === true;
          highlightSteps.push(flipped && activeItemForSide('left') === item);
        }
        const phaseTwoInInputFrame = window.__phaseTwo.length;
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => {
          noteFileExplorerChangesSessionInteraction = original;
          done({highlightSteps, phaseTwoInInputFrame, phaseTwo: window.__phaseTwo.slice(), finalActive: activeItemForSide('left')});
        }, 60)));
        """
    )
    # Highlight tracks every press instantly, in its own frame.
    assert result["highlightSteps"] == [True, True, True, True, True], result
    # No session-side synchronization runs synchronously in the input frames.
    assert result["phaseTwoInInputFrame"] == 0, result
    # Session-side work settles only on the final target; intermediate targets are coalesced away.
    assert result["finalActive"] == "3", result
    assert result["phaseTwo"] == ["3"], result


def test_cached_large_differ_does_not_block_terminal_activation(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    original_script_timeout = browser.timeouts.script
    # This stress fixture renders and cancels two 5,000-row trees beside other browser workers.
    # The assertions below keep activation and long-task latency bounded independently.
    browser.set_script_timeout(150)
    try:
        result, window_tasks = run_traced_main_thread_tasks(browser, lambda: browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
        const files = Array.from({length: 5000}, (_, index) => ({
          session: '1', repo: '/repo/app', path: `file-${index}.txt`,
          abs_path: `/repo/app/file-${index}.txt`, status: 'M', mtime: index + 1,
        }));
        const payloadFor = session => ({session, loaded: true, refreshing: false, errors: [], warnings: [],
          repos: [{repo: '/repo/app', count: files.length, added: 0, removed: 0}], files});
        const originalFetch = fetchSessionFiles;
        const originalVisibility = fileExplorerSessionFilesPaneIsVisible;
        let cancelledTreeContainer = null;
        const originalAfterPaint = scheduleAfterFileExplorerFirstPaint;
        const originalRenderers = new Map();
        let differLargeFilterCalls = 0;
        let measureDifferFiltering = false;
        try {
        for (const session of ['1', '2']) {
          const payload = payloadFor(session);
          fileExplorerSessionFilesCache.set(sessionFilesCacheKey(session, 'differ'), {
            payload, signature: sessionFilesPayloadSignatureForPayload(payload),
          });
        }
        fetchSessionFiles = () => Promise.resolve(false);
        const pendingTrees = [];
            const stageMs = {};
            const activationLayoutTrace = [];
            let inputYieldFrames = 0;
            scheduleAfterFileExplorerFirstPaint = (...args) => { inputYieldFrames += 1; return originalAfterPaint(...args); };
            for (const name of ['fileExplorerChangesPanelStaticHtml', 'fileExplorerDifferFiles', 'renderFileExplorerChangesPanel',
              'renderChangesRoot', 'renderChangesGroups', 'renderChangedFileList', 'drainFileTreeRenderStepsWithInput',
              'syncFileExplorerDiffSessionControls', 'bindChangesPanel', 'syncFileExplorerChangesCollapseButtons',
              'fileExplorerChangesCollapseToggleState', 'fileExplorerChangesRepoKeys',
              'dockviewSyncHeaderActionReservations', 'dockviewSyncMountedPanels', 'dockviewHostCanAdoptLayout',
              'dockviewActivateUserTerminalTab', 'adoptDockviewLayout', 'layoutSlotsFromDockviewJson',
              'applyLayoutSlots', 'dockviewRefreshTabs', 'focusTerminalFromUserAction', 'restorePaneViewState',
              'normalizeLayoutSlots', 'canonicalizeSidePaneLayout', 'compactLayoutSlots', 'nativeViewport',
              'rootCssLengthPx', 'sidePaneConstrainedMode', 'preserveDockviewSidePaneSplit',
              'capturePaneViewState', 'capturePaneElementScrollState', 'paneScrollContainerHasLayout',
              'dockviewCommitPanelActivation', 'dockviewBeginTabActivationPerf',
              'dockviewSetPendingUserPanelActivation', 'dockviewFinishTabActivationPerf',
              'acknowledgeUserTerminalTabActivation', 'acknowledgeNotificationTarget', 'recordTabActivation',
              'dismissSessionToasts', 'setFocusedPanelItem', 'commitUserTerminalTabActivation',
              'activateTab', 'refreshTerminal', 'scheduleTerminalBlankScreenRefresh', 'terminalIsVisible',
              'terminalRenderedContentPresent', 'updateTypingIndicator', 'syncClientEventDemand', 'syncServerWatchRoots']) {
          const original = globalThis[name];
          originalRenderers.set(name, original);
          globalThis[name] = (...args) => {
            if (name === 'fileExplorerDifferFiles') {
              const payload = args[0] || fileExplorerSessionFilesState.payload;
              if (measureDifferFiltering && Array.isArray(payload?.files) && payload.files.length >= 5000) differLargeFilterCalls += 1;
            }
            const start = performance.now();
            try {
              const result = original(...args);
              if (name === 'layoutSlotsFromDockviewJson' && args[2]?.activationItem) activationLayoutTrace.push({
                options: args[2], vendorActive: dockviewLayoutState.api.activePanel?.id,
                previous: dockviewLayoutActiveOnlySignature(args[1]), next: dockviewLayoutActiveOnlySignature(result),
              });
              if (name === 'renderChangesGroups' && result?.then) pendingTrees.push(result);
              return result;
            }
            finally { stageMs[name] = Math.max(stageMs[name] || 0, performance.now() - start); }
          };
        }
        const slots = emptyLayoutSlots();
        slots[layoutTreeKey] = splitNode('row', leafNode('left'), leafNode('right'), 0.5);
        slots.left = paneStateWithTabs(['1', '2'], '1');
        slots.right = paneStateWithTabs([differItemId], differItemId);
        applyLayoutSlots(slots, {prune: false});
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        setSessionFilesPayloadForDestination('differ', payloadFor('1'));
        fileExplorerSessionFilesState.signature = sessionFilesPayloadSignatureForPayload(fileExplorerSessionFilesState.payload);
        measureDifferFiltering = true;
        renderFileExplorerChangesPanel(panelNodes.get(differItemId), {force: true});
        await Promise.all(pendingTrees.splice(0));
        const streamChunk = files.map((item, index) => ({...item, status: index % 2 ? 'T' : 'M'}));
        renderFileExplorerChangesPanel(panelNodes.get(differItemId), {changedRepo: {
          repo: '/repo/app', files: streamChunk, repos: [{repo: '/repo/app', added: 0, removed: 0}],
        }});
        await Promise.all(pendingTrees.splice(0));
        const streamChunkRows = panelNodes.get(differItemId)?.querySelectorAll('.file-tree-row')?.length || 0;
        setSessionFilesPayloadForDestination('differ', payloadFor('1'));
        fileExplorerSessionFilesState.signature = sessionFilesPayloadSignatureForPayload(fileExplorerSessionFilesState.payload);
        renderFileExplorerChangesPanel(panelNodes.get(differItemId), {force: true});
        await Promise.all(pendingTrees.splice(0));
        const rows = panelNodes.get(differItemId)?.querySelectorAll('.file-tree-row')?.length || 0;
        window.__yomuxTabSwitchPhaseTwoDelayMs = 300;
        performance.mark('cached-differ-window-start');
        for (const key of Object.keys(stageMs)) delete stageMs[key];
            const started = performance.now();
        const paintOpportunity = new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - started))));
        activatePaneTab('left', '2', {userInitiated: true});
        const activationMs = performance.now() - started;
            const immediateStageMs = {...stageMs};
        const immediate = {
          active: activeItemForSide('left'),
          focused: focusedTerminal,
          panelFocus: focusedPanelItem,
          activationMs, immediateStageMs,
          explicitSyncTarget: fileExplorerExplicitSyncSessionTarget(),
          differSessionBeforeFollowup: fileExplorerSessionFilesState.payload.session,
          rows,
        };
        const clickToPaintOpportunityMs = await paintOpportunity;
        const deadline = performance.now() + 15000;
        while (fileExplorerSessionFilesState.payload.session !== '2' && performance.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        await Promise.all(pendingTrees.splice(0));
        await new Promise(resolve => setTimeout(resolve, 0));
        const session = fileExplorerSessionFilesState.payload.session;
        const targetRows = panelNodes.get(differItemId)?.querySelectorAll('.file-tree-row')?.length || 0;
        cancelledTreeContainer = document.createElement('div');
        document.body.append(cancelledTreeContainer);
        const wasDifferVisible = fileExplorerSessionFilesPaneIsVisible;
        let visibilityChecks = 0;
        let rowsWhenHidden = null;
        let preparationReads = 0;
        let readsWhenHidden = null;
        const cancellationFiles = files.map(item => ({...item,
          get abs_path() { preparationReads += 1; return item.abs_path; },
        }));
        const inputYieldFramesBeforeCancel = inputYieldFrames;
        fileExplorerSessionFilesPaneIsVisible = () => {
          if (++visibilityChecks <= 2500) return true;
          rowsWhenHidden ??= cancelledTreeContainer.querySelectorAll('.file-tree-row').length;
          readsWhenHidden ??= preparationReads;
          return false;
        };
        const cancelledTree = renderChangedFileList(cancelledTreeContainer, '/repo/app', cancellationFiles, {
          view: 'differ', yieldToInput: true,
        });
        const cancelledResult = await cancelledTree;
        await Promise.all(pendingTrees.splice(0));
        const rowsAfterCancellation = cancelledTreeContainer.querySelectorAll('.file-tree-row').length;
        fileExplorerSessionFilesPaneIsVisible = wasDifferVisible;
        cancelledTreeContainer.remove();
        const cancellationYieldFrames = inputYieldFrames - inputYieldFramesBeforeCancel;
        delete window.__yomuxTabSwitchPhaseTwoDelayMs;
        performance.mark('cached-differ-window-end');
        done({...immediate, differSessionAfterFollowup: session, targetRows, clickToPaintOpportunityMs, differLargeFilterCalls, streamChunkRows,
          stageMs, activationLayoutTrace, inputYieldFrames,
          visibilityChecks, rowsWhenHidden, rowsAfterCancellation, preparationReads, readsWhenHidden,
          cancelledResult, cancellationYieldFrames});
        } finally {
          fetchSessionFiles = originalFetch;
          fileExplorerSessionFilesPaneIsVisible = originalVisibility;
          scheduleAfterFileExplorerFirstPaint = originalAfterPaint;
          for (const [name, original] of originalRenderers) globalThis[name] = original;
          delete window.__yomuxTabSwitchPhaseTwoDelayMs;
          performance.clearMarks('cached-differ-window-start');
          performance.clearMarks('cached-differ-window-end');
          cancelledTreeContainer?.remove();
        }
            })().catch(error => done({error: String(error), stack: error?.stack || ''}));
            """
        ), 'cached-differ-window-start', 'cached-differ-window-end')
    finally:
        browser.set_script_timeout(original_script_timeout)
    assert "error" not in result, result
    assert window_tasks, 'The trace did not record the measured window marks'
    # Main-thread work per task stays bounded. Thread time keeps contention from other workers out
    # of the budget; wall time is reported alongside for context.
    result["longTaskMaxCpuMs"] = max(task['cpuMs'] for task in window_tasks)
    result["longTaskMaxWallMs"] = max(task['wallMs'] for task in window_tasks)
    print('Cached Differ activation:', result)
    assert result["rows"] >= 5000, result
    assert result.get("setupTimedOut") is not True, result
    assert result["active"] == "2" and result["focused"] == "2" and result["panelFocus"] == "2", result
    assert result["explicitSyncTarget"] == "2", result
    assert result["differSessionBeforeFollowup"] == "1", result
    assert_timing(result["activationMs"] < 200, result)
    assert result["differSessionAfterFollowup"] == "2" and result["targetRows"] >= 5000, result
    assert result["differLargeFilterCalls"] == 0, result
    assert result["streamChunkRows"] == 2500, result
    assert_timing(result["stageMs"]["renderFileExplorerChangesPanel"] < 50, result["stageMs"])
    assert_timing(result["longTaskMaxCpuMs"] < 150, result)
    assert result["inputYieldFrames"] > 0, result
    assert result["visibilityChecks"] > 2500 and result["cancelledResult"] is False, result
    assert result["rowsWhenHidden"] is not None and result["rowsAfterCancellation"] == result["rowsWhenHidden"], result
    assert result["readsWhenHidden"] is not None and result["preparationReads"] == result["readsWhenHidden"], result
    assert 0 < result["preparationReads"] < 5000, result
    assert result["cancellationYieldFrames"] > 0, result
    print({key: result[key] for key in ("rows", "activationMs", "clickToPaintOpportunityMs", "longTaskMaxCpuMs", "longTaskMaxWallMs", "inputYieldFrames", "stageMs")})


def test_hidden_differ_defers_tree_render_and_uses_latest_payload_on_activation(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    result = browser.execute_async_script(
        """
        const done = arguments[0];
        (async () => {
          const slots = emptyLayoutSlots();
          slots[layoutTreeKey] = splitNode('row', leafNode('left'), leafNode('right'), 0.5);
          slots.left = paneStateWithTabs(['1', '2'], '1');
          slots.right = paneStateWithTabs([differItemId, '3'], '3');
          applyLayoutSlots(slots, {prune: false});
          const differSlot = slotForItem(differItemId);
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const panel = panelNodes.get(differItemId);
          let treeCalls = 0;
          const pendingTrees = [];
          const originalRenderChangesGroups = renderChangesGroups;
          const wasVisible = fileExplorerSessionFilesPaneIsVisible;
          try {
          renderChangesGroups = (...args) => {
            treeCalls += 1;
            const result = originalRenderChangesGroups(...args);
            if (result?.then) pendingTrees.push(result);
            return result;
          };
          const latest = {session: '2', loaded: true, refreshing: false, errors: [], warnings: [],
            repos: [{repo: '/repo/app', count: 1, added: 0, removed: 0}],
            files: [{session: '2', repo: '/repo/app', path: 'latest.txt', abs_path: '/repo/app/latest.txt', status: 'M', mtime: 1}]};
          setSessionFilesPayloadForDestination('differ', latest);
          fileExplorerSessionFilesPaneIsVisible = () => false;
          renderFileExplorerChangesPanel(panel, {force: true});
          const hiddenCalls = treeCalls;
          const hiddenRows = panel?.querySelectorAll('.file-tree-row')?.length || 0;
          fileExplorerSessionFilesPaneIsVisible = wasVisible;
          activatePaneTab(differSlot, differItemId);
          await window.__yomuxTestWaitFor(
            () => panel?.querySelector('.file-tree-row[data-path="/repo/app/latest.txt"]'),
            {timeoutMs: 10000, description: 'latest retained Differ payload render'},
          );
          await Promise.all(pendingTrees.splice(0));
          done({hiddenCalls, hiddenRows, active: activeItemForSide(differSlot),
            differVisible: fileExplorerSessionFilesPaneIsVisible(), differSlot: slotForItem(differItemId),
            session: fileExplorerSessionFilesState.payload.session,
            latestRow: Boolean(panel.querySelector('.file-tree-row[data-path="/repo/app/latest.txt"]')), treeCalls});
          } finally {
            fileExplorerSessionFilesPaneIsVisible = wasVisible;
            renderChangesGroups = originalRenderChangesGroups;
          }
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in result, result
    assert result["hiddenCalls"] == 0 and result["hiddenRows"] == 0, result
    assert result["active"] == "__differ__" and result["session"] == "2" and result["latestRow"] is True, result
    assert result["treeCalls"] == 1, result


def test_dockview_tabs_keep_yolomux_active_inactive_style(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    metrics = dockview_layout_metrics(browser)
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["groups"][0]["tabs"] == ["1", "2"]
    active = next(item for item in metrics["tabStyles"] if item["item"] == "1")
    inactive = next(item for item in metrics["tabStyles"] if item["item"] == "2")
    assert active["active"] is True
    assert inactive["active"] is False
    assert active["bg"] != inactive["bg"]
    assert active["color"] != inactive["color"]
    assert active["rect"]["height"] >= 18
    assert inactive["rect"]["height"] == active["rect"]["height"]
    assert active["rect"]["width"] >= 150
    assert inactive["rect"]["width"] == active["rect"]["width"]
    # Top corners use the font-scaled --pane-tab-top-radius token. Assert a tab-shaped value
    # and matching corners rather than an exact px, so tuning the scale does not churn this test.
    assert active["borderTopLeftRadius"] == active["borderTopRightRadius"]
    assert float(active["borderTopLeftRadius"].rstrip("px")) >= 5
    assert metrics["header"]["tabsScrollbarWidth"] == "none"
    assert metrics["header"]["tabsWebkitScrollbarDisplay"] == "none"
    assert metrics["header"]["tabsWebkitScrollbarHeight"] == "0px"
    assert metrics["header"]["activeTabInsideHeader"] is True

    screenshot = browser_screenshot_rgb(browser)
    dpr = browser.execute_script("return window.devicePixelRatio || 1") or 1

    def rgb_tuple(css_color):
        match = re.match(r"rgba?\((\d+),\s*(\d+),\s*(\d+)", css_color)
        if match:
            return tuple(int(part) for part in match.groups())
        srgb_match = re.match(r"color\(srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)", css_color)
        assert srgb_match, css_color
        return tuple(round(float(part) * 255) for part in srgb_match.groups())

    def color_distance(left, right):
        return sum(abs(a - b) for a, b in zip(left, right))

    def sampled_background_matches(rect, expected):
        x_fractions = (0.18, 0.32, 0.5, 0.68, 0.82)
        y_fractions = (0.45, 0.58, 0.72)
        matches = 0
        samples = []
        for x_fraction in x_fractions:
            for y_fraction in y_fractions:
                x = max(0, min(screenshot.width - 1, int((rect["left"] + rect["width"] * x_fraction) * dpr)))
                y = max(0, min(screenshot.height - 1, int((rect["top"] + rect["height"] * y_fraction) * dpr)))
                sample = screenshot.getpixel((x, y))
                samples.append(sample)
                if color_distance(sample, expected) <= 18:
                    matches += 1
        return matches, samples

    active_matches, active_samples = sampled_background_matches(active["rect"], rgb_tuple(active["bg"]))
    inactive_matches, inactive_samples = sampled_background_matches(inactive["rect"], rgb_tuple(inactive["bg"]))
    assert active_matches >= 4, {"bg": active["bg"], "samples": active_samples}
    assert inactive_matches >= 4, {"bg": inactive["bg"], "samples": inactive_samples}


def test_status_marks_pick_most_urgent_child_and_keep_spacing_in_both_themes(browser, tmp_path):
    panes = [{"target": f"%{index + 1}", "window": index, "window_name": "codex", "active": True, "window_active": index == 0, "process_label": "codex"} for index in range(3)]
    load_dockview_runtime_boot_fixture(
        browser, tmp_path,
        "?sessions=tabber,1&layout=row@30(side,main)&tabs=side:@side-left,tabber;main:1",
        sessions=["1"], transcript_sessions={"1": {"panes": panes}},
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("return typeof applyAutoApprovePayload === 'function' && typeof refreshTabberPanels === 'function'"))
    for theme in ["dark", "light"]:
        set_browser_visual_profile(browser, theme=theme)
        sizes = []
        for states in [["working"], ["working", "working", "working"], ["idle"], ["idle", "idle"], ["needs-input"], ["needs-input", "blocked"], ["blocked"], ["working", "needs-input"], ["working", "idle"], ["needs-input", "idle"], ["working", "blocked", "idle"], ["idle"], ["needs-input"], ["working"]]:
            data = browser.execute_script("""
              const states = arguments[0];
              const now = Date.now() / 1000;
              applyAutoApprovePayload({topology_generation: tmuxTopologyGeneration, session_order: ['1'], sessions: {'1': {target: '1', enabled: false,
                agent_windows: states.map((state, window_index) => ({kind: 'codex', state, window_index,
                  window_label: `${window_index}:codex`, working_stopped_ts: state === 'idle' ? now - 1 : 0,
                  attention_key: state === 'needs-input' ? `shape-test-${window_index}` : ''}))}}, rules: {rules: [], errors: []}});
              refreshTabberPanels();
              const read = dot => {
                if (!dot) return null;
                const style = getComputedStyle(dot);
                const before = getComputedStyle(dot, '::before');
                const rect = dot.getBoundingClientRect();
                return {mark: ['spinner', 'done', 'pause', 'error'].find(mark => dot.classList.contains('agent-window-status-dot--' + mark)) || '',
                  toneClasses: [...dot.classList].filter(name => name.startsWith('agent-window-status-dot--tone-')).length,
                  gradient: style.backgroundImage, beforeAnimation: before.animationName, beforeShadow: before.boxShadow,
                  afterShadow: getComputedStyle(dot, '::after').boxShadow,
                  width: rect.width, height: rect.height, animation: style.animationName,
                  label: dot.closest('[aria-label]')?.getAttribute('aria-label')};
              };
              return {tab: read(document.querySelector('.pane-tab[data-pane-tab="1"] .session-agent-activity-marker .agent-window-status-dot')),
                row: read(document.querySelector('#panel-__tabber__ .file-tree-row[data-tabber-session="1"][data-tabber-window="0"] .agent-window-status-dot'))};
            """, states)
            marks = {"working": "spinner", "idle": "done", "needs-input": "pause", "blocked": "pause"}
            urgency = ["pause", "spinner", "done"]
            present = {marks[state] for state in states}
            mixed = len({"attention" if state in ("needs-input", "blocked") else state for state in states}) > 1
            assert data["tab"] and data["row"], data
            assert data["tab"]["mark"] == next(mark for mark in urgency if mark in present), data
            assert (data["tab"]["toneClasses"] > 0) is mixed, data
            assert "conic-gradient" not in data["tab"]["gradient"], data
            assert data["row"]["mark"] == marks[states[0]], data
            assert data["row"]["beforeShadow"] == data["row"]["afterShadow"] == "none", data
            if data["tab"]["mark"] == "spinner":
                assert data["tab"]["beforeAnimation"] == "agent-status-spinner-rotate", data
            if data["tab"]["mark"] == "done":
                assert data["tab"]["animation"] == "agent-status-opacity-pulse", data
            assert data["tab"]["label"] and data["row"]["label"], data
            assert data["tab"]["width"] > 0 and data["row"]["width"] > 0, data
            # Spinner, dot, and pause share one slot on every surface.
            for surface in ("tab", "row"):
                sizes.append((data[surface]["width"], data[surface]["height"]))
        assert all(size == sizes[0] for size in sizes), sizes


def test_dockview_tab_status_and_numeric_session_spacing_stays_compact(browser, tmp_path):
    stopped_ts = int(time.time()) - 5
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,7770&layout=left&tabs=left:1,7770",
        sessions=["1", "7770"],
        transcript_sessions={
            "1": {"panes": [{"target": "%1", "window": 1, "window_name": "claude", "active": True, "process_label": "claude"}]},
            "7770": {"panes": [{"target": "%77", "window": 77, "window_name": "codex", "active": True, "process_label": "codex"}]},
        },
        auto_approve_payload={
            "session_order": ["1", "7770"],
            "sessions": {
                "1": {
                    "target": "1",
                    "enabled": False,
                    "agent_windows": [{"kind": "claude", "state": "idle", "window_index": 1, "working_stopped_ts": stopped_ts}],
                },
                "7770": {
                    "target": "7770",
                    "enabled": False,
                    "agent_windows": [
                        {"kind": "codex", "state": "working", "window_index": 77},
                        {"kind": "claude", "state": "idle", "window_index": 78, "working_stopped_ts": stopped_ts},
                    ],
                },
            },
            "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
        },
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    metrics = browser.execute_script(
        """
        return ['1', '7770'].map(item => {
          const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${item}"]`);
          const core = tab?.querySelector('.pane-tab-core');
          const status = tab?.querySelector('.session-agent-activity-marker');
          const prefix = tab?.querySelector('.session-button-prefix');
          const number = tab?.querySelector('.session-button-number');
          const text = tab?.querySelector('.session-button-text');
          if (!tab || !core || !status || !prefix || !number || !text) return null;
          const coreRect = core.getBoundingClientRect();
          const statusRect = status.getBoundingClientRect();
          const prefixRect = prefix.getBoundingClientRect();
          const textRect = text.getBoundingClientRect();
          return {
            item,
            statusWidth: statusRect.width,
            statusOffset: statusRect.left - coreRect.left,
            prefixWidth: prefixRect.width,
            numberWidth: number.getBoundingClientRect().width,
            prefixOffset: prefixRect.left - coreRect.left,
            numberJustifyContent: getComputedStyle(number).justifyContent,
            textOffset: textRect.left - coreRect.left,
          };
        });
        """
    )
    assert all(metrics), metrics
    assert all(item["numberJustifyContent"] == "flex-start" for item in metrics), metrics
    for key in ("statusWidth", "statusOffset", "prefixOffset"):
        assert_close(max(item[key] for item in metrics), min(item[key] for item in metrics), context={key: metrics})
    assert metrics[0]["numberWidth"] < metrics[1]["numberWidth"], metrics
    assert metrics[1]["textOffset"] - metrics[0]["textOffset"] < 20, metrics


def test_dockview_tab_hover_does_not_show_session_detail_popover(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=left&tabs=left:1,2",
        sessions=["1", "2"],
        transcript_sessions={
            "1": {
                "current_path": "/home/test/yolomux.dev1",
                "git_root": "/home/test/yolomux.dev1",
                "branch": "yolo-tab-dock-rewrite",
            }
        },
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    browser.execute_script("popoverShowDelayMs = 0;")
    fast_pointer_actions(browser).move_to_element(browser.find_element("css selector", '.dockview-pane-tab[data-pane-tab="1"]')).perform()
    browser.execute_async_script("const done = arguments[arguments.length - 1]; setTimeout(done, 250);")
    assert browser.execute_script("return document.querySelector('.pane-tab-detached-popover.popover-open, .dockview-pane-tab.popover-open > .session-popover') === null;")


def test_info_bar_popover_waits_for_shared_hover_delay(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    wait_for_dockview_tab_geometry(browser, min_tabs=1)
    zone = browser.find_element("css selector", ".panel-popover-zone")
    browser.execute_script("""
      const zone=arguments[0];
      window.__infoHoverTiming={delay:popoverShowDelayMs};
      zone.addEventListener('pointerenter',()=>{
        window.__infoHoverTiming.started=performance.now();
      },{once:true});
      const observer=new MutationObserver(()=>{
        if(!zone.classList.contains('popover-open'))return;
        window.__infoHoverTiming.elapsed=performance.now()-window.__infoHoverTiming.started;
        observer.disconnect();
      });
      observer.observe(zone,{attributes:true,attributeFilter:['class']});
    """, zone)
    fast_pointer_actions(browser).move_to_element(zone).perform()
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
        "return Number.isFinite(window.__infoHoverTiming.elapsed)"))
    timing = browser.execute_script("return window.__infoHoverTiming")
    assert timing["delay"] == 1300, timing
    assert timing["elapsed"] >= timing["delay"] - 20, timing


def test_dockview_tab_hover_does_not_reopen_after_tab_refresh(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=left&tabs=left:1,2",
        sessions=["1", "2"],
        transcript_sessions={
            "1": {
                "current_path": "/home/test/yolomux.dev1",
                "git_root": "/home/test/yolomux.dev1",
                "branch": "yolo-tab-dock-rewrite",
            }
        },
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    browser.execute_script("popoverShowDelayMs = 0;")
    fast_pointer_actions(browser).move_to_element(browser.find_element("css selector", '.dockview-pane-tab[data-pane-tab="1"]')).perform()
    browser.execute_async_script("const done = arguments[arguments.length - 1]; setTimeout(done, 250);")
    assert browser.execute_script("return document.querySelector('.pane-tab-detached-popover.popover-open') === null;")
    browser.execute_script(
        """
        dockviewRefreshTabs();
        """
    )
    browser.execute_async_script("const done = arguments[arguments.length - 1]; setTimeout(done, 260);")
    assert browser.execute_script("return document.querySelector('.pane-tab-detached-popover.popover-open') === null;")


def test_dockview_pin_toggle_does_not_open_hover_popover_tab(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=left&tabs=left:1,2",
        sessions=["1", "2"],
        transcript_sessions={
            "1": {
                "current_path": "/home/test/yolomux.dev1",
                "git_root": "/home/test/yolomux.dev1",
                "branch": "pinned-popover",
            }
        },
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    browser.execute_script("popoverShowDelayMs = 0;")
    fast_pointer_actions(browser).move_to_element(browser.find_element("css selector", '.dockview-pane-tab[data-pane-tab="1"]')).perform()
    browser.execute_async_script("const done = arguments[arguments.length - 1]; setTimeout(done, 250);")
    assert browser.execute_script("return document.querySelector('.pane-tab-detached-popover.popover-open') === null;")
    browser.execute_script("setTabPinned('1', true);")
    metrics = browser.execute_script(
            """
            const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
            if (!tab?.classList.contains('pinned-tab')) return false;
            return {
              pinned: tab.classList.contains('pinned-tab'),
              hasPinIcon: Boolean(tab.querySelector('.pane-tab-pin-icon')),
              popoverOpen: tab.classList.contains('popover-open'),
            };
            """
        )
    assert metrics == {"pinned": True, "hasPinIcon": True, "popoverOpen": False}, metrics


def test_dockview_separator_inactive_tab_and_preview_colors_match_tokens(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    metrics = browser.execute_script(
        """
        const group = document.querySelector('.dv-groupview');
        const panel = group.querySelector('.dockview-panel-content > .panel');
        const inactiveTab = document.querySelector('.dv-tab.dv-inactive-tab > .dockview-pane-tab:not(.active)');
        const strip = inactiveTab?.closest('.dv-tabs-and-actions-container');
        const sash = document.querySelector('.dv-sash');
        group.classList.add('drag-over', 'drop-preview', 'drop-preview-left');
        group.dataset.dropLabel = 'left';
        const groupStyle = getComputedStyle(group);
        const panelStyle = panel ? getComputedStyle(panel) : null;
        const stripStyle = strip ? getComputedStyle(strip) : null;
        const tabStyle = inactiveTab ? getComputedStyle(inactiveTab) : null;
        const separatorHover = window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background;
        const separatorLineSize = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--pane-resizer-line-size')) || 0;
        const previewStyle = getComputedStyle(group, '::before');
        const sashStyle = sash ? getComputedStyle(sash, '::before') : null;
        const result = {
          groupBorder: [groupStyle.borderTopWidth, groupStyle.borderRightWidth, groupStyle.borderBottomWidth, groupStyle.borderLeftWidth],
          panelBorder: panelStyle ? [panelStyle.borderTopWidth, panelStyle.borderRightWidth, panelStyle.borderBottomWidth, panelStyle.borderLeftWidth] : [],
          inactiveBg: tabStyle?.backgroundColor || '',
          stripBg: stripStyle?.backgroundColor || '',
          previewBorderColor: previewStyle.borderLeftColor,
          separatorHover,
          sashBg: sashStyle?.backgroundColor || '',
          sashBeforeWidth: sashStyle ? parseFloat(sashStyle.width) || 0 : 0,
          separatorLineSize,
        };
        group.classList.remove('drag-over', 'drop-preview', 'drop-preview-left');
        delete group.dataset.dropLabel;
        return result;
        """
    )
    assert metrics["groupBorder"] == ["0px", "0px", "0px", "0px"]
    assert metrics["panelBorder"] == ["0px", "0px", "0px", "0px"]
    assert metrics["inactiveBg"] == metrics["stripBg"]
    assert metrics["previewBorderColor"] == metrics["separatorHover"]
    assert metrics["sashBg"]
    assert metrics["sashBeforeWidth"] <= metrics["separatorLineSize"] + 0.1
    fast_pointer_actions(browser).move_to_element(browser.find_element("css selector", ".dv-sash")).perform()
    hover_metrics = WebDriverWait(browser, 5, poll_frequency=0.05).until(
        lambda driver: driver.execute_script(
            """
            const sashStyle = getComputedStyle(document.querySelector('.dv-sash'), '::before');
            const docStyle = getComputedStyle(document.documentElement);
            const result = {
              sashBg: sashStyle.backgroundColor,
              hoverBg: window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background,
              sashBeforeWidth: parseFloat(sashStyle.width) || 0,
              hoverLineSize: parseFloat(docStyle.getPropertyValue('--pane-resizer-hover-line-size')) || 0,
            };
            return result.sashBg === result.hoverBg ? result : false;
            """
        )
    )
    assert hover_metrics["sashBeforeWidth"] <= hover_metrics["hoverLineSize"] + 0.1
    assert hover_metrics["sashBeforeWidth"] >= metrics["sashBeforeWidth"]


def test_separator_color_preference_recolors_drop_previews(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    metrics = browser.execute_script(
        """
        applyFixtureSettingsPatch({appearance: {separator_color: 'purple'}}, {immediate: true});
        const expectedProbe = document.createElement('div');
        expectedProbe.style.borderLeft = '2px dashed var(--pane-resizer-hover-bg)';
        expectedProbe.style.position = 'absolute';
        expectedProbe.style.left = '-1000px';
        document.body.append(expectedProbe);
        const expected = getComputedStyle(expectedProbe).borderLeftColor;
        expectedProbe.remove();

        const tabStrip = document.createElement('div');
        tabStrip.className = 'pane-tabs tab-drop-preview';
        tabStrip.style.cssText = 'position:absolute;left:20px;top:20px;width:220px;height:28px;--tab-drop-x:40px;--tab-drop-y:0px;--tab-drop-height:24px;';
        document.body.append(tabStrip);
        const tabInsertion = getComputedStyle(tabStrip, '::after').borderLeftColor;
        tabStrip.remove();

        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
        const groupRect = group.getBoundingClientRect();
        group.classList.add('drag-over', 'drop-preview', 'drop-preview-left');
        const panePreview = getComputedStyle(group, '::before').borderLeftColor;
        group.classList.remove('drag-over', 'drop-preview', 'drop-preview-left');

        const gridNode = document.querySelector('#grid');
        gridNode.classList.add('drop-preview', 'drop-preview-root', 'drop-preview-right');
        const rootPreview = getComputedStyle(gridNode, '::before').borderLeftColor;
        gridNode.classList.remove('drop-preview', 'drop-preview-root', 'drop-preview-right');

        window.__filePreviewOpen = null;
        window.openDraggedFilesInEditor = (payload, options) => {
          window.__filePreviewOpen = {payload, options};
        };
        const target = group.querySelector('.dockview-panel-content') || group;
        const store = {
          'application/x-yolomux-file': JSON.stringify({path: '/home/test/yolomux.dev/README.md', paths: ['/home/test/yolomux.dev/README.md'], kind: 'file'}),
          'text/plain': '/home/test/yolomux.dev/README.md',
        };
        const dataTransfer = {
          types: Object.keys(store),
          dropEffect: '',
          effectAllowed: 'copy',
          getData(type) { return store[type] || ''; },
          setData(type, value) { store[type] = String(value); },
        };
        const event = new Event('dragover', {bubbles: true, cancelable: true});
        Object.defineProperty(event, 'clientX', {value: Math.round(groupRect.left + 8)});
        Object.defineProperty(event, 'clientY', {value: Math.round(groupRect.top + groupRect.height / 2)});
        Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
        target.dispatchEvent(event);
        const fileDragPreview = getComputedStyle(group, '::before').borderLeftColor;
        const fileDropEffect = dataTransfer.dropEffect;
        clearDropPreview();

        return {
          expected,
          token: getComputedStyle(document.documentElement).getPropertyValue('--pane-resizer-hover-bg').trim(),
          tabInsertion,
          panePreview,
          rootPreview,
          fileDragPreview,
          fileDropEffect,
        };
        """
    )
    assert metrics["token"].startswith("rgb("), metrics
    assert metrics["tabInsertion"] == metrics["expected"], metrics
    assert metrics["panePreview"] == metrics["expected"], metrics
    assert metrics["rootPreview"] == metrics["expected"], metrics
    assert metrics["fileDragPreview"] == metrics["expected"], metrics
    assert metrics["fileDropEffect"] == "copy", metrics


def test_dockview_active_ring_follows_pane_spacing_without_thickening_sash(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    metrics = browser.execute_script(
        """
        applyFixtureSettingsPatch({appearance: {pane_spacing: 6, pane_ring_opacity: 75}}, {immediate: true});
        const activePanel = document.querySelector('#panel-1');
        const inactivePanel = document.querySelector('#panel-2');
        activePanel.classList.add('active-pane', 'focused-pane');
        inactivePanel.classList.remove('active-pane', 'focused-pane', 'typing-ready-pane');
        const activeGroup = activePanel.closest('.dv-groupview');
        const inactiveGroup = inactivePanel.closest('.dv-groupview');
        const activeRing = getComputedStyle(activeGroup, '::after');
        const inactiveRing = getComputedStyle(inactiveGroup, '::after');
        const activeGroupStyle = getComputedStyle(activeGroup);
        const activePanelStyle = getComputedStyle(activePanel);
        const activeGroupRect = activeGroup.getBoundingClientRect();
        const activePanelRect = activePanel.getBoundingClientRect();
        const activeTerminalRect = activePanel.querySelector('.terminal')?.getBoundingClientRect();
        const activeXtermRect = activePanel.querySelector('.terminal .xterm')?.getBoundingClientRect();
        const sash = document.querySelector('.dv-sash');
        const sashStyle = getComputedStyle(sash);
        const sashBefore = getComputedStyle(sash, '::before');
        const docStyle = getComputedStyle(document.documentElement);
        const paneGapPx = parseFloat(docStyle.getPropertyValue('--pane-split-gap')) || 0;
        return {
          paneGap: docStyle.getPropertyValue('--pane-split-gap').trim(),
          paneGapPx,
          activeRingBorderWidth: activeRing.borderTopWidth,
          activeRingBorderColor: activeRing.borderTopColor,
          activeRingPointerEvents: activeRing.pointerEvents,
          inactiveRingBorderWidth: inactiveRing.borderTopWidth,
          inactiveRingBorderColor: inactiveRing.borderTopColor,
          groupBorder: [activeGroupStyle.borderTopWidth, activeGroupStyle.borderRightWidth, activeGroupStyle.borderBottomWidth, activeGroupStyle.borderLeftWidth],
          panelBorder: [activePanelStyle.borderTopWidth, activePanelStyle.borderRightWidth, activePanelStyle.borderBottomWidth, activePanelStyle.borderLeftWidth],
          sashBackground: sashStyle.backgroundColor,
          sashBeforeWidth: parseFloat(sashBefore.width) || 0,
          separatorLineSize: parseFloat(docStyle.getPropertyValue('--pane-resizer-line-size')) || 0,
          groupPadding: [activeGroupStyle.paddingTop, activeGroupStyle.paddingRight, activeGroupStyle.paddingBottom, activeGroupStyle.paddingLeft],
          panelInset: {
            left: activePanelRect.left - activeGroupRect.left,
            right: activeGroupRect.right - activePanelRect.right,
            bottom: activeGroupRect.bottom - activePanelRect.bottom,
          },
          terminalInset: activeTerminalRect ? {
            left: activeTerminalRect.left - activeGroupRect.left,
            right: activeGroupRect.right - activeTerminalRect.right,
            bottom: activeGroupRect.bottom - activeTerminalRect.bottom,
          } : null,
          xtermInset: activeXtermRect ? {
            left: activeXtermRect.left - activeGroupRect.left,
            right: activeGroupRect.right - activeXtermRect.right,
            bottom: activeGroupRect.bottom - activeXtermRect.bottom,
          } : null,
        };
        """
    )
    assert metrics["paneGap"] == "6px", metrics
    assert metrics["activeRingBorderWidth"] == "6px", metrics
    assert metrics["activeRingBorderColor"] not in ("rgba(0, 0, 0, 0)", "transparent"), metrics
    assert metrics["activeRingPointerEvents"] == "none", metrics
    assert metrics["inactiveRingBorderWidth"] == "6px", metrics
    assert metrics["inactiveRingBorderColor"] in ("rgba(0, 0, 0, 0)", "transparent", "color(srgb 0 0 0 / 0)"), metrics
    assert metrics["groupBorder"] == ["0px", "0px", "0px", "0px"], metrics
    assert metrics["panelBorder"] == ["0px", "0px", "0px", "0px"], metrics
    assert metrics["sashBackground"] in ("rgba(0, 0, 0, 0)", "transparent"), metrics
    assert metrics["sashBeforeWidth"] <= metrics["separatorLineSize"] + 0.1, metrics
    assert metrics["groupPadding"] == ["6px", "6px", "6px", "6px"], metrics
    assert metrics["panelInset"]["left"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["panelInset"]["right"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["panelInset"]["bottom"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["terminalInset"]["left"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["terminalInset"]["right"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["terminalInset"]["bottom"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["xtermInset"]["left"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["xtermInset"]["right"] >= metrics["paneGapPx"] - 0.5, metrics
    assert metrics["xtermInset"]["bottom"] >= metrics["paneGapPx"] - 0.5, metrics


def test_dockview_pane_spacing_multiple_values_keep_terminal_inside_ring(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    metrics = browser.execute_script(
        """
        const activePanel = document.querySelector('#panel-1');
        activePanel.classList.add('active-pane', 'focused-pane');
        const activeGroup = activePanel.closest('.dv-groupview');
        const docStyle = getComputedStyle(document.documentElement);
        const snapshots = [];
        for (const value of [0, 3, 12, 20]) {
          applyFixtureSettingsPatch({appearance: {pane_spacing: value, pane_ring_opacity: 75}}, {immediate: true});
          const groupStyle = getComputedStyle(activeGroup);
          const ring = getComputedStyle(activeGroup, '::after');
          const groupRect = activeGroup.getBoundingClientRect();
          const panelRect = activePanel.getBoundingClientRect();
          const terminalRect = activePanel.querySelector('.terminal')?.getBoundingClientRect();
          const xtermRect = activePanel.querySelector('.terminal .xterm')?.getBoundingClientRect();
          const paneGapPx = parseFloat(docStyle.getPropertyValue('--pane-split-gap')) || 0;
          snapshots.push({
            value,
            paneGap: docStyle.getPropertyValue('--pane-split-gap').trim(),
            paneGapPx,
            ringWidth: ring.borderTopWidth,
            groupBorder: [groupStyle.borderTopWidth, groupStyle.borderRightWidth, groupStyle.borderBottomWidth, groupStyle.borderLeftWidth],
            panelInset: {
              left: panelRect.left - groupRect.left,
              right: groupRect.right - panelRect.right,
              bottom: groupRect.bottom - panelRect.bottom,
            },
            terminalInset: terminalRect ? {
              left: terminalRect.left - groupRect.left,
              right: groupRect.right - terminalRect.right,
              bottom: groupRect.bottom - terminalRect.bottom,
            } : null,
            xtermInset: xtermRect ? {
              left: xtermRect.left - groupRect.left,
              right: groupRect.right - xtermRect.right,
              bottom: groupRect.bottom - xtermRect.bottom,
            } : null,
          });
        }
        return snapshots;
        """
    )
    assert [item["value"] for item in metrics] == [0, 3, 12, 20], metrics
    for item in metrics:
        assert item["paneGap"] == f"{item['value']}px", item
        assert item["ringWidth"] == f"{item['value']}px", item
        assert item["groupBorder"] == ["0px", "0px", "0px", "0px"], item
        for rect_key in ["panelInset", "terminalInset", "xtermInset"]:
            assert item[rect_key]["left"] >= item["paneGapPx"] - 0.5, item
            assert item[rect_key]["right"] >= item["paneGapPx"] - 0.5, item
            assert item[rect_key]["bottom"] >= item["paneGapPx"] - 0.5, item


def test_dockview_complex_layout_sash_hit_targets_stay_transparent(browser, tmp_path):
    encoded_file = "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2FDONE.md"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        (
            f"?sessions=files,5,{encoded_file},2"
            f"&layout=row@20(slot1,row@50(left,col@50(slot2,slot3)))"
            f"&tabs=slot1:files;left:5;slot2:{encoded_file};slot3:2"
        ),
        sessions=["5", "2"],
    )
    wait_for_dockview(browser, min_tabs=4)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelectorAll('.dv-groupview').length === 4
              && document.querySelectorAll('.dv-sash').length >= 3
              && Array.from(document.querySelectorAll('.dv-groupview'))
                .every(group => group.getBoundingClientRect().width > 0 && group.getBoundingClientRect().height > 0);
            """
        )
    )
    metrics = browser.execute_script(
        """
        const transparent = new Set(['rgba(0, 0, 0, 0)', 'transparent']);
        const docStyle = getComputedStyle(document.documentElement);
        const lineSize = parseFloat(docStyle.getPropertyValue('--pane-resizer-line-size')) || 0;
        const separatorBg = window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-bg)').background;
        const rectFor = node => {
          const rect = node.getBoundingClientRect();
          return {width: rect.width, height: rect.height, left: rect.left, top: rect.top};
        };
        const sashes = Array.from(document.querySelectorAll('.dv-sash')).map(sash => {
          const style = getComputedStyle(sash);
          const before = getComputedStyle(sash, '::before');
          const split = sash.closest('.dv-split-view-container')?.className || '';
          return {
            split,
            rect: rectFor(sash),
            bg: style.backgroundColor,
            beforeBg: before.backgroundColor,
            beforeWidth: parseFloat(before.width) || 0,
            beforeHeight: parseFloat(before.height) || 0,
            horizontal: split.includes('dv-horizontal'),
            vertical: split.includes('dv-vertical'),
            transparent: transparent.has(style.backgroundColor),
          };
        });
        const groups = Array.from(document.querySelectorAll('.dv-groupview')).map(group => {
          const groupStyle = getComputedStyle(group);
          const panel = group.querySelector('.dockview-panel-content > .panel');
          const panelStyle = panel ? getComputedStyle(panel) : null;
          return {
            tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
            groupBorder: [groupStyle.borderTopWidth, groupStyle.borderRightWidth, groupStyle.borderBottomWidth, groupStyle.borderLeftWidth],
            panelBorder: panelStyle ? [panelStyle.borderTopWidth, panelStyle.borderRightWidth, panelStyle.borderBottomWidth, panelStyle.borderLeftWidth] : [],
          };
        });
        return {sashes, groups, lineSize, separatorBg};
        """
    )
    assert len(metrics["groups"]) == 4
    assert len(metrics["sashes"]) >= 3
    assert any("__finder__" in group["tabs"] for group in metrics["groups"])
    assert any("5" in group["tabs"] for group in metrics["groups"])
    assert any("2" in group["tabs"] for group in metrics["groups"])
    assert any(any(tab.startswith("file:") for tab in group["tabs"]) for group in metrics["groups"])
    for group in metrics["groups"]:
        assert group["groupBorder"] == ["0px", "0px", "0px", "0px"]
        assert group["panelBorder"] in (["0px", "0px", "0px", "0px"], [])
    for sash in metrics["sashes"]:
        assert sash["transparent"] is True, sash
        assert sash["beforeBg"] == metrics["separatorBg"]
        if sash["horizontal"]:
            assert sash["beforeWidth"] <= metrics["lineSize"] + 0.1
        if sash["vertical"]:
            assert sash["beforeHeight"] <= metrics["lineSize"] + 0.1

    first_sash = browser.find_element("css selector", ".dv-sash")
    fast_pointer_actions(browser).move_to_element(first_sash).perform()
    hover_metrics = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const sash = document.querySelector('.dv-sash:hover');
            if (!sash) return false;
            const style = getComputedStyle(sash);
            const before = getComputedStyle(sash, '::before');
            const docStyle = getComputedStyle(document.documentElement);
            const hoverBg = window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background;
            const hoverLineSize = parseFloat(docStyle.getPropertyValue('--pane-resizer-hover-line-size')) || 0;
            const split = sash.closest('.dv-split-view-container')?.className || '';
            if (before.backgroundColor !== hoverBg) return false;
            return {
              bg: style.backgroundColor,
              beforeBg: before.backgroundColor,
              beforeWidth: parseFloat(before.width) || 0,
              beforeHeight: parseFloat(before.height) || 0,
              hoverBg,
              hoverLineSize,
              horizontal: split.includes('dv-horizontal'),
              vertical: split.includes('dv-vertical'),
            };
            """
        )
    )
    assert hover_metrics["bg"] in ("rgba(0, 0, 0, 0)", "transparent")
    assert hover_metrics["beforeBg"] == hover_metrics["hoverBg"]
    if hover_metrics["horizontal"]:
        assert hover_metrics["beforeWidth"] <= hover_metrics["hoverLineSize"] + 0.1
    if hover_metrics["vertical"]:
        assert hover_metrics["beforeHeight"] <= hover_metrics["hoverLineSize"] + 0.1


def test_dockview_touch_sashes_use_centered_handle_and_small_grip(browser, tmp_path):
    browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width": 834, "height": 1112, "deviceScaleFactor": 1, "mobile": True})
    browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": True})
    try:
        load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2", sessions=["1", "2"])
        wait_for_dockview(browser, min_tabs=2)
        metrics = browser.execute_script(
            """
            document.documentElement.style.setProperty('--pane-resizer-hit-inset', '20px');
            const sashes = Array.from(document.querySelectorAll('.dv-sash')).map(sash => {
              const rect = sash.getBoundingClientRect();
              const before = getComputedStyle(sash, '::before');
              const after = getComputedStyle(sash, '::after');
              const horizontal = sash.closest('.dv-split-view-container')?.classList.contains('dv-horizontal');
              return {
                horizontal,
                sashSize: horizontal ? rect.width : rect.height,
                visibleLineSize: horizontal ? parseFloat(before.width) : parseFloat(before.height),
                hitSize: horizontal ? parseFloat(after.height) : parseFloat(after.width),
                hitPointerEvents: after.pointerEvents,
              };
            });
            return {
              sashes,
              rootHitInset: getComputedStyle(document.documentElement).getPropertyValue('--pane-resizer-hit-inset').trim(),
            };
            """
        )
        assert metrics["rootHitInset"] == "20px", metrics
        assert metrics["sashes"], metrics
        for sash in metrics["sashes"]:
            assert 3 <= sash["visibleLineSize"] <= 5, sash
            assert 43 <= sash["hitSize"] <= 45, sash
            assert sash["hitPointerEvents"] == "auto", sash
    finally:
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})


def test_roomy_portrait_ipad_tab_menu_keeps_directional_splits(browser, tmp_path):
    original_user_agent = browser.execute_script("return navigator.userAgent")
    browser.execute_cdp_cmd(
        "Network.setUserAgentOverride",
        {"userAgent": "Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1"},
    )
    try:
        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=1,2&layout=left&tabs=left:1,2",
            sessions=["1", "2"],
            grid_width=834,
            grid_height=1000,
        )
        # The shared Dockview loader establishes its desktop window first. Apply
        # device emulation afterwards so that setup cannot replace the requested
        # viewport on Chrome/macOS.
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": True})
        browser.execute_cdp_cmd(
            "Emulation.setDeviceMetricsOverride",
            {"width": 834, "height": 1112, "deviceScaleFactor": 1, "mobile": False},
        )
        browser.execute_script("dispatchEvent(new Event('resize'))")
        wait_for_dockview(browser, min_tabs=2)
        metrics = browser.execute_script(
            """
            const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
            const tabRect = tab?.getBoundingClientRect();
            tab?.dispatchEvent(new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              clientX: (tabRect?.left || 0) + (tabRect?.width || 0) / 2,
              clientY: tabRect?.bottom || 0,
            }));
            const paneRect = tab?.closest('.dv-groupview')?.getBoundingClientRect();
            const buttons = Array.from(document.querySelectorAll('.session-context-menu .tab-split-action'));
            return {
              viewport: {width: innerWidth, height: innerHeight},
              pane: {width: paneRect?.width || 0, height: paneRect?.height || 0},
              tabletDesktop: tabletUsesDesktopLayout(),
              singleColumn: narrowSingleColumnMode(),
              groups: Array.from(document.querySelectorAll('.session-context-menu .tab-split-actions')).map(group => group.dataset.tabActionKind),
              enabledMoves: buttons
                .filter(button => button.classList.contains('tab-move-action') && !button.disabled)
                .map(button => button.dataset.direction),
              buttonCount: buttons.length,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )
        assert metrics["viewport"] == {"width": 834, "height": 1112}, metrics
        assert metrics["pane"]["width"] >= 800 and metrics["pane"]["height"] >= 900, metrics
        assert metrics["tabletDesktop"] is False and metrics["singleColumn"] is False, metrics
        assert metrics["groups"] == ["move", "swap"] and metrics["buttonCount"] == 8, metrics
        assert metrics["enabledMoves"] == ["left", "right", "top", "bottom"], metrics
        assert metrics["errors"] == [], metrics
    finally:
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})
        browser.execute_cdp_cmd("Network.setUserAgentOverride", {"userAgent": original_user_agent})


def test_dockview_touch_finder_close_is_outside_splitter_hit_target(browser, tmp_path):
    # A side pane needs at least 900 px of viewport width (the 300 px pane minimum
    # must fit within its one-third viewport cap). Keep the iPad touch path while
    # giving Finder and the terminal separate groups to minimize between.
    browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width": 1024, "height": 1112, "deviceScaleFactor": 1, "mobile": True})
    browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": True})
    try:
        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=files,1&layout=row@30(left,slot1)&tabs=left:files;slot1:1",
            sessions=["1"],
            file_explorer_open_intent="1",
        )
        wait_for_dockview(browser, min_tabs=2)
        result = browser.execute_script(
            """
            const close = document.querySelector('[data-pane-minimize="__finder__"]');
            if (!close) return {error: 'Finder close control missing'};
            const rect = close.getBoundingClientRect();
            const point = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            const pointTargetsClose = point === close || point?.closest?.('[data-pane-minimize="__finder__"]') === close;
            return {pointTargetsClose, disabled: close.disabled, canMinimize: canPaneMinimize('__finder__'),
                  narrow: narrowSingleColumnMode(), advanced: tabberIsAdvanced(), selections: [...(tabberNormalSelections || [])],
                  tabberInLayout: itemInLayout(tabberItemId), finderSlot: slotForItem('__finder__'),
                  sessionSlot: slotForItem('1'), tabs: paneTabs(slotForItem('__finder__'))};
            """
        )
        assert result.get("error") is None, result
        assert result["pointTargetsClose"] is True, result
        assert result["disabled"] is False and result["canMinimize"] is True, result
        assert result["finderSlot"] != result["sessionSlot"], result
        trusted_touch_tap(browser, '[data-pane-minimize="__finder__"]')
        try:
            WebDriverWait(browser, 5).until(lambda driver: not driver.execute_script("return itemInLayout(fileExplorerItemId)"))
        except TimeoutException as error:
            raise AssertionError(browser.execute_script("""
              return {inLayout: itemInLayout(fileExplorerItemId),
                slot: slotForItem(fileExplorerItemId), tabs: paneTabs(slotForItem(fileExplorerItemId)),
                narrow: narrowSingleColumnMode(), advanced: tabberIsAdvanced(), selections: tabberNormalSelections,
                tabberInLayout: itemInLayout(tabberItemId), width: innerWidth, height: innerHeight};
            """)) from error
        assert browser.execute_script("return itemInLayout(fileExplorerItemId)") is False
    finally:
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})


def test_dockview_hidden_inner_header_keeps_terminal_content_full_height(browser, tmp_path):
    encoded_file = "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2FDONE.md"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        (
            f"?sessions=files,5,{encoded_file},2"
            f"&layout=row@20(slot1,row@50(left,col@50(slot2,slot3)))"
            f"&tabs=slot1:files;left:5;slot2:{encoded_file};slot3:2"
        ),
        sessions=["5", "2"],
        terminal_css=".terminal { width: 100%; height: 100%; }",
    )
    wait_for_dockview(browser, min_tabs=4)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const item = terminals.get('5');
            return document.querySelector('#term-5 .xterm') && item?.term?.rows > 20;
            """
        )
    )
    metrics = browser.execute_script(
        """
        const rectFor = node => {
          const rect = node.getBoundingClientRect();
          return {top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height};
        };
        const panel = document.querySelector('#panel-5');
        const head = panel.querySelector('.panel-head');
        const detail = panel.querySelector('.panel-detail-row');
        const pane = panel.querySelector('#terminal-pane-5');
        const terminal = panel.querySelector('#term-5');
        const xterm = panel.querySelector('#term-5 .xterm');
        const panelRect = rectFor(panel);
        const detailRect = rectFor(detail);
        const paneRect = rectFor(pane);
        const terminalRect = rectFor(terminal);
        const xtermRect = rectFor(xterm);
        return {
          panelCollapsed: panel.classList.contains('dockview-inner-head-collapsed'),
          innerHeadHidden: head.hidden === true,
          innerHeadDisplay: getComputedStyle(head).display,
          panelRows: getComputedStyle(panel).gridTemplateRows.trim().split(/\\s+/),
          panelHeight: panelRect.height,
          detailHeight: detailRect.height,
          paneHeight: paneRect.height,
          terminalHeight: terminalRect.height,
          xtermHeight: xtermRect.height,
          paneBottomDelta: Math.abs(panelRect.bottom - paneRect.bottom),
          terminalBottomDelta: Math.abs(paneRect.bottom - terminalRect.bottom),
          xtermBottomDelta: Math.abs(terminalRect.bottom - xtermRect.bottom),
          termRows: terminals.get('5')?.term?.rows || 0,
          termCols: terminals.get('5')?.term?.cols || 0,
        };
        """
    )
    assert metrics["panelCollapsed"] is True
    assert metrics["innerHeadHidden"] is True
    assert metrics["innerHeadDisplay"] == "none"
    assert len(metrics["panelRows"]) == 2
    assert metrics["paneHeight"] >= metrics["panelHeight"] - metrics["detailHeight"] - 2
    assert metrics["terminalHeight"] >= metrics["paneHeight"] - 1
    assert metrics["xtermHeight"] >= metrics["terminalHeight"] - 1
    assert metrics["paneBottomDelta"] <= 1
    assert metrics["terminalBottomDelta"] <= 1
    assert metrics["xtermBottomDelta"] <= 1
    assert metrics["termRows"] > 20
    assert metrics["termCols"] >= 40


def test_terminal_fit_ignores_duplicate_resize_observer_echoes(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        terminal_css=".terminal { width: 720px; height: 260px; }",
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return typeof fitTerminal === 'function'
              && document.querySelector('#term-1 .xterm')
              && terminals.get('1')?.term;
            """
        )
    )
    metrics = browser.execute_script(
        """
        const container = document.getElementById('term-1');
        const pane = document.getElementById('terminal-pane-1');
        const item = terminals.get('1');
        pane.classList.add('active');
        container.style.width = '720px';
        container.style.height = '260px';
        container.style.padding = '0';
        item.term.cols = 80;
        item.term.rows = 24;
        item.lastFitSignature = '';
        item.term._core = {_renderService: {_renderer: {dimensions: {css: {cell: {width: 9, height: 18}}}}}};
        window.__terminalResizeCalls = [];
        fitTerminal('1');
        const afterFirst = {cols: item.term.cols, rows: item.term.rows, calls: [...window.__terminalResizeCalls]};
        fitTerminal('1');
        const afterEcho = {cols: item.term.cols, rows: item.term.rows, calls: [...window.__terminalResizeCalls]};
        container.style.width = '360px';
        fitTerminal('1');
        const originalRefresh = item.term.refresh.bind(item.term);
        let refreshCalls = 0;
        item.term.refresh = (...args) => { refreshCalls += 1; return originalRefresh(...args); };
        const originalSend = item.socket.send.bind(item.socket);
        const ownershipCalls = [];
        item.socket.send = payload => {
          const message = JSON.parse(payload);
          if (message.type === 'resize' && message.activate === true) ownershipCalls.push(message);
          return originalSend(payload);
        };
        fitTerminal('1', {claim: true});
        item.term.refresh = originalRefresh;
        item.socket.send = originalSend;
        return {
          afterFirst,
          afterEcho,
          afterWidthChange: {cols: item.term.cols, rows: item.term.rows, calls: [...window.__terminalResizeCalls]},
          afterUnchangedOwnershipClaim: {refreshCalls, ownershipCalls},
        };
        """
    )
    assert metrics["afterFirst"]["calls"] == [{"cols": 79, "rows": 14}]
    assert metrics["afterEcho"]["calls"] == [{"cols": 79, "rows": 14}]
    assert metrics["afterWidthChange"]["cols"] == 40
    assert metrics["afterWidthChange"]["rows"] == 14
    assert metrics["afterWidthChange"]["calls"] == [{"cols": 79, "rows": 14}, {"cols": 40, "rows": 14}]
    assert metrics["afterUnchangedOwnershipClaim"]["refreshCalls"] == 0, metrics
    assert len(metrics["afterUnchangedOwnershipClaim"]["ownershipCalls"]) == 1, metrics


def test_dockview_header_actions_stay_on_first_row(browser, tmp_path):
    sessions = [str(index) for index in range(1, 8)]
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4,5,6,7&layout=left&tabs=left:1,2,3,4,5,6,7",
        sessions=sessions,
    )
    wait_for_dockview(browser, min_tabs=7)
    wait_for_dockview_tab_geometry(browser, min_tabs=7, min_width=150, min_rows=2)
    metrics = browser.execute_script(
        """
        const header = document.querySelector('.dv-tabs-and-actions-container');
        const tabsContainer = header.querySelector('.dv-tabs-container');
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
        const rectFor = rect => ({left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom), width: Math.round(rect.width), height: Math.round(rect.height)});
        const tabRects = Array.from(document.querySelectorAll('.dockview-pane-tab')).map(item => rectFor(item.getBoundingClientRect()));
        const actions = document.querySelector('.dockview-pane-header-actions .tabs');
        const actionButtons = Array.from(document.querySelectorAll('.dockview-pane-header-actions .tab'));
        const panel = document.querySelector('#panel-1');
        const innerHead = document.querySelector('#panel-1 .panel-head');
        const headerRect = header.getBoundingClientRect();
        const tabRect = tab.getBoundingClientRect();
        const actionsRect = actions.getBoundingClientRect();
        const actionButtonRects = actionButtons.map(button => button.getBoundingClientRect());
        const actionBox = rectFor(actionsRect);
        const firstRowTabs = tabRects.filter(rect => Math.abs(rect.top - Math.round(tabRect.top)) <= 3);
        const overlappingTabs = tabRects.filter(rect => (
          rect.right > actionBox.left - 1
          && rect.left < actionBox.right + 1
          && rect.bottom > actionBox.top + 1
          && rect.top < actionBox.bottom - 1
        ));
        const panelRect = panel.getBoundingClientRect();
        const innerHeadRect = innerHead.getBoundingClientRect();
        const innerHeadStyle = getComputedStyle(innerHead);
        return {
          headerHeight: Math.round(headerRect.height),
          tabHeight: Math.round(tabRect.height),
          maxActionButtonHeight: Math.round(Math.max(...actionButtonRects.map(rect => rect.height))),
          firstRowTabsRight: Math.round(Math.max(...firstRowTabs.map(rect => rect.right))),
          overlappingTabs: overlappingTabs.map(rect => rectFor(rect)),
          tabRows: new Set(tabRects.map(rect => rect.top)).size,
          tabsOverflowX: getComputedStyle(tabsContainer).overflowX,
          tabsScrollWidth: Math.round(tabsContainer.scrollWidth),
          tabsClientWidth: Math.round(tabsContainer.clientWidth),
          reservedInlineSize: getComputedStyle(header).getPropertyValue('--dockview-header-actions-reserved-inline-size').trim(),
          tabCount: tabRects.length,
          headerRight: Math.round(headerRect.right),
          actionsLeft: Math.round(actionsRect.left),
          actionsRight: Math.round(actionsRect.right),
          actionsTopDelta: Math.abs(Math.round(actionsRect.top - tabRect.top)),
          actionsBottom: Math.round(actionsRect.bottom),
          tabBottom: Math.round(tabRect.bottom),
          innerHeadHidden: innerHead?.hidden === true,
          innerHeadDisplay: innerHeadStyle.display,
          innerHeadHeight: Math.round(innerHeadRect.height),
          panelTopDelta: Math.abs(Math.round(panelRect.top - headerRect.bottom)),
        };
        """
    )
    assert metrics["innerHeadHidden"] is True
    assert metrics["innerHeadDisplay"] == "none"
    assert metrics["innerHeadHeight"] == 0
    assert metrics["panelTopDelta"] <= 1
    assert metrics["tabCount"] == 7
    assert metrics["reservedInlineSize"].endswith("px")
    assert float(metrics["reservedInlineSize"][:-2]) >= 80
    assert metrics["actionsLeft"] >= metrics["firstRowTabsRight"] + 1
    assert metrics["overlappingTabs"] == []
    assert metrics["actionsRight"] <= metrics["headerRight"] + 1
    assert metrics["actionsTopDelta"] <= 3
    assert metrics["actionsBottom"] <= metrics["tabBottom"] + 3
    assert metrics["tabRows"] >= 2
    assert metrics["tabsOverflowX"] == "visible"
    assert metrics["tabsScrollWidth"] <= metrics["tabsClientWidth"] + 1
    assert metrics["headerHeight"] >= (metrics["tabHeight"] * 2) - 2
    assert metrics["maxActionButtonHeight"] <= 20
    assert metrics["maxActionButtonHeight"] <= metrics["tabHeight"] + 1


def test_dockview_virtual_pane_actions_stay_unshrunk_at_physical_top_right(browser, tmp_path):
    browser.set_window_size(900, 560)
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?debug=1&sessions=1&layout=row@52(left,right)&tabs=left:debug*;right:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            document.documentElement.style.setProperty('--pane-tab-height', '40px');
            document.documentElement.style.setProperty('--ui-font-size-2xs', '18px');
            document.documentElement.style.setProperty('--ui-font-size-xl', '24px');
            dockviewRefreshTabs();
            const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${debugPaneItemId}"]`);
            const group = tab?.closest('.dv-groupview');
            const header = group?.querySelector('.dv-tabs-and-actions-container');
            const rail = group?.querySelector('.dv-right-actions-container');
            const actions = group?.querySelector('.dockview-pane-header-actions:not([hidden])');
            const controls = [...(actions?.querySelectorAll('button') || [])].filter(button => !button.hidden);
            if (!header || !rail || !actions || controls.length < 3) return false;
            const box = node => {
              const rect = node.getBoundingClientRect();
              return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height};
            };
            return {
              header: box(header),
              rail: box(rail),
              actions: box(actions),
              controls: controls.map(button => ({classes: button.className, ...box(button), shrink: getComputedStyle(button).flexShrink})),
            };
            """
        )
    )
    assert metrics["rail"]["top"] - metrics["header"]["top"] <= 1, metrics
    assert abs(metrics["rail"]["right"] - metrics["header"]["right"]) <= 1, metrics
    assert metrics["actions"]["top"] - metrics["header"]["top"] <= 1, metrics
    shrinking_controls = [control for control in metrics["controls"] if control["shrink"] != "0"]
    assert shrinking_controls == [], shrinking_controls
    assert all(control["width"] >= 18 for control in metrics["controls"]), metrics
    assert all(abs(control["top"] - metrics["header"]["top"]) <= 1 for control in metrics["controls"]), metrics
    assert all(
        left["right"] <= right["left"] + 1
        for left, right in zip(metrics["controls"], metrics["controls"][1:])
    ), metrics


@pytest.mark.parametrize("grid_width", (1800, 1300, 1000, 900, 700))
def test_dockview_wrapped_tab_rows_share_one_control_reserved_flex_grid(browser, tmp_path, grid_width):
    sessions = [str(index) for index in range(1, 8)]
    transcript_sessions = {
        session: {
            "panes": [
                {
                    "target": f"%{session}",
                    "window": 0,
                    "window_name": "codex",
                    "window_active": True,
                    "active": True,
                    "process_label": "codex",
                }
            ]
        }
        for session in sessions
    }

    browser.set_window_size(grid_width + 100, 700)
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions={','.join(sessions)}&layout=left&tabs=left:{','.join(sessions)}",
        sessions=sessions,
        grid_width=grid_width,
        transcript_sessions=transcript_sessions,
    )
    wait_for_dockview(browser, min_tabs=len(sessions))
    metrics = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
                const sessionTab = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
                const group = sessionTab?.closest('.dv-groupview');
                const header = group?.querySelector('.dv-tabs-and-actions-container');
                const tabsContainer = header?.querySelector('.dv-tabs-container');
                const actions = group?.querySelector('.dockview-pane-header-actions:not([hidden])');
                const tabs = Array.from(tabsContainer?.querySelectorAll('.dv-tab') || []);
                const panel = group?.querySelector('.panel');
                const infoBar = panel?.querySelector('.pane-info-bar, .panel-detail-row');
                const windowButton = infoBar?.querySelector('.tmux-window-button');
                if (!header || !tabsContainer || !actions || !infoBar || !windowButton || tabs.length !== arguments[0]) return false;
                const {rect, rowsByTop} = window.__yomuxTestHelpers;
                const tabRects = tabs.map(rect);
                const rows = rowsByTop(tabRects);
                const reservation = tabsContainer.querySelector(':scope > .dockview-tab-first-row-reservation');
                const lastTabBottom = Math.max(...tabRects.map(value => value.bottom));
                const infoBarRect = infoBar.getBoundingClientRect();
                const windowButtonRect = windowButton.getBoundingClientRect();
                return {
                  rowCount: rows.length,
                  tabs: tabRects,
                  rows: rows.map(row => row.map(value => ({left: value.left, right: value.right, width: value.width}))),
                      tabsLeft: tabsContainer.getBoundingClientRect().left,
                      contentRight: tabsContainer.getBoundingClientRect().right,
                      reservation: reservation ? rect(reservation) : null,
                  actionLeft: actions.getBoundingClientRect().left,
                  headerBottom: header.getBoundingClientRect().bottom,
                  tabsBottom: tabsContainer.getBoundingClientRect().bottom,
                  lastTabBottom,
                  infoBarTop: infoBarRect.top,
                  windowButtonTop: windowButtonRect.top,
                };
            """,
            len(sessions),
        )
    )
    assert metrics["rowCount"] >= (1 if grid_width == 1800 else 2), {"grid_width": grid_width, **metrics}
    assert metrics["reservation"] is not None, metrics
    assert metrics["reservation"]["top"] == metrics["tabs"][0]["top"], metrics
    assert metrics["rows"][0][-1]["right"] <= metrics["reservation"]["left"] + 1, metrics
    assert_close(metrics["reservation"]["right"], metrics["contentRight"], 1.1, context=metrics)
    assert metrics["rows"][0][-1]["right"] <= metrics["actionLeft"] + 1, metrics
    assert_close(metrics["headerBottom"], metrics["lastTabBottom"], context=metrics)
    assert_close(metrics["tabsBottom"], metrics["lastTabBottom"], context=metrics)
    assert_close(metrics["infoBarTop"], metrics["lastTabBottom"], context=metrics)
    assert_close(metrics["windowButtonTop"], metrics["lastTabBottom"] + 1, context=metrics)
    for row in metrics["rows"]:
        assert_close(row[0]["left"], metrics["tabsLeft"], context=metrics)
        assert row[-1]["right"] <= metrics["contentRight"] + 0.1, metrics
        for previous, current in zip(row, row[1:]):
            assert_close(current["left"], previous["right"] + 1, context=metrics)


def test_dockview_window_bar_buttons_select_tmux_windows(browser, tmp_path):
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "codex", "window_active": True, "active": True, "process_label": "codex"},
                {"target": "%3", "window": 2, "window_name": "codex", "window_active": False, "active": True, "process_label": "pytest"},
            ],
        },
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelectorAll('.panel-detail-row [data-window-index]').length === 3;
            """
        )
    )
    buttons = browser.execute_script(
        """
        return Array.from(document.querySelectorAll('.panel-detail-row [data-window-index]')).map(button => ({
          text: button.querySelector('.tmux-window-name-label')?.textContent.trim() || button.textContent.trim(),
          index: button.dataset.windowIndex || '',
          pressed: button.getAttribute('aria-pressed') || '',
          active: button.classList.contains('active'),
        }));
        """
    )
    browser.execute_script("clearFocusedTerminal('1'); document.querySelector('.panel')?.classList.remove('focused-pane', 'active-pane')")
    browser.find_element("css selector", '.panel-detail-row [data-window-index="2"]').click()
    after_click_buttons = browser.execute_script(
        """
        return Array.from(document.querySelectorAll('.panel-detail-row [data-window-index]')).map(button => ({
          index: button.dataset.windowIndex || '',
          pressed: button.getAttribute('aria-pressed') || '',
          active: button.classList.contains('active'),
        }));
        """
    )
    fetches = browser.execute_script(
        """
        return window.__bootFetches
          .filter(item => item.path === '/api/tmux-window')
          .map(item => `${item.method} ${item.path}`);
        """
    )
    query = browser.execute_script(
        """
        const item = window.__bootFetches.find(entry => entry.path === '/api/tmux-window');
        return item ? new URLSearchParams(item.search || '').toString() : '';
        """
    )
    assert buttons == [
        {"text": "0:bash", "index": "0", "pressed": "false", "active": False},
        {"text": "1:codex", "index": "1", "pressed": "true", "active": True},
        {"text": "2:pytest", "index": "2", "pressed": "false", "active": False},
    ]
    assert after_click_buttons == [
        {"index": "0", "pressed": "false", "active": False},
        {"index": "1", "pressed": "false", "active": False},
        {"index": "2", "pressed": "true", "active": True},
    ]
    assert browser.execute_script("return document.querySelector('.panel')?.classList.contains('focused-pane')") is True
    assert fetches == ["POST /api/tmux-window"]
    assert query == "session=1&window=2"


def test_dockview_window_bar_keeps_all_agent_windows_through_stale_metadata_and_state_refreshes(browser, tmp_path):
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "node", "window_active": True, "active": True, "process_label": "codex"},
                {"target": "%2", "window": 1, "window_name": "claude", "window_active": False, "active": True, "process_label": "claude"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "codex", "state": "working", "window_index": 0, "window_name": "node", "window_label": "0:codex", "pane_target": "%1", "current": True, "window_active": True},
                    {"kind": "claude", "state": "idle", "window_index": 1, "window_name": "claude", "window_label": "1:claude", "pane_target": "%2"},
                    {"kind": "claude", "state": "idle", "window_index": 2, "window_name": "python3", "window_label": "2:claude", "pane_target": "%3"},
                    {"kind": "claude", "state": "idle", "window_index": 3, "window_name": "python3", "window_label": "3:claude", "pane_target": "%4"},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const payload = {...arguments[0], topology_generation: tmuxTopologyGeneration};
        const staleMetadata = {
          session_order: ['1'],
          sessions: {
            '1': {
              panes: [
                {target: '%1', window: 0, window_name: 'node', window_active: true, active: true, process_label: 'codex'},
                {target: '%2', window: 1, window_name: 'claude', window_active: false, active: true, process_label: 'claude'},
              ],
            },
          },
        };
        const buttons = () => Array.from(document.querySelectorAll('.panel-detail-row [data-window-index]')).map(button => ({
          index: button.dataset.windowIndex,
          label: button.querySelector('.tmux-window-name-text')?.textContent.trim() || '',
          hasActivity: !!button.querySelector('.agent-window-activity, .agent-window-agent-icon, .agent-window-status-dot'),
        }));
        const initialApply = applyAutoApprovePayload(payload);
        const beforeStaleMetadata = buttons();
        applySessionMetadataPayload(staleMetadata, {refreshAuto: false, refreshActivity: false, refreshContext: false})
          .then(() => {
            const afterStaleMetadata = buttons();
            const workingPayload = structuredClone(payload);
            workingPayload.sessions['1'].agent_windows[0].state = 'idle';
            workingPayload.sessions['1'].agent_windows[2].state = 'working';
            workingPayload.sessions['1'].agent_windows[3].state = 'working';
            applyAutoApprovePayload(workingPayload);
            done({initialApplyAccepted: initialApply?.applied === true, beforeStaleMetadata, afterStaleMetadata, afterStateRefresh: buttons()});
          })
          .catch(error => done({error: String(error)}));
        """,
        auto_approve_payload,
    )
    expected_buttons = [
        {"index": "0", "label": "0:codex", "hasActivity": True},
        {"index": "1", "label": "1:claude", "hasActivity": True},
        {"index": "2", "label": "2:claude", "hasActivity": True},
        {"index": "3", "label": "3:claude", "hasActivity": True},
    ]
    assert metrics == {
        "initialApplyAccepted": True,
        "beforeStaleMetadata": expected_buttons,
        "afterStaleMetadata": expected_buttons,
        "afterStateRefresh": expected_buttons,
    }, metrics
    browser.find_element("css selector", '.panel-detail-row [data-window-index="3"]').click()
    click_result = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const requests = window.__bootFetches.filter(entry => entry.path === '/api/tmux-window');
            if (requests.length !== 1) return false;
            const button = document.querySelector('.panel-detail-row [data-window-index="3"]');
            return {
              request: requests[0],
              active: button?.classList.contains('active') || false,
              pressed: button?.getAttribute('aria-pressed') || '',
            };
            """
        )
    )
    assert click_result["request"]["method"] == "POST", click_result
    assert click_result["request"]["search"] == "?session=1&window=3", click_result
    assert click_result["active"] is True, click_result
    assert click_result["pressed"] == "true", click_result


def test_dockview_focused_window_button_switches_before_poll_replaces_pressed_button(browser, tmp_path):
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": True, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "codex", "window_active": False, "active": True, "process_label": "codex"},
            ],
        },
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
    )
    wait_for_dockview(browser, min_tabs=1)
    result = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const panel = document.querySelector('.panel');
            const pressed = document.querySelector('.panel-detail-row [data-window-index="1"]');
            if (!panel || !pressed) return false;
            panel.classList.add('focused-pane', 'active-pane');
            pressed.dispatchEvent(new PointerEvent('pointerdown', {
              bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1,
            }));
            updatePanelControlLabels('1', {
              panes: [
                {target: '%1', window: 0, window_name: 'bash', window_active: true, active: true, process_label: 'bash-poll'},
                {target: '%2', window: 1, window_name: 'codex', window_active: false, active: true, process_label: 'codex'},
              ],
            });
            pressed.dispatchEvent(new PointerEvent('pointerup', {
              bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', button: 0,
            }));
            pressed.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, button: 0}));
            return {
              detachedAfterPoll: !pressed.isConnected,
              requestCount: window.__bootFetches.filter(entry => entry.path === '/api/tmux-window').length,
              request: window.__bootFetches.find(entry => entry.path === '/api/tmux-window') || null,
              targetActive: document.querySelector('.panel-detail-row [data-window-index="1"]')?.classList.contains('active') || false,
            };
            """
        )
    )
    assert result["detachedAfterPoll"] is True, result
    assert result["requestCount"] == 1, result
    assert result["request"] and result["request"]["method"] == "POST", result
    assert result["request"] and result["request"]["path"] == "/api/tmux-window", result
    assert result["request"] and result["request"]["search"] == "?session=1&window=1", result
    assert result["targetActive"] is True, result


def test_dockview_yellow_window_ball_click_switches_and_acknowledges(browser, tmp_path):
    stopped_ts = int(time.time()) - 5
    cooldown_key = '["agent-window","1","2","","claude","cooldown","stopped"]'
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "claude", "window_active": True, "active": True, "process_label": "claude"},
                {"target": "%3", "window": 2, "window_name": "claude", "window_active": False, "active": True, "process_label": "claude"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "claude", "state": "working", "window_index": 1, "window_label": "1:claude"},
                    {"kind": "claude", "state": "idle", "window_index": 2, "window_label": "2:claude", "working_stopped_ts": stopped_ts, "cooldown_attention_key": cooldown_key},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
            return !!button
              && !!button.querySelector('.agent-window-agent-icon')
              && !!button.querySelector('.agent-window-status-dot.status-indicator--cooldown')
              && document.querySelector('.panel-detail-row [data-window-index="1"]')?.classList.contains('active');
            """
        )
    )
    click_started = time.monotonic()
    browser.find_element("css selector", '.panel-detail-row [data-window-index="2"]').click()
    immediate = browser.execute_script(
        """
        const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
        return {
          active: button?.classList.contains('active') === true,
          pressed: button?.getAttribute('aria-pressed') || '',
          hasActivity: !!button?.querySelector('.agent-window-activity, .agent-window-agent-icon, .agent-window-status-dot'),
        };
        """
    )
    assert immediate == {
        "active": True,
        "pressed": "true",
        "hasActivity": True,
    }
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return window.__bootFetches.some(entry => entry.path === '/api/tmux-window')
              && document.querySelector('.panel-detail-row [data-window-index="2"]')?.classList.contains('active');
            """
        )
    )
    request = browser.execute_script(
        """
        const fetch = window.__bootFetches.find(entry => entry.path === '/api/tmux-window');
        return fetch ? `${fetch.method} ${fetch.path}?${new URLSearchParams(fetch.search || '').toString()}` : '';
        """
    )
    assert request == "POST /api/tmux-window?session=1&window=2"
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
            const tabDot = document.querySelector('.pane-tab[data-pane-tab="1"] .session-agent-activity-marker .agent-window-status-dot');
            return !!button
              && !!button.querySelector('.agent-window-agent-icon')
              && !button.querySelector('.agent-window-status-dot')
              && button.textContent.includes('2:claude')
              && !!tabDot
              && tabDot.classList.contains('status-indicator--working')
              && !tabDot.classList.contains('status-indicator--cooldown');
            """
        )
    )
    acknowledged_state = browser.execute_script(
        """
        const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
        return {
          hasWindowLabel: button?.textContent.includes('2:claude') === true,
          activityCount: button?.querySelectorAll('.agent-window-activity').length || 0,
          dotCount: button?.querySelectorAll('.agent-window-status-dot').length || 0,
          ackPosts: window.__bootFetches.filter(entry => entry.path === '/api/attention-ack').length,
        };
        """
    )
    assert time.monotonic() - click_started >= 0.6
    assert acknowledged_state == {"hasWindowLabel": True, "activityCount": 1, "dotCount": 0, "ackPosts": 1}


def test_go_status_payload_renders_working_completion_and_attention_together(browser, tmp_path):
    stopped_ts = int(time.time()) - 5
    cooldown_key = "go:cooldown:fixture-transition"
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": True, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "codex", "window_active": False, "active": True, "process_label": "codex"},
                {"target": "%3", "window": 2, "window_name": "codex", "window_active": False, "active": True, "process_label": "codex"},
                {"target": "%4", "window": 3, "window_name": "codex", "window_active": False, "active": True, "process_label": "codex"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "codex", "state": "working", "window_index": 1, "window_label": "1:codex"},
                    {"kind": "codex", "state": "idle", "window_index": 2, "window_label": "2:codex", "working_stopped_ts": stopped_ts, "transition_id": "go:transition:fixture-transition", "cooldown_attention_key": cooldown_key, "cooldown_acknowledged": False},
                    {"kind": "codex", "state": "needs-input", "window_index": 3, "window_label": "3:codex", "attention_key": "go:attention:fixture"},
                ],
            },
        },
        "rules": {"path": "/fixture/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const dot = index => document.querySelector(`.panel-detail-row [data-window-index="${index}"] .agent-window-status-dot`);
            return dot(1)?.classList.contains('status-indicator--working')
              && dot(2)?.classList.contains('status-indicator--cooldown')
              && dot(3)?.classList.contains('status-indicator--attention');
            """
        )
    )
    browser.find_element("css selector", '.panel-detail-row [data-window-index="2"]').click()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const posted = window.__bootFetches.find(entry => entry.path === '/api/attention-ack');
            const red = document.querySelector('.panel-detail-row [data-window-index="3"] .agent-window-status-dot');
            return posted?.body?.keys?.includes('go:cooldown:fixture-transition') === true
              && red?.classList.contains('status-indicator--attention') === true;
            """
        )
    )
    browser.execute_script(
        """
        const key = 'go:cooldown:fixture-transition';
        return handleClientPushEvent('attention_acks_changed', {
          acknowledged: [key], acknowledged_at: {[key]: Date.now() / 1000},
        }, {
          epoch: 'go-fixture', resource: 'attention', base_resource_revision: 0, resource_revision: 1,
        });
        """
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const panelDot = document.querySelector('.panel-detail-row [data-window-index="2"] .agent-window-status-dot');
            const tabDot = document.querySelector('.pane-tab[data-pane-tab="1"] .session-agent-activity-marker .agent-window-status-dot');
            const redDot = document.querySelector('.panel-detail-row [data-window-index="3"] .agent-window-status-dot');
            return panelDot?.classList.contains('agent-window-status-dot--acknowledging')
              && tabDot?.classList.contains('agent-window-status-dot--acknowledging')
              && redDot?.classList.contains('status-indicator--attention');
            """
        )
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const panel = document.querySelector('.panel-detail-row [data-window-index="2"]');
            const tabDot = document.querySelector('.pane-tab[data-pane-tab="1"] .session-agent-activity-marker .agent-window-status-dot');
            const redDot = document.querySelector('.panel-detail-row [data-window-index="3"] .agent-window-status-dot');
            const acknowledged = autoApproveStates.get('1')?.agent_windows?.find(agent => agent.cooldown_attention_key === 'go:cooldown:fixture-transition')?.cooldown_acknowledged === true;
            return acknowledged
              && panel?.textContent.includes('2:codex')
              && !panel.querySelector('.agent-window-status-dot.status-indicator--cooldown')
              && !tabDot?.classList.contains('agent-window-status-dot--tone-cooldown')
              && redDot?.classList.contains('status-indicator--attention');
            """
        )
    )


def test_dockview_red_window_ball_click_switches_and_acknowledges(browser, tmp_path):
    attention_key = '["agent-window","1","2","","claude","needs-input","waiting"]'
    cooldown_key = '["agent-window","1","3","","codex","cooldown","1234"]'
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": True, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "claude", "window_active": False, "active": True, "process_label": "claude"},
                {"target": "%3", "window": 2, "window_name": "claude", "window_active": False, "active": True, "process_label": "claude"},
                {"target": "%4", "window": 3, "window_name": "codex", "window_active": False, "active": True, "process_label": "codex"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "claude", "state": "needs-input", "window_index": 2, "window_label": "2:claude", "screen_text": "waiting", "attention_key": attention_key},
                    {"kind": "codex", "state": "idle", "window_index": 3, "window_label": "3:codex", "working_stopped_ts": 1234, "cooldown_attention_key": cooldown_key},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
            const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
            return !!button
              && !!button.querySelector('.agent-window-agent-icon')
              && !!button.querySelector('.agent-window-status-dot.status-indicator--attention')
              && tab?.querySelector('.session-state-badge.session-state-needs-input')?.textContent === 'ASK'
              && !!tab?.querySelector('.session-agent-activity-marker .agent-window-status-dot.status-indicator--attention')
              && document.querySelector('.panel-detail-row [data-window-index="0"]')?.classList.contains('active');
            """
        )
    )
    click_started = time.monotonic()
    browser.find_element("css selector", '.panel-detail-row [data-window-index="2"]').click()
    immediate = browser.execute_script(
        """
        const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
        return {
          active: button?.classList.contains('active') === true,
          pressed: button?.getAttribute('aria-pressed') || '',
          hasActivity: !!button?.querySelector('.agent-window-activity, .agent-window-agent-icon, .agent-window-status-dot'),
          ackPosts: window.__bootFetches.filter(entry => entry.path === '/api/attention-ack').length,
        };
        """
    )
    assert immediate == {
        "active": True,
        "pressed": "true",
        "hasActivity": True,
        "ackPosts": 0,
    }
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return window.__bootFetches.some(entry => entry.path === '/api/tmux-window')
              && document.querySelector('.panel-detail-row [data-window-index="2"]')?.classList.contains('active');
            """
        )
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
            return !!button
              && !!button.querySelector('.agent-window-agent-icon')
              && !button.querySelector('.agent-window-status-dot--unseen') && !!button.querySelector('.agent-window-status-dot--pause.agent-window-status-dot--seen')
              && button.textContent.includes('2:claude')
              && window.__bootFetches.some(entry => entry.path === '/api/attention-ack');
            """
        )
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
            const dot = tab?.querySelector('.session-agent-activity-marker .agent-window-status-dot');
            return !!tab
              && !tab.querySelector('.session-state-badge.session-state-needs-input')
              && !!dot
              && dot.classList.contains('status-indicator--cooldown')
              && !dot.classList.contains('status-indicator--attention')
              && dot.classList.contains('agent-window-status-dot--done')
              && !dot.classList.contains('agent-window-status-dot--tone-attention')
              && !dot.classList.contains('agent-window-status-dot--tone-cooldown');
            """
        )
    )
    assert time.monotonic() - click_started >= 0.6
    ack_bodies = browser.execute_script(
        """
        return window.__bootFetches
          .filter(entry => entry.path === '/api/attention-ack')
          .map(entry => entry.body);
        """
    )
    acked_keys = {key for body in ack_bodies for key in body.get("keys", [])}
    assert acked_keys == {attention_key}


def test_codex_queued_followup_question_shows_red_ask_without_replacing_working(browser, tmp_path):
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%42", "window": 0, "window_name": "codex", "window_active": True, "active": True, "process_label": "codex"},
            ],
            "agents": [
                {"kind": "codex", "status": "working", "window_index": 0, "window_label": "0:codex", "pane_target": "%42", "queued_followup_question": True},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": False,
                "screen": {"key": "working", "text": "agent is working"},
                "agent_windows": [
                    {"kind": "codex", "state": "working", "window_index": 0, "window_label": "0:codex", "pane_target": "%42", "current": True, "window_active": True},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    state = browser.execute_script(
        """
        const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
        const leading = tab?.querySelector('.session-tab-leading-activity');
        const ask = leading?.querySelector('.session-tab-queued-question');
        const workingDot = tab?.querySelector('.session-agent-activity-marker .agent-window-status-dot.status-indicator--working');
        const askRect = ask?.getBoundingClientRect();
        const dotRect = workingDot?.getBoundingClientRect();
        const tabRect = tab?.getBoundingClientRect();
        const titlePrefix = tab?.querySelector('.session-button-prefix');
        return {
          ask: ask?.textContent || '',
          askAttention: ask?.classList.contains('status-indicator--attention') || false,
          askVisible: !!askRect && askRect.width > 0 && askRect.height > 0,
          askBeforeTitle: !!ask && !!titlePrefix && !!(ask.compareDocumentPosition(titlePrefix) & Node.DOCUMENT_POSITION_FOLLOWING),
          askBesideDot: !!askRect && !!dotRect && askRect.left >= dotRect.right && askRect.left - dotRect.right <= 5,
          askInsideTab: !!askRect && !!tabRect && askRect.left >= tabRect.left && askRect.right <= tabRect.right,
          askColor: ask ? getComputedStyle(ask).color : '',
          workingDot: !!workingDot,
          workingColor: workingDot ? getComputedStyle(workingDot).color : '',
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
        };
        """
    )
    assert state["ask"] == "ASK", state
    assert state["askAttention"] is True, state
    assert state["askVisible"] is True, state
    assert state["askBeforeTitle"] is True, state
    assert state["askBesideDot"] is True, state
    assert state["askInsideTab"] is True, state
    assert state["askColor"] != state["workingColor"], state
    assert state["workingDot"] is True, state
    assert state["errors"] == []
    assert state["rejections"] == []



@pytest.mark.parametrize("layout", ["classic", "dockview"])
@pytest.mark.parametrize("gesture", ["body", "tab"])
@pytest.mark.parametrize("state,attention_kind,queued,label", [("needs-input", "approval", False, "ASK"), ("needs-input", "question", False, "ASK"), ("blocked", "", False, "BLK"), ("working", "", True, "ASK")])
def test_attention_badge_and_ball_acknowledge_already_focused_body(browser, tmp_path, layout, gesture, state, attention_kind, queued, label):
    agent = {"kind": "codex", "state": state, "attention_kind": attention_kind, "window_index": 0, "pane_target": "%42", "attention_key": f"go:attention:body-{state}", "queued_followup_question": queued, "current": True, "window_active": True}
    info = {"panes": [{"target": "%42", "window": 0, "window_name": "codex", "active": True, "window_active": True, "process_label": "codex"}], "agents": [agent]}
    payload = {"session_order": ["1"], "sessions": {"1": {"target": "1", "enabled": False, "agent_windows": [agent]}}}
    loader = load_dockview_runtime_boot_fixture if layout == "dockview" else load_live_runtime_boot_fixture
    browser.execute_cdp_cmd("Network.enable", {})
    browser.execute_cdp_cmd("Network.setBlockedURLs", {"urls": ["*dockview-core.noStyle.js"] if layout == "classic" else []})
    try:
        loader(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"], transcript_sessions={"1": info}, auto_approve_payload=payload)
        assert browser.execute_script("return dockviewLayoutActive()") is (layout == "dockview")
    finally:
        browser.execute_cdp_cmd("Network.setBlockedURLs", {"urls": []})
    WebDriverWait(browser, 5).until(lambda _driver: browser.execute_script("return !!document.querySelector('.pane-tab[data-pane-tab=\"1\"] .session-state-badge') && typeof terminals.get('1')?.term?._onData === 'function' && terminals.get('1')?.socket?.readyState === WebSocket.OPEN"))
    before = browser.execute_script("""
      const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
      const badge = tab.querySelector('.session-state-badge');
      return {label: badge.textContent, color: getComputedStyle(badge).color};
    """)
    assert before["label"] == label, before
    # Automatic focus must remain passive; the next pointer gesture is on the same Pane.
    browser.execute_script("setFocusedTerminal('1', {userInitiated:false, syncFinder:false});")
    target = browser.find_element("css selector", ".pane-tab[data-pane-tab=\"1\"]") if gesture == "tab" else browser.find_element("id", "terminal-pane-1")
    fast_pointer_actions(browser).move_to_element(target).click().perform()
    immediate = browser.execute_script("""
      const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
      const badge = tab.querySelector('.session-state-badge');
      return {gray: badge?.classList.contains('status-indicator--acknowledged'), color: badge ? getComputedStyle(badge).color : '', green: !!tab.querySelector('.status-indicator--working')};
    """)
    if queued or attention_kind == "question":
        assert immediate["gray"] is False and immediate["color"] == before["color"], immediate
        draft = browser.execute_script("""
          terminals.get('1').term._onData('draft answer');
          const badge=document.querySelector('.pane-tab[data-pane-tab="1"] .session-state-badge');
          return {label:badge?.textContent,gray:badge?.classList.contains('status-indicator--acknowledged'),
            ackPosts:window.__bootFetches.filter(entry=>entry.path==='/api/attention-ack').length};
        """)
        assert draft == {"label": "ASK", "gray": False, "ackPosts": 0}, draft
        immediate = browser.execute_script("""
          terminals.get('1').term._onData('\\r');
          const tab=document.querySelector('.pane-tab[data-pane-tab="1"]');
          const badge=tab.querySelector('.session-state-badge');
          return {gray:badge?.classList.contains('status-indicator--acknowledged'),color:badge?getComputedStyle(badge).color:'',
            green:!!tab.querySelector('.status-indicator--working')};
        """)
    assert immediate["gray"] is True and immediate["color"] != before["color"], immediate
    if queued:
        assert immediate["green"] is True, immediate
    WebDriverWait(browser, 5).until(lambda _driver: browser.execute_script("return !document.querySelector('.pane-tab[data-pane-tab=\"1\"] .session-state-badge')"))
    if queued:
        assert browser.execute_script("return !!document.querySelector('.pane-tab[data-pane-tab=\"1\"] .status-indicator--working')")

def test_active_test_command_shows_test_beside_tab_status_circle(browser, tmp_path):
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%42", "window": 0, "window_name": "shell", "command": "go test ./...", "active": True, "window_active": True},
            ],
            "agents": [],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": False,
                "screen": {"key": "idle", "text": "no active agent"},
                "agent_windows": [],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    state = browser.execute_script(
        """
        const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
        const leading = tab?.querySelector('.session-tab-leading-activity');
        const test = leading?.querySelector('.session-tab-state-marker.session-state-tests-running');
        const dot = leading?.querySelector('.agent-window-status-dot');
        const testRect = test?.getBoundingClientRect();
        const dotRect = dot?.getBoundingClientRect();
        const tabRect = tab?.getBoundingClientRect();
        const titlePrefix = tab?.querySelector('.session-button-prefix');
        return {
          text: test?.textContent || '',
          besideDot: !!testRect && !!dotRect && testRect.left >= dotRect.right && testRect.left - dotRect.right <= 5,
          beforeTitle: !!test && !!titlePrefix && !!(test.compareDocumentPosition(titlePrefix) & Node.DOCUMENT_POSITION_FOLLOWING),
          insideTab: !!testRect && !!tabRect && testRect.left >= tabRect.left && testRect.right <= tabRect.right,
          afterTitle: !!tab?.querySelector('.session-button-text')?.querySelector('.session-state-tests-running'),
        };
        """
    )
    assert state == {"text": "TEST", "besideDot": True, "beforeTitle": True, "insideTab": True, "afterTitle": False}, state


def test_codex_display_name_containing_go_tests_does_not_show_test_badge(browser, tmp_path):
    agent = {"kind": "codex", "state": "working", "window_index": 0, "window_label": "0:codex", "current": True, "window_active": True}
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%42", "window": 0, "window_name": "codex", "command": "node", "title": "⠙ Make Go tests default | yolomux", "active": True, "window_active": True, "process_label": "Make Go tests default"},
            ],
            "agents": [],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": False,
                "screen": {"key": "idle", "text": "no active agent"},
                "agent_windows": [agent],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    state = browser.execute_script(
        """
        const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
        const info = transcriptMetadataState.payload.sessions?.['1'] || {};
        return {
          testBadge: !!tab?.querySelector('.session-state-tests-running'),
          working: !!tab?.querySelector('.status-indicator--working'),
          paneTitle: info.panes?.[0]?.title || '',
          sessionState: sessionState('1', info).key,
        };
        """
    )
    assert state["testBadge"] is False, state
    assert state["working"] is True, state
    assert "Make Go tests default" in state["paneTitle"], state
    assert state["sessionState"] == "working", state


def test_dockview_red_window_ball_keypress_acknowledges_after_delay(browser, tmp_path):
    attention_key = '["agent-window","1","2","","claude","needs-input","waiting"]'
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 2, "window_name": "claude", "window_active": True, "active": True, "process_label": "claude"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "claude", "state": "needs-input", "window_index": 2, "window_label": "2:claude", "current": True, "window_active": True, "screen_text": "waiting", "attention_key": attention_key},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
            return document.querySelector('#term-1')
              && !!button
              && !!button.querySelector('.agent-window-agent-icon')
              && !!button.querySelector('.agent-window-status-dot.status-indicator--attention');
            """
        )
    )
    started = time.monotonic()
    immediate = browser.execute_script(
        """
        const container = document.querySelector('#term-1');
        const beforeFrames = (window.__bootSocketInstances || []).flatMap(socket => socket.sent || []).length;
        container.dispatchEvent(new KeyboardEvent('keydown', {key: 'a', bubbles: true, cancelable: true}));
        const afterFrames = (window.__bootSocketInstances || []).flatMap(socket => socket.sent || []).length;
        return {
          hasActivity: !!document.querySelector('.panel-detail-row [data-window-index="2"] .agent-window-activity, .panel-detail-row [data-window-index="2"] .agent-window-agent-icon, .panel-detail-row [data-window-index="2"] .agent-window-status-dot'),
          ackPosts: window.__bootFetches.filter(entry => entry.path === '/api/attention-ack').length,
          newSocketFrames: afterFrames - beforeFrames,
        };
        """
    )
    assert immediate == {"hasActivity": True, "ackPosts": 0, "newSocketFrames": 0}
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
            return !!button
              && !!button.querySelector('.agent-window-agent-icon')
              && !button.querySelector('.agent-window-status-dot--unseen') && !!button.querySelector('.agent-window-status-dot--pause.agent-window-status-dot--seen')
              && window.__bootFetches.some(entry => entry.path === '/api/attention-ack');
            """
        )
    )
    assert time.monotonic() - started >= 0.8
    ack_body = browser.execute_script(
        """
        const fetch = window.__bootFetches.find(entry => entry.path === '/api/attention-ack');
        return fetch?.body || null;
        """
    )
    assert ack_body == {"keys": [attention_key]}


def test_dockview_red_window_ball_xterm_data_acknowledges_after_delay(browser, tmp_path):
    attention_key = '["agent-window","1","2","","claude","needs-input","waiting"]'
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 2, "window_name": "claude", "window_active": True, "active": True, "process_label": "claude"},
                {"target": "%3", "window": 3, "window_name": "codex", "window_active": False, "active": True, "process_label": "codex"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "claude", "state": "needs-input", "window_index": 2, "window_label": "2:claude", "current": True, "window_active": True, "screen_text": "waiting", "attention_key": attention_key},
                    {"kind": "codex", "state": "working", "window_index": 3, "window_label": "3:codex", "current": False, "window_active": False, "working_elapsed_seconds": 4},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const terminal = (window.__bootTerminalInstances || [])[0];
            const socket = (window.__bootSocketInstances || [])[0];
            return terminal?._onData
              && socket?.readyState === WebSocket.OPEN
              && !!document.querySelector('.panel-detail-row [data-window-index="2"]')
              && !!document.querySelector('.panel-detail-row [data-window-index="2"] .agent-window-agent-icon')
              && !!document.querySelector('.panel-detail-row [data-window-index="2"] .agent-window-status-dot.status-indicator--attention')
              && !!document.querySelector('.panel-detail-row [data-window-index="3"] .agent-window-status-dot.status-indicator--working');
            """
        )
    )
    started = time.monotonic()
    immediate = browser.execute_script(
        """
        const terminal = window.__bootTerminalInstances[0];
        clearClientPerfCounters();
        const beforeFrames = (window.__bootSocketInstances || []).flatMap(socket => socket.sent || []).length;
        terminal._onData('a');
        const unrelatedWorkingBall = document.querySelector('.panel-detail-row [data-window-index="3"] .agent-window-status-dot.status-indicator--working');
        for (const character of 'bcdefghijklmnopqrstuvwxy') terminal._onData(character);
        const afterFrames = (window.__bootSocketInstances || []).flatMap(socket => socket.sent || []).length;
        const perf = Object.fromEntries(clientPerfSummary().map(counter => [counter.name, counter]));
        return {
          hasActivity: !!document.querySelector('.panel-detail-row [data-window-index="2"] .agent-window-activity, .panel-detail-row [data-window-index="2"] .agent-window-agent-icon, .panel-detail-row [data-window-index="2"] .agent-window-status-dot'),
          ackPosts: window.__bootFetches.filter(entry => entry.path === '/api/attention-ack').length,
          newSocketFrames: afterFrames - beforeFrames,
          unrelatedBallStable: unrelatedWorkingBall === document.querySelector('.panel-detail-row [data-window-index="3"] .agent-window-status-dot.status-indicator--working'),
          renderPanels: perf.renderPanels?.count || 0,
          renderPaneTabStrips: perf.renderPaneTabStrips?.count || 0,
          renderSessionButtons: perf.renderSessionButtons?.count || 0,
          terminalInputs: perf['term.onData']?.count || 0,
        };
        """
    )
    assert immediate == {
        "hasActivity": True,
        "ackPosts": 0,
        "newSocketFrames": 25,
        "unrelatedBallStable": True,
        "renderPanels": 0,
        "renderPaneTabStrips": 0,
        "renderSessionButtons": 0,
        "terminalInputs": 25,
    }
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const button = document.querySelector('.panel-detail-row [data-window-index="2"]');
            return !!button
              && !!button.querySelector('.agent-window-agent-icon')
              && !button.querySelector('.agent-window-status-dot--unseen') && !!button.querySelector('.agent-window-status-dot--pause.agent-window-status-dot--seen')
              && window.__bootFetches.some(entry => entry.path === '/api/attention-ack');
            """
        )
    )
    assert time.monotonic() - started >= 0.8
    ack_body = browser.execute_script(
        """
        const fetch = window.__bootFetches.find(entry => entry.path === '/api/attention-ack');
        return fetch?.body || null;
        """
    )
    sent_frame = browser.execute_script(
        """
        const frames = (window.__bootSocketInstances || []).flatMap(socket => socket.sent || []);
        return frames.map(frame => JSON.parse(frame)).find(frame => frame.type === 'input') || null;
        """
    )
    assert ack_body == {"keys": [attention_key]}
    assert sent_frame == {"type": "input", "data": "a", "user_input": True}


def test_dockview_window_bar_active_agent_glyph_is_static_by_default(browser, tmp_path):
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "codex", "window_active": True, "active": True, "process_label": "codex"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": False,
                "agent_windows": [
                    {"kind": "codex", "state": "idle", "window_index": 1, "window_label": "1:codex", "current": True, "window_active": True},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return !!document.querySelector('.tmux-window-button.active .agent-window-agent-icon--active')"))
    metrics = browser.execute_script(
        """
        const button = Array.from(document.querySelectorAll('.tmux-window-button')).find(item => item.textContent.includes('1:codex'));
        const icon = button?.querySelector('.agent-window-agent-icon--active');
        const dot = button?.querySelector('.agent-window-status-dot');
        const style = getComputedStyle(icon);
        return {
          buttonActive: button?.classList.contains('active') || false,
          staticPulseDisabled: document.documentElement.classList.contains('status-pulse-disabled'),
          iconHasSvg: !!icon?.querySelector('svg'),
          iconAnimationName: style.animationName,
          iconWillChange: style.willChange,
          iconGlowRgb: style.getPropertyValue('--agent-working-glow-rgb').trim(),
          dotCount: button?.querySelectorAll('.agent-window-status-dot').length || 0,
          dotText: dot?.textContent || '',
        };
        """
    )
    assert metrics["buttonActive"] is True, metrics
    assert metrics["staticPulseDisabled"] is True, metrics
    assert metrics["iconHasSvg"] is True, metrics
    assert metrics["iconAnimationName"] == "none", metrics
    assert metrics["iconWillChange"] == "auto", metrics
    assert metrics["iconGlowRgb"] == "102 126 248", metrics
    assert metrics["dotCount"] == 0, metrics
    assert metrics["dotText"] == "", metrics


def test_dockview_working_glyph_shows_static_symbol_and_rotating_spinner_by_default(browser, tmp_path):
    # Working = a STATIC agent symbol followed by a SEPARATE spinner ring (side by side, not alternating,
    # not a symbol pulse). Assert the symbol does not animate, the wrapper lays them out inline, and the
    # ring keeps rotating even though the optional status pulse is disabled.
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "codex", "window_active": True, "active": True, "process_label": "codex"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "codex", "state": "working", "window_index": 1, "window_label": "1:codex"},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return !!document.querySelector('.agent-window-agent-icon--working')")
    )
    data = browser.execute_script(
        """
        const sym = document.querySelector('.agent-window-agent-icon--working');
        const wrap = sym?.closest('.agent-window-activity');
        const dot = wrap?.querySelector('.agent-window-status-dot');
        const ss = getComputedStyle(sym);
        const ds = dot ? getComputedStyle(dot) : null;
        const before = dot ? getComputedStyle(dot, '::before') : null;
        return {
          reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
          wrapDisplay: wrap ? getComputedStyle(wrap).display : null,
          symAnimationName: ss.animationName,
          symOpacity: ss.opacity,
          statusPulseDisabled: document.documentElement.classList.contains('status-pulse-disabled'),
          dotPresent: !!dot,
          dotWorkingTone: dot ? dot.classList.contains('status-indicator--working') : false,
          dotTransitionPulse: dot ? dot.classList.contains('agent-window-status-dot--transition-pulse') : false,
          dotSubwindowPulse: dot ? dot.classList.contains('agent-window-status-dot--subwindow-pulse') : false,
          dotAnimationName: ds ? ds.animationName : null,
              dotBoxShadow: ds ? ds.boxShadow : null,
              dotBeforeAnimationName: before ? before.animationName : null,
              dotBeforeFilter: before ? before.filter : null,
          dotIterationCount: ds ? ds.animationIterationCount : null,
          dotPlayState: ds ? ds.animationPlayState : null,
        };
        """
    )
    # Symbol is static; the working state uses the separate ball for status.
    assert data["symAnimationName"] == "none", data
    assert float(data["symOpacity"]) == 1, data
    # Laid out side by side (base inline-flex), not the attention/cooldown grid stack.
    assert data["wrapDisplay"] == "flex", data
    # A separate working mark is present; its ring rotates instead of pulsing the dot's opacity.
    assert data["dotPresent"] is True, data
    assert data["dotWorkingTone"] is True, data
    assert data["statusPulseDisabled"] is True, data
    assert data["dotTransitionPulse"] is True, data
    assert data["dotSubwindowPulse"] is True, data
    assert data["dotAnimationName"] == "none", data
    assert data["dotBoxShadow"] in ("", "none"), data
    assert data["dotBeforeAnimationName"] == ("none" if data["reducedMotion"] else "agent-status-spinner-rotate"), data
    assert data["dotBeforeFilter"] == "none", data
    identity = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const before = document.querySelector('.agent-window-agent-icon--working')?.closest('.tmux-window-button');
        const beforeDot = before?.querySelector('.agent-window-status-dot');
        setTimeout(() => {
          updatePanelWindowStepButtons('1', transcriptMetadataState.payload.sessions?.['1']);
          requestAnimationFrame(() => {
            const after = document.querySelector('.agent-window-agent-icon--working')?.closest('.tmux-window-button');
            const afterDot = after?.querySelector('.agent-window-status-dot');
            done({sameButton: before === after, sameDot: beforeDot === afterDot});
          });
        }, 25);
        """
    )
    assert identity == {"sameButton": True, "sameDot": True}, identity


def test_dockview_tab_working_ball_shows_for_activity_working_row(browser, tmp_path):
    # Go activity is the live status owner in this checkout, so a working window arrives as an
    # agent_windows row rather than the retired Python screen-state proxy.
    transcript_sessions = {
        "1": {
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "claude", "window_active": True, "active": True, "process_label": "claude"},
            ],
        },
    }
    auto_approve_payload = {
        "session_order": ["1"],
        "sessions": {
            "1": {
                "target": "1",
                "enabled": True,
                "agent_windows": [
                    {"kind": "claude", "state": "working", "window_index": 1, "window_label": "1:claude", "current": True, "window_active": True},
                ],
            },
        },
        "rules": {"path": "/home/test/.config/yolomux/yolo-rules.yaml", "source": "default", "rules": [], "errors": []},
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        auto_approve_payload=auto_approve_payload,
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return !!document.querySelector('.dockview-pane-tab .session-agent-activity-marker .agent-window-status-dot.status-indicator--working, .pane-tab .session-agent-activity-marker .agent-window-status-dot.status-indicator--working')")
    )
    data = browser.execute_script(
        """
        const tab = document.querySelector('.dockview-pane-tab, .pane-tab');
        const marker = tab && tab.querySelector('.session-agent-activity-marker');
        const icon = tab && tab.querySelector('.session-agent-activity-marker .agent-window-agent-icon');
        const dot = tab && tab.querySelector('.session-agent-activity-marker .agent-window-status-dot');
        return {
          tabFound: !!tab,
          hasMarker: !!marker,
          hasAgentIcon: !!icon,
          dotPresent: !!dot,
          dotWorkingTone: dot ? dot.classList.contains('status-indicator--working') : false,
        };
        """
    )
    # The working tab indicator renders as a green ball for the shared activity row; pane tabs omit
    # the Claude/Codex symbol to reduce clutter.
    assert data["tabFound"] is True, data
    assert data["hasMarker"] is True, data
    assert data["hasAgentIcon"] is False, data
    assert data["dotPresent"] is True, data
    assert data["dotWorkingTone"] is True, data


def test_dockview_terminal_info_bar_alignment_and_detail_toggle_refits_xterm(browser, tmp_path):
    transcript_sessions = {
        "1": {
            "agents": [{"kind": "claude", "transcript": True, "pane_target": "%2"}],
            "panes": [
                {"target": "%1", "window": 0, "window_name": "bash", "window_active": False, "active": True, "process_label": "bash"},
                {"target": "%2", "window": 1, "window_name": "claude", "window_active": True, "active": True, "process_label": "claude"},
                {"target": "%3", "window": 2, "window_name": "codex", "window_active": False, "active": True, "process_label": "codex"},
            ],
        },
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        transcript_sessions=transcript_sessions,
        terminal_css=".terminal { width: 100%; height: 100%; } #term-1 .xterm { width: 100%; height: 100%; }",
    )
    wait_for_dockview(browser, min_tabs=1)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelectorAll('#panel-1 .panel-detail-row [data-window-index]').length === 3
              && document.querySelector('#term-1 .xterm')
              && document.querySelector('.dockview-pane-header-actions [data-detail-toggle="1"]');
            """
        )
    )
    before = browser.execute_script(
        """
        const {rect: rectFor} = window.__yomuxTestHelpers;
        const panel = document.querySelector('#panel-1');
        const row = panel.querySelector('.panel-detail-row');
        const bar = row.querySelector('.tmux-window-bar');
        const close = row.querySelector('.panel-detail-close');
        const firstWindowButton = bar?.querySelector('.tmux-window-button');
        const headerTerminal = document.querySelector('.dockview-pane-header-actions .terminal-tab');
        const pane = panel.querySelector('#terminal-pane-1');
        const xterm = panel.querySelector('#term-1 .xterm');
        const term = terminals.get('1')?.term;
        if (term) {
          const originalResize = term.resize.bind(term);
          term.__detailToggleResizeCount = 0;
          term.__detailToggleRowsBefore = term.rows;
          term.resize = (cols, rows) => {
            term.__detailToggleResizeCount += 1;
            originalResize(cols, rows);
          };
        }
        return {
          row: rectFor(row),
          bar: rectFor(bar),
          closePresent: Boolean(close),
          firstWindowButtonRadius: firstWindowButton ? getComputedStyle(firstWindowButton).borderTopLeftRadius : '',
          headerTerminalText: headerTerminal?.textContent.trim() || '',
          headerTerminalTitle: headerTerminal?.getAttribute('title') || '',
          pane: rectFor(pane),
          xterm: rectFor(xterm),
          rowDisplay: getComputedStyle(row).display,
          rows: term?.rows || 0,
        };
        """
    )
    browser.find_element("css selector", '.dockview-pane-header-actions [data-detail-toggle="1"]').click()
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const panel = document.querySelector('#panel-1');
            return panel?.classList.contains('details-collapsed');
            """
        )
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const term = terminals.get('1')?.term;
            return (term?.__detailToggleResizeCount || 0) > 0;
            """
        )
    )
    after = browser.execute_script(
        """
        const {rect: rectFor} = window.__yomuxTestHelpers;
        const panel = document.querySelector('#panel-1');
        const row = panel.querySelector('.panel-detail-row');
        const pane = panel.querySelector('#terminal-pane-1');
        const container = panel.querySelector('#term-1');
        const xterm = panel.querySelector('#term-1 .xterm');
        const headerToggle = document.querySelector('.dockview-pane-header-actions [data-detail-toggle="1"]');
        const term = terminals.get('1')?.term;
        return {
          panel: rectFor(panel),
          rowDisplay: getComputedStyle(row).display,
          headerPressed: headerToggle?.getAttribute('aria-pressed') || '',
          headerTitle: headerToggle?.getAttribute('title') || '',
          pane: rectFor(pane),
          paneActive: pane.classList.contains('active'),
          container: rectFor(container),
          containerClientWidth: container.clientWidth,
          containerClientHeight: container.clientHeight,
          xterm: rectFor(xterm),
          resizeCount: term?.__detailToggleResizeCount || 0,
          rowsBefore: term?.__detailToggleRowsBefore || 0,
          rowsAfter: term?.rows || 0,
        };
        """
    )
    assert before["headerTerminalText"] == "Term"
    assert before["headerTerminalTitle"] == "terminal: claude"
    assert before["closePresent"] is False
    assert abs(before["bar"]["left"] - before["row"]["left"]) <= 1
    assert before["firstWindowButtonRadius"] == "0px"
    assert before["rowDisplay"] == "flex"
    assert before["xterm"]["top"] >= before["row"]["bottom"] - 1
    assert after["rowDisplay"] == "none"
    assert after["headerPressed"] == "false"
    assert after["headerTitle"].lower() == "show info bar"
    assert after["resizeCount"] >= 1, after
    assert after["xterm"]["top"] >= after["panel"]["top"] - 1
    assert after["xterm"]["bottom"] <= after["pane"]["bottom"] + 1
    assert after["rowsAfter"] >= before["rows"]


def test_dockview_new_virtual_and_file_tabs_open_in_focused_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@50(left,slot1)&tabs=left:1;slot1:2",
        sessions=["1", "2"],
        fs_entries={"/home/test/yolomux.dev": [{"name": "NEWTAB.md", "kind": "file"}]},
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          activatePaneTab('slot1', '2', {userInitiated: true});
          setFocusedPanelItem('2', {userInitiated: true});
          await selectSession(prefsItemId, {userInitiated: true});
          const prefsSlot = slotForItem(prefsItemId);
          activatePaneTab('slot1', '2', {userInitiated: true});
          setFocusedPanelItem('2', {userInitiated: true});
          await openInfoSubTab('yoagent');
          const yoagentSlot = slotForItem(yoagentItemId);
          activatePaneTab('slot1', '2', {userInitiated: true});
          setFocusedPanelItem('2', {userInitiated: true});
          const filePath = '/home/test/yolomux.dev/NEWTAB.md';
          const fileItem = await openFileInEditor(filePath, {name: 'NEWTAB.md'}, {userInitiated: true});
          done({
            prefsSlot,
            yoagentSlot,
            fileSlot: slotForItem(fileItem),
            slot1Tabs: paneTabs('slot1'),
            leftTabs: paneTabs('left'),
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert metrics["prefsSlot"] == "slot1", metrics
    assert metrics["yoagentSlot"] == "slot1", metrics
    assert metrics["fileSlot"] == "slot1", metrics
    assert "1" in metrics["leftTabs"], metrics
    assert "2" in metrics["slot1Tabs"], metrics


def test_dockview_pending_new_tmux_session_survives_stale_roster_socket_close(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=1)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const socketForSession = session => Array.from(window.__bootSocketInstances || []).reverse().find(socket => {
          try { return new URL(socket.url).searchParams.get('session') === session; }
          catch (error) { return false; }
        });
        const autoApproveCount = () => (window.__bootFetches || []).filter(fetch => fetch.path === '/api/auto-approve').length;
        const snapshot = () => ({
          tabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
          active: document.querySelector('.dv-tab.dv-active-tab .dockview-pane-tab')?.dataset?.paneTab || '',
          slots: JSON.parse(JSON.stringify(layoutSlots)),
          pending: pendingTmuxSessionNames(),
          fetches: (window.__bootFetches || []).map(fetch => `${fetch.method} ${fetch.path}${fetch.search}`),
        });
        (async () => {
          window.__fixtureNextCreatedSession = '2';
          await createNextSession('term');
          await wait(0);
          const socket = socketForSession('2');
          const beforeAutoApprove = autoApproveCount();
          if (!socket) return done({error: 'new session socket not opened', ...snapshot()});
          socket.close();
          for (let index = 0; index < 50 && autoApproveCount() <= beforeAutoApprove; index += 1) await wait(10);
          await wait(0);
          done(snapshot());
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert "2" in metrics["tabs"], metrics
    assert metrics["active"] == "2", metrics
    assert metrics["slots"]["left"]["active"] == "2", metrics
    assert "2" in metrics["pending"], metrics


def test_dockview_new_xterm_survives_stale_transcripts_after_fresh_create_roster(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=1)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const snapshot = () => ({
          tabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
          active: document.querySelector('.dv-tab.dv-active-tab .dockview-pane-tab')?.dataset?.paneTab || '',
          slots: JSON.parse(JSON.stringify(layoutSlots)),
          pending: pendingTmuxSessionNames(),
          inactive: inactiveTabItems(),
          fetches: (window.__bootFetches || []).map(fetch => `${fetch.method} ${fetch.path}${fetch.search}`),
        });
        (async () => {
          window.__fixtureNextCreatedSession = '2';
          window.__fixtureCreateSessionRoster = ['1', '2'];
          await createNextSession('term');
          for (let index = 0; index < 50; index += 1) {
            const fetches = window.__bootFetches || [];
            if (fetches.some(fetch => fetch.path === '/api/session-metadata')) break;
            await wait(10);
          }
          await wait(0);
          done(snapshot());
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert "2" in metrics["tabs"], metrics
    assert metrics["active"] == "2", metrics
    assert metrics["slots"]["left"]["active"] == "2", metrics
    assert "2" in metrics["pending"], metrics
    assert "2" not in metrics["inactive"], metrics


def test_dockview_tabs_menu_new_xterm_survives_fresh_roster_then_stale_socket_close(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=1)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const socketForSession = session => Array.from(window.__bootSocketInstances || []).reverse().find(socket => {
          try { return new URL(socket.url).searchParams.get('session') === session; }
          catch (error) { return false; }
        });
        const snapshot = () => ({
          tabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
          active: document.querySelector('.dv-tab.dv-active-tab .dockview-pane-tab')?.dataset?.paneTab || '',
          slots: JSON.parse(JSON.stringify(layoutSlots)),
          pending: pendingTmuxSessionNames(),
          inactive: inactiveTabItems(),
          fetches: (window.__bootFetches || []).map(fetch => `${fetch.method} ${fetch.path}${fetch.search}`),
        });
        const clickAppMenuCommand = async (menuId, labelText) => {
          const wrapper = document.querySelector(`.app-menu[data-app-menu="${menuId}"]`);
          if (!wrapper) throw new Error(`missing menu ${menuId}`);
          wrapper.querySelector(':scope > .app-menu-button')?.click();
          await wait(0);
          const needle = labelText.toLowerCase();
          const command = Array.from(wrapper.querySelectorAll('.app-menu-command'))
            .find(button => button.textContent.replace(/\\s+/g, ' ').toLowerCase().includes(needle));
          if (!command) throw new Error(`missing command ${labelText}`);
          command.click();
        };
        (async () => {
          terminalCommands.push('bash');
          renderSessionButtons({force: true});
          await wait(0);
          window.__fixtureNextCreatedSession = '2';
          window.__fixtureCreateSessionRoster = ['1', '2'];
          await clickAppMenuCommand('file', 'bash');
          for (let index = 0; index < 50 && !paneTabs('left').includes('2'); index += 1) await wait(10);
          window.__fixtureSessions = ['1', '2'];
          await refreshTranscripts({force: true, refreshAuto: false});
          window.__fixtureAutoApprovePayload = {
            session_order: ['1'],
            sessions: {'1': {target: '1', enabled: false, last_action: 'off'}},
            rules: {path: '/home/test/.config/yolomux/yolo-rules.yaml', source: 'default', rules: [], errors: []},
          };
          const socket = socketForSession('2');
          if (!socket) return done({error: 'new shell socket not opened', ...snapshot()});
          socket.close();
          await wait(25);
          done(snapshot());
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert "2" in metrics["tabs"], metrics
    assert metrics["active"] == "2", metrics
    assert metrics["slots"]["left"]["active"] == "2", metrics
    assert "2" in metrics["pending"], metrics
    assert "2" not in metrics["inactive"], metrics


def test_dockview_pending_renamed_tmux_session_survives_stale_roster_socket_close(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=5,6&layout=left&tabs=left:5,6",
        sessions=["5", "6"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const socketForSession = session => Array.from(window.__bootSocketInstances || []).reverse().find(socket => {
          try { return new URL(socket.url).searchParams.get('session') === session; }
          catch (error) { return false; }
        });
        const autoApproveCount = () => (window.__bootFetches || []).filter(fetch => fetch.path === '/api/auto-approve').length;
        const snapshot = () => ({
          tabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
          active: document.querySelector('.dv-tab.dv-active-tab .dockview-pane-tab')?.dataset?.paneTab || '',
          slots: JSON.parse(JSON.stringify(layoutSlots)),
          pending: pendingTmuxSessionNames(),
          fetches: (window.__bootFetches || []).map(fetch => `${fetch.method} ${fetch.path}${fetch.search}`),
        });
        (async () => {
          await renameTmuxSession('5', '55');
          await wait(0);
          const socket = socketForSession('55');
          const beforeAutoApprove = autoApproveCount();
          if (!socket) return done({error: 'renamed session socket not opened', ...snapshot()});
          socket.close();
          for (let index = 0; index < 50 && autoApproveCount() <= beforeAutoApprove; index += 1) await wait(10);
          await wait(0);
          done(snapshot());
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert "55" in metrics["tabs"], metrics
    assert "5" not in metrics["tabs"], metrics
    assert metrics["active"] == "55", metrics
    assert metrics["slots"]["left"]["active"] == "55", metrics
    assert "55" in metrics["pending"], metrics


def test_dockview_rename_preserves_yostats_in_existing_vertical_side_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=5&layout=row@28(side,main)&tabs=side:@side-left,finder,debug*;main:5",
        sessions=["5"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=3)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const snapshot = () => {
          const side = sidePaneSlot(paneSideLeft);
          const main = slotForItem('5') || slotForItem('Yi Qin');
          return {
            tree: JSON.parse(JSON.stringify(layoutSlots[layoutTreeKey])),
            side,
            sideRole: paneRoleForSlot(side),
            sideTabs: paneTabs(side),
            main,
            mainTabs: paneTabs(main),
            debugSlot: slotForItem(debugPaneItemId),
            errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
          };
        };
        (async () => {
          const before = snapshot();
          await renameTmuxSession('5', 'Yi Qin');
          for (let index = 0; index < 50 && !paneTabs(before.side).includes(debugPaneItemId); index += 1) await wait(10);
          done({before, after: snapshot()});
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    before = metrics["before"]
    after = metrics["after"]
    assert before["errors"] == [] and after["errors"] == [], metrics
    assert after["tree"] == before["tree"], metrics
    assert after["side"] == before["side"] and after["debugSlot"] == before["side"], metrics
    assert after["sideRole"]["kind"] == "side" and after["sideRole"]["side"] == "left", metrics
    assert after["sideTabs"] == ["__finder__", "__debug__"], metrics
    assert after["mainTabs"] == ["Yi Qin"], metrics


def test_dockview_renamed_metadata_that_never_arrives_reports_one_owned_diagnostic(browser, tmp_path):
    """An explicit rename's forced refresh must stay release-blocking when its build never lands.

    This is the counterpart to the six stale-roster journeys above. Those keep stale roster and
    socket state but still receive the build the forced refresh was promised, so they converge and
    emit nothing. Here the fixture names a VALID pending identity and then withholds that build, so
    the only difference is the fact under test: the promise is broken.

    The verdict is an owned `client_failure` diagnostic -- machine-readable, rendered in Logs and
    release-blocking through jsDebugFailureEvents() -- rather than an unowned console warning that
    the strict retirement gate can only report as an anonymous WARNING.
    """

    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=5,6&layout=left&tabs=left:5,6",
        sessions=["5", "6"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=2)
    baseline = browser.execute_script(
        """
        window.__fixtureMetadata.withholdPendingBuild = true;
        return jsDebugFailureEvents('error').filter(event => event.failure === 'session_metadata_convergence').length;
        """
    )
    assert baseline == 0, "the journey must start with no convergence diagnostic"

    # The settle deadline is 8s by design, so this one journey needs a longer script timeout. It is
    # restored immediately: leaving a raised ceiling behind would let a later test in this reused
    # browser hang far longer than its own budget before failing.
    browser.set_script_timeout(60)
    try:
        metrics = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            (async () => {
                  await renameTmuxSession('5', '55');
              done({
                tabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
                convergence: statusEl.dataset.metadataConvergence || '',
                status: [...document.querySelectorAll('.command-notice')].map(node => node.textContent).join(' '),
                failures: jsDebugFailureEvents('error')
                  .filter(event => event.failure === 'session_metadata_convergence')
                  .map(event => ({type: event.type, reason: event.reason, epoch: event.epoch, awaitedGeneration: event.awaitedGeneration})),
              });
            })().catch(error => done({error: String(error && error.stack || error)}));
            """
        )
    finally:
        browser.set_script_timeout(30)

    assert metrics.get("error") is None, metrics
    # The mutation is committed and kept: a broken convergence promise never rolls back a rename.
    assert "55" in metrics["tabs"], metrics
    assert "5" not in metrics["tabs"], metrics
    assert "renamed" in metrics["status"], metrics
    assert metrics["convergence"] == "forced_generation_never_arrived", metrics
    assert metrics["failures"] == [
        {
            "type": "client_failure",
            "reason": "forced_generation_never_arrived",
            "epoch": "fixture-server-epoch-1",
            "awaitedGeneration": 2,
        }
    ], metrics

    # Consume the deliberate failure so the strict retirement gate still owns everything else.
    actual = browser.execute_script("return jsDebugFailureEvents('error');")
    acknowledge_and_consume_only_expected_js_debug_failures(browser, actual)


def test_dockview_rename_dialog_survives_fresh_roster_then_stale_socket_close(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=5,6&layout=left&tabs=left:5,6",
        sessions=["5", "6"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const socketForSession = session => Array.from(window.__bootSocketInstances || []).reverse().find(socket => {
          try { return new URL(socket.url).searchParams.get('session') === session; }
          catch (error) { return false; }
        });
        const snapshot = () => ({
          tabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
          active: document.querySelector('.dv-tab.dv-active-tab .dockview-pane-tab')?.dataset?.paneTab || '',
          slots: JSON.parse(JSON.stringify(layoutSlots)),
          pending: pendingTmuxSessionNames(),
          inactive: inactiveTabItems(),
          fetches: (window.__bootFetches || []).map(fetch => `${fetch.method} ${fetch.path}${fetch.search}`),
        });
        (async () => {
          renameTmuxSession('5');
          await wait(0);
          const input = document.querySelector('.session-rename-input');
          const form = document.querySelector('.session-rename-dialog');
          if (!input || !form) throw new Error('rename dialog did not open');
          input.value = '55';
          form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
          for (let index = 0; index < 50 && !paneTabs('left').includes('55'); index += 1) await wait(10);
          window.__fixtureSessions = ['6', '55'];
          await refreshTranscripts({force: true, refreshAuto: false});
          window.__fixtureAutoApprovePayload = {
            session_order: ['6'],
            sessions: {'6': {target: '6', enabled: false, last_action: 'off'}},
            rules: {path: '/home/test/.config/yolomux/yolo-rules.yaml', source: 'default', rules: [], errors: []},
          };
          const socket = socketForSession('55');
          if (!socket) return done({error: 'renamed session socket not opened', ...snapshot()});
          socket.close();
          await wait(25);
          done(snapshot());
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert "55" in metrics["tabs"], metrics
    assert "5" not in metrics["tabs"], metrics
    assert metrics["active"] == "55", metrics
    assert metrics["slots"]["left"]["active"] == "55", metrics
    assert "55" in metrics["pending"], metrics
    assert "55" not in metrics["inactive"], metrics


def test_dockview_successful_rename_closes_dialog_after_generationless_render_merge(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=5,6&layout=left&tabs=left:5,6",
        sessions=["5", "6"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        (async () => {
          renameTmuxSession('5');
          await wait(0);
          const input = document.querySelector('.session-rename-input');
          const form = document.querySelector('.session-rename-dialog');
          if (!input || !form) throw new Error('rename dialog did not open');
          dragState.item = 'rename-render-hold';
          input.value = '55';
          form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
          for (let index = 0; index < 50 && !paneTabs('left').includes('55'); index += 1) await wait(10);
          applyLayoutSlots(layoutSlots);
          const mergedGeneration = pendingLayoutRender?.options?.completionGeneration ?? null;
          endSessionDrag({});
          for (let index = 0; index < 100 && document.querySelector('.session-rename-dialog'); index += 1) await wait(20);
          done({
            tabs: paneTabs('left'),
            mergedGeneration,
            dialogOpen: Boolean(document.querySelector('.session-rename-dialog')),
            dialogError: document.querySelector('.session-rename-error')?.textContent || '',
            status: [...document.querySelectorAll('.command-notice')].map(node => node.textContent).join(' '),
            mutation: runtimeState.layoutMutationSnapshot(),
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert metrics["tabs"] == ["55", "6"], metrics
    assert metrics["dialogOpen"] is False, metrics
    assert metrics["dialogError"] == "", metrics
    assert "renamed" in metrics["status"], metrics
    assert metrics["mutation"]["completed"] == metrics["mutation"]["generation"], metrics


def test_dockview_rename_dialog_surfaces_canonicalized_name_collision(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=5,6&layout=left&tabs=left:5,6",
        sessions=["5", "6"],
        available_agents=["term"],
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const originalFetch = window.fetch;
        window.fetch = async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.url, window.location.href);
          if (url.pathname === '/api/rename-session') {
            return new Response(JSON.stringify({
              error: 'session already exists: vortex-utils_dev',
              user_message: {key: 'rename.error.exists', params: {name: 'vortex-utils_dev'}, fallback: 'session already exists: vortex-utils_dev'},
            }), {status: 409, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, init);
        };
        (async () => {
          renameTmuxSession('5');
          await wait(0);
          const input = document.querySelector('.session-rename-input');
          const form = document.querySelector('.session-rename-dialog');
          const error = document.querySelector('.session-rename-error');
          if (!input || !form || !error) throw new Error('rename dialog did not open');
          input.value = 'vortex-utils.dev';
          form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
          for (let index = 0; index < 50 && error.hidden; index += 1) await wait(10);
          done({error: error.textContent, hidden: error.hidden, input: input.value, dialogOpen: Boolean(document.querySelector('.session-rename-dialog'))});
        })().catch(error => done({failure: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("failure") is None, metrics
    consume_only_expected_js_debug_api_error(
        browser,
        path="/api/rename-session",
        status=409,
        method="POST",
        query={"session": "5", "new_name": "vortex-utils.dev"},
    )
    assert metrics == {
        "error": "session already exists: vortex-utils_dev",
        "hidden": False,
        "input": "vortex-utils.dev",
        "dialogOpen": True,
    }, metrics


def test_differ_reopen_keeps_dragged_file_tab_home(browser, tmp_path):
    path = "/repo/app/src/main.py"
    item = f"filediff:{path}"
    session_files_payload = {
        "session": "1",
        "loaded": True,
        "errors": [],
        "refs_by_repo": {},
        "repos": [{"repo": "/repo/app"}],
        "files": [{"session": "1", "agent": "codex", "status": "M", "repo": "/repo/app", "path": "src/main.py", "abs_path": path, "mtime": 100, "added": 1, "removed": 1}],
    }
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@24(left,row@50(slot1,slot2))&tabs=left:finder,differ,tabber;slot1:1;slot2:2",
        sessions=["1", "2"],
        session_files_payload=session_files_payload,
        grid_width=1300,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=5)
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="1"]')
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="2"]')
    opened = browser.execute_async_script(
        """
        const path = arguments[0];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        window.__doit65Fetches = [];
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), 'https://localhost');
          window.__doit65Fetches.push(url.pathname + url.search);
              if (url.pathname === '/api/fs/read') {
                return new Response(JSON.stringify({
              path: url.searchParams.get('path') || path,
              content: 'print("hello")\\n',
              size: 15,
              mtime: 1,
              mtime_ns: 1,
              realpath: path,
              file_id: 'dev:10:ino:20',
              git_root: '/repo/app',
              git_tracked: true,
              git_history: [{ref: 'a'}, {ref: 'b'}],
              git_has_history: true,
                }), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
          if (url.pathname === '/api/fs/diff') {
            return new Response(JSON.stringify({
              repo: '/repo/app',
              relative_path: 'src/main.py',
              diff: '@@ -1 +1 @@\\n-print("old")\\n+print("hello")\\n',
              original: 'print("old")\\n',
              working: 'print("hello")\\n',
            }), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        const waitFor = window.__yomuxTestWaitFor;
        (async () => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          activatePaneTab('slot1', '1', {userInitiated: true});
          await waitFor(() => lastActiveNonFileExplorerPaneItem === '1');
          activatePaneTab(slotForItem(differItemId), differItemId, {userInitiated: true});
          renderFileExplorerChangesPanels({force: true});
          const row = await waitFor(() => document.querySelector(`.file-explorer-differ [data-open-change-file="${path}"]`));
          row.click();
          await waitFor(() => slotForItem(`filediff:${path}`) === 'slot1');
          done({
            slot: slotForItem(`filediff:${path}`),
            mode: editorViewModeFor(path, `filediff:${path}`),
            rows: document.querySelectorAll(`[data-open-change-file="${path}"]`).length,
          });
        })().catch(error => done({
          error: String(error && error.stack || error),
          diagnostics: {
            focusedPanelItem,
            focusedTerminal,
            lastActiveNonFileExplorerPaneItem,
            activationSlot: fileEditorActivationSlot(),
            activeItems: activePaneItems(),
            slots: Object.fromEntries(layoutSlotKeys().map(slot => [slot, {
              active: activeItemForSide(slot),
              tabs: paneTabs(slot),
            }])),
            diffItemSlot: slotForItem(`filediff:${path}`),
            diffItemInLayout: itemInLayout(`filediff:${path}`),
          },
        }));
        """,
        path,
    )
    assert opened.get("error") is None, opened
    assert opened["slot"] == "slot1", opened
    assert opened["mode"] == "diff", opened
    assert opened["rows"] == 1, opened

    points = browser.execute_script(
        """
        const rectPoint = (rect, x = 0.5, y = 0.5) => ({x: Math.round(rect.left + rect.width * x), y: Math.round(rect.top + rect.height * y)});
        const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${CSS.escape(arguments[0])}"]`);
        const targetGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
        return {
          start: rectPoint(tab.closest('.dv-tab').getBoundingClientRect()),
          end: rectPoint(targetGroup.getBoundingClientRect(), 0.55, 0.5),
        };
        """,
        item,
    )
    cdp_drag(browser, points["start"], points["end"], steps=28)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return slotForItem(arguments[0])", item) == "slot2"
    )

    reopened = browser.execute_async_script(
        """
        const path = arguments[0];
        const item = `filediff:${path}`;
        const done = arguments[arguments.length - 1];
        const waitFor = window.__yomuxTestWaitFor;
        (async () => {
          await waitFor(() => !dockviewTabContentInteractionSuppressed());
          setFileEditorViewMode(path, 'edit', item);
          renderOpenFilePath(path);
          document.querySelector(`.file-explorer-differ [data-open-change-file="${path}"]`).click();
          await waitFor(() => slotForItem(item) === 'slot2' && activeItemForSide('slot2') === item && editorViewModeFor(path, item) === 'diff');
          done({
            slot: slotForItem(item),
            mode: editorViewModeFor(path, item),
            slot2Tabs: paneTabs('slot2'),
            leftTabs: paneTabs('left'),
            slot1Tabs: paneTabs('slot1'),
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        path,
    )
    assert reopened.get("error") is None, reopened
    assert reopened["slot"] == "slot2", reopened
    assert reopened["mode"] == "diff", reopened
    assert item in reopened["slot2Tabs"], reopened
    assert item not in reopened["slot1Tabs"], reopened
    assert item not in reopened["leftTabs"], reopened


def test_dockview_symlink_alias_focuses_existing_file_editor(browser, tmp_path):
    real_path = "/repo/app/src/main.py"
    link_path = "/repo/app/link-main.py"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=1)
    metrics = browser.execute_async_script(
        """
        const realPath = arguments[0];
        const linkPath = arguments[1];
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch.bind(window);
        window.__doit65Fetches = [];
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), 'https://localhost');
          window.__doit65Fetches.push(url.pathname + url.search);
            if (url.pathname === '/api/fs/read') {
                return new Response(JSON.stringify({
              path: url.searchParams.get('path') || realPath,
              content: 'print("hello")\\n',
              size: 15,
              mtime: 1,
              mtime_ns: 1,
              realpath: realPath,
              file_id: 'dev:10:ino:20',
              git_root: '/repo/app',
              git_tracked: true,
              git_history: [{ref: 'a'}, {ref: 'b'}],
              git_has_history: true,
                }), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
                  if (url.pathname === '/api/fs/info') return new Response(JSON.stringify({path: url.searchParams.get('path') || realPath, realpath: realPath, file_id: 'dev:10:ino:20', repo_root: '/repo/app', git_tracked: true, git_history: [{ref: 'a'}, {ref: 'b'}], git_has_history: true}), {status: 200, headers: {'Content-Type': 'application/json'}});
              if (url.pathname === '/api/fs/diff') {
            return new Response(JSON.stringify({
              repo: '/repo/app',
              relative_path: 'src/main.py',
              diff: '@@ -1 +1 @@\\n-print("old")\\n+print("hello")\\n',
              original: 'print("old")\\n',
              working: 'print("hello")\\n',
            }), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, options);
        };
        (async () => {
          const first = await openFileInEditor(realPath, {name: 'main.py', realpath: realPath, file_id: 'dev:10:ino:20'}, {viewMode: 'edit'});
          const state = fileStateFor(realPath);
          state.content = 'dirty edit\\n';
          state.dirty = true;
          await openChangedFileInDiff(linkPath, '1', 'M', '/repo/app', {userInitiated: true, openMode: 'diff'});
          const afterDiffActionItems = openFileEditorItems();
          const second = await openFileInAdditionalEditorTab(linkPath, {name: 'link-main.py', realpath: realPath, file_id: 'dev:10:ino:20'}, {viewMode: 'diff'});
          done({
            first,
            second,
            afterDiffActionItems,
            openItems: openFileEditorItems(),
            realItems: filePanelItemsForPath(realPath),
            linkItems: filePanelItemsForPath(linkPath),
              content: fileStateFor(realPath)?.content || '',
              dirty: fileStateFor(realPath)?.dirty === true,
              mode: editorViewModeFor(realPath, first),
            tabCount: Array.from(document.querySelectorAll('.dockview-pane-tab')).filter(tab => String(tab.dataset.paneTab || '').includes('main.py')).length,
            readCalls: window.__doit65Fetches.filter(url => url.startsWith('/api/fs/read')).length,
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """,
        real_path,
        link_path,
    )
    assert metrics.get("error") is None, metrics
    assert metrics["second"] == metrics["first"], metrics
    assert metrics["afterDiffActionItems"] == [metrics["first"]], metrics
    assert metrics["openItems"] == [metrics["first"]], metrics
    assert metrics["realItems"] == [metrics["first"]], metrics
    assert metrics["linkItems"] == [], metrics
    assert metrics["content"] == "dirty edit\n", metrics
    assert metrics["dirty"] is True, metrics
    assert metrics["mode"] == "diff", metrics
    assert metrics["tabCount"] == 1, metrics
    assert metrics["readCalls"] == 2, metrics
    # The draft exists only in this fixture. Clear it so leaving the page does not prompt.
    browser.execute_script("""
      const state = fileStateFor(arguments[0]);
      state.original = state.content;
      state.dirty = false;
    """, real_path)


def test_dockview_new_tabs_do_not_open_in_focused_finder(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@22(left,slot1)&tabs=left:files;slot1:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          activatePaneTab('left', fileExplorerItemId, {userInitiated: true});
          setFocusedPanelItem(fileExplorerItemId, {userInitiated: true});
          await selectSession(prefsItemId, {userInitiated: true});
          done({
            prefsSlot: slotForItem(prefsItemId),
            finderSlot: slotForItem(fileExplorerItemId),
            leftTabs: paneTabs('left'),
            slot1Tabs: paneTabs('slot1'),
          });
        })().catch(error => done({error: String(error && error.stack || error)}));
        """
    )
    assert metrics.get("error") is None, metrics
    assert metrics["finderSlot"] == "left", metrics
    assert metrics["prefsSlot"] == "slot1", metrics
    assert "__prefs__" not in metrics["leftTabs"], metrics


def test_dockview_many_tabs_wrap_above_content(browser, tmp_path):
    sessions = [str(index) for index in range(1, 10)]
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4,5,6,7,8,9&layout=left&tabs=left:1,2,3,4,5,6,7,8,9",
        sessions=sessions,
    )
    wait_for_dockview(browser, min_tabs=9)
    wait_for_dockview_tab_geometry(browser, min_tabs=9, min_width=150, min_rows=2)
    metrics = dockview_layout_metrics(browser)
    tab_tops = sorted({item["rect"]["top"] for item in metrics["tabStyles"]})
    tab_widths = {item["rect"]["width"] for item in metrics["tabStyles"]}
    tab_height = metrics["tabStyles"][0]["rect"]["height"]
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert metrics["groups"][0]["tabs"] == sessions
    assert len(tab_tops) >= 2
    assert max(tab_widths) <= 173
    assert min(tab_widths) >= 162
    assert metrics["header"]["height"] >= (tab_height * 2) - 2
    assert metrics["header"]["tabsOverflowX"] == "visible"
    assert metrics["header"]["tabsScrollWidth"] <= metrics["header"]["tabsClientWidth"] + 1
    assert metrics["header"]["tabsScrollbarWidth"] == "none"
    assert metrics["header"]["tabsWebkitScrollbarDisplay"] == "none"
    assert metrics["header"]["allTabsInsideHeader"] is True


def test_dockview_file_editor_tabs_stay_above_toolbar(browser, tmp_path):
    encoded_files = [
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fmissing%20vortex.rs",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2FCargo.toml",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fstatic%2Fyomux.css",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fstatic_src%2Fjs%2Fyolomux%2F60_popovers_tabs.js",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2FREADME.md",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fdocs%2Fspecs%2FGUI.md",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fdocs%2FDEVELOPMENT.md",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Ftests%2Ftest_browser_layout.py",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fstatic_src%2Fcss%2Fyolomux%2F40_layout_panes_tabs.css",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fyomux_lib%2Fsettings.py",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fpyproject.toml",
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2Fpytest.ini",
        # Six minimum-width tabs fit before the actions. The seventh in a later row proves it spans the full width.
        "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2FMakefile",
    ]
    token = ",".join(encoded_files)
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions={token}&layout=left&tabs=left:{token}",
        sessions=[],
        grid_width=1120,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=len(encoded_files))
    wait_for_dockview_tab_geometry(browser, min_tabs=len(encoded_files), min_width=150, min_rows=2)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return Boolean(document.querySelector('.file-editor-toolbar:not([hidden])'))")
    )
    metrics = browser.execute_script(
        """
        const group = document.querySelector('.file-editor-panel').closest('.dv-groupview');
        const tabsContainer = group.querySelector('.dv-tabs-container');
        const actions = group.querySelector('.dockview-pane-header-actions');
        const rectFor = rect => ({
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
        const header = group.querySelector('.dv-tabs-and-actions-container').getBoundingClientRect();
        const toolbar = group.querySelector('.file-editor-toolbar').getBoundingClientRect();
        const tabs = Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => rectFor(tab.getBoundingClientRect()));
        const rowsByTop = new Map();
        for (const rect of tabs) {
          const top = String(rect.top);
          if (!rowsByTop.has(top)) rowsByTop.set(top, []);
          rowsByTop.get(top).push(rect);
        }
        const rows = Array.from(rowsByTop.entries())
          .map(([top, rects]) => ({top: Number(top), rects, right: Math.max(...rects.map(rect => rect.right))}))
          .sort((a, b) => a.top - b.top);
        const firstRowRight = rows[0]?.right || 0;
        const laterRowRight = Math.max(...rows.slice(1).map(row => row.right));
        const actionsRect = actions.getBoundingClientRect();
        const tabsOverlapActions = tabs.filter(rect => (
          rect.left < actionsRect.right - 1
          && rect.right > actionsRect.left + 1
          && rect.top < actionsRect.bottom - 1
          && rect.bottom > actionsRect.top + 1
        ));
        const lastRowLastTab = rows.at(-1)?.rects.at(-1);
        const lastRowHit = lastRowLastTab
          ? document.elementFromPoint(
              Math.round(lastRowLastTab.left + lastRowLastTab.width / 2),
              Math.round(lastRowLastTab.top + lastRowLastTab.height / 2),
            )
          : null;
        const activeTab = group.querySelector('.dv-tab.dv-active-tab .dockview-pane-tab');
        const activeRect = activeTab.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.round(activeRect.left + activeRect.width / 2), Math.round(activeRect.top + activeRect.height / 2));
        return {
              header: rectFor(header),
          toolbar: rectFor(toolbar),
          tabRows: new Set(tabs.map(rect => rect.top)).size,
          tabHeight: tabs[0]?.height || 0,
          tabsOverflowX: getComputedStyle(tabsContainer).overflowX,
          tabsScrollWidth: Math.round(tabsContainer.scrollWidth),
          tabsClientWidth: Math.round(tabsContainer.clientWidth),
          actionLeft: Math.round(actionsRect.left),
          firstRowRight,
          laterRowRight,
          tabsOverlapActions,
          tabsOverlapToolbar: tabs.filter(rect => rect.bottom > toolbar.top + 1),
          lastRowTabClickable: Boolean(lastRowHit?.closest?.('.dockview-pane-tab')),
          lastRowHit: lastRowHit ? {tag: lastRowHit.tagName, id: lastRowHit.id, className: lastRowHit.className,
            html: lastRowHit.outerHTML.slice(0, 1200)} : null,
          lastRowLastTab,
          viewport: {width: innerWidth, height: innerHeight, scrollX, scrollY},
          notices: [...document.querySelectorAll('.toast')].map(node => ({className: node.className,
            text: node.textContent, rect: rectFor(node.getBoundingClientRect())})),
          activeTab: rectFor(activeRect),
          activeTabClickable: Boolean(hit?.closest?.('.dockview-pane-tab') === activeTab),
        };
        """
    )
    assert metrics["tabRows"] >= 2, metrics
    assert metrics["tabsOverflowX"] == "visible", metrics
    assert metrics["tabsScrollWidth"] <= metrics["tabsClientWidth"] + 1, metrics
    assert metrics["firstRowRight"] <= metrics["actionLeft"] - 1, metrics
    assert metrics["laterRowRight"] > metrics["actionLeft"] + 1, json.dumps(metrics)
    assert metrics["tabsOverlapActions"] == [], metrics
    assert metrics["tabsOverlapToolbar"] == [], metrics
    assert metrics["lastRowTabClickable"] is True, json.dumps(metrics)
    assert metrics["header"]["height"] >= (metrics["tabHeight"] * 2) - 2, metrics
    assert metrics["activeTab"]["bottom"] <= metrics["toolbar"]["top"] + 1, metrics
    assert metrics["header"]["bottom"] <= metrics["toolbar"]["top"] + 1, metrics
    assert metrics["activeTabClickable"] is True, metrics


def test_dockview_geometry_excludes_unrequested_startup_tip(browser, tmp_path, monkeypatch):
    original_wait = wait_for_dockview_tab_geometry

    def show_scheduled_tip(*args, **kwargs):
        original_wait(*args, **kwargs)
        assert browser.execute_script("return showStartupHelperTip() === null;")

    monkeypatch.setitem(globals(), "wait_for_dockview_tab_geometry", show_scheduled_tip)
    test_dockview_file_editor_tabs_stay_above_toolbar(browser, tmp_path)


def test_dockview_drag_reorders_tabs_in_same_pane(browser, tmp_path):
    # REAL end-to-end reorder: the drag itself must produce the new order. (The previous version of this
    # test force-wrote the expected layout via execute_script after the drag, which let the actual bug —
    # the no-op veto hit-testing the smooth-reorder dragged tab under the cursor and silently swallowing
    # every slow same-strip reorder — live in production undetected.)
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.68, 0.5)
    cdp_drag(browser, start, end)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return paneTabs('left', layoutSlots).slice(0, 2).join(',');") == "2,1"
    )
    metrics = dockview_layout_metrics(browser)
    assert metrics["groups"][0]["tabs"] == ["2", "1", "3"]
    assert metrics["slots"]["left"]["tabs"] == ["2", "1", "3"]
    assert "tabs=left:2,1" in metrics["url"]
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_drag_reorders_two_tab_pane(browser, tmp_path):
    # Two-tab strip is the tightest case: the dragged tab covers the drop point (smooth reorder), and the
    # pinned pointer fallback used to mirror-swap it back. Both must stay fixed.
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.68, 0.5)
    cdp_drag(browser, start, end)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return paneTabs('left', layoutSlots).join(',');") == "2,1"
    )
    assert dockview_layout_metrics(browser)["groups"][0]["tabs"] == ["2", "1"]


@pytest.mark.parametrize("event_loop_stall_ms", [0, 150])
def test_dockview_pointercancel_reorders_from_last_tab_target(browser, tmp_path, event_loop_stall_ms):
    """Dockview cancels the mouse pointer stream after its final drag position."""
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    preview_aliases = browser.execute_script(
        """
        const source = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]');
        const target = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const sourceRect = source.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const start = {clientX: sourceRect.left + sourceRect.width / 2, clientY: sourceRect.top + sourceRect.height / 2, button: 0};
        const end = {clientX: targetRect.left + targetRect.width * .68, clientY: targetRect.top + targetRect.height / 2, button: 0};
        dockviewBeginTabPointerDrag(start, '1');
        dockviewTrackTabPointerDrag(end);
        const canonicalPreview = document.querySelector('[data-yomux-tab-insertion-preview]');
        const previewAliases = {canonical: Boolean(canonicalPreview)};
        document.dispatchEvent(new PointerEvent('pointercancel', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
          clientX: 0,
          clientY: 0,
        }));
        // Exercise an overdue cancellation timer, as under suite load.
        const blockedUntil = performance.now() + arguments[0];
        while (performance.now() < blockedUntil) {}
        return previewAliases;
        """,
        event_loop_stall_ms,
    )
    assert preview_aliases == {"canonical": True}, preview_aliases
    # Cancellation queues the reorder in a second task; timer expiry is not completion.
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return paneTabs('left').join(',') === '2,1,3';")
    )
    result = browser.execute_script("""
        return {
          tabs: paneTabs('left'),
          pointerDragActive: Boolean(dockviewLayoutState.tabPointerDrag),
          previewAliases: arguments[0],
          insertionPreview: Boolean(document.querySelector('[data-yomux-tab-insertion-preview]')),
          errors: jsDebugFailureEvents('error'),
        };
        """, preview_aliases)
    assert result == {
        "tabs": ["2", "1", "3"],
        "pointerDragActive": False,
        "previewAliases": {"canonical": True},
        "insertionPreview": False,
        "errors": [],
    }, result
    assert dockview_layout_metrics(browser)["groups"][0]["tabs"] == ["2", "1", "3"]


def test_dockview_drag_reorders_into_first_top_left_tab_without_root_split(browser, tmp_path):
    """A real drag onto the first tab of the top-left pane reorders; it never becomes an edge split."""
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4&layout=col@50(top,bottom)&tabs=top:1,2,3;bottom:4",
        sessions=["1", "2", "3", "4"],
    )
    wait_for_dockview(browser, min_tabs=4)
    wait_for_dockview_tab_geometry(browser, min_tabs=4)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.2, 0.5)
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return paneTabs('top', layoutSlots).join(',');") == "3,1,2"
    )
    metrics = dockview_layout_metrics(browser)
    assert metrics["slots"]["top"]["tabs"] == ["3", "1", "2"], metrics
    assert metrics["slots"]["bottom"]["tabs"] == ["4"], metrics
    assert len([group for group in metrics["groups"] if group["tabs"]]) == 2, metrics
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_real_minimize_button_hides_only_clicked_tmux_tab(browser, tmp_path):
    """The browser's physical click on a tmux tab dismiss control removes that tab, not its sibling."""
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=deleteme,DELETEME1&layout=left&tabs=left:deleteme,DELETEME1",
        sessions=["deleteme", "DELETEME1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    click_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="deleteme"] [data-pane-tab-minimize]')
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return !itemInLayout('deleteme') && itemInLayout('DELETEME1');")
    )
    assert dockview_layout_metrics(browser)["slots"]["left"]["tabs"] == ["DELETEME1"]
    assert browser.execute_script("return sessions.includes('deleteme') && !window.__bootFetches.some(request => request.path === '/api/kill-session')")


def test_dockview_drag_reorders_two_pinned_tabs(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    browser.execute_script("setTabPinned('1', true); setTabPinned('2', true);")
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.68, 0.5)
    cdp_drag(browser, start, end)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return paneTabs('left', layoutSlots).join(',');") == "2,1"
    )
    assert dockview_layout_metrics(browser)["groups"][0]["tabs"] == ["2", "1"]


def test_dockview_pinned_tabs_render_first_after_pin_toggle(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    browser.execute_script("setTabPinned('2', true);")
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["groups"][0]["tabs"][0] == "2"
    )
    metrics = dockview_layout_metrics(browser)
    assert metrics["groups"][0]["tabs"] == ["2", "1", "3"], metrics
    assert metrics["slots"]["left"]["tabs"] == ["2", "1", "3"], metrics
    pinned = browser.execute_script(
        """
        const first = document.querySelector('.dv-groupview .dockview-pane-tab');
        return {
          item: first?.dataset?.paneTab || '',
          pinned: first?.classList?.contains('pinned-tab') || false,
          hasIcon: Boolean(first?.querySelector('.pane-tab-pin-icon')),
        };
        """
    )
    assert pinned == {"item": "2", "pinned": True, "hasIcon": True}


def test_dockview_refused_move_to_full_pinned_pane_shows_timed_notice(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:3;right:1,2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        clientSettings = mergeSettingObjects(clientSettings, {appearance: {max_tabs_per_pane: 2}});
        terminals.set('3', {socket: {readyState: WebSocket.OPEN}});
        setTabPinned('1', true);
        setTabPinned('2', true);
        const before = JSON.stringify({left: paneTabs('left'), right: paneTabs('right')});
        moveSessionToSlot('3', 'right', 'left', 2).then(moved => {
          updateStatus();
          requestAnimationFrame(() => {
            const status = Array.from(document.querySelectorAll('#attentionAlerts .command-notice')).find(node => node.textContent.includes('right') && node.textContent.includes('tab limit 2'));
            const rect = status.getBoundingClientRect();
            const style = getComputedStyle(status);
            done({
              moved,
              before,
              after: JSON.stringify({left: paneTabs('left'), right: paneTabs('right')}),
              text: status?.textContent || '',
              classes: Array.from(status?.classList || []),
              remaining: Number(status?.dataset.toastRemainingMs || 0),
              rect: {width: rect.width, height: rect.height, top: rect.top, right: rect.right},
              display: style.display,
              position: style.position,
              borderColor: style.borderTopColor,
              color: style.color,
            });
          });
        }).catch(error => done({error: String(error)}));
        """
    )
    assert result.get("error") is None, result
    assert result["moved"] is False, result
    assert result["before"] == result["after"], result
    assert "tab limit 2" in result["text"], result
    assert "right" in result["text"], result
    assert result["remaining"] > 0, result
    assert "command-notice" in result["classes"], result
    assert "layout-status-danger" not in result["classes"], result
    assert result["display"] != "none", result
    assert result["position"] != "fixed", result
    assert result["rect"]["width"] > 80 and result["rect"]["height"] > 20, result
    assert result["borderColor"] != result["color"], result


def test_dockview_drag_to_full_pinned_pane_uses_danger_preview_and_timed_notice(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:3;right:1,2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    browser.execute_script(
        """
        clientSettings = mergeSettingObjects(clientSettings, {appearance: {max_tabs_per_pane: 2}});
        setTabPinned('1', true);
        setTabPinned('2', true);
        """
    )
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["slots"]["right"]["tabs"] == ["1", "2"]
    )
    before = dockview_layout_metrics(browser)["slots"]
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.72, 0.5)
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 3).until(
            lambda driver: dockview_invalid_drop_preview(driver)["invalidPreview"] is True
        )
        preview = dockview_invalid_drop_preview(browser)
    finally:
        cdp_release(browser, end)
    status = WebDriverWait(browser, 5).until(
        lambda driver: (
            result
            if (result := driver.execute_script(
                """
                const status = Array.from(document.querySelectorAll('#attentionAlerts .command-notice')).find(node => node.textContent.includes('right') && node.textContent.includes('tab limit 2'));
                return {
                  left: paneTabs('left'),
                  right: paneTabs('right'),
                  text: status?.textContent || '',
                  classes: Array.from(status?.classList || []),
                  remaining: Number(status?.dataset.toastRemainingMs || 0),
                  invalidPreview: document.querySelector('.yomux-dockview')?.classList.contains('dockview-invalid-tab-drop-preview') || false,
                };
                """
            ))["remaining"] > 0
            else False
        )
    )
    assert preview["invalidPreview"] is True, preview
    assert any(item["borderStyle"] == "dashed" and item["borderColor"] == preview["dangerColor"] for item in preview["previews"]), preview
    assert status["left"] == before["left"]["tabs"], status
    assert status["right"] == before["right"]["tabs"], status
    assert "tab limit 2" in status["text"] and "right" in status["text"], status
    assert "command-notice" in status["classes"], status
    assert "layout-status-danger" not in status["classes"], status
    assert status["invalidPreview"] is False, status
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_minimize_moves_pinned_tabs_with_their_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4&layout=row@50(left,right)&tabs=left:1,2,3;right:4",
        sessions=["1", "2", "3", "4"],
    )
    wait_for_dockview(browser, min_tabs=4)
    wait_for_dockview_tab_geometry(browser, min_tabs=4)
    mixed = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        setTabPinned('1', true);
        const visible = node => {
          if (!node) return false;
          const style = getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview');
        const beforeMinimizeButtons = Array.from(group?.querySelectorAll('[data-pane-minimize]') || []).filter(visible).length;
        minimizePaneFromLayout('3');
        requestAnimationFrame(() => requestAnimationFrame(() => {
          done({
            beforeMinimizeButtons,
            left: paneTabs('left'),
            right: paneTabs('right'),
            status: document.getElementById('status').textContent,
            kind: document.getElementById('status').dataset.layoutStatusKind || '',
          });
        }));
        """
    )
    assert mixed["beforeMinimizeButtons"] == 1, mixed
    assert mixed["left"] == [], mixed
    assert mixed["right"] == ["1", "4", "2", "3"], mixed
    assert mixed["kind"] == "", mixed
    assert "minimized" in mixed["status"], mixed

    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:1,2;right:3",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    all_pinned = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        setTabPinned('1', true);
        setTabPinned('2', true);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const visible = node => {
            if (!node) return false;
            const style = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
          };
          const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview');
          const beforeMinimizeButtons = Array.from(group?.querySelectorAll('[data-pane-minimize]') || []).filter(visible).length;
          const before = JSON.stringify({left: paneTabs('left'), right: paneTabs('right')});
          minimizePaneFromLayout('1');
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const status = document.getElementById('status');
            done({
              beforeMinimizeButtons,
              before,
              after: JSON.stringify({left: paneTabs('left'), right: paneTabs('right')}),
              text: status.textContent,
              classes: Array.from(status.classList),
              kind: status.dataset.layoutStatusKind || '',
            });
          }));
        }));
        """
    )
    assert all_pinned["beforeMinimizeButtons"] == 1, all_pinned
    assert all_pinned["before"] != all_pinned["after"], all_pinned
    assert all_pinned["kind"] != "danger", all_pinned
    assert "minimized" in all_pinned["text"], all_pinned
    assert "layout-status-danger" not in all_pinned["classes"], all_pinned


def test_dockview_narrow_pinned_active_tab_keeps_minimize_affordance(browser, tmp_path):
    try:
        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=1,2&layout=left&tabs=left:1,2",
            sessions=["1", "2"],
            grid_width=390,
            grid_height=700,
        )
        browser.execute_cdp_cmd(
            "Emulation.setDeviceMetricsOverride",
            {"width": 390, "height": 844, "deviceScaleFactor": 1, "mobile": False},
        )
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": True})
        browser.execute_script("dispatchEvent(new Event('resize'))")
        wait_for_dockview(browser, min_tabs=2)
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return narrowSingleColumnMode() === true"))
        metrics = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            const visible = node => {
              if (!node) return false;
              const style = getComputedStyle(node);
              const rect = node.getBoundingClientRect();
              return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
            };
            const activeMinimizeCount = () => {
              const active = document.querySelector('.dockview-pane-tab[data-pane-tab="' + activeItemForSide('left') + '"]');
              const group = active?.closest('.dv-groupview');
              return Array.from(group?.querySelectorAll('[data-pane-minimize]') || []).filter(visible).length;
            };
            setTabPinned('1', true);
            requestAnimationFrame(() => requestAnimationFrame(() => {
              const pinnedActive = {
                active: activeItemForSide('left'),
                singleColumn: narrowSingleColumnMode(),
                minimizeButtons: activeMinimizeCount(),
                minimizeRect: (() => {
                  const button = document.querySelector('[data-pane-minimize="1"]');
                  const rect = button?.getBoundingClientRect();
                  return rect ? {width: rect.width, height: rect.height, top: rect.top} : null;
                })(),
                siblingRects: Array.from(document.querySelectorAll('.dockview-pane-header-actions .tabs .tab'))
                  .filter(button => !button.matches('[data-pane-minimize]') && visible(button))
                  .map(button => ({className: button.className, width: button.getBoundingClientRect().width,
                    height: button.getBoundingClientRect().height, top: button.getBoundingClientRect().top})),
              };
                  requestAnimationFrame(() => requestAnimationFrame(() => {
                    done({
                      pinnedActive,
                      errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
                });
              }));
            }));
            """
        )
        assert metrics["errors"] == [], metrics
        assert metrics["pinnedActive"]["singleColumn"] is True, metrics
        assert metrics["pinnedActive"]["active"] == "1" and metrics["pinnedActive"]["minimizeButtons"] == 1, metrics
        assert any(
            abs(sibling["width"] - metrics["pinnedActive"]["minimizeRect"]["width"]) <= 1
            and abs(sibling["height"] - metrics["pinnedActive"]["minimizeRect"]["height"]) <= 1
            and abs((sibling["top"] + sibling["height"] / 2)
                    - (metrics["pinnedActive"]["minimizeRect"]["top"] + metrics["pinnedActive"]["minimizeRect"]["height"] / 2)) <= 1
            for sibling in metrics["pinnedActive"]["siblingRects"]
        ), metrics
    finally:
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})


def test_dockview_first_pinned_tab_drags_after_second_pinned_tab(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    browser.execute_script("setTabPinned('1', true); setTabPinned('2', true);")
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["groups"][0]["tabs"][:2] == ["1", "2"]
    )
    points = browser.execute_script(
        """
        const point = (selector, xRatio) => {
          const rect = document.querySelector(selector).getBoundingClientRect();
          return {x: Math.round(rect.left + rect.width * xRatio), y: Math.round(rect.top + rect.height / 2)};
        };
        return {
          start: point('.dockview-pane-tab[data-pane-tab="1"]', 0.5),
          end: point('.dockview-pane-tab[data-pane-tab="2"]', 0.35),
        };
        """
    )
    cdp_drag(browser, points["start"], points["end"])
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["groups"][0]["tabs"][:2] == ["2", "1"]
    )
    metrics = dockview_layout_metrics(browser)
    assert metrics["groups"][0]["tabs"] == ["2", "1", "3"], metrics
    assert metrics["slots"]["left"]["tabs"] == ["2", "1", "3"], metrics


def test_dockview_non_pinned_tab_cannot_drop_between_pinned_tabs(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    browser.execute_script("setTabPinned('1', true); setTabPinned('2', true);")
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["groups"][0]["tabs"] == ["1", "2", "3"]
    )
    points = browser.execute_script(
        """
        const point = (selector, xRatio) => {
          const rect = document.querySelector(selector).getBoundingClientRect();
          return {x: Math.round(rect.left + rect.width * xRatio), y: Math.round(rect.top + rect.height / 2)};
        };
        return {
          start: point('.dockview-pane-tab[data-pane-tab="3"]', 0.5),
          end: point('.dockview-pane-tab[data-pane-tab="2"]', 0.35),
        };
        """
    )
    try:
        cdp_drag_hold(browser, points["start"], points["end"], steps=32)
        browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            requestAnimationFrame(() => requestAnimationFrame(done));
            """
        )
        preview = dockview_invalid_drop_preview(browser)
    finally:
        cdp_release(browser, points["end"])
    browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        requestAnimationFrame(() => requestAnimationFrame(done));
        """
    )
    metrics = dockview_layout_metrics(browser)
    assert preview["invalidPreview"] is True, preview
    assert any(item["borderStyle"] == "dashed" and item["borderColor"] == preview["dangerColor"] for item in preview["previews"]), preview
    assert metrics["groups"][0]["tabs"] == ["1", "2", "3"], metrics
    assert metrics["slots"]["left"]["tabs"] == ["1", "2", "3"], metrics
    assert browser.execute_script("return document.querySelector('.yomux-dockview')?.classList.contains('dockview-invalid-tab-drop-preview') || false") is False
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_pinned_tab_cannot_move_to_other_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:1;right:2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    browser.execute_script("setTabPinned('1', true);")
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["slots"]["left"]["tabs"] == ["1"]
    )
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.72, 0.5)
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 2).until(
            lambda driver: dockview_invalid_drop_preview(driver)["invalidPreview"] is True
        )
        preview = dockview_invalid_drop_preview(browser)
    finally:
        cdp_release(browser, end)
    assert preview["invalidPreview"] is True, preview
    assert any(item["borderStyle"] == "dashed" and item["borderColor"] == preview["dangerColor"] for item in preview["previews"]), preview
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["slots"]["left"]["tabs"] == ["1"]
    )
    metrics = dockview_layout_metrics(browser)
    assert metrics["slots"]["left"]["tabs"] == ["1"], metrics
    assert metrics["slots"]["right"]["tabs"] == ["2", "3"], metrics
    assert any(group["tabs"] == ["1"] for group in metrics["groups"]), metrics
    assert browser.execute_script("return document.querySelector('.yomux-dockview')?.classList.contains('dockview-invalid-tab-drop-preview') || false") is False


def test_dockview_pinned_tab_cannot_split_to_new_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    browser.execute_script("setTabPinned('2', true);")
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["slots"]["left"]["tabs"] == ["2", "1"]
    )
    content_attempt = browser.execute_script(
        """
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const group = tab.closest('.dv-groupview');
        const slot = dockviewSlotForGroupElement(group);
        const rect = group.getBoundingClientRect();
        const event = {
          kind: 'content',
          position: 'right',
          group: {id: slot},
          nativeEvent: {clientX: Math.round(rect.right - 8), clientY: Math.round(rect.top + rect.height / 2)},
          getData() { return {panelId: '2', groupId: slot}; },
          preventDefault() { this.prevented = true; },
        };
        const intent = dockviewPaneContentDropIntent(event);
        dockviewTrackRootBoundaryOverlay(event);
        return {
          intent: intent ? {zone: intent.zone, targetSlot: intent.targetSlot} : null,
          prevented: event.prevented === true,
          rootPreview: document.querySelector('#grid').classList.contains('drop-preview-root'),
        };
        """
    )
    assert content_attempt["intent"] is None, content_attempt
    assert content_attempt["prevented"] is True, content_attempt
    assert content_attempt["rootPreview"] is False, content_attempt
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
    end = dockview_point(browser, "#dockviewRoot", 0.97, 0.5)
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            requestAnimationFrame(() => requestAnimationFrame(done));
            """
        )
        preview = browser.execute_script(
            """
            return {
              rootPreview: document.querySelector('#grid')?.classList.contains('drop-preview-root') || false,
              invalidPreview: document.querySelector('.yomux-dockview')?.classList.contains('dockview-invalid-tab-drop-preview') || false,
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview["rootPreview"] is False, preview
    assert preview["invalidPreview"] is False, preview
    browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        requestAnimationFrame(() => requestAnimationFrame(done));
        """
    )
    metrics = dockview_layout_metrics(browser)
    assert metrics["slots"]["left"]["tabs"] == ["2", "1"], metrics
    assert len([group for group in metrics["groups"] if group["tabs"]]) == 1, metrics
    assert any(group["tabs"] == ["2", "1"] for group in metrics["groups"]), metrics


def test_dockview_pinned_tab_invalid_non_pinned_target_shows_red_dashes(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:1;right:2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    browser.execute_script("setTabPinned('1', true); setTabPinned('2', true);")
    WebDriverWait(browser, 5).until(
        lambda driver: dockview_layout_metrics(driver)["slots"]["right"]["tabs"] == ["2", "3"]
    )
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.72, 0.5)
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 2).until(
            lambda driver: dockview_invalid_drop_preview(driver)["invalidPreview"] is True
        )
        preview = dockview_invalid_drop_preview(browser)
    finally:
        cdp_release(browser, end)
    assert preview["invalidPreview"] is True, preview
    assert any(item["borderStyle"] == "dashed" and item["borderColor"] == preview["dangerColor"] for item in preview["previews"]), preview
    WebDriverWait(browser, 2).until(
        lambda driver: dockview_layout_metrics(driver)["slots"]["left"]["tabs"] == ["1"]
    )
    metrics = dockview_layout_metrics(browser)
    assert metrics["slots"]["left"]["tabs"] == ["1"], metrics
    assert metrics["slots"]["right"]["tabs"] == ["2", "3"], metrics
    assert browser.execute_script("return document.querySelector('.yomux-dockview')?.classList.contains('dockview-invalid-tab-drop-preview') || false") is False


def test_dockview_pane_header_has_no_whole_pane_drag_handle(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:1,2;right:3",
        sessions=["1", "2", "3"],
        grid_width=1200,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    assert browser.execute_script("return document.querySelectorAll('.pane-drag-handle').length") == 0


def test_dockview_drag_regions_are_coordinate_exclusive(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=1)
    regions = browser.execute_script(
        """
        const group = document.querySelector('.dv-groupview');
        const point = node => {
          const rect = node.getBoundingClientRect();
          return [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)];
        };
        const header = group.querySelector('.dv-tabs-and-actions-container');
        const chrome = group.querySelector('.panel-detail-row');
        const content = group.querySelector('[data-dockview-region="content"]');
        return {
          tabs: dockviewDragRegionForPoint(...point(header)).kind,
          chrome: dockviewDragRegionForPoint(...point(chrome)).kind,
          content: dockviewDragRegionForPoint(...point(content)).kind,
        };
        """
    )
    assert regions == {"tabs": "tabs", "chrome": "chrome", "content": "content"}, regions


def test_dockview_terminal_alternate_views_keep_the_content_region(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1&layout=left&tabs=left:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=1)
    result = browser.execute_script(
        """
        const panel = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const ids = ['transcript-pane-1', 'summary-pane-1', 'events-pane-1'];
        return {
          terminal: panel.querySelector('#terminal-pane-1')?.dataset.dockviewRegion || '',
          alternate: ids.map(id => ({id, region: document.getElementById(id)?.dataset.dockviewRegion || ''})),
        };
        """
    )
    assert result == {"terminal": "content", "alternate": [
        {"id": "transcript-pane-1", "region": "content"},
        {"id": "summary-pane-1", "region": "content"},
        {"id": "events-pane-1", "region": "content"},
    ]}, result


@pytest.mark.parametrize("selector", (".dv-tabs-and-actions-container", ".panel-detail-row", ".file-editor-toolbar"))
def test_dockview_tab_and_panel_chrome_are_drag_inert(browser, tmp_path, selector):
    encoded_file = "file%3A%2Fhome%2Ftest%2Fyolomux.dev%2FDONE.md"
    session_query = "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2"
    if selector == ".file-editor-toolbar":
        session_query = f"?sessions=2,{encoded_file}&layout=row@50(left,right)&tabs=left:{encoded_file};right:2"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        session_query,
        sessions=["1", "2"],
        grid_width=1200,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=2)
    points = browser.execute_script(
        """
        const sourceTab = Array.from(document.querySelectorAll('.dockview-pane-tab')).find(tab => tab.dataset.paneTab === arguments[0]);
        const source = sourceTab.closest('.dv-groupview');
        const target = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
        const rectPoint = node => {
          const rect = node.getBoundingClientRect();
          return {x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2)};
        };
        return {start: rectPoint(source.querySelector(arguments[1])), end: rectPoint(target)};
        """,
        "file:/home/test/yolomux.dev/DONE.md" if selector == ".file-editor-toolbar" else "__git_diff__" if selector.startswith(".git-diff") else "1",
        selector,
    )
    cdp_drag(browser, points["start"], points["end"], steps=28)
    assert browser.execute_script("return !document.querySelector('.pane-drag-image.drag-image')")
    after = dockview_layout_metrics(browser)
    expected_left = ["file:/home/test/yolomux.dev/DONE.md"] if selector == ".file-editor-toolbar" else ["1"]
    assert after["slots"]["left"]["tabs"] == expected_left, after
    assert after["slots"]["right"]["tabs"] == ["2"], after


def test_dockview_tab_drag_over_panel_chrome_shows_no_split_or_tab_preview(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=left&tabs=left:1,2,3",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const rect = group.querySelector('.panel-detail-row').getBoundingClientRect();
        return {x: Math.round(rect.left + 8), y: Math.round(rect.top + rect.height / 2)};
        """
    )
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        settle_browser_frames(browser, 3)
        preview = browser.execute_script(
            """
            const grid = document.getElementById('grid');
            return {
              root: grid.classList.contains('drop-preview-root'),
              pane: Boolean(document.querySelector('.dv-groupview.drop-preview')),
              tab: Boolean(document.querySelector('.dv-tab.dv-drop-target .dv-drop-target-selection')),
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview == {"root": False, "pane": False, "tab": False}, preview
    assert browser.execute_script("return paneTabs('left', layoutSlots).join(',');") == "1,2,3"
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_pane_drag_removed(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser, tmp_path,
        "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2",
        sessions=["1", "2"], grid_width=1200, grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    assert browser.execute_script("return document.querySelectorAll('.pane-drag-handle, .pane-drag-source').length") == 0


def test_dockview_pane_swap_rejects_too_small_target(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,3&layout=row@82(left,right)&tabs=left:prefs,1;right:3",
        sessions=["1", "3"],
        grid_width=1000,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3, min_width=60)
    result = browser.execute_script(
        """
        const sourceGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__prefs__"]').closest('.dv-groupview');
        const targetGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="3"]').closest('.dv-groupview');
        const sourceSlot = dockviewSlotForGroupElement(sourceGroup);
        const targetSlot = dockviewSlotForGroupElement(targetGroup);
        const targetRect = targetGroup.getBoundingClientRect();
        return {
          sourceSlot,
          targetSlot,
          targetWidth: Math.round(targetRect.width),
          canSwap: paneSwapAllowed(sourceSlot, targetSlot),
        };
        """
    )
    assert result["sourceSlot"] == "left", result
    assert result["targetSlot"] == "right", result
    assert result["targetWidth"] < 420, result
    assert result["canSwap"] is False, result


def test_dockview_tab_drag_preview_is_between_tabs(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.68, 0.5)
    metrics = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                "return document.querySelector('.dv-tab.dv-drop-target .dv-drop-target-selection')?.getBoundingClientRect().width >= 22"
            )
        )
        metrics = browser.execute_script(
            """
            const {rect: rectFor} = window.__yomuxTestHelpers;
            const tab2 = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
            const tab3 = document.querySelector('.dockview-pane-tab[data-pane-tab="3"]');
            const selection = document.querySelector('.dv-tab.dv-drop-target .dv-drop-target-selection');
            const selectionStyle = getComputedStyle(selection);
            const tab2Rect = rectFor(tab2);
            const tab3Rect = rectFor(tab3);
            const selectionRect = rectFor(selection);
            return {
              tab2: tab2Rect,
              tab3: tab3Rect,
              selection: selectionRect,
              selectionClass: selection.className,
              backgroundColor: selectionStyle.backgroundColor,
              borderLeftWidth: selectionStyle.borderLeftWidth,
              splitPreviews: Array.from(document.querySelectorAll('.dv-groupview.drop-preview')).map(node => node.className),
              rootPreview: document.getElementById('grid')?.classList.contains('drop-preview-root') || false,
            };
            """
        )
    finally:
        cdp_release(browser, end)
    selection_center = (metrics["selection"]["left"] + metrics["selection"]["right"]) / 2
    assert 22 <= metrics["selection"]["width"] <= 26, metrics
    assert abs(selection_center - metrics["tab2"]["right"]) <= 3, metrics
    assert metrics["selection"]["left"] <= metrics["tab2"]["right"] - 10, metrics
    assert metrics["selection"]["right"] >= metrics["tab2"]["right"] + 10, metrics
    assert metrics["backgroundColor"] not in ("rgba(0, 0, 0, 0)", "transparent"), metrics
    assert metrics["borderLeftWidth"] == "2px", metrics
    assert metrics["splitPreviews"] == [], metrics
    assert metrics["rootPreview"] is False, metrics
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return paneTabs('left', layoutSlots).join(',');") == "2,1,3"
    )
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_very_top_header_drag_stays_tab_reorder_not_top_split(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]');
        const tabRect = tab.getBoundingClientRect();
        const groupRect = tab.closest('.dv-groupview').getBoundingClientRect();
        return {x: Math.round(tabRect.left + tabRect.width * .68), y: Math.round(groupRect.top + 1)};
        """
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                "return document.querySelector('.dv-tab.dv-drop-target .dv-drop-target-selection')?.getBoundingClientRect().width >= 22"
            )
        )
        preview = browser.execute_script(
            """
            const selection = document.querySelector('.dv-tab.dv-drop-target .dv-drop-target-selection');
            const grid = document.getElementById('grid');
            const group = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
            return {
              selectionClass: selection.className,
              selectionWidth: Math.round(selection.getBoundingClientRect().width),
              splitPreviews: Array.from(document.querySelectorAll('.dv-groupview.drop-preview')).map(node => node.className),
              rootPreview: grid.classList.contains('drop-preview-root'),
              groupTop: Math.round(group.getBoundingClientRect().top),
              headerBottom: Math.round(group.querySelector('.dv-tabs-and-actions-container').getBoundingClientRect().bottom),
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert 22 <= preview["selectionWidth"] <= 26, preview
    assert "dv-drop-target-right" in preview["selectionClass"], preview
    assert preview["splitPreviews"] == [] and preview["rootPreview"] is False, preview
    assert preview["groupTop"] < preview["headerBottom"], preview
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return paneTabs('left', layoutSlots).join(',');") == "2,1,3"
    )
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_top_split_begins_below_tab_header(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const rect = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {x: Math.round(rect.left + rect.width * .5), y: Math.round(rect.top + 8)};
        """,
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                "return document.querySelector('.dv-groupview .dv-drop-target-selection.dv-drop-target-top')?.getBoundingClientRect().height > 100"
            )
        )
        preview = browser.execute_script(
            """
            const selection = document.querySelector('.dv-groupview .dv-drop-target-selection.dv-drop-target-top');
            const tabInsertion = document.querySelector('[data-yomux-tab-insertion-preview]');
            const grid = document.getElementById('grid');
            return {
              selectionHeight: Math.round(selection.getBoundingClientRect().height),
              tabInsertion: Boolean(tabInsertion),
              rootPreview: grid.classList.contains('drop-preview-root'),
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview["selectionHeight"] > 100, preview
    assert preview["tabInsertion"] is False and preview["rootPreview"] is False, preview


def test_dockview_upper_pane_header_to_body_is_local_top_split_not_full_top(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=col@50(top,bottom)&tabs=top:1,3;bottom:2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const rect = group.getBoundingClientRect();
        const header = group.querySelector('.dv-tabs-and-actions-container').getBoundingClientRect();
        return {x: Math.round(rect.left + rect.width * .5), y: Math.round(header.bottom + 24)};
        """
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                "return document.querySelector('.dv-groupview .dv-drop-target-selection.dv-drop-target-top')?.getBoundingClientRect().height > 40"
            )
        )
        preview = browser.execute_script(
            """
            return {
              rootPreview: document.getElementById('grid').classList.contains('drop-preview-root'),
              panePreview: Boolean(document.querySelector('.dv-groupview .dv-drop-target-selection.dv-drop-target-top')),
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview == {"rootPreview": False, "panePreview": True}, preview
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const groups = Array.from(document.querySelectorAll('.dv-groupview')).map(group => {
              const rect = group.getBoundingClientRect();
              return {
                tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab),
                top: rect.top,
                bottom: rect.bottom,
              };
            }).filter(group => group.tabs.length);
            const moved = groups.find(group => group.tabs.join(',') === '3');
            const formerTop = groups.find(group => group.tabs.join(',') === '1');
            const bottom = groups.find(group => group.tabs.join(',') === '2');
            return groups.length === 3 && moved && formerTop && bottom
              && moved.bottom <= formerTop.top + 3
              && formerTop.bottom <= bottom.top + 3;
            """
        )
    )


def test_dockview_adjacent_same_tab_drag_hides_noop_preview(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)

    def drag_middle_to_adjacent_gap(target_selector, x_ratio):
        start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
        end = dockview_point(browser, target_selector, x_ratio, 0.5)
        try:
            cdp_drag_hold(browser, start, end, steps=32)
            browser.execute_async_script(
                """
                const done = arguments[arguments.length - 1];
                requestAnimationFrame(() => requestAnimationFrame(done));
                """
            )
            return browser.execute_script(
                """
                const visible = node => {
                  const rect = node.getBoundingClientRect();
                  const style = getComputedStyle(node);
                  return rect.width > 0
                    && rect.height > 0
                    && style.display !== 'none'
                    && style.visibility !== 'hidden'
                    && style.opacity !== '0';
                };
                const overlays = Array.from(document.querySelectorAll('.dv-drop-target, .dv-drop-target-selection, .dv-drop-target-anchor'))
                  .filter(visible)
                  .map(node => {
                    const rect = node.getBoundingClientRect();
                    return {className: node.className, width: Math.round(rect.width), height: Math.round(rect.height)};
                  });
                const grid = document.querySelector('.grid');
                return {
                  overlays,
                  rootPreview: grid?.classList.contains('drop-preview-root') || false,
                  url: location.search,
                };
                """
            )
        finally:
            cdp_release(browser, end)

    left_gap = drag_middle_to_adjacent_gap('.dockview-pane-tab[data-pane-tab="1"]', 0.86)
    right_gap = drag_middle_to_adjacent_gap('.dockview-pane-tab[data-pane-tab="3"]', 0.14)
    assert left_gap["overlays"] == [], left_gap
    assert left_gap["rootPreview"] is False, left_gap
    assert right_gap["overlays"] == [], right_gap
    assert right_gap["rootPreview"] is False, right_gap


def test_dockview_drag_moves_tab_to_other_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.68, 0.5)
    cdp_drag(browser, start, end)
    WebDriverWait(browser, 5).until(
        lambda driver: any(group["tabs"] == ["2", "1"] for group in dockview_layout_metrics(driver)["groups"]),
        message="cross-pane gesture did not move tab",
    )
    metrics = dockview_layout_metrics(browser)
    assert any(group["tabs"] == ["2", "1"] for group in metrics["groups"])
    assert any(state.get("tabs") == ["2", "1"] for key, state in metrics["slots"].items() if key != "__tree")


def test_dockview_dragging_active_tab_restores_most_recent_source_tab(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4&layout=row@50(left,right)&tabs=left:1,2,3;right:4",
        sessions=["1", "2", "3", "4"],
    )
    wait_for_dockview(browser, min_tabs=4)
    browser.execute_script("activatePaneTab('left', '2'); activatePaneTab('left', '3');")
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return activeItemForSide('left') === '3'"))
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="4"]', 0.68, 0.5)
    cdp_drag(browser, start, end)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return !itemInLayout('3') || slotForItem('3') === 'right'")
    )
    result = browser.execute_script(
        """
        return {
          sourceTabs: [...paneTabs('left')],
          sourceActive: activeItemForSide('left'),
          targetTabs: [...paneTabs('right')],
          targetActive: activeItemForSide('right'),
        };
        """
    )
    assert result == {"sourceTabs": ["1", "2"], "sourceActive": "2", "targetTabs": ["4", "3"], "targetActive": "3"}, result


def test_tab_activation_order_survives_reload_before_active_tab_move(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3,4&layout=row@50(left,right)&tabs=left:1,2,3;right:4",
        sessions=["1", "2", "3", "4"],
    )
    wait_for_dockview(browser, min_tabs=4)
    browser.execute_script("activatePaneTab('left', '2'); activatePaneTab('left', '3');")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "const state = JSON.parse(new URLSearchParams(location.search).get('state') || '{}'); return activeItemForSide('left') === '3' && state.tabHistory?.[0] === '3' && state.tabHistory?.[1] === '2';"
        )
    )
    browser.refresh()
    wait_for_dockview(browser, min_tabs=4)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "const group = document.querySelector('.dv-groupview'); const tabs = [...(group?.querySelectorAll('.dockview-pane-tab') || [])]; return activeItemForSide('left') === '3' && mostRecentlyActivatedTab(paneTabs('left')) === '3' && tabs.filter(tab => tab.classList.contains('active')).length === 1 && tabs.filter(tab => tab.closest('.dv-tab')?.classList.contains('dv-active-tab')).length === 1"
        )
    )
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="4"]', 0.68, 0.5)
    cdp_drag(browser, start, end)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return slotForItem('3') === 'right'")
    )
    result = browser.execute_script(
        "return {sourceTabs: [...paneTabs('left')], sourceActive: activeItemForSide('left'), targetTabs: [...paneTabs('right')], targetActive: activeItemForSide('right')};"
    )
    assert result == {"sourceTabs": ["1", "2"], "sourceActive": "2", "targetTabs": ["4", "3"], "targetActive": "3"}, result


def test_terminal_and_file_tabs_show_only_one_active_tab(browser, tmp_path):
    path = "/home/test/yolomux.dev/2026.md"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:1",
        sessions=["1"],
        fs_entries={"/home/test/yolomux.dev": [{"name": "2026.md", "kind": "file"}]},
    )
    wait_for_dockview(browser, min_tabs=1)
    result = browser.execute_async_script(
        """
        const path = arguments[0], done = arguments[arguments.length - 1], originalFetch = window.fetch.bind(window);
        window.fetch = async (input, init = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname === '/api/fs/read') {
            return new Response(JSON.stringify({path, content: '# 2026\\n', size: 7, mtime: 1, mtime_ns: 1, realpath: path, file_id: 'stack-image:1', git_tracked: false, git_history: [], git_has_history: false}), {status: 200, headers: {'Content-Type': 'application/json'}});
          }
          return originalFetch(input, init);
        };
        (async () => {
          const fileItem = await openFileInEditor(path, {name: '2026.md'}, {userInitiated: true});
          const tabs = await window.__yomuxTestWaitFor(() => {
              const tabs = [...document.querySelectorAll('.dv-groupview .dockview-pane-tab')];
              return tabs.length === 2 ? tabs.map(tab => ({
                item: tab.dataset.paneTab,
                activeClass: tab.classList.contains('active'),
                dockviewActive: tab.closest('.dv-tab')?.classList.contains('dv-active-tab') === true,
                background: getComputedStyle(tab).backgroundColor,
              })) : false;
          }, {description: 'terminal and file tabs rendered'});
          return {fileItem, tabs};
        })().then(done, error => done({error: String(error && error.stack || error)}));
        """,
        path,
    )
    assert result.get("error") is None, result
    assert sum(tab["activeClass"] for tab in result["tabs"]) == 1, result
    assert sum(tab["dockviewActive"] for tab in result["tabs"]) == 1, result
    active = next(tab for tab in result["tabs"] if tab["dockviewActive"])
    inactive = next(tab for tab in result["tabs"] if not tab["dockviewActive"])
    assert active["background"] != inactive["background"], result


def test_removing_tabs_preserves_active_selection_and_uses_recent_fallback(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=left&tabs=left:1,2,3", sessions=["1", "2", "3"])
    wait_for_dockview(browser, min_tabs=3)
    result = browser.execute_script(
        """
        activatePaneTab('left', '2');
        activatePaneTab('left', '3');
        removeSessionFromLayout('1');
        const afterInactiveRemoval = {tabs: [...paneTabs('left')], active: activeItemForSide('left')};
        removeSessionFromLayout('3');
        return {
          afterInactiveRemoval,
          afterActiveRemoval: {tabs: [...paneTabs('left')], active: activeItemForSide('left')},
        };
        """
    )
    assert result == {
        "afterInactiveRemoval": {"tabs": ["2", "3"], "active": "3"},
        "afterActiveRemoval": {"tabs": ["2"], "active": "2"},
    }, result


def test_cross_pane_drag_gate_rejects_noop_gesture(browser, tmp_path, monkeypatch):
    monkeypatch.setitem(globals(), "cdp_drag", lambda *args, **kwargs: None)
    with pytest.raises(TimeoutException, match="cross-pane gesture did not move tab"):
        test_dockview_drag_moves_tab_to_other_pane(browser, tmp_path)


def test_dockview_drag_splits_tab_to_right_pane_and_measures_geometry(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    for edge_offset in (2, 8, 14):
        group = dockview_layout_metrics(browser)["groups"][0]["rect"]
        start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
        end = {"x": group["right"] - edge_offset, "y": round((group["top"] + group["bottom"]) / 2)}
        cdp_drag(browser, start, end)
        WebDriverWait(browser, 2).until(
            lambda driver: (
                len([candidate for candidate in dockview_layout_metrics(driver)["groups"] if candidate["tabs"]]) == 2
                or driver.execute_script("return !dockviewTabContentInteractionSuppressed()")
            )
        )
        if len([group for group in dockview_layout_metrics(browser)["groups"] if group["tabs"]]) == 2:
            break
    WebDriverWait(browser, 5).until(
        lambda driver: len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == 2
    )
    metrics = dockview_layout_metrics(browser)
    groups = sorted([group for group in metrics["groups"] if group["tabs"]], key=lambda item: item["rect"]["left"])
    assert [group["tabs"] for group in groups] == [["1"], ["2"]]
    assert groups[1]["rect"]["left"] >= groups[0]["rect"]["right"] - 2
    assert groups[0]["rect"]["width"] >= 250
    assert groups[1]["rect"]["width"] >= 250
    assert metrics["slots"]["__tree"]["split"] == "row"
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_same_axis_second_split_preserves_target_half(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:1,3;right:2", sessions=["1", "2", "3"], grid_width=1600)
    browser.set_window_size(1700, 800)
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    end = browser.execute_script(
        """
        const target = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
        const rect = target.getBoundingClientRect();
        return {
          x: Math.round(rect.right - rect.width * 0.14),
          y: Math.round(rect.top + rect.height * 0.5),
        };
        """
    )
    cdp_drag(browser, dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5), end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: (
            len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == 3
            and dockview_layout_metrics(driver)["slots"]["__tree"].get("split") == "row"
            and dockview_layout_metrics(driver)["slots"]["__tree"]["children"][1].get("split") == "row"
        )
    )
    metrics = dockview_layout_metrics(browser)
    groups = sorted([group for group in metrics["groups"] if group["tabs"]], key=lambda group: group["rect"]["left"])
    widths = [group["rect"]["width"] for group in groups]
    root = metrics["slots"]["__tree"]
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert [group["tabs"] for group in groups] == [["1"], ["2"], ["3"]], metrics
    assert root["split"] == "row", metrics
    assert root["children"][1]["split"] == "row", metrics
    assert 45 <= root["pct"] <= 55, metrics
    assert 45 <= root["children"][1]["pct"] <= 55, metrics
    assert widths[0] >= widths[1] * 1.75, metrics
    assert widths[0] >= widths[2] * 1.75, metrics
    assert abs(widths[1] - widths[2]) <= 40, metrics


def test_dockview_drag_creates_quarter_quarter_half_layout(browser, tmp_path):
    browser.set_window_size(1700, 800)
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=row@50(left,right)&tabs=left:1;right:2,3",
        sessions=["1", "2", "3"],
        grid_width=1280,
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    end = browser.execute_script(
        """
        const target = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const rect = target.getBoundingClientRect();
        return {
          x: Math.round(rect.left + rect.width * 0.14),
          y: Math.round(rect.top + rect.height * 0.5),
        };
        """
    )
    cdp_drag(browser, dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5), end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == 3
    )
    metrics = dockview_layout_metrics(browser)
    groups = sorted([group for group in metrics["groups"] if group["tabs"]], key=lambda group: group["rect"]["left"])
    widths = [group["rect"]["width"] for group in groups]
    root = metrics["slots"]["__tree"]
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert [group["tabs"] for group in groups] == [["3"], ["1"], ["2"]], metrics
    assert root["split"] == "row", metrics
    assert abs(widths[0] - widths[1]) <= 40, metrics
    assert widths[2] >= widths[0] * 1.75 and widths[2] >= widths[1] * 1.75, metrics
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_drag_to_root_left_of_stacked_panes_creates_full_height_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=col@50(top,bottom)&tabs=top:1,3;bottom:2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {x: Math.round(content.left + 8), y: Math.round(content.top + content.height / 2)};
        """
    )
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: (
            dockview_layout_metrics(driver)["slots"]["__tree"].get("split") == "row"
            and len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == 3
            and any(group["tabs"] == ["3"] for group in dockview_layout_metrics(driver)["groups"])
        )
    )
    metrics = dockview_layout_metrics(browser)
    groups = [group for group in metrics["groups"] if group["tabs"]]
    left = min(groups, key=lambda group: group["rect"]["left"])
    right = sorted([group for group in groups if group is not left], key=lambda group: group["rect"]["top"])
    right_top = min(group["rect"]["top"] for group in right)
    right_bottom = max(group["rect"]["bottom"] for group in right)
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert left["tabs"] == ["3"]
    assert [group["tabs"] for group in right] == [["1"], ["2"]]
    assert metrics["slots"]["__tree"]["split"] == "row"
    assert left["rect"]["right"] <= min(group["rect"]["left"] for group in right) + 2
    assert left["rect"]["top"] <= right_top + 2
    assert left["rect"]["bottom"] >= right_bottom - 2
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_drag_to_root_right_of_stacked_panes_creates_full_height_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=col@50(top,bottom)&tabs=top:1,3;bottom:2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {x: Math.round(content.right - 8), y: Math.round(content.top + content.height / 2)};
        """
    )
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: (
            dockview_layout_metrics(driver)["slots"]["__tree"].get("split") == "row"
            and len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == 3
            and any(group["tabs"] == ["3"] for group in dockview_layout_metrics(driver)["groups"])
        )
    )
    metrics = dockview_layout_metrics(browser)
    groups = [group for group in metrics["groups"] if group["tabs"]]
    right = max(groups, key=lambda group: group["rect"]["left"])
    left = sorted([group for group in groups if group is not right], key=lambda group: group["rect"]["top"])
    left_top = min(group["rect"]["top"] for group in left)
    left_bottom = max(group["rect"]["bottom"] for group in left)
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert right["tabs"] == ["3"]
    assert [group["tabs"] for group in left] == [["1"], ["2"]]
    assert metrics["slots"]["__tree"]["split"] == "row"
    assert right["rect"]["left"] >= max(group["rect"]["right"] for group in left) - 2
    assert right["rect"]["top"] <= left_top + 2
    assert right["rect"]["bottom"] >= left_bottom - 2
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_drag_to_pane_edge_splits_only_that_pane(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=col@50(top,bottom)&tabs=top:1,3;bottom:2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const topGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const rect = topGroup.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {
          x: Math.round(rect.left + rect.width * 0.12),
          y: Math.round(rect.top + rect.height * 0.55),
        };
        """
    )
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: (
            dockview_layout_metrics(driver)["slots"]["__tree"].get("split") == "column"
            and dockview_layout_metrics(driver)["slots"]["__tree"]["children"][0].get("split") == "row"
            and len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == 3
        )
    )
    metrics = dockview_layout_metrics(browser)
    root = metrics["slots"]["__tree"]
    groups = [group for group in metrics["groups"] if group["tabs"]]
    group_3 = next(group for group in groups if group["tabs"] == ["3"])
    group_1 = next(group for group in groups if group["tabs"] == ["1"])
    group_2 = next(group for group in groups if group["tabs"] == ["2"])
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    assert root["split"] == "column", metrics
    assert root["children"][0]["split"] == "row", metrics
    assert root["children"][1].get("slot"), metrics
    assert group_3["rect"]["right"] <= group_1["rect"]["left"] + 2, metrics
    assert group_3["rect"]["top"] <= group_1["rect"]["top"] + 2, metrics
    assert group_3["rect"]["bottom"] <= group_2["rect"]["top"] + 2, metrics
    assert group_2["rect"]["left"] <= group_3["rect"]["left"] + 2, metrics
    assert group_2["rect"]["right"] >= group_1["rect"]["right"] - 2, metrics
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_root_left_drag_shows_full_span_preview_before_drop(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=col@50(top,bottom)&tabs=top:1,3;bottom:2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        const root = document.getElementById('dockviewRoot').getBoundingClientRect();
        return {x: Math.round(root.left + 8), y: Math.round(content.top + content.height / 2)};
        """
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                "return document.querySelector('.grid')?.classList.contains('drop-preview-root') === true"
            )
        )
        preview = browser.execute_script(
            """
            const grid = document.querySelector('.grid');
            const style = getComputedStyle(grid, '::before');
            return {
              root: grid.classList.contains('drop-preview-root'),
              left: grid.classList.contains('drop-preview-left'),
              label: grid.dataset.dropLabel || '',
              borderColor: style.borderLeftColor,
              separatorHover: window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background,
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview["root"] is True
    assert preview["left"] is True
    assert preview["label"] == "Full left"
    assert preview["borderColor"] == preview["separatorHover"]


def test_dockview_root_right_drag_shows_full_span_preview_before_drop(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=col@50(top,bottom)&tabs=top:1,3;bottom:2",
        sessions=["1", "2", "3"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {x: Math.round(content.right - 8), y: Math.round(content.top + content.height / 2)};
        """
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                """
                const grid = document.querySelector('.grid');
                return grid?.classList.contains('drop-preview-root') === true
                  && grid.classList.contains('drop-preview-right') === true;
                """
            )
        )
        preview = browser.execute_script(
            """
            const grid = document.querySelector('.grid');
            const style = getComputedStyle(grid, '::before');
            return {
              root: grid.classList.contains('drop-preview-root'),
              right: grid.classList.contains('drop-preview-right'),
              label: grid.dataset.dropLabel || '',
              borderColor: style.borderLeftColor,
              separatorHover: window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background,
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview["root"] is True
    assert preview["right"] is True
    assert preview["label"] == "Full right"
    assert preview["borderColor"] == preview["separatorHover"]


@pytest.mark.parametrize(
    ("top_tabs", "sessions", "remaining_items", "min_tabs"),
    (
        ("1,3", ["1", "2", "3"], ["1", "2"], 6),
        ("3", ["2", "3"], ["2"], 5),
    ),
    ids=("source-pane-remains", "source-pane-disappears"),
)
def test_dockview_root_right_drop_is_easy_and_preserves_triplet_home_width(
    browser, tmp_path, top_tabs, sessions, remaining_items, min_tabs
):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions={','.join(sessions)}&layout=row@22(left,col@50(top,bottom))&tabs=left:finder,differ,tabber;top:{top_tabs};bottom:2",
        sessions=sessions,
        grid_width=1100,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=min_tabs)
    wait_for_dockview_tab_geometry(browser, min_tabs=min_tabs, min_width=35)
    before = dockview_layout_metrics(browser)
    home_before = next(group for group in before["groups"] if "__finder__" in group["tabs"])
    content_before = [group for group in before["groups"] if any(item in group["tabs"] for item in remaining_items)]
    content_left = min(group["rect"]["left"] for group in content_before)
    content_right = max(group["rect"]["right"] for group in content_before)
    content_width = content_right - content_left
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const group = document.querySelector(`.dockview-pane-tab[data-pane-tab="${arguments[0]}"]`).closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {x: Math.round(content.right - 8), y: Math.round(content.top + content.height * .2)};
        """,
        remaining_items[0],
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        settle_browser_frames(browser, 3)
        preview = browser.execute_script(
            """
            const grid = document.querySelector('.grid');
            const style = getComputedStyle(grid, '::before');
            return {
              classes: grid.className,
              label: grid.dataset.dropLabel || '',
              left: parseFloat(style.left) || 0,
              width: parseFloat(style.width) || 0,
              gridWidth: grid.getBoundingClientRect().width,
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert "drop-preview-root" in preview["classes"] and "drop-preview-right" in preview["classes"], preview
    WebDriverWait(browser, 5).until(
        lambda driver: (
            len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == len(remaining_items) + 2
            and any(group["tabs"] == ["3"] for group in dockview_layout_metrics(driver)["groups"])
        )
    )
    settle_browser_frames(browser, 4)
    after = dockview_layout_metrics(browser)
    home_after = next(group for group in after["groups"] if "__finder__" in group["tabs"])
    moved = next(group for group in after["groups"] if group["tabs"] == ["3"])
    remaining = [group for group in after["groups"] if group["tabs"] in [[item] for item in remaining_items]]
    assert preview["label"] == "Full right", preview
    assert preview["width"] < preview["gridWidth"] * 0.40, preview
    assert abs(preview["width"] - content_width / (len(remaining_items) + 1)) <= 35, {"preview": preview, "contentWidth": content_width}
    assert abs(home_after["rect"]["width"] - home_before["rect"]["width"]) <= 3, after
    assert moved["rect"]["left"] >= max(group["rect"]["right"] for group in remaining) - 2, after
    assert moved["rect"]["top"] <= min(group["rect"]["top"] for group in remaining) + 2, after
    assert moved["rect"]["bottom"] >= max(group["rect"]["bottom"] for group in remaining) - 2, after
    assert moved["rect"]["width"] < preview["gridWidth"] * 0.40, after
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


@pytest.mark.parametrize("zone", ["right", "bottom"])
def test_dockview_touch_root_preview_commits_when_release_loses_coordinates(browser, tmp_path, zone):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:__info__,__debug__",
        sessions=["1"],
        grid_width=1000,
        grid_height=760,
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const [zone, done] = arguments;
        const item = debugPaneItemId;
        const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${item}"]`);
        const host = document.querySelector('#dockviewRoot');
        const group = tab.closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        const sourceSlot = slotForItem(item);
        const tabRect = tab.getBoundingClientRect();
        const hostRect = host.getBoundingClientRect();
        dockviewLayoutState.tabDropHandledAt = 0;
        dockviewLayoutState.tabPointerDrag = {
          item,
          slot: sourceSlot,
          x: tabRect.left + tabRect.width / 2,
          y: tabRect.top + tabRect.height / 2,
          rootBoundaryStartEdges: dockviewRootBoundaryEdgesAtPoint({
            clientX: tabRect.left + tabRect.width / 2,
            clientY: tabRect.top + tabRect.height / 2,
          }, hostRect),
          rootBoundaryExitedEdges: {},
        };
        const edgeEvent = {
          clientX: zone === 'right' ? content.right - 2 : content.left + content.width / 2,
          clientY: zone === 'bottom' ? content.bottom - 2 : content.top + content.height / 2,
        };
        dockviewTrackTabPointerDrag(edgeEvent);
        const preview = {
          root: grid.classList.contains('drop-preview-root'),
          zone: grid.classList.contains(`drop-preview-${zone}`),
        };
        // Mobile Safari/Dockview may finish a touch-owned drag with no useful
        // client coordinates. The last valid, still-visible preview is the
        // release intent in that case.
        dockviewFinishTabPointerDrag({clientX: 0, clientY: 0, preventDefault() {}});
        // Dockview can still emit onWillDrop for the same touch gesture even
        // though it did not own the visible root-edge preview. Its generic tab
        // stamp must not cancel the pointer owner's accepted split.
        dockviewLayoutState.tabDropHandledAt = Date.now();
        const wait = deadline => {
          const tree = layoutSlots[layoutTreeKey];
          if (tree?.split === (zone === 'right' ? 'row' : 'column')) {
            done({preview, moved: true, tree, itemSlot: slotForItem(item)});
            return;
          }
          if (performance.now() >= deadline) {
            done({preview, moved: false, tree, itemSlot: slotForItem(item)});
            return;
          }
          requestAnimationFrame(() => wait(deadline));
        };
        requestAnimationFrame(() => wait(performance.now() + 1000));
        """,
        zone,
    )
    assert result["preview"] == {"root": True, "zone": True}, result
    assert result["moved"] is True, result
    assert result["itemSlot"] != "left", result
    assert result["tree"]["split"] == ("row" if zone == "right" else "column"), result


def test_dockview_touchend_finishes_root_drag_when_pointerup_is_missing(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=left&tabs=left:__info__,__debug__",
        sessions=["1"],
        grid_width=834,
        grid_height=1000,
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const item = debugPaneItemId;
        const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${item}"]`);
        const host = document.querySelector('#dockviewRoot');
        const tabRect = tab.getBoundingClientRect();
        const hostRect = host.getBoundingClientRect();
        const contentRect = tab.closest('.dv-groupview').querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        const start = {
          clientX: tabRect.left + tabRect.width / 2,
          clientY: tabRect.top + tabRect.height / 2,
        };
        dockviewLayoutState.tabPointerDrag = {
          item,
          slot: slotForItem(item),
          x: start.clientX,
          y: start.clientY,
          rootBoundaryStartEdges: dockviewRootBoundaryEdgesAtPoint(start, hostRect),
          rootBoundaryExitedEdges: {},
          lastRootBoundaryIntent: null,
        };
        dockviewTrackTabPointerDrag({
          clientX: contentRect.left + contentRect.width / 2,
          clientY: contentRect.bottom - 2,
        });
        const preview = {
          root: grid.classList.contains('drop-preview-root'),
          bottom: grid.classList.contains('drop-preview-bottom'),
          rememberedZone: dockviewLayoutState.tabPointerDrag?.lastRootBoundaryIntent?.zone || '',
        };
        document.dispatchEvent(new TouchEvent('touchend', {bubbles: true, cancelable: true}));
        const wait = deadline => {
          const tree = layoutSlots[layoutTreeKey];
          const settled = tree?.split === 'column'
            && slotForItem(item) !== 'left'
            && dockviewLayoutState.tabPointerDrag === null
            && !grid.classList.contains('drop-preview-root');
          if (settled || performance.now() >= deadline) {
            done({
              preview,
              settled,
              tree,
              itemSlot: slotForItem(item),
              pointerDragActive: Boolean(dockviewLayoutState.tabPointerDrag),
              previewActive: grid.classList.contains('drop-preview-root'),
            });
            return;
          }
          requestAnimationFrame(() => wait(deadline));
        };
        requestAnimationFrame(() => wait(performance.now() + 1000));
        """
    )
    assert result["preview"] == {"root": True, "bottom": True, "rememberedZone": "bottom"}, result
    assert result["settled"] is True, result
    assert result["tree"]["split"] == "column", result
    assert result["itemSlot"] != "left", result
    assert result["pointerDragActive"] is False, result
    assert result["previewActive"] is False, result


def test_ipad_touch_drag_stats_tab_to_bottom_root_creates_lower_pane(browser, tmp_path):
    original_user_agent = browser.execute_script("return navigator.userAgent")
    browser.execute_cdp_cmd(
        "Network.setUserAgentOverride",
        {"userAgent": "Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1"},
    )
    try:
        load_dockview_runtime_boot_fixture(
            browser,
            tmp_path,
            "?sessions=1&layout=left&tabs=left:__info__,__debug__",
            sessions=["1"],
            grid_width=834,
            grid_height=1000,
        )
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": True})
        browser.execute_cdp_cmd(
            "Emulation.setDeviceMetricsOverride",
            {"width": 834, "height": 1112, "deviceScaleFactor": 1, "mobile": False},
        )
        browser.execute_script("dispatchEvent(new Event('resize'))")
        wait_for_dockview(browser, min_tabs=2)
        points = browser.execute_script(
            """
            window.__touchPaneDragEvents = [];
            for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'touchend', 'touchcancel']) {
              document.addEventListener(type, event => {
                if (type.startsWith('pointer') && event.pointerType !== 'touch') return;
                const changedTouch = event.changedTouches?.[0];
                window.__touchPaneDragEvents.push({
                  type,
                  x: Number(event.clientX ?? changedTouch?.clientX ?? 0),
                  y: Number(event.clientY ?? changedTouch?.clientY ?? 0),
                });
              }, true);
            }
            const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${debugPaneItemId}"]`);
            const host = document.querySelector('#dockviewRoot');
            const tabRect = tab.getBoundingClientRect();
            const hostRect = host.getBoundingClientRect();
            const contentRect = tab.closest('.dv-groupview').querySelector('[data-dockview-region="content"]').getBoundingClientRect();
            return {
              start: {x: tabRect.left + tabRect.width / 2, y: tabRect.top + tabRect.height / 2},
              end: {x: contentRect.left + contentRect.width / 2, y: contentRect.bottom - 2},
            };
            """
        )

        def touch_point(x, y):
            return {"x": x, "y": y, "radiusX": 1, "radiusY": 1, "force": 1, "id": 1}

        start = points["start"]
        end = points["end"]
        browser.execute_cdp_cmd(
            "Input.dispatchTouchEvent",
            {"type": "touchStart", "touchPoints": [touch_point(start["x"], start["y"])]},
        )
        preview = None
        for step in range(1, 13):
            fraction = step / 12
            x = start["x"] + (end["x"] - start["x"]) * fraction
            y = start["y"] + (end["y"] - start["y"]) * fraction
            browser.execute_cdp_cmd(
                "Input.dispatchTouchEvent",
                {"type": "touchMove", "touchPoints": [touch_point(x, y)]},
            )
            current_preview = browser.execute_script(
                """
                const state = dockviewLayoutState.tabPointerDrag;
                return {
                  root: grid.classList.contains('drop-preview-root'),
                  bottom: grid.classList.contains('drop-preview-bottom'),
                  tracked: Boolean(state),
                  rememberedZone: state?.lastRootBoundaryIntent?.zone || '',
                };
                """
            )
            if current_preview == {"root": True, "bottom": True, "tracked": True, "rememberedZone": "bottom"}:
                preview = current_preview
            time.sleep(0.01)
        browser.execute_cdp_cmd("Input.dispatchTouchEvent", {"type": "touchCancel", "touchPoints": []})
        result = WebDriverWait(browser, 5, poll_frequency=0.05).until(lambda driver: driver.execute_script(
            """
            const tree = layoutSlots[layoutTreeKey];
            const events = window.__touchPaneDragEvents;
            const pointerdownIndex = events.findIndex(event => event.type === 'pointerdown');
            const terminalEventIndex = events.findIndex((event, index) => (
              index > pointerdownIndex
              && ['pointerup', 'pointercancel', 'touchend', 'touchcancel'].includes(event.type)
            ));
            const result = {
              moved: tree?.split === 'column' && slotForItem(debugPaneItemId) !== 'left',
              tree,
              itemSlot: slotForItem(debugPaneItemId),
              events,
              pointerdownIndex,
              terminalEventIndex,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            return result.moved && pointerdownIndex >= 0 && terminalEventIndex > pointerdownIndex ? result : false;
            """
        ))
        expected_preview = {"root": True, "bottom": True, "tracked": True, "rememberedZone": "bottom"}
        if preview is not None:
            assert preview == expected_preview, {"preview": preview, "result": result}
        assert result["moved"] is True, {"preview": preview, "result": result}
        assert result["events"][0]["type"] == "pointerdown", result
        assert result["events"][result["terminalEventIndex"]]["type"] in {"pointerup", "pointercancel", "touchend", "touchcancel"}, result
        assert result["tree"]["split"] == "column", result
        assert result["itemSlot"] != "left", result
        assert result["errors"] == [], result
    finally:
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})
        browser.execute_cdp_cmd("Network.setUserAgentOverride", {"userAgent": original_user_agent})


def test_dockview_tab_header_drag_to_root_right_stays_beside_stacked_panes(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2,3&layout=row@30(source,col@50(top,bottom))&tabs=source:3;top:1;bottom:2",
        sessions=["1", "2", "3"],
        grid_width=1100,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const host = document.querySelector('#dockviewRoot').getBoundingClientRect();
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {x: Math.round(host.right - 3), y: Math.round(content.top + content.height / 2)};
        """
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        settle_browser_frames(browser, 3)
        preview = browser.execute_script(
            """
            const grid = document.querySelector('.grid');
            return {
              root: grid?.classList.contains('drop-preview-root') || false,
              right: grid?.classList.contains('drop-preview-right') || false,
              label: grid?.dataset.dropLabel || '',
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview == {"root": True, "right": True, "label": "Full right"}, preview
    WebDriverWait(browser, 5).until(
        lambda driver: (
            len([group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]) == 3
            and any(group["tabs"] == ["3"] for group in dockview_layout_metrics(driver)["groups"])
        )
    )
    settle_browser_frames(browser, 4)
    metrics = dockview_layout_metrics(browser)
    groups = [group for group in metrics["groups"] if group["tabs"]]
    moved = next(group for group in groups if group["tabs"] == ["3"])
    top = next(group for group in groups if group["tabs"] == ["1"])
    bottom = next(group for group in groups if group["tabs"] == ["2"])
    assert moved["rect"]["left"] >= max(top["rect"]["right"], bottom["rect"]["right"]) - 2, metrics
    assert moved["rect"]["top"] <= min(top["rect"]["top"], bottom["rect"]["top"]) + 2, metrics
    assert moved["rect"]["bottom"] >= max(top["rect"]["bottom"], bottom["rect"]["bottom"]) - 2, metrics
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


@pytest.mark.parametrize(
    ("source_slot", "tabs"),
    (
        ("top", "top:1,3;bottom:2"),
        ("bottom", "top:1;bottom:2,3"),
    ),
)
@pytest.mark.parametrize("edge_offset", (3, 28, 52))
def test_dockview_shared_tab_header_drag_to_root_right_leaves_stacked_panes(
    browser, tmp_path, source_slot, tabs, edge_offset
):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions=1,2,3&layout=col@50(top,bottom)&tabs={tabs}",
        sessions=["1", "2", "3"],
        grid_width=1100,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_dockview_tab_geometry(browser, min_tabs=3)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="3"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const host = document.querySelector('#dockviewRoot').getBoundingClientRect();
        const group = document.querySelector(`.dockview-pane-tab[data-pane-tab="${arguments[0]}"]`).closest('.dv-groupview');
        const content = group.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        return {x: Math.round(host.right - arguments[1]), y: Math.round(content.top + content.height / 2)};
        """,
        "1" if source_slot == "top" else "2",
        edge_offset,
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        settle_browser_frames(browser, 3)
        preview = browser.execute_script(
            """
            const grid = document.querySelector('.grid');
            return {
              root: grid?.classList.contains('drop-preview-root') || false,
              right: grid?.classList.contains('drop-preview-right') || false,
              label: grid?.dataset.dropLabel || '',
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview == {"root": True, "right": True, "label": "Full right"}, preview
    WebDriverWait(browser, 5).until(
        lambda driver: any(
            group["tabs"] == ["3"] for group in dockview_layout_metrics(driver)["groups"]
        )
    )
    settle_browser_frames(browser, 4)
    metrics = dockview_layout_metrics(browser)
    groups = [group for group in metrics["groups"] if group["tabs"]]
    moved = next(group for group in groups if group["tabs"] == ["3"])
    top = next(group for group in groups if group["tabs"] == ["1"])
    bottom = next(group for group in groups if group["tabs"] == ["2"])
    assert moved["rect"]["left"] >= max(top["rect"]["right"], bottom["rect"]["right"]) - 2, metrics
    assert moved["rect"]["top"] <= min(top["rect"]["top"], bottom["rect"]["top"]) + 2, metrics
    assert moved["rect"]["bottom"] >= max(top["rect"]["bottom"], bottom["rect"]["bottom"]) - 2, metrics
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_too_small_pane_edge_rejects_tab_preview(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=left&tabs=left:1,2",
        sessions=["1", "2"],
        grid_width=620,
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2, min_width=80)
    result = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const slot = dockviewSlotForGroupElement(group);
        const rect = group.getBoundingClientRect();
        const event = {
          kind: 'content',
          position: 'right',
          group: {id: slot},
          nativeEvent: {clientX: Math.round(rect.right - 3), clientY: Math.round(rect.top + rect.height / 2)},
          getData() { return {panelId: '2', groupId: slot}; },
          preventDefault() { this.prevented = true; },
        };
        const intent = dockviewPaneContentDropIntent(event);
        dockviewTrackRootBoundaryOverlay(event);
        return {
          width: Math.round(rect.width),
          intent: intent ? {zone: intent.zone} : null,
          prevented: event.prevented === true,
          rootPreview: document.querySelector('#grid').classList.contains('drop-preview-root'),
        };
        """
    )
    assert result["width"] < 640, result
    assert result["intent"] is None, result
    assert result["prevented"] is True, result
    assert result["rootPreview"] is False, result


def test_dockview_finder_drop_previews_reject_non_triplet_on_every_edge(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@40(left,slot1)&tabs=left:finder,differ,tabber;slot1:1",
        sessions=["1"],
        grid_width=1000,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_script(
        """
        const gridNode = document.querySelector('#grid');
        const finderGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]').closest('.dv-groupview');
        const contentGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const finderSlot = dockviewSlotForGroupElement(finderGroup);
        const contentSlot = dockviewSlotForGroupElement(contentGroup);
        const finderRect = finderGroup.getBoundingClientRect();
        const pointFor = position => ({
          clientX: Math.round(finderRect.left + finderRect.width / 2),
          clientY: position === 'bottom'
            ? Math.round(finderRect.bottom - 3)
            : position === 'top'
              ? Math.round(finderRect.top + 3)
              : Math.round(finderRect.top + finderRect.height / 2),
        });
        const tabProbe = position => {
          const nativeEvent = pointFor(position);
          const event = {
            kind: 'content',
            position,
            group: {id: finderSlot},
            nativeEvent,
            getData() { return {panelId: '1', groupId: contentSlot}; },
            preventDefault() { this.prevented = true; },
          };
          const intent = dockviewPaneContentDropIntent(event);
          dockviewTrackRootBoundaryOverlay(event);
          const result = {
            intent: intent ? {zone: intent.zone, targetSlot: intent.targetSlot} : null,
            prevented: event.prevented === true,
            rootPreview: gridNode.classList.contains('drop-preview-root'),
          };
          clearDropPreview();
          return result;
        };
        return {
          center: tabProbe('center'),
          left: tabProbe('left'),
          right: tabProbe('right'),
          top: tabProbe('top'),
          bottom: tabProbe('bottom'),
          finderRect: {width: Math.round(finderRect.width), height: Math.round(finderRect.height)},
        };
        """
    )
    assert result["finderRect"]["width"] >= 320, result
    assert result["finderRect"]["height"] >= 440, result
    for key in ["center", "left", "right", "top", "bottom"]:
        assert result[key]["intent"] is None, result
        assert result[key]["prevented"] is True, result
        assert result[key]["rootPreview"] is False, result

    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@40(left,slot1)&tabs=left:finder,differ,tabber;slot1:1",
        sessions=["1"],
        grid_width=1000,
        grid_height=420,
    )
    wait_for_dockview(browser, min_tabs=2)
    too_small = browser.execute_script(
        """
        const finderGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]').closest('.dv-groupview');
        const contentGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const finderSlot = dockviewSlotForGroupElement(finderGroup);
        const contentSlot = dockviewSlotForGroupElement(contentGroup);
        const rect = finderGroup.getBoundingClientRect();
        const event = {
          kind: 'content',
          position: 'bottom',
          group: {id: finderSlot},
          nativeEvent: {clientX: Math.round(rect.left + rect.width / 2), clientY: Math.round(rect.bottom - 3)},
          getData() { return {panelId: '1', groupId: contentSlot}; },
          preventDefault() { this.prevented = true; },
        };
        const intent = dockviewPaneContentDropIntent(event);
        dockviewTrackRootBoundaryOverlay(event);
        return {
          height: Math.round(rect.height),
          intent: intent ? {zone: intent.zone} : null,
          prevented: event.prevented === true,
          rootPreview: document.querySelector('#grid').classList.contains('drop-preview-root'),
        };
        """
    )
    assert too_small["height"] < 440, too_small
    assert too_small["intent"] is None, too_small
    assert too_small["prevented"] is True, too_small
    assert too_small["rootPreview"] is False, too_small


def test_dockview_language_switch_remounts_finder_content(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@28(left,slot1)&tabs=left:files;slot1:1",
        sessions=["1"],
        grid_width=1000,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=2)
    he_catalog = json.loads(Path("static/locales/he.json").read_text(encoding="utf-8"))
    result = browser.execute_async_script(
        """
        const heCatalog = arguments[0];
        const done = arguments[arguments.length - 1];
        (async () => {
          const before = panelNodes.get(fileExplorerItemId);
          i18nSetCatalogForTest('he', heCatalog);
          await applyLocale('he');
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const after = panelNodes.get(fileExplorerItemId);
          const group = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]')?.closest('.dv-groupview');
          const mounted = group?.querySelector('.dockview-panel-content > .file-explorer-panel');
          done({
            replaced: Boolean(before && after && before !== after),
            mapped: after === mounted,
            connected: after?.isConnected === true,
            toolbar: Boolean(mounted?.querySelector('.file-explorer-toolbar')),
            tree: Boolean(mounted?.querySelector('.file-explorer-tree-panel')),
            childCount: mounted?.childElementCount || 0,
            refreshTitle: mounted?.querySelector('[data-file-explorer-refresh]')?.title || '',
            dir: document.documentElement.dir,
          });
        })().catch(error => done({error: String(error)}));
        """,
        he_catalog,
    )
    assert result == {
        "replaced": True,
        "mapped": True,
        "connected": True,
        "toolbar": True,
        "tree": True,
        "childCount": 2,
        "refreshTitle": "רענן",
        "dir": "rtl",
    }


def test_dockview_finder_survives_hidden_host_adoption_and_reshow(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=files,1&layout=row@28(left,slot1)&tabs=left:files;slot1:1",
        sessions=["1"],
        grid_width=1000,
        grid_height=620,
        file_explorer_open_intent="1",
    )
    wait_for_dockview(browser, min_tabs=2)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0;
            """
        )
    )
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const {frame} = window.__yomuxTestHelpers;
          const waitFor = window.__yomuxTestWaitFor;
          const finderGroup = () => document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]')?.closest('.dv-groupview') || null;
          const widthOf = group => Math.round(group?.getBoundingClientRect?.().width || 0);
          const host = dockviewLayoutState.host;
          const api = dockviewLayoutState.api;
          if (!host || !api) return {error: 'dockview host or api missing'};
          const beforeWidth = widthOf(finderGroup());
          const beforeSlot = slotForSession(fileExplorerItemId);
          const originalToJSON = api.toJSON.bind(api);
          const finderless = emptyLayoutSlots();
          finderless[layoutTreeKey] = leafNode('left');
          finderless.left = paneStateWithTabs(['1'], '1');
          const finderlessJson = dockviewJsonFromLayoutSlots(finderless);
          api.toJSON = () => finderlessJson;
          host.style.display = 'none';
          adoptDockviewLayout();
          const hiddenHasFinder = itemInLayout(fileExplorerItemId);
          const hiddenSlot = slotForSession(fileExplorerItemId);
          host.style.display = '';
          dockviewLayoutToHost();
          adoptDockviewLayout();
          const restored = await waitFor(() => itemInLayout(fileExplorerItemId) && widthOf(finderGroup()) > 0);
          const afterWidth = widthOf(finderGroup());
          const afterSlot = slotForSession(fileExplorerItemId);
          api.toJSON = originalToJSON;
          return {
            beforeWidth,
            beforeSlot,
            hiddenHasFinder,
            hiddenSlot,
            restored,
            afterWidth,
            afterSlot,
            tabs: Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
            url: location.search,
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          };
        })().then(done, error => done({error: String(error), stack: String(error?.stack || '')}));
        """
    )
    assert "error" not in result, result
    assert result["beforeWidth"] > 0, result
    assert result["beforeSlot"], result
    assert result["hiddenHasFinder"] is True, result
    assert result["hiddenSlot"] == result["beforeSlot"], result
    assert result["restored"] is True, result
    assert result["afterWidth"] > 0, result
    assert result["afterSlot"], result
    assert "__finder__" in result["tabs"], result
    assert result["errors"] == []
    assert result["rejections"] == []


def test_dockview_root_bottom_preview_preserves_docked_finder_column(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@24(left,col@50(slot1,slot2))&tabs=left:finder,differ,tabber;slot1:1;slot2:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=3)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0
              && document.querySelector('.dockview-pane-tab[data-pane-tab="2"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0;
            """
        )
    )
    metrics = browser.execute_script(
        """
        const host = document.querySelector('#dockviewRoot');
        const gridNode = document.querySelector('#grid');
        const finderGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]').closest('.dv-groupview');
        const contentGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
        const hostRect = host.getBoundingClientRect();
        const gridRect = gridNode.getBoundingClientRect();
        const finderRect = finderGroup.getBoundingClientRect();
        const targetRect = contentGroup.getBoundingClientRect();
        const contentRect = contentGroup.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        const eventAt = (rect, xRatio, y) => ({
          kind: 'content',
          position: 'bottom',
          getData() { return {panelId: '1', groupId: 'slot1'}; },
          nativeEvent: {
            clientX: Math.round(rect.left + rect.width * xRatio),
            clientY: Math.round(y),
          },
        });
        const contentIntent = dockviewRootBoundaryDropIntent(eventAt(contentRect, 0.5, contentRect.bottom - 2));
        dockviewShowRootBoundaryPreview(contentIntent);
        const previewStyle = getComputedStyle(gridNode, '::before');
        const preview = {
          root: gridNode.classList.contains('drop-preview-root'),
          bottom: gridNode.classList.contains('drop-preview-bottom'),
          label: gridNode.dataset.dropLabel || '',
          left: parseFloat(previewStyle.left) || 0,
          width: parseFloat(previewStyle.width) || 0,
          top: parseFloat(previewStyle.top) || 0,
          height: parseFloat(previewStyle.height) || 0,
          borderColor: previewStyle.borderLeftColor,
          separatorHover: window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background,
        };
        clearDropPreview();
        const finderContent = finderGroup.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        const finderIntent = dockviewRootBoundaryDropIntent(eventAt(finderContent, 0.5, finderContent.bottom - 2));
        return {
      contentIntent: contentIntent ? {zone: contentIntent.zone} : null,
      finderIntent: finderIntent ? {zone: finderIntent.zone} : null,
          preview,
          gridRect: {left: gridRect.left, width: gridRect.width},
          finderRect: {left: finderRect.left, right: finderRect.right, width: finderRect.width},
          targetRect: {left: targetRect.left, right: targetRect.right, width: targetRect.width},
          contentRect: {left: contentRect.left, right: contentRect.right, width: contentRect.width},
        };
        """
    )
    assert metrics["contentIntent"] == {"zone": "bottom"}, metrics
    assert metrics["finderIntent"] is None, metrics
    assert metrics["preview"]["root"] is True, metrics
    assert metrics["preview"]["bottom"] is True, metrics
    assert metrics["preview"]["label"] == "Full bottom", metrics
    assert metrics["preview"]["borderColor"] == metrics["preview"]["separatorHover"], metrics
    expected_left = metrics["targetRect"]["left"] - metrics["gridRect"]["left"] + 6
    expected_width = metrics["targetRect"]["width"] - 12
    assert abs(metrics["preview"]["left"] - expected_left) <= 2, metrics
    assert abs(metrics["preview"]["width"] - expected_width) <= 2, metrics
    assert metrics["preview"]["left"] >= metrics["finderRect"]["right"] - metrics["gridRect"]["left"] + 4, metrics


def test_dockview_root_top_drag_preview_preserves_docked_finder_column(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@24(left,col@50(slot1,slot2))&tabs=left:finder,differ,tabber;slot1:1;slot2:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=3)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0
              && document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0
              && document.querySelector('.dockview-pane-tab[data-pane-tab="2"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0;
            """
        )
    )
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
    end = browser.execute_script(
        """
        const host = document.querySelector('#dockviewRoot');
        const contentGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const hostRect = host.getBoundingClientRect();
        const contentRect = contentGroup.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        const headerRect = contentGroup.querySelector('.dv-tabs-and-actions-container').getBoundingClientRect();
        return {
          x: Math.round(contentRect.left + contentRect.width * 0.5),
          y: Math.round(Math.min(hostRect.top + 48, headerRect.bottom + 24)),
        };
        """
    )
    preview = {}
    try:
        cdp_drag_hold(browser, start, end, steps=32)
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script(
                """
                const grid = document.querySelector('.grid');
                return grid?.classList.contains('drop-preview-root') === true
                  && grid.classList.contains('drop-preview-top') === true;
                """
            )
        )
        preview = browser.execute_script(
            """
            const grid = document.querySelector('#grid');
            const finderGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]').closest('.dv-groupview');
            const contentGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
            const gridRect = grid.getBoundingClientRect();
            const finderRect = finderGroup.getBoundingClientRect();
            const contentRect = contentGroup.getBoundingClientRect();
            const style = getComputedStyle(grid, '::before');
            const nativeOverlays = Array.from(document.querySelectorAll('.dv-drop-target, .dv-drop-target-selection, .dv-drop-target-anchor'))
              .map(node => {
                const rect = node.getBoundingClientRect();
                const cs = getComputedStyle(node);
                return {
                  className: node.className,
                  display: cs.display,
                  visibility: cs.visibility,
                  left: rect.left,
                  right: rect.right,
                  top: rect.top,
                  bottom: rect.bottom,
                  width: rect.width,
                  height: rect.height,
                };
              })
              .filter(rect => rect.display !== 'none' && rect.visibility !== 'hidden' && rect.width > 0 && rect.height > 0);
            const coversFinder = nativeOverlays.some(rect => (
              rect.left < finderRect.right - 2
                && rect.right > finderRect.left + 2
                && rect.top < contentRect.top + contentRect.height * 0.5
                && rect.bottom > contentRect.top
            ));
            return {
              root: grid.classList.contains('drop-preview-root'),
              top: grid.classList.contains('drop-preview-top'),
              label: grid.dataset.dropLabel || '',
              left: parseFloat(style.left) || 0,
              width: parseFloat(style.width) || 0,
              borderColor: style.borderLeftColor,
              separatorHover: window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background,
              nativeOverlays,
              coversFinder,
              gridRect: {left: gridRect.left, width: gridRect.width},
              finderRect: {left: finderRect.left, right: finderRect.right, width: finderRect.width},
              contentRect: {left: contentRect.left, right: contentRect.right, width: contentRect.width},
            };
            """
        )
    finally:
        cdp_release(browser, end)
    assert preview["root"] is True, preview
    assert preview["top"] is True, preview
    assert preview["label"] == "Full top", preview
    assert preview["borderColor"] == preview["separatorHover"], preview
    expected_left = preview["contentRect"]["left"] - preview["gridRect"]["left"] + 6
    expected_width = preview["contentRect"]["width"] - 12
    assert abs(preview["left"] - expected_left) <= 2, preview
    assert abs(preview["width"] - expected_width) <= 2, preview
    assert preview["left"] >= preview["finderRect"]["right"] - preview["gridRect"]["left"] + 4, preview
    assert preview["coversFinder"] is False, preview


def test_dockview_root_top_bottom_preview_preserves_nested_triplet_home(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@24(col@50(leftTop,leftBottom),col@50(slot1,slot2))&tabs=leftTop:finder,differ;leftBottom:tabber;slot1:1;slot2:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=3)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            return document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0
              && document.querySelector('.dockview-pane-tab[data-pane-tab="1"]')?.closest('.dv-groupview')?.getBoundingClientRect().width > 0;
            """
        )
    )
    metrics = browser.execute_script(
        """
        const host = document.querySelector('#dockviewRoot');
        const gridNode = document.querySelector('#grid');
        const finderGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]').closest('.dv-groupview');
        const contentGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const hostRect = host.getBoundingClientRect();
        const gridRect = gridNode.getBoundingClientRect();
        const finderRect = finderGroup.getBoundingClientRect();
        const targetRect = contentGroup.getBoundingClientRect();
        const contentRect = contentGroup.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
        const eventAt = (rect, zone, x) => ({
          kind: 'content',
          position: zone,
          getData() { return {panelId: '2', groupId: dockviewSlotForGroupElement(contentGroup)}; },
          nativeEvent: {
            clientX: Math.round(x),
            clientY: zone === 'top' ? Math.round(rect.top + 2) : Math.round(rect.bottom - 2),
          },
        });
        const finderOnLeft = finderRect.left < contentRect.left;
        const previewFor = zone => {
          const nearFinderX = finderOnLeft ? finderRect.right + 3 : finderRect.left - 3;
          const contentIntent = dockviewRootBoundaryDropIntent(eventAt(contentRect, zone, nearFinderX));
          dockviewShowRootBoundaryPreview(contentIntent);
          const style = getComputedStyle(gridNode, '::before');
          const preview = {
            root: gridNode.classList.contains('drop-preview-root'),
            zone: gridNode.classList.contains(`drop-preview-${zone}`),
            label: gridNode.dataset.dropLabel || '',
            left: parseFloat(style.left) || 0,
            width: parseFloat(style.width) || 0,
            borderColor: style.borderLeftColor,
            separatorHover: window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background,
          };
          clearDropPreview();
              const finderContent = finderGroup.querySelector('[data-dockview-region="content"]').getBoundingClientRect();
              const finderIntent = dockviewRootBoundaryDropIntent(eventAt(finderContent, zone, finderContent.left + finderContent.width / 2));
          return {
            contentIntent: contentIntent ? {zone: contentIntent.zone} : null,
            finderIntent: finderIntent ? {zone: finderIntent.zone} : null,
            preview,
          };
        };
        return {
          top: previewFor('top'),
          bottom: previewFor('bottom'),
          finderOnLeft,
          gridRect: {left: gridRect.left, width: gridRect.width},
          finderRect: {left: finderRect.left, right: finderRect.right, width: finderRect.width},
          targetRect: {left: targetRect.left, right: targetRect.right, width: targetRect.width},
          contentRect: {left: contentRect.left, right: contentRect.right, width: contentRect.width},
        };
        """
    )
    for zone in ["top", "bottom"]:
        item = metrics[zone]
        assert metrics["finderOnLeft"] is True, metrics
        assert item["contentIntent"] == {"zone": zone}, metrics
        assert item["finderIntent"] is None, metrics
        assert item["preview"]["root"] is True, metrics
        assert item["preview"]["zone"] is True, metrics
        assert item["preview"]["label"] == f"Full {zone}", metrics
        assert item["preview"]["borderColor"] == item["preview"]["separatorHover"], metrics
        expected_left = metrics["targetRect"]["left"] - metrics["gridRect"]["left"] + 6
        expected_width = metrics["targetRect"]["width"] - 12
        assert abs(item["preview"]["left"] - expected_left) <= 2, metrics
        assert abs(item["preview"]["width"] - expected_width) <= 2, metrics
        assert item["preview"]["left"] >= metrics["finderRect"]["right"] - metrics["gridRect"]["left"] + 4, metrics


def test_dockview_drag_between_content_panes_preserves_docked_finder_width(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@24(left,row@50(slot1,slot2))&tabs=left:finder,differ,tabber;slot1:1;slot2:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="1"]')
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="2"]')
    before = dockview_layout_metrics(browser)
    finder_before = next(group for group in before["groups"] if "__finder__" in group["tabs"])
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.68, 0.5)
    cdp_drag(browser, start, end, steps=28)
    WebDriverWait(browser, 5).until(
        lambda driver: any("1" in group["tabs"] and "2" in group["tabs"] for group in dockview_layout_metrics(driver)["groups"])
    )
    after = dockview_layout_metrics(browser)
    finder_after = next(group for group in after["groups"] if "__finder__" in group["tabs"])
    assert abs(finder_after["rect"]["width"] - finder_before["rect"]["width"]) <= 3
    assert round(after["slots"]["__tree"]["pct"]) == round(before["slots"]["__tree"]["pct"])
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_top_tab_header_drag_to_another_pane_is_not_a_root_top_drop(browser, tmp_path):
    """A top-row tab move must not turn the tab strip itself into the Full top root target."""
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@50(left,right)&tabs=left:1;right:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: any(set(group["tabs"]) == {"1", "2"} for group in dockview_layout_metrics(driver)["groups"])
    )
    metrics = dockview_layout_metrics(browser)
    groups = [group for group in metrics["groups"] if group["tabs"]]
    assert len(groups) == 1, metrics
    assert set(groups[0]["tabs"]) == {"1", "2"}, metrics
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_tabber_pointer_drop_over_finder_content_moves_tab_without_clicking_tree(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,right)&tabs=left:finder;right:1,tabber",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__tabber__"]')
    wait_for_visible_selector(browser, '.file-explorer-finder .file-explorer-tree-panel')
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const target = document.querySelector('.file-explorer-finder .file-explorer-tree-panel');
        const rect = target?.getBoundingClientRect();
        const sourceSlot = slotForItem(tabberItemId);
        if (!rect || !sourceSlot) return done({error: 'missing source or Finder target'});
        dockviewBeginTabPointerDrag({button: 0, clientX: rect.right + 100, clientY: rect.top}, tabberItemId);
        dockviewFinishTabPointerDrag({clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height * 0.35});
        setTimeout(() => {
          const finderSlot = slotForItem(finderItemId);
          done({
            finderSlot,
            tabberSlot: slotForItem(tabberItemId),
            tabs: finderSlot ? paneTabs(finderSlot) : [],
            suppressed: dockviewTabContentInteractionSuppressed(),
            errors: jsDebugFailureEvents('error'),
          });
        }, 50);
        """
    )
    assert result.get("error") is None, result
    assert result["finderSlot"] == result["tabberSlot"], result
    assert result["tabs"] == ["__finder__", "__tabber__"], result
    assert result["suppressed"] is True, result
    assert result["errors"] == [], result


def dockview_drag_cleanup_metrics(browser):
    return browser.execute_script(
        """
        const visible = node => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none'
            && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0;
        };
        const visibleMatches = selector => Array.from(document.querySelectorAll(selector))
          .filter(visible)
          .map(node => node.className || node.tagName);
        const homeSlot = slotForItem(finderItemId) || slotForItem(tabberItemId) || slotForItem(differItemId);
        return {
          homeSlot,
          homeTabs: homeSlot ? paneTabs(homeSlot) : [],
          differSlot: slotForItem(differItemId),
          tabPointerDrag: Boolean(dockviewLayoutState.tabPointerDrag),
          panePointerDrag: Boolean(dockviewLayoutState.panePointerDrag),
          dragStateItem: dragState.item || '',
          customPreview: Boolean(dragState.customPreview?.isConnected),
          dragGhosts: visibleMatches('.dv-tab-ghost-drag, .dv-tab--dragging, .dv-tab-dragging, .dv-dragged'),
          dropTargets: visibleMatches('.dv-drop-target-selection, .dv-drop-target-anchor'),
          appPreviews: visibleMatches('.drag-over, .drop-preview'),
          invalidPreview: document.querySelector('.yomux-dockview')?.classList.contains('dockview-invalid-tab-drop-preview') || false,
          errors: jsDebugFailureEvents('error'),
        };
        """
    )


def assert_dockview_drag_cleanup(result):
    assert result["tabPointerDrag"] is False and result["panePointerDrag"] is False, result
    assert result["dragStateItem"] == "" and result["customPreview"] is False, result
    assert result["dragGhosts"] == [] and result["dropTargets"] == [] and result["appPreviews"] == [], result
    assert result["invalidPreview"] is False, result
    assert result["errors"] == [], result


def test_dockview_real_triplet_drop_within_home_clears_drag_ui(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,right)&tabs=left:finder,tabber,differ;right:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=4)
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__differ__"]')
    click_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__differ__"]')
    wait_for_visible_selector(browser, '.file-explorer-differ .file-explorer-changes-panel')
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__differ__"]', 0.45, 0.5)
    end = dockview_point(browser, '.file-explorer-differ .file-explorer-changes-panel', 0.5, 0.35)
    cdp_drag(browser, start, end, steps=32)
    settle_browser_frames(browser, 4)
    result = dockview_drag_cleanup_metrics(browser)
    assert result["homeTabs"] == ["__finder__", "__tabber__", "__differ__"], result
    assert result["differSlot"]
    assert_dockview_drag_cleanup(result)


def test_dockview_real_triplet_drop_into_home_header_moves_and_clears_drag_ui(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,right)&tabs=left:finder,tabber;right:1,differ",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=4)
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__differ__"]')
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__tabber__"]')
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__differ__"]', 0.45, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__tabber__"]', 0.72, 0.5)
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return slotForItem(differItemId) === slotForItem(finderItemId);"
        )
    )
    settle_browser_frames(browser, 4)
    result = dockview_drag_cleanup_metrics(browser)
    assert result["homeTabs"] == ["__finder__", "__tabber__", "__differ__"], result
    assert result["differSlot"] == result["homeSlot"], result
    assert_dockview_drag_cleanup(result)


def test_dockview_real_yo_tab_drag_crosses_generic_and_vertical_side_roles(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(side,main)&tabs=side:@side-left,finder;main:1,info,debug,yoagent,chat",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=6)
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__info__"]')
    wait_for_visible_selector(browser, '.dockview-pane-tab[data-pane-tab="__finder__"]')
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__info__"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__finder__"]', 0.7, 0.5)
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return paneRoleForSlot(slotForItem(infoItemId)).kind === paneRoleSide;"
        )
    )
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__info__"]', 0.5, 0.5)
    end = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.7, 0.5)
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return paneRoleForSlot(slotForItem(infoItemId)).kind === paneRoleGeneric;"
        )
    )
    result = browser.execute_script(
        """
        return {
          infoSlot: slotForItem(infoItemId),
          infoRole: paneRoleForSlot(slotForItem(infoItemId)).kind,
          finderRole: paneRoleForSlot(slotForItem(finderItemId)).kind,
          policies: [infoItemId, debugPaneItemId, yoagentItemId, chatItemId]
            .map(item => panePlacementForItem(item)),
          errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
        };
        """
    )
    assert result["errors"] == [], result
    assert result["infoRole"] == "generic" and result["finderRole"] == "side", result
    assert result["policies"] == ["side-allowed"] * 4, result
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


@pytest.mark.parametrize(
    ("side", "zone", "item"),
    (("left", "top", "__info__"), ("left", "bottom", "__debug__"),
     ("right", "top", "__yoagent__"), ("right", "bottom", "__chat__")),
)
def test_dockview_real_yo_tab_drag_from_generic_creates_vertical_side_leaf(
    browser, tmp_path, side, zone, item
):
    if side == "left":
        layout = "row@22(side,main)"
        tabs = f"side:@side-left,finder;main:1,{item}"
    else:
        layout = "row@78(main,side)"
        tabs = f"main:1,{item};side:@side-right,finder"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions=1&layout={layout}&tabs={tabs}",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_visible_selector(browser, f'.dockview-pane-tab[data-pane-tab="{item}"]')
    before = dockview_layout_metrics(browser)
    side_before = next(group for group in before["groups"] if "__finder__" in group["tabs"])
    generic_before = next(group for group in before["groups"] if item in group["tabs"])
    start = dockview_point(browser, f'.dockview-pane-tab[data-pane-tab="{item}"]', 0.5, 0.5)
    end = {
        "x": round(side_before["rect"]["left"] + side_before["rect"]["width"] / 2),
        "y": round(
            side_before["rect"]["top"] + min(100, side_before["rect"]["height"] * 0.18)
            if zone == "top"
            else side_before["rect"]["bottom"] - min(100, side_before["rect"]["height"] * 0.18)
        ),
    }
    cdp_drag(browser, start, end, steps=32)
    side_constant = "paneSideLeft" if side == "left" else "paneSideRight"
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            f"return sidePaneSlotsForSide({side_constant}).length === 2"
        )
    )
    result = browser.execute_script(
        """
        const [item, side] = arguments;
        const sideSlots = sidePaneSlotsForSide(side);
        const groups = Array.from(document.querySelectorAll('.dv-groupview[data-pane-role="side"]')).map(group => {
          const rect = group.getBoundingClientRect();
          return {
            tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
            rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height},
          };
        }).sort((left, right) => left.rect.top - right.rect.top);
        return {
          sideSlots,
          itemSlot: slotForItem(item),
          terminalSlot: slotForItem('1'),
          terminalRole: paneRoleForSlot(slotForItem('1')).kind,
          groups,
          errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
        };
        """,
        item,
        "left" if side == "left" else "right",
    )
    assert result["errors"] == [], result
    assert result["itemSlot"] == result["sideSlots"][0 if zone == "top" else -1], result
    assert result["terminalRole"] == "generic" and result["terminalSlot"], result
    assert len(result["groups"]) == 2, result
    top_group, bottom_group = result["groups"]
    assert top_group["rect"]["bottom"] <= bottom_group["rect"]["top"] + 3, result
    assert all(group["rect"]["height"] < side_before["rect"]["height"] * 0.75 for group in result["groups"]), result
    assert all(abs(group["rect"]["width"] - side_before["rect"]["width"]) <= 4 for group in result["groups"]), result
    assert all(abs(group["rect"]["left"] - side_before["rect"]["left"]) <= 3 for group in result["groups"]), result
    assert generic_before["tabs"] == ["1", item], before
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_close_lower_side_yochat_compacts_leaf_without_revealing_source_placeholder(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(side,row@45(chat,main))&tabs=side:@side-left,finder;chat:chat;main:1",
        sessions=["1"],
        grid_width=1400,
        grid_height=760,
    )
    wait_for_dockview(browser, min_tabs=3)
    before = dockview_layout_metrics(browser)
    side_before = next(group for group in before["groups"] if "__finder__" in group["tabs"])
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__chat__"]', 0.5, 0.5)
    end = {
        "x": round(side_before["rect"]["left"] + side_before["rect"]["width"] / 2),
        "y": round(side_before["rect"]["bottom"] - min(100, side_before["rect"]["height"] * 0.18)),
    }
    cdp_drag(browser, start, end, steps=32)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return sidePaneSlotsForSide(paneSideLeft).length === 2")
    )
    after_drag = browser.execute_script(
        """
        return {
          chatSourceExists: layoutSlotKeys().includes('chat'),
          placeholders: layoutSlotKeys().filter(slot => paneIsPlaceholder(slot)),
          chatRole: paneRoleForSlot(slotForItem(chatItemId)).kind,
        };
        """
    )
    assert after_drag == {"chatSourceExists": False, "placeholders": [], "chatRole": "side"}, after_drag
    browser.execute_script(
        """
        document.querySelector('.dockview-pane-tab[data-pane-tab="__chat__"] [data-pane-tab-minimize]')?.click();
        """
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return !itemInLayout(chatItemId) && sidePaneSlotsForSide(paneSideLeft).length === 1"
        )
    )
    result = browser.execute_script(
        """
        const groups = Array.from(document.querySelectorAll('.dv-groupview')).map(group => {
          const rect = group.getBoundingClientRect();
          return {
            role: group.dataset.paneRole || '',
            tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
            rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height},
          };
        });
        return {
          groups,
          placeholders: layoutSlotKeys().filter(slot => paneIsPlaceholder(slot)),
          emptyPanels: document.querySelectorAll('.empty-pane-panel').length,
          sideSlots: sidePaneSlotsForSide(paneSideLeft),
          errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
        };
        """
    )
    assert result["errors"] == [], result
    assert result["placeholders"] == [] and result["emptyPanels"] == 0, result
    assert len(result["sideSlots"]) == 1, result
    side_group = next(group for group in result["groups"] if group["role"] == "side")
    terminal_group = next(group for group in result["groups"] if "1" in group["tabs"])
    assert side_group["tabs"] == ["__finder__"], result
    assert terminal_group["rect"]["width"] > side_group["rect"]["width"] * 2, result
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_moving_finder_resumes_newly_visible_differ(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(side,main)&tabs=side:@side-left,finder,differ;main:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=3)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const originalFetch = window.fetch;
        const requests = [];
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), location.href);
          if (url.pathname !== '/api/session-files-stream') return originalFetch(input, options);
          requests.push(url.pathname + url.search);
          const payload = {session: '1', loaded: true, files: [], repos: [], refs_by_repo: {}, errors: [], warnings: []};
          return new Response(`event: done\ndata: ${JSON.stringify(payload)}\n\n`, {headers: {'Content-Type': 'text/event-stream'}});
        };
        // Differ owns its own session-files record, so unloading Finder no longer unloads
        // Differ. Seed the surface under test: a newly visible Differ with no payload must
        // fetch its own.
        setSessionFilesPayloadForDestination('differ', emptySessionFilesPayload('1', false));
        setSessionFilesLoadingForDestination('differ', false);
        renderFileExplorerChangesPanel(panelNodes.get(differItemId), {force: true});
        splitSessionAtLayoutBoundary(finderItemId, 'right', slotForItem(finderItemId)).then(moved => {
          const deadline = performance.now() + 4000;
          const poll = () => {
            const panel = panelNodes.get(differItemId);
            const loaded = sessionFilesPayloadIsLoadedForSession(fileExplorerSessionFilesState.payload, '1');
            if ((loaded && requests.length) || performance.now() >= deadline) {
              window.fetch = originalFetch;
              done({
                moved,
                requests,
                loaded,
                differSlot: slotForItem(differItemId),
                differActive: activeItemForSide(slotForItem(differItemId)),
                text: panel?.innerText || panel?.textContent || '',
                connected: panel?.isConnected === true,
                errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
              });
              return;
            }
            requestAnimationFrame(poll);
          };
          requestAnimationFrame(poll);
        }).catch(error => {
          window.fetch = originalFetch;
          done({error: String(error?.stack || error)});
        });
        """
    )
    assert result.get("error") is None and result["errors"] == [], result
    assert result["moved"] is True and result["connected"] is True, result
    assert result["differActive"] == "__differ__", result
    assert result["loaded"] is True and len(result["requests"]) >= 1, result
    assert "not loaded" not in result["text"].lower(), result


def test_dockview_real_triplet_release_over_finder_row_clears_drag_ui(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,right)&tabs=left:finder,tabber;right:1,differ",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=4)
    wait_for_visible_selector(browser, '.file-explorer-finder .file-explorer-tree-panel')
    browser.execute_script(
        """
        const tree = document.querySelector('.file-explorer-finder .file-explorer-tree-panel');
        const row = document.createElement('div');
        row.className = 'file-tree-row';
        row.style.marginTop = '260px';
        tree.replaceChildren(row);
        updateFileTreeRow(row, '/tmp', {name: 'drop-target.txt', kind: 'file', size: 1, mtime: 1}, 0);
        """
    )
    wait_for_visible_selector(browser, '.file-explorer-finder .file-tree-row[data-path="/tmp/drop-target.txt"]')
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="__differ__"]', 0.45, 0.5)
    end = dockview_point(browser, '.file-explorer-finder .file-tree-row[data-path="/tmp/drop-target.txt"]', 0.5, 0.5)
    cdp_drag(browser, start, end, steps=32)
    settle_browser_frames(browser, 4)
    result = dockview_drag_cleanup_metrics(browser)
    assert result["differSlot"] == result["homeSlot"], result
    assert browser.execute_script(
        "return filePanelItemsForPath('/tmp/drop-target.txt').length;"
    ) == 0
    assert_dockview_drag_cleanup(result)


def test_dockview_rejected_terminal_release_over_finder_row_clears_drag_ui(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,right)&tabs=left:finder,tabber;right:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_visible_selector(browser, '.file-explorer-finder .file-explorer-tree-panel')
    browser.execute_script(
        """
        const tree = document.querySelector('.file-explorer-finder .file-explorer-tree-panel');
        const row = document.createElement('div');
        row.className = 'file-tree-row';
        tree.replaceChildren(row);
        updateFileTreeRow(row, '/tmp', {name: 'drop-target.txt', kind: 'file', size: 1, mtime: 1}, 0);
        """
    )
    wait_for_visible_selector(browser, '.file-explorer-finder .file-tree-row[data-path="/tmp/drop-target.txt"]')
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="1"]', 0.45, 0.5)
    end = dockview_point(browser, '.file-explorer-finder .file-tree-row[data-path="/tmp/drop-target.txt"]', 0.5, 0.5)
    cdp_drag(browser, start, end, steps=32)
    settle_browser_frames(browser, 4)
    result = dockview_drag_cleanup_metrics(browser)
    assert result["homeTabs"] == ["__finder__", "__tabber__"], result
    assert browser.execute_script("return slotForItem('1');") == "right"
    assert browser.execute_script(
        "return filePanelItemsForPath('/tmp/drop-target.txt').length;"
    ) == 0
    assert_dockview_drag_cleanup(result)


@pytest.mark.parametrize(
    ("zone", "x_ratio", "y_ratio", "expected_split"),
    (
        ("left", 0.02, 0.5, "row"),
        ("right", 0.98, 0.5, "row"),
        ("top", 0.5, 0.14, "column"),
        ("bottom", 0.5, 0.95, "column"),
    ),
)
def test_dockview_real_edge_drop_matrix_clears_drag_ui(
    browser, tmp_path, zone, x_ratio, y_ratio, expected_split
):
    browser.set_window_size(1300, 900)
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=left&tabs=left:1,2",
        sessions=["1", "2"],
        grid_width=1200,
        grid_height=500,
    )
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
    target = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const rect = group.getBoundingClientRect();
        return {
          x: Math.round(rect.left + rect.width * arguments[0]),
          y: Math.round(rect.top + rect.height * arguments[1]),
          rect: {left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height},
          viewport: {width: innerWidth, height: innerHeight},
        };
        """,
        x_ratio,
        y_ratio,
    )
    try:
        cdp_drag_hold(browser, start, target, steps=32)
        preview = browser.execute_script(
            """
            const grid = document.querySelector('.grid');
            return {
              native: Array.from(document.querySelectorAll('.dv-drop-target-selection, .dv-drop-target-anchor'))
                .filter(node => {
                  const rect = node.getBoundingClientRect();
                  return rect.width > 0 && rect.height > 0 && getComputedStyle(node).display !== 'none';
                })
                .map(node => node.className || ''),
              root: grid?.classList.contains('drop-preview-root') || false,
              rootZone: grid?.classList.contains(`drop-preview-${arguments[0]}`) || false,
            };
            """,
            zone,
        )
    finally:
        cdp_release(browser, target)
    assert (
        any(f"dv-drop-target-{zone}" in class_name for class_name in preview["native"])
        or (preview["root"] is True and preview["rootZone"] is True)
    ), {"zone": zone, "preview": preview, "target": target}
    WebDriverWait(browser, 5).until(
        lambda driver: len(
            [group for group in dockview_layout_metrics(driver)["groups"] if group["tabs"]]
        )
        == 2
    )
    settle_browser_frames(browser, 4)
    metrics = dockview_layout_metrics(browser)
    assert metrics["slots"]["__tree"]["split"] == expected_split, {"zone": zone, **metrics}
    assert sorted(group["tabs"] for group in metrics["groups"] if group["tabs"]) == [["1"], ["2"]], metrics
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


def test_dockview_active_drop_preview_has_one_visible_yellow_box(browser, tmp_path):
    browser.set_window_size(1300, 900)
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=left&tabs=left:1,2",
        sessions=["1", "2"],
        grid_width=1200,
        grid_height=500,
    )
    wait_for_dockview(browser, min_tabs=2)
    start = dockview_point(browser, '.dockview-pane-tab[data-pane-tab="2"]', 0.5, 0.5)
    target = browser.execute_script(
        """
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const rect = group.getBoundingClientRect();
        return {x: Math.round(rect.left + rect.width * 0.5), y: Math.round(rect.top + rect.height * 0.5)};
        """
    )
    try:
        cdp_drag_hold(browser, start, target, steps=32)
        preview = browser.execute_script(
            """
            const visible = node => {
              const rect = node.getBoundingClientRect();
              const style = getComputedStyle(node);
              return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0;
            };
            return {
              native: Array.from(document.querySelectorAll('.dv-drop-target-selection, .dv-drop-target-anchor')).filter(visible).length,
              custom: Array.from(document.querySelectorAll('.drag-over, .drop-preview')).filter(visible).map(node => node.className || node.tagName),
              root: document.querySelector('.grid')?.classList.contains('drop-preview-root') || false,
            };
            """
        )
    finally:
        cdp_release(browser, target)
    assert preview["native"] == 1 and preview["custom"] == [], preview
    assert preview["root"] is False, preview


def test_moon_white_editor_theme_does_not_change_dark_app_tab_chrome(browser, tmp_path):
    browser.set_window_size(1300, 900)
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,file%3A%2Fhome%2Ftest%2Fw5k.md&layout=right&tabs=right:1,file%3A%2Fhome%2Ftest%2Fw5k.md*",
        sessions=["1"],
        settings={"appearance": {"theme": "dark", "active_color": "white", "editor_light_color_scheme": "yomux-light"}},
    )
    wait_for_dockview(browser, min_tabs=2)
    metrics = browser.execute_script(
        """
        const tabMetrics = () => Array.from(document.querySelectorAll('.dockview-pane-tab')).map(tab => {
          const label = tab.querySelector('.session-button-name, .session-button-dir');
          const style = getComputedStyle(tab);
          return {
            active: tab.closest('.dv-tab')?.classList.contains('dv-active-tab') || false,
            background: style.backgroundColor,
            borderColor: style.borderColor,
            color: style.color,
            labelColor: label ? getComputedStyle(label).color : '',
          };
        });
        const before = tabMetrics();
        setFileEditorThemeMode('yomux-light');
        const source = document.createElement('div');
        source.className = 'file-editor-raw-panel';
        source.innerHTML = '<span class="md-heading md-heading-1"># Moon White source heading</span>';
        const preview = document.createElement('div');
        preview.className = 'file-editor-content';
        preview.innerHTML = '<div class="markdown-body"><h1>Moon White heading</h1></div>';
        document.body.append(source, preview);
        const result = {
          body: document.body.className,
          before,
          after: tabMetrics(),
          sourceHeadingColor: getComputedStyle(source.querySelector('.md-heading')).color,
          previewHeadingColor: getComputedStyle(preview.querySelector('h1')).color,
        };
        source.remove();
        preview.remove();
        return result;
        """
    )
    assert "editor-theme-light" in metrics["body"] and "editor-contrast-light" in metrics["body"], metrics
    assert {tab["active"] for tab in metrics["before"]} == {False, True}, metrics
    assert metrics["after"] == metrics["before"], metrics
    assert metrics["sourceHeadingColor"] == "rgb(17, 24, 39)", metrics
    assert metrics["previewHeadingColor"] == "rgb(17, 24, 39)", metrics


def test_dockview_file_surface_header_uses_common_one_line_controls_and_finder_row_order(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,right)&tabs=left:finder,differ,tabber;right:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=4)
    metrics = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]');
            const group = tab?.closest('.dv-groupview');
            const minimize = group?.querySelector('.dockview-pane-header-actions [data-pane-minimize]');
            const header = group?.querySelector('.dv-tabs-and-actions-container');
            const inner = group?.querySelector('.file-explorer-finder .virtual-panel-controls');
            const primary = group?.querySelector('.file-explorer-finder .file-explorer-primary-row');
            const path = group?.querySelector('.file-explorer-finder .file-explorer-path-row');
            const actions = group?.querySelector('.file-explorer-finder .file-explorer-actions-row');
            const reload = group?.querySelector('.file-explorer-finder [data-file-explorer-refresh]');
            const fileTabs = Array.from(group?.querySelectorAll('.dockview-pane-tab') || [])
              .filter(node => ['__finder__', '__differ__', '__tabber__'].includes(node.dataset.paneTab));
            const visible = node => {
              if (!node) return false;
              const style = getComputedStyle(node);
              const bounds = node.getBoundingClientRect();
              return style.display !== 'none' && style.visibility !== 'hidden' && bounds.width > 0 && bounds.height > 0;
            };
            const rect = node => node?.getBoundingClientRect();
            const tabRect = rect(tab), minRect = rect(minimize), headerRect = rect(header), primaryRect = rect(primary), pathRect = rect(path), actionsRect = rect(actions), reloadRect = rect(reload);
            const fileTabRects = fileTabs.map(rect);
            if (!tabRect || !minRect || !headerRect || !primaryRect || !pathRect || !actionsRect || !reloadRect || fileTabRects.length !== 3) return null;
            return {
              tab: {top: tabRect.top, bottom: tabRect.bottom},
              minimize: {top: minRect.top, bottom: minRect.bottom, left: minRect.left, right: minRect.right},
              groupRight: group.getBoundingClientRect().right,
              visibleMinimizeCount: Array.from(group.querySelectorAll('[data-pane-minimize]')).filter(visible).length,
              fileTabCloseCount: fileTabs.reduce((count, node) => count + node.querySelectorAll('.pane-tab-close').length, 0),
              innerPresent: Boolean(inner),
              fileTabs: fileTabRects.map(bounds => ({top: bounds.top, bottom: bounds.bottom, right: bounds.right})),
              sessionText: primary.textContent.trim(),
              headerBottom: headerRect.bottom,
              primaryTop: primaryRect.top,
              primaryRight: primaryRect.right,
              reloadRight: reloadRect.right,
              reloadInPrimary: reload?.parentElement === primary,
              reloadInPath: reload?.parentElement === path,
              reloadInActions: Boolean(actions.querySelector('[data-file-explorer-refresh]')),
              pathTop: pathRect.top,
              pathRight: pathRect.right,
              actionsTop: actionsRect.top,
              errors: jsDebugFailureEvents('error'),
            };
            """
        )
    )
    assert metrics["tab"]["top"] < metrics["minimize"]["bottom"] and metrics["minimize"]["top"] < metrics["tab"]["bottom"], metrics
    assert abs(metrics["groupRight"] - metrics["minimize"]["right"]) <= 8, metrics
    assert metrics["visibleMinimizeCount"] == 1, metrics
    assert metrics["fileTabCloseCount"] == 3, metrics
    assert metrics["innerPresent"] is False, metrics
    assert max(tab["top"] for tab in metrics["fileTabs"]) - min(tab["top"] for tab in metrics["fileTabs"]) <= 1, metrics
    assert max(tab["right"] for tab in metrics["fileTabs"]) <= metrics["minimize"]["left"] + 1, metrics
    assert "Session:" in metrics["sessionText"], metrics
    # New header order: path row first (just below the header), then Sync+Session, then actions.
    assert metrics["pathTop"] - metrics["headerBottom"] <= 8, metrics
    assert metrics["reloadInPath"] is True and metrics["reloadInPrimary"] is False and metrics["reloadInActions"] is False, metrics
    assert metrics["pathRight"] - metrics["reloadRight"] <= 2, metrics
    assert metrics["pathTop"] < metrics["primaryTop"] < metrics["actionsTop"], metrics
    assert metrics["errors"] == [], metrics


def test_dockview_minimizing_finder_tab_preserves_triplet_home_width(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(left,right)&tabs=left:finder,differ,tabber;right:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=4)

    def home_metrics(driver):
        return driver.execute_script(
            """
            const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="__differ__"]');
            const group = tab?.closest('.dv-groupview');
            const host = document.querySelector('.yomux-dockview');
            const groupRect = group?.getBoundingClientRect();
            const hostRect = host?.getBoundingClientRect();
            if (!groupRect || !hostRect?.width) return null;
            return {
              width: groupRect.width,
              ratio: groupRect.width / hostRect.width,
              pct: Number(layoutSlots?.__tree?.pct || 0),
              finderPresent: itemInLayout(finderItemId),
              tabs: paneTabs(slotForItem(differItemId)),
              errors: jsDebugFailureEvents('error'),
            };
            """
        )

    before = WebDriverWait(browser, 5).until(home_metrics)
    browser.execute_script(
        """
        document.querySelector(
          '.dockview-pane-tab[data-pane-tab="__finder__"] [data-pane-tab-minimize]'
        )?.click();
        """
    )
    def finder_removed_metrics(driver):
        metrics = home_metrics(driver)
        return metrics if metrics and not metrics["finderPresent"] else None

    after = WebDriverWait(browser, 5).until(finder_removed_metrics)
    assert before["tabs"] == ["__finder__", "__differ__", "__tabber__"], before
    assert after["tabs"] == ["__differ__", "__tabber__"], after
    assert abs(after["pct"] - before["pct"]) <= 0.1, {"before": before, "after": after}
    assert abs(after["ratio"] - before["ratio"]) <= 0.02, {"before": before, "after": after}
    assert after["errors"] == [], after


def test_dockview_empty_generic_panes_close_independently_and_preserve_side_width(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(left,right)&tabs=left:@side-left,finder;right:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    browser.execute_script(
        """
        const sideRole = paneRoleDefinition(paneRoleSide, paneSideLeft);
        applyLayoutSlots({
          [layoutTreeKey]: splitNode(
            'row',
            leafNode('side'),
            splitNode('column', leafNode('upper'), leafNode('lower'), 50),
            22,
          ),
          side: paneStateWithTabs([finderItemId], finderItemId, sideRole),
          upper: emptyPlaceholderPaneState(),
          lower: emptyPlaceholderPaneState(),
        }, {preservePlaceholderSlots: true});
        """
    )

    def empty_metrics(driver):
        return driver.execute_script(
            """
            const host = document.querySelector('.yomux-dockview')?.getBoundingClientRect();
            const sideSlot = sidePaneSlot(paneSideLeft);
            const sideItem = activeItemForSide(sideSlot);
            const side = document.querySelector(`.dockview-pane-tab[data-pane-tab="${sideItem}"]`)
              ?.closest('.dv-groupview')?.getBoundingClientRect();
            const empties = Array.from(document.querySelectorAll('.empty-pane-panel')).map(panel => ({
              slot: panel.dataset.slot,
              closable: Boolean(panel.querySelector('[data-empty-pane-close]')),
            }));
            if (!host?.width || !side?.width) return null;
            return {
              empties,
              sideRatio: side.width / host.width,
              pct: Number(layoutSlots?.[layoutTreeKey]?.pct || 0),
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    def two_empty_panes(driver):
        value = empty_metrics(driver)
        return value if value and len(value["empties"]) == 2 else None

    before = WebDriverWait(browser, 5).until(two_empty_panes)
    assert all(empty["closable"] for empty in before["empties"]), before
    browser.execute_script(
        "document.querySelector('.empty-pane-panel[data-slot=\"upper\"] [data-empty-pane-close]')?.click();"
    )

    def one_empty_pane(driver):
        value = empty_metrics(driver)
        return value if value and len(value["empties"]) == 1 else None

    after = WebDriverWait(browser, 5).until(one_empty_pane)
    assert after["empties"] == [{"slot": "lower", "closable": False}], after
    assert abs(after["pct"] - before["pct"]) <= 0.1, {"before": before, "after": after}
    assert abs(after["sideRatio"] - before["sideRatio"]) <= 0.02, {"before": before, "after": after}
    assert after["errors"] == [], after


def test_dockview_closing_empty_generic_pane_keeps_right_side_pane_at_host_edge(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@78(main,side)&tabs=main:1;side:@side-right,finder",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    browser.execute_script(
        """
        const sideRole = paneRoleDefinition(paneRoleSide, paneSideRight);
        applyLayoutSlots({
          [layoutTreeKey]: splitNode(
            'row',
            splitNode('column', leafNode('main'), leafNode('empty'), 50),
            leafNode('side'),
            78,
          ),
          main: paneStateWithTabs(['1'], '1'),
          empty: emptyPlaceholderPaneState(),
          side: paneStateWithTabs([finderItemId], finderItemId, sideRole),
        }, {preservePlaceholderSlots: true});
        """
    )

    def right_edge_metrics(driver):
        return driver.execute_script(
            """
            const host = document.querySelector('.yomux-dockview')?.getBoundingClientRect();
            const side = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="right"]')
              ?.getBoundingClientRect();
            const empty = document.querySelector('.empty-pane-panel');
            if (!host?.width || !side?.width) return null;
            return {
              hostRight: host.right,
              sideLeft: side.left,
              sideRight: side.right,
              sideWidth: side.width,
              emptySlot: empty?.dataset.slot || '',
              emptyClosable: Boolean(empty?.querySelector('[data-empty-pane-close]')),
              rightSideSlot: sidePaneSlot(paneSideRight),
              rightSidePct: sidePaneWidthPercent(paneSideRight),
              leaves: layoutLeafSlots(layoutSlots?.[layoutTreeKey]),
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    before = WebDriverWait(browser, 5).until(
        lambda driver: (value if (value := right_edge_metrics(driver)) and value["emptySlot"] else None)
    )
    assert before["emptyClosable"] is True, before
    assert abs(before["hostRight"] - before["sideRight"]) <= 3, before
    browser.execute_script("document.querySelector('.empty-pane-panel [data-empty-pane-close]')?.click();")

    after = WebDriverWait(browser, 5).until(
        lambda driver: (value if (value := right_edge_metrics(driver)) and not value["emptySlot"] else None)
    )
    assert after["leaves"][-1] == after["rightSideSlot"], after
    assert abs(after["hostRight"] - after["sideRight"]) <= 3, {"before": before, "after": after}
    assert abs(after["sideWidth"] - before["sideWidth"]) <= 4, {"before": before, "after": after}
    assert abs(after["rightSidePct"] - before["rightSidePct"]) <= 0.2, {"before": before, "after": after}
    assert after["errors"] == [], after


def test_dockview_closing_empty_between_two_side_panes_keeps_both_at_host_edges(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(left,row@72(main,right))&tabs=left:@side-left,differ;main:1;right:@side-right,finder",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=3)
    browser.execute_script(
        """
        const leftRole = paneRoleDefinition(paneRoleSide, paneSideLeft);
        const rightRole = paneRoleDefinition(paneRoleSide, paneSideRight);
        applyLayoutSlots({
          [layoutTreeKey]: splitNode(
            'row',
            leafNode('leftSide'),
            splitNode(
              'row',
              splitNode('column', leafNode('main'), leafNode('empty'), 50),
              leafNode('rightSide'),
              72,
            ),
            22,
          ),
          leftSide: paneStateWithTabs([differItemId], differItemId, leftRole),
          main: paneStateWithTabs(['1'], '1'),
          empty: emptyPlaceholderPaneState(),
          rightSide: paneStateWithTabs([finderItemId], finderItemId, rightRole),
        }, {preservePlaceholderSlots: true});
        """
    )

    def edge_metrics(driver):
        return driver.execute_script(
            """
            const host = document.querySelector('.yomux-dockview')?.getBoundingClientRect();
            const left = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="left"]')
              ?.getBoundingClientRect();
            const right = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="right"]')
              ?.getBoundingClientRect();
            const empty = document.querySelector('.empty-pane-panel');
            if (!host?.width || !left?.width || !right?.width) return null;
            return {
              hostLeft: host.left,
              hostRight: host.right,
              leftLeft: left.left,
              leftWidth: left.width,
              rightRight: right.right,
              rightWidth: right.width,
              emptySlot: empty?.dataset.slot || '',
              emptyClosable: Boolean(empty?.querySelector('[data-empty-pane-close]')),
              leftSlot: sidePaneSlot(paneSideLeft),
              rightSlot: sidePaneSlot(paneSideRight),
              leaves: layoutLeafSlots(layoutSlots?.[layoutTreeKey]),
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    def with_empty(driver):
        value = edge_metrics(driver)
        return value if value and value["emptySlot"] else None

    before = WebDriverWait(browser, 5).until(with_empty)
    assert before["emptyClosable"] is True, before
    assert abs(before["hostLeft"] - before["leftLeft"]) <= 3, before
    assert abs(before["hostRight"] - before["rightRight"]) <= 3, before
    browser.execute_script("document.querySelector('.empty-pane-panel [data-empty-pane-close]')?.click();")

    def without_empty(driver):
        value = edge_metrics(driver)
        return value if value and not value["emptySlot"] else None

    after = WebDriverWait(browser, 5).until(without_empty)
    assert after["leaves"][0] == after["leftSlot"], after
    assert after["leaves"][-1] == after["rightSlot"], after
    assert abs(after["hostLeft"] - after["leftLeft"]) <= 3, {"before": before, "after": after}
    assert abs(after["hostRight"] - after["rightRight"]) <= 3, {"before": before, "after": after}
    assert abs(after["leftWidth"] - before["leftWidth"]) <= 4, {"before": before, "after": after}
    assert abs(after["rightWidth"] - before["rightWidth"]) <= 4, {"before": before, "after": after}
    assert after["errors"] == [], after


def test_dockview_closing_horizontal_empty_beside_right_side_preserves_right_width(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(left,row@55(row@60(main,empty),right))&tabs=left:@side-left,differ;main:1;empty:;right:@side-right,finder",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=3)
    browser.execute_script(
        """
        const leftRole = paneRoleDefinition(paneRoleSide, paneSideLeft);
        const rightRole = paneRoleDefinition(paneRoleSide, paneSideRight);
        applyLayoutSlots({
          [layoutTreeKey]: splitNode(
            'row',
            leafNode('leftSide'),
            splitNode(
              'row',
              splitNode('row', leafNode('main'), leafNode('empty'), 60),
              leafNode('rightSide'),
              55,
            ),
            22,
          ),
          leftSide: paneStateWithTabs([differItemId], differItemId, leftRole),
          main: paneStateWithTabs(['1'], '1'),
          empty: emptyPlaceholderPaneState(),
          rightSide: paneStateWithTabs([finderItemId], finderItemId, rightRole),
        }, {preservePlaceholderSlots: true});
        """
    )

    def metrics(driver):
        return driver.execute_script(
            """
            const host = document.querySelector('.yomux-dockview')?.getBoundingClientRect();
            const right = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="right"]')
              ?.getBoundingClientRect();
            const empty = document.querySelector('.empty-pane-panel');
            if (!host?.width || !right?.width) return null;
            return {
              hostRight: host.right,
              hostWidth: host.width,
              rightRight: right.right,
              rightWidth: right.width,
              rightPct: sidePaneWidthPercent(paneSideRight),
              emptySlot: empty?.dataset.slot || '',
              emptyClosable: Boolean(empty?.querySelector('[data-empty-pane-close]')),
              leaves: layoutLeafSlots(layoutSlots?.[layoutTreeKey]),
              rightSlot: sidePaneSlot(paneSideRight),
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    def with_empty(driver):
        value = metrics(driver)
        return value if value and value["emptySlot"] else None

    before = WebDriverWait(browser, 5).until(with_empty)
    assert before["emptyClosable"] is True, before
    browser.execute_script("document.querySelector('.empty-pane-panel [data-empty-pane-close]')?.click();")

    def without_empty(driver):
        value = metrics(driver)
        return value if value and not value["emptySlot"] else None

    after = WebDriverWait(browser, 5).until(without_empty)
    assert after["leaves"][-1] == after["rightSlot"], after
    assert abs(after["hostRight"] - after["rightRight"]) <= 3, {"before": before, "after": after}
    assert abs(after["rightWidth"] - before["rightWidth"]) <= 4, {"before": before, "after": after}
    assert abs(after["rightPct"] - before["rightPct"]) <= 0.2, {"before": before, "after": after}
    assert after["rightWidth"] <= after["hostWidth"] / 3 + 4, after
    assert after["errors"] == [], after


def test_dockview_side_pane_responsive_role_geometry_matrix(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(left,right)&tabs=left:@side-left,finder,differ,tabber,info*;right:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=5)

    def metrics(driver):
        return driver.execute_script(
            """
            const groups = Array.from(document.querySelectorAll('.dv-groupview')).map(group => {
              const rect = group.getBoundingClientRect();
              return {
                role: group.dataset.paneRole || '',
                side: group.dataset.paneSide || null,
                tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
                left: rect.left,
                right: rect.right,
                width: rect.width,
              };
            });
            const sideSlotsNow = sidePaneSlots();
            const sideItems = sideSlotsNow.flatMap(slot => paneTabs(slot));
            const genericSlots = layoutSlotKeys().filter(slot => !slotIsSidePane(slot));
            const genericItems = genericSlots.flatMap(slot => paneTabs(slot));
            return {
              viewport: {width: innerWidth, height: innerHeight},
              sideSlots: sideSlotsNow,
              sideItems,
              genericSlots,
              genericItems,
              groups,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    cases = [
        (899, 720, False, False, 2, 3, "constrained desktop"),
        (900, 720, False, True, 2, 3, "minimum wide desktop"),
        (430, 800, True, False, 1, 1, "phone"),
        (834, 1112, True, False, 1, 1, "portrait tablet after phone compaction"),
        (1180, 820, True, True, 2, 3, "wide tablet"),
        (1366, 820, False, True, 2, 3, "desktop"),
    ]
    try:
        for width, height, touch, expected_side, expected_groups, expected_file_surfaces, label in cases:
            browser.execute_cdp_cmd(
                "Emulation.setDeviceMetricsOverride",
                {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": False},
            )
            browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": touch})
            browser.execute_script("dispatchEvent(new Event('resize'))")

            def settled(driver):
                state = metrics(driver)
                has_side = len(state["sideSlots"]) == 1 and sum(group["role"] == "side" for group in state["groups"]) == 1
                no_side = (
                    len(state["sideSlots"]) == 0
                    and len(state["genericSlots"]) == expected_groups
                    and len(state["groups"]) == expected_groups
                )
                return state if state["viewport"]["width"] == width and (has_side if expected_side else no_side) else False

            try:
                state = WebDriverWait(browser, 8).until(settled)
            except TimeoutException as exc:
                raise AssertionError(f"Side Pane viewport case did not settle: {label}: {metrics(browser)}") from exc
            assert state["errors"] == [], (label, state)
            if expected_side:
                assert set(state["sideItems"]) == {"__finder__", "__differ__", "__tabber__"}, (label, state)
                assert "__info__" in state["genericItems"], (label, state)
                side_group = next(group for group in state["groups"] if group["role"] == "side")
                assert side_group["side"] == "left", (label, state)
                assert side_group["left"] <= min(group["left"] for group in state["groups"]) + 1, (label, state)
                assert side_group["width"] <= width / 3 + 3, (label, state)
            else:
                assert len(state["genericSlots"]) == expected_groups and len(state["groups"]) == expected_groups, (label, state)
                assert len({"__finder__", "__differ__", "__tabber__"}.intersection(state["genericItems"])) == expected_file_surfaces, (label, state)
    finally:
        browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})


def test_dockview_dual_role_moves_keep_right_edge_generic_distinct_from_right_side(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(side,main)&tabs=side:@side-left,finder,info;main:1,debug",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=4)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const leftSide = sidePaneSlot(paneSideLeft);
          const main = slotForItem('1');
          const infoCrossRole = await moveSessionToSlot(infoItemId, main, leftSide);
          const statsCrossRole = await moveSessionToSlot(debugPaneItemId, leftSide, main);
          const genericRight = await splitSessionAtLayoutBoundary('1', 'right', main);
          const terminalSlot = slotForItem('1');
          const sideRight = await splitSessionAtLayoutBoundary(debugPaneItemId, 'right', leftSide);
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const orderedGroups = Array.from(document.querySelectorAll('.dv-groupview'))
              .map(group => {
                const rect = group.getBoundingClientRect();
                return {
                  left: rect.left,
                  role: group.dataset.paneRole || '',
                  side: group.dataset.paneSide || null,
                  tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
                };
              })
              .sort((left, right) => left.left - right.left);
            done({
              infoCrossRole,
              statsCrossRole,
              genericRight,
              sideRight,
              terminalRole: paneRoleForSlot(terminalSlot).kind,
              terminalSide: paneRoleForSlot(terminalSlot).side,
              infoRole: paneRoleForSlot(slotForItem(infoItemId)).kind,
              infoSide: paneRoleForSlot(slotForItem(infoItemId)).side,
              statsRole: paneRoleForSlot(slotForItem(debugPaneItemId)).kind,
              statsSide: paneRoleForSlot(slotForItem(debugPaneItemId)).side,
              finderRole: paneRoleForSlot(slotForItem(finderItemId)).kind,
              orderedGroups,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            });
          }));
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert result.get("error") is None and result["errors"] == [], result
    assert result["infoCrossRole"] is True and result["statsCrossRole"] is True, result
    assert result["genericRight"] is True and result["sideRight"] is True, result
    assert result["terminalRole"] == "generic" and result["terminalSide"] is None, result
    assert result["infoRole"] == "generic" and result["infoSide"] is None, result
    assert result["statsRole"] == "side" and result["statsSide"] == "right", result
    assert result["finderRole"] == "side", result
    assert result["orderedGroups"][0]["role"] == "side" and result["orderedGroups"][0]["side"] == "left", result
    assert result["orderedGroups"][-1]["role"] == "side" and result["orderedGroups"][-1]["side"] == "right", result
    assert any(group["role"] == "generic" and "1" in group["tabs"] for group in result["orderedGroups"]), result


def test_dockview_side_pane_chrome_intrinsic_tabs_cap_and_width_preservation(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@24(left,row@50(slot1,slot2))&tabs=left:@side-left,finder,differ,tabber;slot1:1;slot2:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=5)
    WebDriverWait(browser, 5).until(lambda driver: len(dockview_layout_metrics(driver)["groups"]) == 3)
    browser.execute_script(
        "document.documentElement.style.setProperty('--pane-tab-width', '200px');"
        "dockviewSyncHeaderActionReservations();"
    )

    def side_metrics(driver):
        return driver.execute_script(
            """
            const side = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="left"]');
            const generic = Array.from(document.querySelectorAll('.dv-groupview[data-pane-role="generic"]'))
              .find(group => group.querySelector('.dockview-pane-tab[data-pane-tab="1"]'));
            const host = document.querySelector('.yomux-dockview');
            const sideRect = side?.getBoundingClientRect();
            const hostRect = host?.getBoundingClientRect();
            const sideTabs = Array.from(side?.querySelectorAll('.dv-tab') || []);
            const genericTab = generic?.querySelector('.dv-tab');
            const actions = side?.querySelector('.dockview-pane-header-actions');
            return {
              sideRole: side?.dataset.paneRole || '',
              sideEdge: side?.dataset.paneSide || '',
              sideWidth: sideRect?.width || 0,
              hostWidth: hostRect?.width || 0,
              viewportWidth: innerWidth,
              layoutPct: sidePaneWidthPercent(paneSideLeft),
              actionButtons: Array.from(actions?.querySelectorAll('button') || []).map(button => ({
                minimize: button.dataset.paneMinimize || '',
                className: button.className,
              })),
              paneDragHandles: side?.querySelectorAll('[data-pane-drag]').length || 0,
              sideTabWidths: sideTabs.map(tab => tab.getBoundingClientRect().width),
              sideTabTops: sideTabs.map(tab => Math.round(tab.getBoundingClientRect().top)),
              genericTabWidth: genericTab?.getBoundingClientRect().width || 0,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    before = side_metrics(browser)
    assert before["errors"] == [], before
    assert before["sideRole"] == "side" and before["sideEdge"] == "left", before
    assert len(before["actionButtons"]) == 1 and before["actionButtons"][0]["minimize"] == "__finder__", before
    assert "pane-minimize" in before["actionButtons"][0]["className"], before
    assert before["paneDragHandles"] == 0, before
    assert len(set(before["sideTabTops"])) == 1, before
    assert max(before["sideTabWidths"]) < 180, before
    assert abs(before["genericTabWidth"] - 200) <= 3, before
    assert before["sideWidth"] <= before["viewportWidth"] / 3 + 3, before

    browser.execute_script("removePaneFromLayout('2')")
    compacted = WebDriverWait(browser, 8).until(
        lambda driver: (state if (state := side_metrics(driver))["sideWidth"] > 0 and not driver.execute_script("return itemInLayout('2')") else False)
    )
    assert abs(compacted["sideWidth"] - before["sideWidth"]) <= 4, {"before": before, "compacted": compacted}
    assert abs(compacted["layoutPct"] - before["layoutPct"]) <= 0.2, {"before": before, "compacted": compacted}


def test_dockview_side_pane_single_yoinfo_keeps_intrinsic_tab_and_minimize_only_chrome(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@24(side,main)&tabs=side:@side-left,__info__;main:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)

    def metrics(driver):
        return driver.execute_script(
            """
            dockviewSyncHeaderActionReservations();
            const side = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="left"]');
            const tab = side?.querySelector('.dv-tab');
            const tabContent = tab?.querySelector('.dockview-pane-tab');
            const label = tabContent?.querySelector('.session-button-dir');
            const tabMinimize = tabContent?.querySelector('.pane-tab-close');
            const actions = side?.querySelector('.dockview-pane-header-actions');
            const tabRect = tab?.getBoundingClientRect();
            const contentRect = tabContent?.getBoundingClientRect();
            const labelRect = label?.getBoundingClientRect();
            const tabMinimizeRect = tabMinimize?.getBoundingClientRect();
            return {
              item: tabContent?.dataset.paneTab || '',
              tabWidth: tabRect?.width || 0,
              contentWidth: contentRect?.width || 0,
              labelRight: labelRect?.right || 0,
              tabMinimizeLeft: tabMinimizeRect?.left || 0,
              tabMinimizePresent: Boolean(tabMinimize),
              customTabWidth: getComputedStyle(side?.querySelector('.dv-tabs-and-actions-container'))
                .getPropertyValue('--dockview-tab-inline-size').trim(),
              actionButtons: Array.from(actions?.querySelectorAll('button') || []).map(button => ({
                minimize: button.dataset.paneMinimize || '',
                className: button.className,
              })),
              visibleActionButtons: Array.from(actions?.querySelectorAll('button') || []).filter(button => {
                const style = getComputedStyle(button);
                const rect = button.getBoundingClientRect();
                return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
              }).length,
              paneDragHandles: side?.querySelectorAll('[data-pane-drag]').length || 0,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    result = WebDriverWait(browser, 5).until(
        lambda driver: (state if (state := metrics(driver))["item"] == "__info__" and state["tabWidth"] > 0 else False)
    )
    assert result["errors"] == [], result
    assert result["customTabWidth"] == "", result
    assert result["tabWidth"] < 160 and abs(result["contentWidth"] - result["tabWidth"]) <= 2, result
    assert 0 <= result["tabMinimizeLeft"] - result["labelRight"] <= 20, result
    assert len(result["actionButtons"]) == 1 and result["actionButtons"][0]["minimize"] == "__info__", result
    assert "pane-minimize" in result["actionButtons"][0]["className"], result
    assert result["visibleActionButtons"] == 1, result
    assert result["paneDragHandles"] == 0, result

    browser.execute_script("setTabPinned(infoItemId, true)")
    pinned = WebDriverWait(browser, 5).until(
        lambda driver: (state if (state := metrics(driver))["item"] == "__info__" and not state["tabMinimizePresent"] else False)
    )
    assert len(pinned["actionButtons"]) == 1 and pinned["actionButtons"][0]["minimize"] == "__info__", pinned
    assert pinned["visibleActionButtons"] == 1, pinned

    browser.execute_script("setTabPinned(infoItemId, false)")
    unpinned = WebDriverWait(browser, 5).until(
        lambda driver: (state if (state := metrics(driver))["visibleActionButtons"] == 1 and state["tabMinimizePresent"] else False)
    )
    assert len(unpinned["actionButtons"]) == 1 and unpinned["actionButtons"][0]["minimize"] == "__info__", unpinned


def test_dockview_right_side_pane_sash_cannot_expand_past_one_third(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(left,row@72(main,right))&tabs=left:@side-left,differ;main:1;right:@side-right,finder",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=3)

    def metrics(driver):
        return driver.execute_script(
            """
            const host = document.querySelector('.yomux-dockview')?.getBoundingClientRect();
            const side = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="right"]')
              ?.getBoundingClientRect();
            if (!host?.width || !side?.width) return null;
            return {
              hostLeft: host.left,
              hostRight: host.right,
              hostWidth: host.width,
              sideLeft: side.left,
              sideRight: side.right,
              sideWidth: side.width,
              pct: sidePaneWidthPercent(paneSideRight),
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )

    before = WebDriverWait(browser, 5).until(metrics)
    start = browser.execute_script(
        """
        const sideLeft = arguments[0];
        const sashes = Array.from(document.querySelectorAll('.dv-sash'))
          .map(sash => sash.getBoundingClientRect())
          .filter(rect => rect.width > 0 && rect.height > rect.width);
        const sash = sashes.reduce((best, rect) => (
          !best || Math.abs((rect.left + rect.width / 2) - sideLeft) < Math.abs((best.left + best.width / 2) - sideLeft)
            ? rect
            : best
        ), null);
        return sash ? {x: Math.round(sash.left + sash.width / 2), y: Math.round(sash.top + sash.height / 2)} : null;
        """,
        before["sideLeft"],
    )
    assert start is not None, before
    cdp_drag(browser, start, {"x": round(before["hostLeft"] + before["hostWidth"] * 0.35), "y": start["y"]}, steps=36)
    after = WebDriverWait(browser, 8).until(metrics)
    assert abs(after["hostRight"] - after["sideRight"]) <= 3, {"before": before, "after": after}
    assert after["sideWidth"] <= after["hostWidth"] / 3 + 4, {"before": before, "after": after}
    assert after["pct"] <= 100 / 3 + 0.2, {"before": before, "after": after}
    assert after["errors"] == [], after


def test_dockview_creating_opposite_right_side_pane_uses_capped_edge_width(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(side,main)&tabs=side:@side-left,finder,differ,tabber;main:1",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=4)
    moved = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const source = slotForItem(finderItemId);
          const result = await splitSessionAtLayoutBoundary(finderItemId, 'right', source);
          requestAnimationFrame(() => requestAnimationFrame(() => done(result)));
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert moved is True, moved
    metrics = WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            """
            const host = document.querySelector('.yomux-dockview')?.getBoundingClientRect();
            const side = document.querySelector('.dv-groupview[data-pane-role="side"][data-pane-side="right"]')
              ?.getBoundingClientRect();
            if (!host?.width || !side?.width) return null;
            return {
              hostRight: host.right,
              hostWidth: host.width,
              sideRight: side.right,
              sideWidth: side.width,
              pct: sidePaneWidthPercent(paneSideRight),
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """
        )
    )
    assert abs(metrics["hostRight"] - metrics["sideRight"]) <= 3, metrics
    assert metrics["sideWidth"] <= metrics["hostWidth"] / 3 + 4, metrics
    assert metrics["pct"] <= 100 / 3 + 0.2, metrics
    assert metrics["errors"] == [], metrics


def test_dockview_side_tab_context_actions_move_and_swap_only_up_down(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(side,main)&tabs=side:@side-left,finder,differ,tabber;main:1",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=4)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const source = slotForItem(finderItemId);
          const sourceRect = document.querySelector('.dv-groupview[data-pane-role="side"]')?.getBoundingClientRect();
          const before = tabDirectionalActionCapabilities(finderItemId, source);
          const moved = await moveLayoutItemDirectional(finderItemId, source, 'bottom');
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const sideSlots = sidePaneSlotsForSide(paneSideLeft);
            const movedSlot = slotForItem(finderItemId);
            const caps = tabDirectionalActionCapabilities(finderItemId, movedSlot);
            const sourceTab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${finderItemId}"]`);
            sourceTab?.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 40, clientY: 40}));
            const buttons = Array.from(document.querySelectorAll('.session-context-menu .tab-split-action')).map(button => ({
              direction: button.dataset.direction,
              disabled: button.disabled,
              group: button.closest('.tab-directional-action-groups > section')?.dataset?.tabActionKind || '',
            }));
            const edgeMove = document.querySelector('.session-context-menu .tab-move-action[data-direction="right"]');
            done({
              moved,
              before: {move: before.move, swap: before.swap},
              after: {move: caps.move, swap: caps.swap, targets: caps.targets},
              sideSlots,
              movedSlot,
              sideWidth: sourceRect?.width || 0,
              buttons,
              descriptionCount: document.querySelectorAll('.session-context-menu .tab-action-description').length,
              edgeMove: {
                label: edgeMove?.getAttribute('aria-label') || '',
                text: edgeMove?.textContent?.trim() || '',
                rightIcon: Boolean(edgeMove?.querySelector('.tab-directional-action-icon--right')),
              },
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            });
          }));
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert result.get("error") is None and result["errors"] == [], result
    assert result["moved"] is True, result
    assert result["before"] == {
        "move": {"left": False, "right": True, "top": True, "bottom": True},
        "swap": {"left": False, "right": False, "top": False, "bottom": False},
    }, result
    assert len(result["sideSlots"]) == 2 and result["movedSlot"] == result["sideSlots"][-1], result
    assert result["after"]["move"] == {"left": False, "right": True, "top": True, "bottom": False}, result
    assert result["after"]["swap"] == {"left": False, "right": False, "top": True, "bottom": False}, result
    enabled = {(button["group"], button["direction"]) for button in result["buttons"] if not button["disabled"]}
    assert enabled == {("move", "right"), ("move", "top"), ("swap", "top")}, result
    assert result["descriptionCount"] == 0, result
    assert result["edgeMove"] == {"label": "Move right", "text": "Move right", "rightIcon": True}, result


def test_dockview_vertical_side_pane_edge_icon_moves_to_opposite_edge(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(side,main)&tabs=side:@side-left,finder,differ,tabber;main:1",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=4)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const tab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${finderItemId}"]`);
        const rect = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.bottom,
        }));
        const sourceGroup = tab.closest('.dv-groupview');
        const sourceWidth = sourceGroup.getBoundingClientRect().width;
        const action = document.querySelector('.session-context-menu .tab-move-action[data-direction="right"]');
        const initial = {
          descriptionCount: document.querySelectorAll('.session-context-menu .tab-action-description').length,
          label: action?.getAttribute('aria-label') || '',
          rightIcon: Boolean(action?.querySelector('.tab-directional-action-icon--right')),
        };
        action?.click();
        const wait = () => {
          const slot = slotForItem(finderItemId);
          if (!slot || paneRoleForSlot(slot).side !== paneSideRight) return requestAnimationFrame(wait);
          const movedTab = document.querySelector(`.dockview-pane-tab[data-pane-tab="${finderItemId}"]`);
          const movedRect = movedTab.getBoundingClientRect();
          movedTab.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: movedRect.left + movedRect.width / 2,
            clientY: movedRect.bottom,
          }));
          const targetGroup = movedTab.closest('.dv-groupview');
          const reverse = document.querySelector('.session-context-menu .tab-move-action[data-direction="left"]');
          done({
            initial,
            side: paneRoleForSlot(slot).side,
            sourceWidth,
            targetWidth: targetGroup.getBoundingClientRect().width,
            reverseLabel: reverse?.getAttribute('aria-label') || '',
            leftIcon: Boolean(reverse?.querySelector('.tab-directional-action-icon--left')),
            errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
          });
        };
        wait();
        """
    )
    assert result["errors"] == [], result
    assert result["initial"] == {"descriptionCount": 0, "label": "Move right", "rightIcon": True}, result
    assert result["side"] == "right", result
    assert abs(result["sourceWidth"] - result["targetWidth"]) <= 4, result
    assert result["reverseLabel"] == "Move left" and result["leftIcon"] is True, result


def test_file_menu_keeps_existing_triplet_tabs_in_their_vertical_side_panes(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@22(left,row@72(main,right))&tabs=left:@side-left,differ;main:1;right:@side-right,finder",
        sessions=["1"],
        grid_width=1400,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=3)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const before = {
          finderSlot: slotForItem(finderItemId),
          differSlot: slotForItem(differItemId),
          finderSide: paneRoleForSlot(slotForItem(finderItemId)).side,
          differSide: paneRoleForSlot(slotForItem(differItemId)).side,
        };
        openFileSurfaceFromMenu(finderItemId).then(() => {
          requestAnimationFrame(() => requestAnimationFrame(() => done({
            before,
            finderSlot: slotForItem(finderItemId),
            differSlot: slotForItem(differItemId),
            tabberSlot: slotForItem(tabberItemId),
            finderSide: paneRoleForSlot(slotForItem(finderItemId)).side,
            differSide: paneRoleForSlot(slotForItem(differItemId)).side,
            tabberSide: paneRoleForSlot(slotForItem(tabberItemId)).side,
            active: activeItemForSide(slotForItem(finderItemId)),
            errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
          })));
        }).catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert result.get("error") is None and result["errors"] == [], result
    assert result["finderSlot"] == result["before"]["finderSlot"] and result["finderSide"] == "right", result
    assert result["differSlot"] == result["before"]["differSlot"] and result["differSide"] == "left", result
    assert result["tabberSide"] == "left", result
    assert result["active"] == "__finder__", result


@pytest.mark.parametrize(
    ("zone", "item"),
    (("top", "__finder__"), ("bottom", "__differ__")),
)
def test_dockview_side_tab_drag_creates_real_vertical_side_leaves(browser, tmp_path, zone, item):
    companion = "__differ__" if item == "__finder__" else "__finder__"
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions=1&layout=row@22(side,main)&tabs=side:@side-left,{companion},{item};main:1",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=3)
    wait_for_visible_selector(browser, f'.dockview-pane-tab[data-pane-tab="{item}"]')
    before = dockview_layout_metrics(browser)
    side_before = next(group for group in before["groups"] if item in group["tabs"])
    start = dockview_point(browser, f'.dockview-pane-tab[data-pane-tab="{item}"]', 0.5, 0.5)
    end = {
        "x": round(side_before["rect"]["left"] + side_before["rect"]["width"] / 2),
        "y": round(side_before["rect"]["top"] + min(100, side_before["rect"]["height"] * 0.18) if zone == "top" else side_before["rect"]["bottom"] - min(100, side_before["rect"]["height"] * 0.18)),
    }
    cdp_drag(browser, start, end, steps=28)
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return sidePaneSlotsForSide(paneSideLeft).length") == 2
    )
    result = browser.execute_script(
            """
            const item = arguments[0];
            const sideSlots = sidePaneSlotsForSide(paneSideLeft);
            const groups = Array.from(document.querySelectorAll('.dv-groupview[data-pane-role="side"]')).map(group => {
              const rect = group.getBoundingClientRect();
              return {
                tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
                rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height},
              };
            }).sort((left, right) => left.rect.top - right.rect.top);
            return {
              sideSlots,
              itemSlot: slotForItem(item),
              tree: layoutSlots[layoutTreeKey],
              groups,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
            };
            """,
        item,
    )
    assert result["errors"] == [], result
    expected_slot = result["sideSlots"][0 if zone == "top" else -1]
    assert result["itemSlot"] == expected_slot, {"zone": zone, **result}
    assert result["tree"]["split"] == "row" and result["tree"]["children"][0]["split"] == "column", result
    assert len(result["groups"]) == 2, result
    top_group, bottom_group = result["groups"]
    assert top_group["rect"]["bottom"] <= bottom_group["rect"]["top"] + 3, {"zone": zone, **result}
    assert top_group["rect"]["height"] < side_before["rect"]["height"] * 0.75, {"zone": zone, **result}
    assert bottom_group["rect"]["height"] < side_before["rect"]["height"] * 0.75, {"zone": zone, **result}
    assert abs(top_group["rect"]["width"] - side_before["rect"]["width"]) <= 4, result
    assert abs(bottom_group["rect"]["width"] - side_before["rect"]["width"]) <= 4, result
    assert all(abs(group["rect"]["left"] - side_before["rect"]["left"]) <= 3 for group in result["groups"]), result
    assert_dockview_drag_cleanup(dockview_drag_cleanup_metrics(browser))


@pytest.mark.parametrize(
    ("zone", "item"),
    (("top", "__info__"), ("bottom", "__debug__"), ("top", "__yoagent__"), ("bottom", "__chat__")),
)
def test_dockview_yo_tabs_create_vertical_side_leaves(browser, tmp_path, zone, item):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions=1&layout=row@22(side,main)&tabs=side:@side-left,finder,{item};main:1",
        sessions=["1"],
        grid_width=1200,
        grid_height=700,
    )
    wait_for_dockview(browser, min_tabs=3)
    before = dockview_layout_metrics(browser)
    side_before = next(group for group in before["groups"] if item in group["tabs"])
    result = browser.execute_async_script(
        """
        const [item, zone, done] = arguments;
        const sourceSlot = slotForItem(item);
        splitSessionAtSlot(item, sourceSlot, zone, sourceSlot).then(moved => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const groups = Array.from(document.querySelectorAll('.dv-groupview[data-pane-role="side"]')).map(group => {
              const rect = group.getBoundingClientRect();
              return {
                tabs: Array.from(group.querySelectorAll('.dockview-pane-tab')).map(tab => tab.dataset.paneTab || ''),
                rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height},
              };
            }).sort((left, right) => left.rect.top - right.rect.top);
            done({moved, itemSlot: slotForItem(item), sideSlots: sidePaneSlotsForSide(paneSideLeft), groups,
              errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))]});
          }));
        }).catch(error => done({error: String(error?.stack || error)}));
        """,
        item,
        zone,
    )
    assert result.get("error") is None and result["errors"] == [] and result["moved"] is True, result
    assert len(result["sideSlots"]) == 2 and len(result["groups"]) == 2, result
    expected_slot = result["sideSlots"][0 if zone == "top" else -1]
    assert result["itemSlot"] == expected_slot, result
    top_group, bottom_group = result["groups"]
    assert top_group["rect"]["bottom"] <= bottom_group["rect"]["top"] + 3, result
    assert all(abs(group["rect"]["width"] - side_before["rect"]["width"]) <= 4 for group in result["groups"]), result


def test_dockview_docked_finder_sash_resize_updates_root_pct(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1,2&layout=row@24(left,row@50(slot1,slot2))&tabs=left:finder,differ,tabber;slot1:1;slot2:2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=2)
    WebDriverWait(browser, 5).until(
        lambda driver: len(dockview_layout_metrics(driver)["groups"]) >= 3
    )
    before = dockview_layout_metrics(browser)
    finder_before = next(group for group in before["groups"] if "__finder__" in group["tabs"])
    content_before = sorted([group for group in before["groups"] if group["tabs"] in (["1"], ["2"])], key=lambda group: group["rect"]["left"])
    start = browser.execute_script(
        """
        const finderRight = arguments[0];
        const sashes = Array.from(document.querySelectorAll('.dv-sash'))
          .map(sash => {
            const rect = sash.getBoundingClientRect();
            return {left: rect.left, top: rect.top, width: rect.width, height: rect.height};
          })
          .filter(rect => rect.width > 0 && rect.height > rect.width);
        const sash = sashes.reduce((best, item) => (
          !best || Math.abs((item.left + item.width / 2) - finderRight) < Math.abs((best.left + best.width / 2) - finderRight)
            ? item
            : best
        ), null);
        return sash ? {
          x: Math.round(sash.left + sash.width / 2),
          y: Math.round(sash.top + sash.height / 2),
          left: sash.left,
          top: sash.top,
          width: sash.width,
          height: sash.height,
        } : null;
        """,
        finder_before["rect"]["right"],
    )
    end = {"x": start["x"] + 90, "y": start["y"]}
    cdp_drag(browser, start, end, steps=24)
    WebDriverWait(browser, 5).until(
        lambda driver: abs(
            next(group for group in dockview_layout_metrics(driver)["groups"] if "__finder__" in group["tabs"])["rect"]["width"]
            - finder_before["rect"]["width"]
        ) > 35
    )
    after = dockview_layout_metrics(browser)
    finder_after = next(group for group in after["groups"] if "__finder__" in group["tabs"])
    content_after = sorted([group for group in after["groups"] if group["tabs"] in (["1"], ["2"])], key=lambda group: group["rect"]["left"])
    assert finder_after["rect"]["width"] > finder_before["rect"]["width"] + 35
    assert after["slots"]["__tree"]["pct"] > before["slots"]["__tree"]["pct"] + 3
    assert abs(content_before[0]["rect"]["width"] - content_before[1]["rect"]["width"]) <= 4
    assert abs(content_after[0]["rect"]["width"] - content_after[1]["rect"]["width"]) <= 8, after
    assert content_after[0]["rect"]["width"] < content_before[0]["rect"]["width"] - 15
    assert content_after[1]["rect"]["width"] < content_before[1]["rect"]["width"] - 15


def test_dockview_file_drag_from_finder_opens_in_target_pane_with_preview(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    result = browser.execute_script(
        """
        window.__dockviewFileOpen = null;
        window.openDraggedFilesInEditor = (payload, options) => {
          window.__dockviewFileOpen = {payload, options};
        };
        const group = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
        const target = group.querySelector('.dockview-panel-content') || group;
        const rect = group.getBoundingClientRect();
        const store = {
          'application/x-yolomux-file': JSON.stringify({path: '/home/test/yolomux.dev/README.md', paths: ['/home/test/yolomux.dev/README.md'], kind: 'file'}),
          'text/plain': '/home/test/yolomux.dev/README.md',
        };
        const dataTransfer = {
          types: Object.keys(store),
          dropEffect: '',
          effectAllowed: 'copy',
          getData(type) { return store[type] || ''; },
          setData(type, value) { store[type] = String(value); },
        };
        function fire(type, x, y) {
          const event = new Event(type, {bubbles: true, cancelable: true});
          Object.defineProperty(event, 'clientX', {value: x});
          Object.defineProperty(event, 'clientY', {value: y});
          Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
          target.dispatchEvent(event);
          return {defaultPrevented: event.defaultPrevented, dropEffect: dataTransfer.dropEffect};
        }
        const over = fire('dragover', Math.round(rect.left + 8), Math.round(rect.top + rect.height / 2));
        const preview = {
          dragOver: group.classList.contains('drag-over'),
          dropPreview: group.classList.contains('drop-preview'),
          left: group.classList.contains('drop-preview-left'),
          label: group.dataset.dropLabel || '',
          borderColor: getComputedStyle(group, '::before').borderLeftColor,
          separatorHover: window.__yomuxTestHelpers.probePaint('background-color: var(--pane-resizer-hover-bg)').background,
        };
        const drop = fire('drop', Math.round(rect.left + 8), Math.round(rect.top + rect.height / 2));
        return {over, preview, drop, opened: window.__dockviewFileOpen};
        """
    )
    assert result["over"]["defaultPrevented"] is True
    assert result["over"]["dropEffect"] == "copy"
    assert result["preview"]["dragOver"] is True
    assert result["preview"]["dropPreview"] is True
    assert result["preview"]["left"] is True
    assert result["preview"]["label"] == "left"
    assert result["preview"]["borderColor"] == result["preview"]["separatorHover"]
    assert result["drop"]["defaultPrevented"] is True
    assert result["opened"]["payload"]["path"] == "/home/test/yolomux.dev/README.md"
    assert result["opened"]["options"]["targetSlot"] == "left"
    assert result["opened"]["options"]["targetZone"] == "left"


def test_dockview_file_drag_to_finder_home_is_rejected_on_every_edge(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@40(left,slot1)&tabs=left:finder,differ,tabber;slot1:1",
        sessions=["1"],
        grid_width=1000,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_script(
        """
        window.__dockviewFileOpen = null;
        window.openDraggedFilesInEditor = (payload, options) => {
          window.__dockviewFileOpen = {payload, options};
        };
        const finderGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]').closest('.dv-groupview');
        const target = finderGroup.querySelector('.dockview-panel-content') || finderGroup;
        const rect = finderGroup.getBoundingClientRect();
        const store = {
          'application/x-yolomux-file': JSON.stringify({path: '/home/test/yolomux.dev/README.md', paths: ['/home/test/yolomux.dev/README.md'], kind: 'file'}),
          'text/plain': '/home/test/yolomux.dev/README.md',
        };
        const dataTransfer = {
          types: Object.keys(store),
          dropEffect: '',
          effectAllowed: 'copy',
          getData(type) { return store[type] || ''; },
          setData(type, value) { store[type] = String(value); },
        };
        function fire(type, x, y) {
          const event = new Event(type, {bubbles: true, cancelable: true});
          Object.defineProperty(event, 'clientX', {value: x});
          Object.defineProperty(event, 'clientY', {value: y});
          Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
          target.dispatchEvent(event);
          return {
            defaultPrevented: event.defaultPrevented,
            dropEffect: dataTransfer.dropEffect,
            preview: {
              dragOver: finderGroup.classList.contains('drag-over'),
              dropPreview: finderGroup.classList.contains('drop-preview'),
              bottom: finderGroup.classList.contains('drop-preview-bottom'),
              left: finderGroup.classList.contains('drop-preview-left'),
              label: finderGroup.dataset.dropLabel || '',
            },
          };
        }
        const center = fire('dragover', Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2));
        clearDropPreview();
        const left = fire('dragover', Math.round(rect.left + 8), Math.round(rect.top + rect.height / 2));
        clearDropPreview();
        const bottom = fire('dragover', Math.round(rect.left + rect.width / 2), Math.round(rect.bottom - 8));
        const drop = fire('drop', Math.round(rect.left + rect.width / 2), Math.round(rect.bottom - 8));
        return {center, left, bottom, drop, opened: window.__dockviewFileOpen};
        """
    )
    assert result["center"]["defaultPrevented"] is True, result
    assert result["center"]["dropEffect"] == "none", result
    assert result["center"]["preview"]["dropPreview"] is False, result
    assert result["left"]["dropEffect"] == "none", result
    assert result["left"]["preview"]["dropPreview"] is False, result
    assert result["bottom"]["dropEffect"] == "none", result
    assert result["bottom"]["preview"]["dropPreview"] is False, result
    assert result["bottom"]["preview"]["bottom"] is False, result
    assert result["bottom"]["preview"]["label"] == "", result
    assert result["drop"]["defaultPrevented"] is True, result
    assert result["opened"] is None, result


def test_dockview_multi_file_drag_preserves_order_dedupes_and_uses_one_target(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path, "?sessions=1,2&layout=left&tabs=left:1,2", sessions=["1", "2"])
    wait_for_dockview(browser, min_tabs=2)
    wait_for_dockview_tab_geometry(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          window.__multiFileOpened = [];
          fetchFilePathInfo = async path => ({path, name: path.split('/').pop(), kind: 'file'});
          openFileInEditor = async (path, info, options) => {
            window.__multiFileOpened.push({path, info, options});
          };
          refreshOpenFileDiff = async () => {};
          openFileDiffAvailable = () => false;
          const group = document.querySelector('.dockview-pane-tab[data-pane-tab="2"]').closest('.dv-groupview');
          const target = group.querySelector('.dockview-panel-content') || group;
          const rect = group.getBoundingClientRect();
          const paths = [
            '/home/test/yolomux.dev/a.md',
            '/home/test/yolomux.dev/b.md',
            '/home/test/yolomux.dev/a.md',
            '/home/test/yolomux.dev/c.md',
          ];
          const store = {
            'application/x-yolomux-file': JSON.stringify({path: paths[0], paths, kind: 'file'}),
            'text/plain': paths.join('\\n'),
          };
          const dataTransfer = {
            types: Object.keys(store),
            dropEffect: '',
            effectAllowed: 'copy',
            getData(type) { return store[type] || ''; },
            setData(type, value) { store[type] = String(value); },
          };
          function fire(type, x, y) {
            const event = new Event(type, {bubbles: true, cancelable: true});
            Object.defineProperty(event, 'clientX', {value: x});
            Object.defineProperty(event, 'clientY', {value: y});
            Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
            target.dispatchEvent(event);
            return {defaultPrevented: event.defaultPrevented, dropEffect: dataTransfer.dropEffect};
          }
          const x = Math.round(rect.left + rect.width / 2);
          const y = Math.round(rect.top + rect.height / 2);
          const over = fire('dragover', x, y);
          const preview = {
            previewCount: document.querySelectorAll('.drop-preview').length,
            groupPreview: group.classList.contains('drop-preview'),
            label: group.dataset.dropLabel || '',
            targetSlot: dockviewSlotForGroupElement(group),
          };
          const drop = fire('drop', x, y);
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          done({over, preview, drop, opened: window.__multiFileOpened});
        })().catch(error => done({error: String(error), stack: error?.stack || ''}));
        """
    )
    assert "error" not in result, result
    assert result["over"]["defaultPrevented"] is True, result
    assert result["over"]["dropEffect"] == "copy", result
    assert result["preview"]["previewCount"] == 1, result
    assert result["preview"]["groupPreview"] is True, result
    assert result["preview"]["label"] == "Take over", result
    assert result["drop"]["defaultPrevented"] is True, result
    assert [item["path"] for item in result["opened"]] == [
        "/home/test/yolomux.dev/a.md",
        "/home/test/yolomux.dev/b.md",
        "/home/test/yolomux.dev/c.md",
    ], result
    assert {item["options"]["targetSlot"] for item in result["opened"]} == {result["preview"]["targetSlot"]}, result
    assert [item["options"]["targetIndex"] for item in result["opened"]] == [None, None, None], result
    assert {item["options"]["targetZone"] for item in result["opened"]} == {"middle"}, result


def test_dockview_directory_drag_over_finder_is_reserved_but_terminal_path_target_stays_allowed(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1&layout=row@30(left,slot1)&tabs=left:finder,differ,tabber;slot1:1",
        sessions=["1"],
        grid_width=1200,
        grid_height=620,
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_script(
        """
        const finderGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="__finder__"]').closest('.dv-groupview');
        const contentGroup = document.querySelector('.dockview-pane-tab[data-pane-tab="1"]').closest('.dv-groupview');
        const target = finderGroup.querySelector('.dockview-panel-content') || finderGroup;
        const finderRect = finderGroup.getBoundingClientRect();
        const contentRect = contentGroup.getBoundingClientRect();
        const finderSlot = dockviewSlotForGroupElement(finderGroup);
        const contentSlot = dockviewSlotForGroupElement(contentGroup);
        const payload = {path: '/home/test/yolomux.dev/src', paths: ['/home/test/yolomux.dev/src'], kind: 'dir'};
        const store = {
          'application/x-yolomux-file': JSON.stringify(payload),
          'text/plain': payload.path,
        };
        const dataTransfer = {
          types: Object.keys(store),
          dropEffect: '',
          effectAllowed: 'copy',
          getData(type) { return store[type] || ''; },
          setData(type, value) { store[type] = String(value); },
        };
        function fireFinder(type, x, y) {
          const event = new Event(type, {bubbles: true, cancelable: true});
          Object.defineProperty(event, 'clientX', {value: x});
          Object.defineProperty(event, 'clientY', {value: y});
          Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
          target.dispatchEvent(event);
          return {
            defaultPrevented: event.defaultPrevented,
            dropEffect: dataTransfer.dropEffect,
            preview: finderGroup.classList.contains('drop-preview'),
            label: finderGroup.dataset.dropLabel || '',
          };
        }
        const center = fireFinder('dragover', Math.round(finderRect.left + finderRect.width / 2), Math.round(finderRect.top + finderRect.height / 2));
        clearDropPreview();
        const bottom = fireFinder('dragover', Math.round(finderRect.left + finderRect.width / 2), Math.round(finderRect.bottom - 8));
        clearDropPreview();
        return {
          center,
          bottom,
          sharedFileGateFinder: fileDropIntentAllowsPayload(payload, {targetSlot: finderSlot, zone: 'bottom', targetRect: finderRect}),
          sharedPathGateFinderMiddle: pathDropIntentAllowsPayload(payload, {targetSlot: finderSlot, zone: 'middle', targetRect: finderRect}),
          sharedPathGateTerminalEdge: pathDropIntentAllowsPayload(payload, {targetSlot: contentSlot, zone: 'left', targetRect: contentRect}),
        };
        """
    )
    assert result["center"]["defaultPrevented"] is True, result
    assert result["center"]["dropEffect"] == "none", result
    assert result["center"]["preview"] is False, result
    assert result["bottom"]["dropEffect"] == "none", result
    assert result["bottom"]["preview"] is False, result
    assert result["sharedFileGateFinder"] is False, result
    assert result["sharedPathGateFinderMiddle"] is False, result
    assert result["sharedPathGateTerminalEdge"] is True, result


def test_dockview_tabber_toolbar_controls_update_the_independent_surface(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=tabber,1,2&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:1,2",
        sessions=["1", "2"],
    )
    wait_for_dockview(browser, min_tabs=3)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          await window.__yomuxTestWaitFor(() => transcriptMetadataState.loaded && !transcriptMetadataState.request,
            {description: 'initial Tabber session metadata'});
          const originalApiFetchJson = apiFetchJson;
          const now = Date.now() / 1000;
          const activityFixture = {
            activity: {
              '1': {active_recency_ts: now - 60},
              '2': {active_recency_ts: now - 7200},
              '1:0': {active_recency_ts: now - 60},
              '2:0': {active_recency_ts: now - 7200},
            },
            agents: [],
            agent_windows: {},
            session_order: ['1', '2'],
            sessions: {1: {panes: []}, 2: {panes: []}},
            topology_generation: Math.max(Number(tmuxTopologyGeneration || 0), Number(transcriptMetadataState.rosterGeneration || 0)),
          };
          apiFetchJson = (url, ...args) => String(url).startsWith('/api/activity')
            ? originalApiFetchJson(url, ...args).then(() => activityFixture)
            : originalApiFetchJson(url, ...args);
          await fetchTabberActivity({visible: true});
          window.__bootFetches.length = 0;
          transcriptMetadataState.payload = {
            sessions: {
              '1': {panes: [{index: 0, index_text: '0', name: 'bash', active: true, window_active: true}], project: {git: {root: '/repo/one', branch: 'main'}}},
              '2': {panes: [{index: 0, index_text: '0', name: 'bash', active: true, window_active: true}], project: {git: {root: '/repo/two', branch: 'main'}}},
            },
          };
          transcriptMetadataState.loaded = true;
          refreshTabberPanels();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          let panel = panelNodes.get(tabberItemId);
          const advanced = document.querySelector('[data-tabber-advanced]');
          if (!advanced) throw new Error('Tabber toolbar is missing the Advanced checkbox');
          if (advanced.checked) {
            advanced.click();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            panel = panelNodes.get(tabberItemId);
          }
          let newChat = panel?.querySelector('[data-tabber-new-chat]');
          const advancedControl = document.querySelector('[data-tabber-advanced]');
          const toolbarBounds = panel?.querySelector('.tabber-toolbar')?.getBoundingClientRect();
          const controlsVisible = Boolean(newChat && advancedControl && toolbarBounds && toolbarBounds.width > 0
            && newChat.getBoundingClientRect().width > 0 && advancedControl.getBoundingClientRect().width > 0);
          const initialNormal = advancedControl?.checked === false;
          setFileExplorerViewSetting('tabber', 'treeDateMode', 'date');
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          panel = panelNodes.get(tabberItemId);
          newChat = panel?.querySelector('[data-tabber-new-chat]');
          const normalRows = Array.from(panel.querySelectorAll('.file-tree-row[data-tabber-type="normal"]'));
          const normalRowsNotDraggable = normalRows.length > 0
            && normalRows.every(row => row.draggable === false && !row.hasAttribute('draggable'));
          normalRows.forEach(row => {
            const date = row.querySelector('.file-tree-date');
            if (date) date.textContent = 'Oct 11 at 03:53 AM';
          });
          const normalDateVisible = normalRows.some(row => {
            const cell = row.querySelector('.file-tree-date');
            const bounds = cell?.getBoundingClientRect();
            return Boolean(cell?.textContent.trim() && bounds?.width > 0 && bounds?.height > 0
              && getComputedStyle(cell).visibility !== 'hidden');
          });
          const normalDateMetrics = {
            rows: normalRows.map(row => {
              const cell = row.querySelector('.file-tree-date');
              const bounds = cell?.getBoundingClientRect();
              const range = document.createRange();
              if (cell) range.selectNodeContents(cell);
              const textBounds = range.getBoundingClientRect();
              return {text: cell?.textContent.trim() || '', cellLeft: bounds?.left || 0, cellRight: bounds?.right || 0,
                textLeft: textBounds.left, textRight: textBounds.right};
            }),
          };
          availableAgents.add('claude');
          availableAgents.add('codex');
          terminalCommands.splice(0, terminalCommands.length, 'bash', 'csh', 'dash', 'rbash', 'sh', 'tcsh', 'tsh');
          newChat?.click();
          const newChatLauncher = panel?.querySelector('.tabber-new-chat-menu');
          const newChatOpensLauncher = newChatLauncher?.classList.contains('open') === true;
          const fileMenuOpen = document.querySelector('.app-menu[data-app-menu="file"]')?.classList.contains('open') === true;
          const newChatMenu = newChatLauncher?.querySelector(':scope > .tabber-new-chat-popover');
          const newChatMenuBounds = newChatMenu?.getBoundingClientRect();
          const newChatMenuVisible = Boolean(newChatMenuBounds?.width > 0 && newChatMenuBounds?.height > 0
            && getComputedStyle(newChatMenu).visibility === 'visible');
          const newChatLabels = Array.from(newChatMenu?.querySelectorAll('.app-menu-label, .app-menu-command-row-label') || []).map(label => label.textContent.trim());
          await window.__yomuxTestWaitFor(() => newChatMenu?.contains(document.activeElement),
            {description: 'New Chat menu keyboard focus'});
          const menuFocusWasCommand = document.activeElement?.classList.contains('app-menu-command') === true;
          const menuCommand = document.activeElement;
          menuCommand?.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
          const newChatRestoredFocus = document.activeElement?.matches('[data-tabber-new-chat], #topbarTabberToggle') === true;
          closeAppMenus();
          if (advancedControl && !advancedControl.checked) {
            advancedControl.click();
            await window.__yomuxTestWaitFor(() => tabberIsAdvanced(),
              {timeoutMs: 3000, intervalMs: 10, description: 'Tabber advanced mode is active'});
          }
          dockviewActivateUserTerminalTab(tabberItemId);
          await window.__yomuxTestWaitFor(() => {
            const tab = document.querySelector('.dockview-pane-tab[data-pane-tab="__tabber__"]');
            return itemIsActivePaneTab(tabberItemId)
              && tab?.classList.contains('active')
              && document.querySelector('.file-explorer-panel[data-file-explorer-view="tabber"]');
          }, {timeoutMs: 3000, intervalMs: 10, description: 'Tabber toolbar is active before changing its controls'});
          panel = panelNodes.get(tabberItemId);
          const rowSessions = () => Array.from(panel.querySelectorAll('.file-tree-row[data-tabber-type="normal"]')).map(row => row.dataset.tabberSession);
          const initial = rowSessions();

          const sort = panel.querySelector('[data-file-explorer-tree-sort]');
          sort.value = 'za';
          sort.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
          await window.__yomuxTestWaitFor(() => {
            panel = document.querySelector('.file-explorer-panel[data-file-explorer-view="tabber"]');
            return panel && rowSessions().join(',') === '2,1';
          }, {timeoutMs: 3000, intervalMs: 10, description: 'Tabber rows reordered after changing the sort control'});
          panel = document.querySelector('.file-explorer-panel[data-file-explorer-view="tabber"]');
          const sorted = rowSessions();

          const date = panel.querySelector('[data-file-explorer-tree-dates]');
          const dateBefore = date.dataset.dateMode;
          date.click();
          const dateAfter = panel.querySelector('[data-file-explorer-tree-dates]').dataset.dateMode;

          const expandCollapseControls = panel.querySelectorAll('[data-file-tree-expand-collapse-all], [data-file-tree-expand-all], [data-file-tree-collapse-all]').length;
          const disclosureRows = panel.querySelectorAll('.file-tree-row[data-tabber-type][data-kind="dir"], .file-tree-row[data-tabber-type][aria-expanded]').length;

          const lookback = panel.querySelector('[data-tabber-lookback]');
          if (tabberActivityState.request) await tabberActivityState.request;
          const priorLookback = tabberSessionFileLookbackHours;
          setTabberSessionFileLookbackHours(24, {refresh: false});
          window.__bootFetches.length = 0;
          lookback.value = '48';
          lookback.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
          const activityRequest = tabberActivityState.request;
          await Promise.resolve(activityRequest);
          const activityFetch = window.__bootFetches.find(entry => entry.path === '/api/activity' && new URLSearchParams(entry.search).get('hours') === '48');
          const activityRequests = window.__bootFetches.filter(entry => entry.path === '/api/activity');
          const lookbackValue = lookback.value;
          const lookbackHours = tabberSessionFileLookbackHours;
          lookback.value = String(priorLookback);
          setTabberSessionFileLookbackHours(priorLookback, {refresh: false});
          done({
            controlsVisible,
            initialNormal,
            normalRowCount: normalRows.length,
            normalRowsNotDraggable,
            normalDateVisible,
            normalDateMetrics,
            newChatOpensLauncher,
            fileMenuOpen,
            newChatLabels,
            newChatMenuVisible,
            newChatRestoredFocus,
            menuFocusWasCommand,
            returnFocusResolverSet: typeof openAppMenuReturnFocus === 'function',
            activeElementAfterEscape: document.activeElement?.outerHTML?.slice(0, 160) || '',
            initial,
            sorted,
            sortValue: panel.querySelector('[data-file-explorer-tree-sort]').value,
            dateBefore,
            dateAfter,
            expandCollapseControls,
            disclosureRows,
            lookbackValue,
            lookbackHours,
            activityFetch: activityFetch || null,
            activityRequests,
            errors: [...(jsDebugFailureEvents('error')), ...(jsDebugFailureEvents('rejection'))],
          });
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in result and result["errors"] == [], result
    assert result["controlsVisible"] is True and result["initialNormal"] is True, result
    assert result["normalRowCount"] > 0 and result["normalRowsNotDraggable"] is True, result
    assert result["normalDateVisible"] is True, result["normalDateMetrics"]
    clipped_dates = [row for row in result["normalDateMetrics"]["rows"]
                     if row["text"] and (row["textLeft"] < row["cellLeft"] or row["textRight"] > row["cellRight"])]
    assert clipped_dates == [], {"normalDateMetrics": result["normalDateMetrics"], "clippedDates": clipped_dates}
    assert result["newChatOpensLauncher"] is True and result["fileMenuOpen"] is False, result
    assert result["newChatMenuVisible"] is True, result
    assert any(label.startswith("new Claude") for label in result["newChatLabels"]), result
    assert any(label.startswith("new Codex") for label in result["newChatLabels"]), result
    assert any(label.startswith("Shell:") for label in result["newChatLabels"]), result
    assert result["newChatRestoredFocus"] is True, {key: result[key] for key in ("newChatRestoredFocus", "menuFocusWasCommand", "returnFocusResolverSet", "activeElementAfterEscape")}
    assert result["initial"] == ["1", "2"] and result["sorted"] == ["2", "1"], result
    assert result["sortValue"] == "za", result
    assert result["dateBefore"] != result["dateAfter"], result
    assert result["expandCollapseControls"] == 0 and result["disclosureRows"] == 0, result
    assert result["lookbackValue"] == "48" and result["lookbackHours"] == 48, result
    assert result["activityFetch"] is not None, result


def test_dockview_tabber_chat_and_search_controls_match_both_themes(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=tabber,1&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    controls = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const wait = window.__yomuxTestWaitFor;
          const advanced = document.querySelector('[data-tabber-advanced]');
          if (!advanced) throw new Error('Tabber toolbar is missing the Advanced checkbox');
          if (advanced.checked) { advanced.click(); await wait(() => !tabberIsAdvanced(), {description: 'Normal Tabber'}); }
          const panel = panelNodes.get(tabberItemId);
          const chat = panel?.querySelector('[data-tabber-new-chat]');
          const search = panel?.querySelector('[data-tabber-search]');
          if (!chat || !search) throw new Error('Tabber Chat and Search controls are missing');
          search.click();
          await wait(() => commandPaletteState.node && !commandPaletteState.node.hidden, {description: 'Quick Open from Tabber Search'});
          const result = {
            chatLabel: chat.textContent.trim(),
            chatAriaLabel: chat.getAttribute('aria-label'),
            chatIcon: Boolean(chat.querySelector('svg.tabber-new-chat-icon')),
            searchAriaLabel: search.getAttribute('aria-label'),
            searchIcon: Boolean(search.querySelector('svg.tabber-search-icon')),
            searchOpensQuickOpen: document.activeElement === commandPaletteState.node.querySelector('.command-palette-input'),
          };
          closeCommandPalette();
          done(result);
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in controls, controls
    assert controls["chatLabel"] == "New Chat" and controls["chatAriaLabel"] == "New Chat", controls
    assert controls["chatIcon"] is True and controls["searchIcon"] is True, controls
    assert controls["searchAriaLabel"] == "Search", controls
    assert controls["searchOpensQuickOpen"] is True, controls


def test_dockview_normal_tabber_sidebar_auto_hides_and_can_be_toggled(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=tabber,1&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const wait = window.__yomuxTestWaitFor;
          const advanced = document.querySelector('[data-tabber-advanced]');
          if (!advanced) throw new Error('Tabber Advanced control is missing');
          if (advanced.checked) { advanced.click(); await wait(() => !tabberIsAdvanced(), {description: 'Normal mode'}); }
          const toggle = document.querySelector('#topbarTabberToggle');
          if (!toggle) throw new Error('topbar Tabber toggle is missing');
          if (toggle.getAttribute('aria-pressed') !== 'true') toggle.click();
          await wait(() => itemInLayout(tabberItemId), {description: 'wide Normal sidebar is visible'});
          done(true);
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    browser.set_window_size(520, 900)
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.execute_script("return !itemInLayout(tabberItemId)"))
    collapsed = browser.execute_script(
        """
        const toggle = document.querySelector('#topbarTabberToggle');
        return {mode: tabberMode, visible: itemInLayout(tabberItemId), toggleVisible: toggle?.getBoundingClientRect().width > 0,
          pressed: toggle?.getAttribute('aria-pressed'), content: paneItems(layoutSlots).filter(item => item !== tabberItemId),
          width: document.querySelector('.yomux-dockview')?.getBoundingClientRect().width || 0};
        """
    )
    assert collapsed["mode"] == "normal" and collapsed["visible"] is False, collapsed
    assert collapsed["toggleVisible"] is True and collapsed["pressed"] == "false", collapsed
    assert collapsed["content"] == ["1"] and collapsed["width"] > 0, collapsed

    browser.set_window_size(1200, 700)
    wait.until(lambda driver: driver.execute_script("return itemInLayout(tabberItemId)"))
    browser.set_window_size(520, 900)
    wait.until(lambda driver: driver.execute_script("return !itemInLayout(tabberItemId)"))
    browser.find_element("css selector", "#topbarTabberToggle").click()
    wait.until(lambda driver: driver.execute_script("return tabberSidebarSinglePane && activePaneItems().length === 1 && activePaneItems()[0] === tabberItemId"))
    shown = browser.execute_script(
        """
        const slot = slotForItem(tabberItemId);
        return {pressed: document.querySelector('#topbarTabberToggle')?.getAttribute('aria-pressed'),
          side: slotIsSidePane(slot), singlePane: tabberSidebarSinglePane,
          content: paneItems(layoutSlots).filter(item => item !== tabberItemId)};
        """
    )
    assert shown == {"pressed": "true", "side": False, "singlePane": True, "content": []}, shown

    browser.find_element("css selector", "#topbarTabberToggle").click()
    wait.until(lambda driver: driver.execute_script("return !tabberSidebarSinglePane && activePaneItems().some(isTmuxSession)"))
    browser.set_window_size(1200, 700)
    wait.until(lambda driver: driver.execute_script("return itemInLayout(tabberItemId) && slotIsSidePane(slotForItem(tabberItemId))"))
    browser.find_element("css selector", "#topbarTabberToggle").click()
    wait.until(lambda driver: driver.execute_script("return !itemInLayout(tabberItemId)"))
    browser.find_element("css selector", "#topbarTabberToggle").click()
    wait.until(lambda driver: driver.execute_script("return itemInLayout(tabberItemId)"))

    for theme in ("dark", "light"):
        set_browser_visual_profile(browser, theme=theme)
        paint = browser.execute_script(
            """
            const panel = panelNodes.get(tabberItemId);
            const chat = panel.querySelector('[data-tabber-new-chat]');
            const search = panel.querySelector('[data-tabber-search]');
            const rgb = value => (value.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
            const chatStyle = getComputedStyle(chat);
            const searchStyle = getComputedStyle(search);
            const searchBounds = search.getBoundingClientRect();
            return {
              chatBackground: rgb(chatStyle.backgroundColor),
              chatForeground: rgb(chatStyle.color),
              chatRadius: chatStyle.borderRadius,
              chatIconSize: chat.querySelector('svg').getBoundingClientRect().width,
              searchBackground: rgb(searchStyle.backgroundColor),
              searchRadius: searchStyle.borderRadius,
              searchWidth: searchBounds.width,
              searchHeight: searchBounds.height,
              searchIconSize: search.querySelector('svg').getBoundingClientRect().width,
            };
            """
        )
        assert paint["chatBackground"][2] > paint["chatBackground"][0], {"theme": theme, "paint": paint}
        assert min(paint["chatForeground"]) >= 245, {"theme": theme, "paint": paint}
        assert float(paint["chatRadius"].removesuffix("px")) >= 30, {"theme": theme, "paint": paint}
        assert paint["chatIconSize"] >= 16, {"theme": theme, "paint": paint}
        assert paint["searchRadius"] == "50%", {"theme": theme, "paint": paint}
        assert abs(paint["searchWidth"] - paint["searchHeight"]) <= 1, {"theme": theme, "paint": paint}
        assert paint["searchBackground"] != paint["chatBackground"], {"theme": theme, "paint": paint}
        assert paint["searchIconSize"] >= 18, {"theme": theme, "paint": paint}

    browser.find_element("css selector", "#topbarTabberToggle").click()
    wait.until(lambda driver: driver.execute_script("return !itemInLayout(tabberItemId)"))
    browser.set_window_size(520, 900)
    wait.until(lambda driver: driver.execute_script("return !itemInLayout(tabberItemId)"))
    browser.set_window_size(1200, 700)
    wait.until(lambda driver: driver.execute_script("return !itemInLayout(tabberItemId)"))


def test_dockview_tabber_normal_shows_one_pane_and_hides_drop_prompt(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=tabber,1,2,3,4&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:1,2",
        sessions=["1", "2", "3", "4"],
    )
    wait_for_dockview(browser, min_tabs=3)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          const wait = window.__yomuxTestWaitFor;
          const advancedControl = () => document.querySelector('[data-tabber-advanced]');
          if (!advancedControl()) throw new Error('Tabber toolbar is missing the Advanced checkbox');
          if (advancedControl().checked) { advancedControl().click(); await frame(); }
          storeTabberNormalSelections([]);
          await applyTabberNormalSelections();
          await frame();
          const emptyTitles = [...document.querySelectorAll('.empty-pane-panel strong')];
          const dropPromptHidden = emptyTitles.every(title => title.hidden || getComputedStyle(title).display === 'none');
          const rosterRows = [...document.querySelectorAll('#panel-__tabber__ .file-tree-row[data-tabber-type]')];
          const utilityRows = rosterRows.filter(row => row.dataset.tabberType === 'tab');
          const firstUtility = rosterRows.findIndex(row => row.dataset.tabberType === 'tab');
          const utilityLabels = utilityRows.map(row => row.querySelector('.tabber-normal-primary')?.textContent.trim() || '');
          const utilityTabsAtBottom = utilityRows.length > 0
            && firstUtility === rosterRows.length - utilityRows.length
            && utilityLabels.every((label, index) => index === 0 || label.localeCompare(utilityLabels[index - 1], undefined, {numeric: true, sensitivity: 'base'}) >= 0);
          const visibleDropPrompt = [...document.querySelectorAll('.empty-pane-panel strong')]
            .some(title => title.getClientRects().length && title.textContent.trim() === 'Drop a tab here');
          const row = session => {
            const found = [...document.querySelectorAll('#panel-__tabber__ .file-tree-row[data-tabber-type="normal"]')]
              .find(item => item.dataset.tabberPaneItem === session);
            if (!found) throw new Error(`missing Normal row for ${session}`);
            return found;
          };
          row('1').click();
          await wait(() => tabberNormalSelections?.length === 1 && tabberNormalSelections[0] === '1' && panelNodes.get('1'), {description: 'first pane selection'});
          const terminal1 = terminals.get('1');
          row('2').click();
          await wait(() => tabberNormalSelections?.length === 1 && tabberNormalSelections[0] === '2' && panelNodes.get('2'), {description: 'single pane replacement'});
          await frame();
          const switched = {selection: [...tabberNormalSelections], visibleSessions: paneItems(layoutSlots).filter(isTmuxSession), terminalIdentityRetained: terminals.get('1') === terminal1};
          row('2').click();
          await wait(() => tabberNormalSelections?.length === 0 && !paneItems(layoutSlots).some(isTmuxSession), {description: 'selected row deselects its pane'});
          row('1').click();
          await wait(() => tabberNormalSelections?.length === 1 && tabberNormalSelections[0] === '1' && panelNodes.get('1'), {description: 'reopen retained terminal'});
          const reopenedIdentity = terminals.get('1') === terminal1;
      const normal = {dropPromptHidden, visibleDropPrompt, utilityTabsAtBottom, utilityLabels, switched, deselected: tabberNormalSelections.length === 1 && tabberNormalSelections[0] === '1', reopenedIdentity,
            singleItemGroups: dockviewLayoutState.api.groups.every(group => group.panels.length === 1),
            contentTabStripHidden: !document.querySelector('.dockview-pane-tab[data-pane-tab="1"]:not([hidden])'),
            frameControlsVisible: Boolean(document.querySelector('.dockview-pane-header-actions [data-pane-minimize="1"]')?.getClientRects().length)};
          document.querySelector('[data-tabber-advanced]')?.click();
          await wait(() => tabberIsAdvanced() && tabDragAllowed(), {description: 'Advanced mode is enabled'});
          await wait(() => fileSurfaceItems.every(itemInLayout), {description: 'Advanced restores Finder, Differ, and Tabber tabs'}).catch(() => false);
          const advancedFileSurfaces = fileSurfaceItems.map(item => ({item, inLayout:itemInLayout(item), slot:slotForItem(item)}));
          if (!advancedFileSurfaces.every(surface => surface.inLayout && surface.slot)) {
            throw new Error(`Advanced file surfaces did not restore: ${JSON.stringify({advancedFileSurfaces, constrained:sidePaneConstrainedMode(), width:window.innerWidth, layout:layoutSlots})}`);
          }
          await applyLayoutSlots(layoutSlotsForItems(['1', '2'], 'split'));
          await frame();
          const advancedState = {mode:tabberMode, drag:tabDragAllowed(), visible:paneItems(layoutSlots),
            groups:dockviewLayoutState.api.groups.map(group=>({panels:group.panels.map(panel=>panel.id),headerHidden:group.header.hidden}))};
          const advancedParity = tabberIsAdvanced() && tabDragAllowed() && paneItems(layoutSlots).filter(isTmuxSession).length === 2
            && dockviewLayoutState.api.groups.filter(group => group.panels.some(panel => ['1', '2'].includes(panel.id))).every(group => !group.header.hidden);
          done({normal, advancedFileSurfaces, advancedParity, advancedState, errors: [...jsDebugFailureEvents('error'), ...jsDebugFailureEvents('rejection')]});
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in result and result["errors"] == [], result
    assert result["normal"]["dropPromptHidden"] is True and result["normal"]["visibleDropPrompt"] is False, result
    assert result["normal"]["utilityTabsAtBottom"] is True, result
    assert result["normal"]["switched"]["selection"] == ["2"] and result["normal"]["switched"]["visibleSessions"] == ["2"], result
    assert result["normal"]["switched"]["terminalIdentityRetained"] is True, result
    assert result["normal"]["deselected"] is True and result["normal"]["reopenedIdentity"] is True, result
    assert all(surface["inLayout"] and surface["slot"] for surface in result["advancedFileSurfaces"]), result
    assert result["normal"]["singleItemGroups"] and result["normal"]["contentTabStripHidden"], result
    assert result["normal"]["frameControlsVisible"] and result["advancedParity"], result


def test_tabber_and_pane_tabs_share_window_description_and_repo_status(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=tabber,1&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const wait = window.__yomuxTestWaitFor;
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          const advancedControl = document.querySelector('[data-tabber-advanced]');
          if (!tabberIsAdvanced()) {
            advancedControl.click();
            await wait(() => tabberIsAdvanced(), {description: 'Advanced Tabber'});
          }
          const base = transcriptMetadataState.payload.sessions['1'];
          const launchPath = '/workspace/yomux/yo7110';
          const pane = {...base.panes[0], window: '0', window_index: 0, pane: '0', pane_index: 0,
            pane_id: '%repo', target: '%repo', current_path: launchPath, window_name: 'claude',
            active: true, window_active: true};
          const unassigned = {...pane, window: '1', window_index: 1, window_active: false,
            pane_id: '%unassigned', target: '%unassigned'};
          const description = '[AI summary] Stage only the 29 tracked changes after verification';
          transcriptMetadataState.payload.sessions['1'] = {
            ...base,
            panes: [pane, unassigned],
            selected_pane: pane,
            agents: [],
            window_metadata: [
              {window_index: 0, window_id: '@repo', description, description_manual: false},
              {window_index: 1, window_id: '@unassigned', description: '[AI summary] Inspect the inactive window'},
            ],
            work_graph: {
              version: 1, tmux_sessions: {}, tmux_windows: {}, runtime_actors: {},
              tmux_panes: {
                pane: {id: 'pane', target: '%repo', active: true, current_path: launchPath,
                  project_path: '/repo', path_observation_ids: ['observation', 'observation2']},
                unassigned: {id: 'unassigned', target: '%unassigned', active: true, current_path: launchPath,
                  project_path: '', path_observation_ids: []},
              },
              path_observations: {
                observation: {id: 'observation', source: 'window-project', path: '/repo', git_worktree_id: 'worktree'},
                observation2: {id: 'observation2', path: '/repo/other', git_worktree_id: 'worktree2'},
              },
              git_worktrees: {
                worktree2: {id: 'worktree2', root: '/repo/other', local_repository_id: 'local2',
                  current_branch_id: 'branch2', git: {root: '/repo/other', ahead: 0, behind: 0, dirty_count: 0}},
                worktree: {id: 'worktree', root: '/repo', local_repository_id: 'local',
                  current_branch_id: 'branch', git: {root: '/repo', ahead: 2, behind: 1, dirty_count: 3,
                    head: 'abc1234 A distinct commit subject',
                    worktree: {name: 'checkout', path: '/repo', parent_root: '/parent'}}},
              },
              hosted_repositories: {},
              local_branches: {
                branch: {id: 'branch', name: 'feature/tabber', subject: 'A distinct commit subject'},
                branch2: {id: 'branch2', name: 'feature/other'},
              },
              local_repositories: {local: {id: 'local', local_branch_ids: ['branch']}, local2: {id: 'local2', local_branch_ids: ['branch2']}},
              pull_requests: {}, linear_issues: {}, worktree_branch_activity: {},
            },
          };
          const primaryRepo = sessionWorkSummary('1', transcriptMetadataState.payload.sessions['1']).git?.root;
          const projectMeta = projectMetaSelection('1', transcriptMetadataState.payload.sessions['1']).git?.root;
          const finderContext = fileExplorerSyncSessionContext('1');
          showSessionRenameDialog('1', 0, '@repo');
          const renameValue = document.querySelector('.session-rename-input')?.value || '';
          closeSessionRenameDialog();
          renderPaneTabStrips();
          refreshTabberPanels();
          await wait(() => document.querySelector('.pane-tab[data-pane-tab="1"] .tab-inline-detail')
            ?.textContent.includes('Stage only the 29 tracked changes'), {description: 'pane tab receives the window description'});
          const paneTab = document.querySelector('.pane-tab[data-pane-tab="1"] .tab-inline-detail')?.textContent.trim() || '';
          const advancedDescription = paneTab.startsWith('[AI summary]');
          const tab = document.querySelector('.pane-tab[data-pane-tab="1"]');
          const {left, bottom} = tab.getBoundingClientRect();
          autoApproveStates.set('1', {agent_windows: [{kind: 'codex', window_index: 0, state: 'working',
            pane_target: '%repo', pid: 123, transcript: '/workspace/session.jsonl', session_id: 'fixture-session',
            status_observed_at: Date.now() / 1000}]});
          tab.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: left, clientY: bottom}));
          const descriptionAction = document.querySelector('.session-context-menu .tab-action-description');
          const paneInfoIcon = descriptionAction?.querySelector('.context-menu-icon svg')?.outerHTML || '';
          const menuDescription = descriptionAction?.textContent.trim() || '';
          descriptionAction.click();
          const popover = document.querySelector('.tab-description-popover');
          await wait(() => getComputedStyle(popover).opacity === '1', {description: 'Details opening transition settles'});
          const readDetail = (popover) => ({
            title: popover.querySelector('.popover-subtitle-text')?.textContent.trim() || '',
            transcript: popover.textContent.includes('/workspace/session.jsonl'),
            labels: [...popover.querySelectorAll('.popover-label')].map(label => label.textContent),
            text: popover.textContent,
            header: popover.firstElementChild,
            rect: popover.getBoundingClientRect().toJSON(),
          });
          const initialDetail = readDetail(popover);
          const windowMetadata = transcriptMetadataState.payload.sessions['1'].window_metadata[0];
          windowMetadata.description = '[AI summary] A newer summary arrived';
          autoApproveStates.set('1', {agent_windows: []});
          refreshPaneTabSessionPopovers(['1']);
          renderPaneTabStrips({renderAttached: false});
          await frame();
          const heldDetail = readDetail(popover);
          closeOtherSessionPopovers(null, {force: true});
          tab.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: left, clientY: bottom}));
          document.querySelector('.session-context-menu .tab-action-description').click();
          const reopenedPopover = document.querySelector('.tab-description-popover');
          const reopenedDetail = readDetail(reopenedPopover);
          const copyValues = [];
          const originalWrite = navigator.clipboard.writeText;
          navigator.clipboard.writeText = async value => { copyValues.push(value); };
          try {
            for (const button of reopenedPopover.querySelectorAll('[data-copy-path="/repo"]')) button.click();
          } finally {
            navigator.clipboard.writeText = originalWrite;
          }
          const stayedOpenOnCopy = reopenedPopover.isConnected && reopenedPopover.classList.contains('popover-open');
          closeOtherSessionPopovers(null, {force: true});
          windowMetadata.description = description;
          closeSessionContextMenu();
          const inactiveTabberDetails = () => {
            const row = document.querySelector('#panel-__tabber__ .file-tree-row[data-tabber-session="1"][data-tabber-window="1"]');
            if (!row) throw new Error('Inactive Tabber row is missing');
            const activeBefore = visualActivePaneItem();
            row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 50, clientY: 100}));
            const action = document.querySelector('.session-context-menu button.tab-action-description');
            const menu = action?.textContent.trim() || '';
            action?.click();
            const detail = document.querySelector('.tab-description-popover');
            const text = detail?.textContent || '';
            const title = detail?.querySelector('.popover-subtitle-text')?.textContent.trim() || '';
            const sameTab = activeBefore === visualActivePaneItem();
            document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
            return {menu, title, sameTab, closed: !detail?.isConnected,
              leaked: text.includes('feature/tabber') || text.includes('/repo') || text.includes('yo7110')};
          };
          refreshTabberPanels();
          const advancedInactive = inactiveTabberDetails();
          advancedControl.click();
          await wait(() => !tabberIsAdvanced(), {description: 'Normal Tabber'});
          refreshTabberPanels();
          await frame();
          const row = document.querySelector('#panel-__tabber__ .file-tree-row[data-tabber-session="1"][data-tabber-window="0"]');
          if (!row) throw new Error('Normal Tabber row for window 0 is missing');
          const dirty = row.querySelector('.tabber-repo-status .file-tree-repo-dirty');
          row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 50, clientY: 100}));
          const rowAction = document.querySelector('.session-context-menu .tab-action-description');
          const rowMenu = rowAction?.textContent.trim() || '';
          const rowInfoIcon = rowAction?.querySelector('.context-menu-icon svg')?.outerHTML || '';
          rowAction?.click();
          const rowDetail = document.querySelector('.session-popover.popover-open .popover-subtitle-text')?.textContent.trim() || '';
          const rowCopyPath = document.querySelector('.tab-description-popover [data-copy-path="/repo"]')?.dataset.copyPath;
          closeOtherSessionPopovers(null, {force: true});
          closeSessionContextMenu();
          const unknownRow = document.querySelector('#panel-__tabber__ .file-tree-row[data-tabber-session="1"][data-tabber-window="1"]');
          if (!unknownRow) throw new Error('Normal Tabber row for window 1 is missing');
          const normalInactive = inactiveTabberDetails();
          const oldPath = '/repo';
          const newPath = '/workspace/parser-toolkits__610-pythonic-negative__ABC-3425';
          pane.current_path = newPath;
          const staleGraph = transcriptMetadataState.payload.sessions['1'].work_graph;
          delete staleGraph.tmux_panes.pane.project_path;
          staleGraph.path_observations.observation = {...staleGraph.path_observations.observation, source: 'pane-cwd', path: oldPath};
          staleGraph.path_observations.observation2 = {...staleGraph.path_observations.observation2, source: 'actor-cwd'};
          const afterMove = sessionTabWorkSummary('1', transcriptMetadataState.payload.sessions['1'], {windowIndex: 0});
          const movedMenu = tabMenuDetailText('1', transcriptMetadataState.payload.sessions['1'], {windowIndex: 0});
          done({
            paneTab,
            primaryRepo,
            projectMeta,
            finderContext,
            advancedInactive,
            normalInactive,
            unknownBadge: Boolean(unknownRow.querySelector('.tabber-repo-status')),
            menuDescription,
            initialDetail: initialDetail.title,
            initialTranscript: initialDetail.transcript,
            initialLabels: initialDetail.labels,
            initialDetailText: initialDetail.text,
            heldDetail: heldDetail.title,
            stableDetail: heldDetail.text === initialDetail.text && heldDetail.header === initialDetail.header,
            detailTextChanged: heldDetail.text !== initialDetail.text,
            detailHeaderReplaced: heldDetail.header !== initialDetail.header,
            initialDetailRect: initialDetail.rect,
            heldDetailRect: heldDetail.rect,
            reopenedDetail: reopenedDetail.title,
            reopenedTranscript: reopenedDetail.transcript,
            reopenedDetailText: reopenedDetail.text,
            copyValues,
            stayedOpenOnCopy,
            rowMenu,
            rowInfoIcon,
            paneInfoIcon,
            rowDetail,
            rowCopyPath,
            movedMenu,
            movedPath: afterMove.selectedPath,
            renameValue,
            advancedDescription,
            tabberDescription: row.querySelector('.tabber-normal-description')?.textContent.trim() || '',
            branch: row.querySelector('.tabber-repo-status .file-tree-repo-branch')?.textContent.trim() || '',
            markers: [...row.querySelectorAll('.tabber-repo-status .file-tree-repo-meta > span')].map(node => node.textContent),
            dirtyColor: dirty ? getComputedStyle(dirty).color : '',
            rowTitle: row.dataset.tabberTitle || '',
          });
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in result, result
    assert result["paneTab"] == "Stage only the 29 tracked changes after verification", result
    assert result["primaryRepo"] == "/repo", result
    assert result["projectMeta"] == "/repo", result
    assert result["finderContext"] == {"repository": "/repo", "cwd": "/repo"}, result
    assert not result["unknownBadge"], result
    for detail in (result["advancedInactive"], result["normalInactive"]):
        assert "Inspect the inactive window" in detail["menu"], detail
        assert detail["title"] == "Inspect the inactive window", detail
        assert detail["sameTab"] and detail["closed"] and not detail["leaked"], detail
    assert result["menuDescription"].startswith(f"More desc: 1 — {result['paneTab']}"), result
    assert result["initialDetail"] == result["heldDetail"] == result["paneTab"], result
    assert result["stableDetail"], result
    assert result["initialDetailRect"] == result["heldDetailRect"], (result["initialDetailRect"], result["heldDetailRect"])
    assert result["initialTranscript"] and not result["reopenedTranscript"], result
    assert "state" not in result["initialLabels"] and "agent" not in result["initialLabels"], result
    labels = result["initialLabels"]
    assert labels[labels.index("Transcript") + 1] in {"path", "worktree"}, result
    assert result["reopenedDetailText"].count("feature/tabber") == 1, result
    assert result["initialDetailText"].count("A distinct commit subject") == 1, result
    assert result["reopenedDetailText"].count("A distinct commit subject") == 1, result
    assert result["copyValues"] == ["/repo"] and result["stayedOpenOnCopy"], result
    assert result["reopenedDetail"] == "A newer summary arrived", result
    assert "feature/tabber" in result["menuDescription"] and "feature/other" in result["menuDescription"], result
    assert "/repo" in result["menuDescription"] and "/repo/other" in result["menuDescription"], result
    assert "yo7110" not in result["menuDescription"] and "yo7110" not in result["rowTitle"], result
    assert result["rowMenu"] == result["menuDescription"], result
    assert result["rowInfoIcon"] and result["rowInfoIcon"] == result["paneInfoIcon"], result
    assert result["rowDetail"] == result["paneTab"], result
    assert result["rowCopyPath"] == "/repo", result
    assert result["movedPath"] == "/workspace/parser-toolkits__610-pythonic-negative__ABC-3425", result
    assert "feature/tabber" not in result["movedMenu"] and "feature/other" in result["movedMenu"], result
    assert result["renameValue"] == "[AI summary] Stage only the 29 tracked changes after verification", result
    assert result["advancedDescription"] is False, result
    assert result["tabberDescription"] == "[AI summary] Stage only the 29 tracked changes after verification", result
    assert result["branch"] == "⎇ feature/tabber", result
    assert result["markers"] == ["↑2", "↓1", "●3"], result
    assert result["dirtyColor"] and result["dirtyColor"] != "rgb(0, 0, 0)", result
    assert "feature/tabber" in result["rowTitle"] and "/repo" in result["rowTitle"], result


def test_dockview_tabber_normal_shows_recency_for_agent_and_bash_windows(browser, tmp_path):
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=tabber,1&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:1",
        sessions=["1"],
    )
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          if (tabberIsAdvanced()) document.querySelector('[data-tabber-advanced]').click();
          await window.__yomuxTestWaitFor(() => !tabberIsAdvanced(), {description: 'Normal Tabber'});
          const base = transcriptMetadataState.payload.sessions['1'];
          const basePane = base.panes[0];
          transcriptMetadataState.payload.sessions['1'] = {
            ...base,
            panes: [
              {...basePane, window: '0', window_index: 0, pane: '0', pane_index: 0, window_name: 'codex', process_label: 'codex', command: 'codex', active: true, window_active: true},
              {...basePane, window: '1', window_index: 1, pane: '0', pane_index: 0, window_name: 'bash', process_label: 'bash', command: 'bash', active: true, window_active: false},
            ],
            window_metadata: [{window_index: 0, window_id: '@ai', description: 'AI screen'}, {window_index: 1, window_id: '@shell', description: 'Shell'}],
          };
          const now = Date.now() / 1000;
          const aiActivity = now - 60;
          const shellActivity = now - 30 * 60;
          tabberActivityPayload = {
            ...tabberActivityPayload,
            activity: {'1:0': {active_recency_ts: aiActivity, last_output_ts: aiActivity}, '1:1': {active_recency_ts: shellActivity, last_output_ts: shellActivity}},
            agents: [{session: '1', window: '0', agent_kind: 'codex', sort_ts: aiActivity, last_used_ts: aiActivity}],
          };
          tabberActivityState.loaded = true;
          setFileExplorerTreeDateMode('relative', 'tabber');
          refreshTabberPanels();
          await frame();
          const rows = [...document.querySelectorAll('#panel-__tabber__ .file-tree-row[data-tabber-type="normal"]')];
          const dates = rows.map(row => {
            const cell = row.querySelector('.file-tree-date');
            const rect = cell.getBoundingClientRect();
            return {label: row.querySelector('.tabber-normal-description')?.textContent.trim(), primary: row.querySelector('.tabber-normal-primary')?.textContent.trim(), text: cell.textContent.trim(), hidden: cell.hidden, width: rect.width, display: getComputedStyle(cell).display};
          });
          const newestFirst = aiActivity > shellActivity && dates[0]?.label === 'AI screen' && dates[1]?.label === 'Shell';
          tabberActivityPayload = {...tabberActivityPayload, activity: {}, agents: []};
          autoApproveStates.set('1', {agent_windows: []});
          refreshTabberPanels();
          await frame();
          const undated = [...document.querySelectorAll('#panel-__tabber__ .file-tree-row[data-tabber-type="normal"]')]
            .map(row => ({primary: row.querySelector('.tabber-normal-primary')?.textContent.trim(), date: row.querySelector('.file-tree-date')?.textContent.trim()}));
          done({rows: rows.length, labels: dates.map(date => date.label), dates, newestFirst, undated});
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in result, result
    assert result["rows"] == 2 and result["labels"] == ["AI screen", "Shell"], result
    assert result["newestFirst"] is True, result
    assert "0:codex" in result["dates"][0]["primary"] and "MAIN" in result["dates"][0]["primary"], result
    assert "1:bash" in result["dates"][1]["primary"] and "MAIN" in result["dates"][1]["primary"], result
    assert result["dates"][0]["text"] != result["dates"][1]["text"], result
    assert all(date["text"] and not date["hidden"] and date["width"] > 0 and date["display"] != "none" for date in result["dates"]), result
    assert all(token in row["primary"] for row, token in zip(result["undated"], ["0:codex", "1:bash"]))
    assert all("MAIN" in row["primary"] and not row["date"] for row in result["undated"]), result


@pytest.mark.parametrize("mode", ["normal", "advanced"])
def test_tabber_idle_conversation_dates_ignore_repaint_and_observation(browser, tmp_path, mode):
    load_dockview_runtime_boot_fixture(browser, tmp_path,
        "?sessions=tabber,1&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:1", sessions=["1"])
    wait_for_dockview(browser, min_tabs=2)
    result = browser.execute_script("""
      setTabberMode(arguments[0]);
      const info=transcriptMetadataState.payload.sessions['1'], now=Date.now()/1000;
      info.panes=[{...info.panes[0],window:'0',window_index:0,window_name:'codex',command:'codex',active:true,window_active:true}];
      tabberActivityPayload={activity:{'1:0':{active_recency_ts:now-7200,last_output_ts:now-7200}},agents:[]};
      autoApproveStates.set('1',{agent_windows:[{kind:'codex',window_index:0,state:'idle',status_observed_at:now}]});
      setFileExplorerTreeDateMode('relative','tabber');
      const date=()=>document.querySelector('#panel-__tabber__ .file-tree-row[data-tabber-session="1"] .file-tree-date')?.textContent.trim()||'';
      refreshTabberPanels();const before=date();
      tabberActivityPayload.activity['1:0'].last_output_ts=now;
      refreshTabberPanels();const repaint=date();
      tabberActivityPayload.activity['1:0'].active_recency_ts=0;
      refreshTabberPanels();const unavailable=date();
      tabberActivityPayload.activity['1:0'].active_recency_ts=now-60;
      tabberActivityPayload.activity['1:0'].last_user_input_ts=now-60;
      refreshTabberPanels();const input=date();
      return {before,repaint,unavailable,input};
    """, mode)
    assert result == {"before": "2 hours ago", "repaint": "2 hours ago", "unavailable": "", "input": "1 min ago"}, result


@pytest.mark.parametrize('reorder_phase', ['pointermove', 'animation-frame'])
@pytest.mark.parametrize('target_kind', ['selector', 'panel'])
def test_native_click_retains_semantic_target_after_hover_reorders_rows(browser, tmp_path, reorder_phase, target_kind):
    load_dockview_runtime_boot_fixture(browser, tmp_path, '?sessions=one&layout=left&tabs=left:one', sessions=['one'])
    browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': 0, 'y': 0, 'button': 'none'})
    browser.execute_script("""
      const host = document.createElement('div');
      host.id = 'native-pointer-reorder-fixture';
      host.style.cssText = 'position:fixed;left:100px;top:100px;width:300px;z-index:2147483647;background:white';
      host.innerHTML = '<div id="native-pointer-target" data-click-row="target">requested row</div>'
        + '<div data-click-row="other">other row</div>';
      for (const row of host.children) row.style.cssText = 'height:40px;width:300px';
      const target = host.firstElementChild;
      window.__nativePointerReorder = {phase:arguments[0], reordered:false, presses:[]};
      host.addEventListener('pointermove', () => {
        if (window.__nativePointerReorder.reordered) return;
        window.__nativePointerReorder.reordered = true;
        const reorder = () => host.appendChild(target);
        if (window.__nativePointerReorder.phase === 'animation-frame') requestAnimationFrame(reorder);
        else reorder();
      });
      host.addEventListener('pointerdown', event => {
        window.__nativePointerReorder.presses.push({
          row:event.target.closest('[data-click-row]')?.dataset.clickRow,
          trusted:event.isTrusted,
        });
      });
      document.body.appendChild(host);
    """, reorder_phase)
    try:
        if target_kind == 'panel':
            click_visible_panel(browser, 'native-pointer-target')
        else:
            click_visible_selector(browser, '#native-pointer-target')
        state = browser.execute_script('return window.__nativePointerReorder')
        assert state['reordered'], state
        assert state['presses'] == [{'row': 'target', 'trusted': True}], state
    finally:
        browser.execute_script("document.getElementById('native-pointer-reorder-fixture')?.remove(); delete window.__nativePointerReorder;")


def test_dockview_tabber_native_click_selects_numbered_sessions(browser, tmp_path):
    sessions = ["16006", "16007", "16008"]
    load_dockview_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=tabber,16006,16007,16008&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:16006",
        sessions=sessions,
    )
    wait_for_dockview(browser, min_tabs=2)
    roster = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const advanced = document.querySelector('[data-tabber-advanced]');
          if (advanced?.checked) {
            advanced.click();
            await window.__yomuxTestWaitFor(() => !tabberIsAdvanced(), {description: 'Normal Tabber mode'});
          }
          await refreshSessionMetadata();
          await openTabberActivityOverview();
          await Promise.all([loadAutoStatuses.request, tabberActivityState.request]);
          await window.__yomuxTestWaitFor(() => document.querySelectorAll('#panel-__tabber__ .file-tree-row[data-tabber-type="normal"]').length > 0,
            {description: 'Normal Tabber rows'}).catch(() => false);
          done({
            mode: tabberMode,
            sessions: [...visibleSessions],
            rows: [...document.querySelectorAll('#panel-__tabber__ .file-tree-row[data-tabber-type]')].map(row => ({
              type: row.dataset.tabberType,
              session: row.dataset.tabberSession,
              paneItem: row.dataset.tabberPaneItem,
              path: row.dataset.path,
              visible: row.getBoundingClientRect().width > 0 && row.getBoundingClientRect().height > 0,
            })),
          });
        })().catch(error => done({error: String(error)}));
        """
    )
    assert "error" not in roster, roster
    assert all(any(row["paneItem"] == session for row in roster["rows"]) for session in sessions), roster
    wait = WebDriverWait(browser, 8)
    for session in ("16007", "16008", "16006"):
        selector = f'#panel-__tabber__ .file-tree-row[data-tabber-type="normal"][data-tabber-pane-item="{session}"]'
        click_visible_selector(browser, selector)
        wait.until(lambda driver: driver.execute_script(
            "return tabberNormalSelections.length === 1 && tabberNormalSelections[0] === arguments[0]"
            " && activePaneItems().filter(isTmuxSession).join(',') === arguments[0]"
            " && Boolean(panelNodes.get(arguments[0])?.querySelector('.xterm'))",
            session,
        ))
    selector = '#panel-__tabber__ .file-tree-row[data-tabber-type="normal"][data-tabber-pane-item="16006"]'
    click_visible_selector(browser, selector)
    wait.until(lambda driver: driver.execute_script(
        "return tabberNormalSelections.length === 0 && !activePaneItems().some(isTmuxSession)"
    ))
