import html
import json

from tests.browser_helpers.browser_layout import *  # noqa: F401,F403
from tests.browser_helpers.browser_layout import _reset_browser_state  # noqa: F401
from tests.browser_helpers.browser_console import assert_only_expected_browser_network_error
from tests.browser_helpers.browser_console import assert_only_expected_browser_warning
from tests.browser_helpers.browser_console import read_browser_console_log
from tests.browser_helpers.native_keyboard import native_editor_modifier, native_logical_key
from tests.browser_helpers.native_pointer import _cdp_click_point
from tests.browser_helpers.editor_mount import mount_html_split, mount_split_file, wait_for_html_preview  # noqa: F401
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.actions.wheel_input import ScrollOrigin
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from urllib.parse import parse_qs, quote, urlparse
from tests.helpers.timing_budget import assert_timing


def _frame_identity_diagnostics(browser, item, phase='capture', *, enable=False):
    return browser.execute_script("""
      const [item, phase, enable] = arguments;
      let state = window.__htmlFrameDiagnosticState;
      if (!state && !enable) return null;
      if (!state) {
        state = window.__htmlFrameDiagnosticState = {
          frameIds: new WeakMap(), documentIds: new WeakMap(), documentsByFrame: new WeakMap(),
          loads: new WeakMap(), attached: new WeakSet(),
          nextFrameId: 1, nextDocumentId: 1, events: [],
        };
        window.__captureHtmlFrameIdentityDiagnostic = (targetItem, targetPhase) => {
          const targetPanel = panelNodes.get(targetItem);
          const targetFrame = targetPanel?.querySelector('.file-editor-html-preview');
          const targetPane = targetFrame?.parentElement;
          const document = targetFrame?.contentDocument;
          const currentFrame = htmlEditorPreviewFrame(targetPanel);
          const frames = [...(targetPanel?.querySelectorAll('.file-editor-html-preview') || [])];
          const id = (map, value, next) => {
            if (!value) return null;
            if (!map.has(value)) map.set(value, state[next]++);
            return map.get(value);
          };
          if (targetFrame && !state.attached.has(targetFrame)) {
            state.loads.set(targetFrame, 0);
            state.attached.add(targetFrame);
            targetFrame.addEventListener('load', () => state.loads.set(targetFrame, state.loads.get(targetFrame) + 1));
          }
          const rect = targetFrame?.getBoundingClientRect();
          const describeFrame = frame => {
            const frameDocument = frame.contentDocument, frameRect = frame.getBoundingClientRect();
            const previousDocument = state.documentsByFrame.get(frame);
            const documentGeneration = previousDocument
              ? previousDocument.generation + Number(previousDocument.document !== frameDocument)
              : Number(Boolean(frameDocument));
            state.documentsByFrame.set(frame, {document: frameDocument, generation: documentGeneration});
            if (!state.attached.has(frame)) {
              state.loads.set(frame, 0);
              state.attached.add(frame);
              frame.addEventListener('load', () => state.loads.set(frame, state.loads.get(frame) + 1));
            }
            return {
              frameId: id(state.frameIds, frame, 'nextFrameId'),
              documentId: id(state.documentIds, frameDocument, 'nextDocumentId'),
              documentGeneration, loadGeneration: state.loads.get(frame),
              sourceLength: frame._htmlPreviewSource?.length ?? null,
              staged: frame.parentElement?._htmlStagedFrame === frame, current: currentFrame === frame,
              rect: {x: frameRect.x, y: frameRect.y, top: frameRect.top, right: frameRect.right,
                bottom: frameRect.bottom, left: frameRect.left, width: frameRect.width, height: frameRect.height},
            };
          };
          const sample = {
            phase: targetPhase,
            mode: targetPanel && fileEditorPanelMode(targetPanel),
            frameId: id(state.frameIds, targetFrame, 'nextFrameId'),
            documentId: id(state.documentIds, document, 'nextDocumentId'),
            loadGeneration: targetFrame ? (state.loads.get(targetFrame) || 0) : null,
            sourceLength: targetFrame?._htmlPreviewSource?.length ?? null,
            staged: Boolean(targetFrame && targetPane?._htmlStagedFrame === targetFrame),
            current: Boolean(targetFrame && htmlEditorPreviewFrame(targetPanel) === targetFrame),
            toolbar: (() => {
              const toolbar = targetPanel?.querySelector('.file-editor-toolbar');
              const undo = toolbar?.querySelector('[data-editor-undo]');
              const box = toolbar?.getBoundingClientRect();
              return toolbar && {hidden: toolbar.hidden, undoHidden: Boolean(undo?.hidden),
                undoDisabled: Boolean(undo?.disabled), rect: box && {top: box.top, bottom: box.bottom, height: box.height}};
            })(),
            rect: rect && {x: rect.x, y: rect.y, top: rect.top, right: rect.right,
              bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height},
            frames: frames.map(describeFrame),
          };
          state.events.push(sample);
          if (state.events.length > 40) state.events.splice(0, state.events.length - 40);
          return sample;
        };
      }
      return window.__captureHtmlFrameIdentityDiagnostic(item, phase);
    """, item, phase, enable)


@pytest.mark.required_browser
def test_markdown_viewedit_and_textedit_mirror_selections(browser, tmp_path):
    source = '# Heading\n\nalpha **beta** gamma\n\nNext &amp; end'
    item = mount_split_file(browser, tmp_path, source, '/home/test/split.md', 'markdown')
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return Boolean(panel?._pmView && panel._cmView);
    """, item))
    start, point = browser.execute_script("""
      const rich = panelNodes.get(arguments[0])._pmView;
      let start;
      rich.state.doc.descendants((node, position) => {
        if (node.isText && node.text === 'beta') start = position;
      });
      const box = rich.coordsAtPos(start);
      return [start, {x: box.left + 1, y: (box.bottom + box.top) / 2}];
    """, item)
    _cdp_click_point(browser, point)
    wait.until(lambda driver: driver.execute_script("""
      const rich = panelNodes.get(arguments[0])._pmView;
      return rich.hasFocus() && rich.state.selection.empty && rich.state.selection.from === arguments[1];
    """, item, start))
    for _ in range(4):
        native_logical_key(browser, "ArrowRight", ["shift"], commands=["moveRightAndModifySelection"])
    selected = wait.until(lambda driver: driver.execute_script("""
      const rich = panelNodes.get(arguments[0])._pmView;
      return rich.state.selection.to === arguments[1] + 4 &&
        rich.state.doc.textBetween(rich.state.selection.from, rich.state.selection.to);
    """, item, start))
    assert selected == 'beta'
    wait.until(lambda driver: driver.execute_script("""
      const { _cmView: text, _pmView: rich } = panelNodes.get(arguments[0]);
      const mark = text.scrollDOM.querySelector('.split-editor-selection')?.getBoundingClientRect();
      const selected = rich.state.doc.textBetween(rich.state.selection.from, rich.state.selection.to);
      return rich.hasFocus() && selected === 'beta' && mark &&
        Math.abs(mark.left - text.coordsAtPos(arguments[1]).left) < 2 &&
        Math.abs(mark.right - text.coordsAtPos(arguments[1] + 4).left) < 2;
    """, item, source.index('beta')), 'ViewEdit bold text must map to its exact source spelling')
    browser.execute_script("""
      const text = panelNodes.get(arguments[0])._cmView;
      text.focus();
      text.dispatch({selection: {anchor: arguments[1]}});
    """, item, source.index('&amp;') + 1)
    native_logical_key(browser, "ArrowRight", ["shift"], commands=["moveRightAndModifySelection"])
    wait.until(lambda driver: driver.execute_script("""
      const { _cmView: text, _pmView: rich } = panelNodes.get(arguments[0]);
      return text.hasFocus && text.state.selection.main.to === arguments[1] &&
        rich.dom.querySelector('.split-editor-selection')?.textContent === '&' &&
        !text.scrollDOM.querySelector('.split-editor-selection');
    """, item, source.index('&amp;') + 2), 'Selecting inside the source entity must highlight its rendered glyph')
    browser.execute_script("""
      const text = panelNodes.get(arguments[0])._cmView;
      text.dispatch({selection: {anchor: arguments[1], head: arguments[1] + 2}});
    """, item, source.index('**beta'))
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !panel.querySelector('.split-editor-selection') && panel._cmView.state.doc.toString() === arguments[1];
    """, item, source), 'Markdown delimiters alone must clear the old highlight')


@pytest.mark.parametrize('follow_global', [True, False])
@pytest.mark.parametrize(('theme', 'scheme', 'token_color', 'background'), [
    ('dark', 'dracula', 'rgb(255, 121, 198)', 'rgb(40, 42, 54)'),
    ('light', 'github-light-cream', 'rgb(17, 99, 41)', 'rgb(255, 246, 223)'),
    ('light', 'solarized-light-paper', 'rgb(38, 139, 210)', 'rgb(247, 239, 216)'),
], ids=['dracula', 'github-cream', 'solarized-paper'])
def test_editor_color_scheme_updates_open_html_textedit(browser, tmp_path, follow_global, theme, scheme, token_color, background):
    item = mount_html_split(browser, tmp_path, '<h1 style="color: tomato">Example</h1>')
    wait = WebDriverWait(browser, 8)
    browser.execute_async_script("""
      const [item, followGlobal, theme, done] = arguments;
      setGlobalThemeMode(theme).then(() => {
        setFileEditorThemeMode(followGlobal ? editorThemeInheritMode : configuredEditorSchemeForMode(theme === 'dark'));
        const slots = emptyLayoutSlots();
        slots.left = paneStateWithTabs([item], item);
        slots.right = paneStateWithTabs([prefsItemId], prefsItemId);
        slots[layoutTreeKey] = splitNode('row', leafNode('left'), leafNode('right'), 50);
        applyLayoutSlots(slots, {focusSession: prefsItemId, forceFull: true});
        done(true);
      }, error => done(String(error)));
    """, item, follow_global, theme)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel?._cmView && !!htmlSplitPreviewFrame(panel)?.contentDocument.querySelector('h1');
    """, item))
    palette = """
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      const token = [...view.contentDOM.querySelectorAll('span')].find(node => node.textContent === 'h1');
      const frame = htmlSplitPreviewFrame(panel), heading = frame?.contentDocument.querySelector('h1');
      return {scheme: activeEditorScheme().id, token: token && getComputedStyle(token).color,
        background: getComputedStyle(view.dom).backgroundColor, heading: heading && getComputedStyle(heading).color,
        sameView: view === window.__schemeTestView, sameFrame: frame === window.__schemeTestFrame};
    """
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      window.__schemeTestView = panel._cmView;
      window.__schemeTestFrame = htmlSplitPreviewFrame(panel);
    """, item)
    before = browser.execute_script(palette, item)
    assert before['token'] and before['token'] != token_color, before
    browser.find_element(By.CSS_SELECTOR, '[data-preferences-search]').send_keys('c')
    setting = f'editor_{theme}_color_scheme'
    selector = f'[data-setting-path="appearance.{setting}"]'
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, selector))
    select_current_value(browser, selector, scheme)
    wait.until(lambda driver: driver.execute_script("""
      return activeEditorScheme().id === arguments[1] &&
        window.__settingsPayload?.settings?.appearance?.[arguments[0]] === arguments[1];
    """, setting, scheme))
    after = browser.execute_script(palette, item)
    assert after == {'scheme': scheme, 'token': token_color, 'background': background,
                     'heading': before['heading'], 'sameView': True, 'sameFrame': True}, after


def test_html_editor_hides_theme_button_in_each_mode(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<body style="background:salmon"><p>HTML colors</p>')
    wait = WebDriverWait(browser, 6)
    transitions = (('split', None), ('edit', 'preview'), ('split', 'preview'), ('preview', 'edit'))
    for mode, toggle in transitions:
        if toggle:
            wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, f'[data-editor-mode="{toggle}"]')).click()
        state = wait.until(lambda driver: driver.execute_script("""
          const [item, mode] = arguments;
          const panel = panelNodes.get(item);
          if (!panel || fileEditorPanelMode(panel) !== mode) return false;
          const button = panel.querySelector('.file-editor-theme-panel');
          return {hidden: button.hidden, visible: Boolean(button.getClientRects().length)};
        """, item, mode))
        assert state == {'hidden': True, 'visible': False}, (mode, state)
    wait.until(lambda driver: driver.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      const body = frame?._htmlPreviewDocument?.body;
      return body && frame.contentWindow.getComputedStyle(body).backgroundColor === 'rgb(250, 128, 114)';
    """, item))


def test_html_split_updates_before_canonical_source_commit(browser, tmp_path, record_property):
    source = '<!doctype html><p id="sample">Text</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel?._cmView && !!panel.querySelector('iframe')?.contentDocument?.querySelector('#sample');
    """, item))
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      view.focus();
      view.dispatch({selection: {anchor: view.state.doc.toString().indexOf('</p>')}});
      window.__originalHtmlCommit = commitCodeMirrorSource;
      commitCodeMirrorSource = () => false;
      view.contentDOM.addEventListener('keydown', () => { window.__htmlInputAt = performance.now(); }, {once: true});
    """, item)
    try:
        native_logical_key(browser, 'x')
        result = browser.execute_async_script("""
          const [item, done] = arguments, panel = panelNodes.get(item);
          window.__yomuxTestWaitFor(() => {
            const frame = panel.querySelector('iframe');
            return frame?.contentDocument?.querySelector('#sample')?.textContent === 'Textx' && frame;
          }, {timeoutMs: 800}).then(frame => {
            window.__liveHtmlFrame = frame;
            done({elapsed: performance.now() - window.__htmlInputAt, canonical: fileEditorPanelState(panel).content,
              source: panel._cmView.state.doc.toString(), focus: panel._cmView.hasFocus});
          }, error => done({error: String(error)}));
        """, item)
        assert 'error' not in result, result
        assert_timing(result['elapsed'] < 800, result)
        record_property('html_preview_refresh_ms', round(result['elapsed'], 1))
        assert result['canonical'] == source and result['source'] == source.replace('Text', 'Textx') and result['focus']
    finally:
        browser.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          commitCodeMirrorSource = window.__originalHtmlCommit;
          flushCodeMirrorSource(panel, panel._cmPath);
        """, item)
    assert browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return panel.querySelector('iframe') === window.__liveHtmlFrame &&
        fileEditorPanelState(panel).content === panel._cmView.state.doc.toString();
    """, item)


def test_html_split_clicking_body_reveals_the_start_of_the_preview(browser, tmp_path):
    source = ('<!doctype html>\n'
              '<style>section{min-height:800px} body{margin:0}</style>\n'
              '<body>\n<header>YOmux HTML Example</header>\n'
              '<section>Workspace overview</section>\n'
              '<section id=share>YO!Share: Invite a guest</section>\n</body>')
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 6)
    wheel = wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      const share = frame?.contentDocument.querySelector('#share');
      if (!panel?._cmView || !share) return false;
      const box = frame.getBoundingClientRect();
      return {x: box.left + box.width / 2, y: box.top + box.height / 2,
        deltaY: share.getBoundingClientRect().top};
    """, item))
    for attempt in range(2):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseWheel', 'deltaX': 0, **wheel})
        wait.until(lambda driver: driver.execute_script("""
          const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
          return frame.contentDocument.querySelector('header').getBoundingClientRect().bottom < 0;
        """, item))
        offset = source.index('<body>') + 2
        point = browser.execute_script("""
          const cm = panelNodes.get(arguments[0])._cmView, rect = cm.coordsAtPos(arguments[1]);
          const point = {x: rect.left + .1, y: (rect.top + rect.bottom) / 2};
          return cm.contentDOM.contains(document.elementFromPoint(point.x,point.y)) && point;
        """, item, offset)
        assert point, 'The body tag must stay visible in TextEdit while Preview is scrolled'
        _cdp_click_point(browser, point)
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
          const view = panel._cmView, doc = frame.contentDocument;
          const caret = panel.querySelector('.html-split-caret');
          return view.hasFocus && view.state.selection.main.head === arguments[1] &&
            doc.scrollingElement.scrollTop === 0 && !caret?.hidden && !!caret;
        """, item, offset), f'Click {attempt + 1} on <body> should reveal the beginning of the rendered document')


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'observed-scroll'])
def test_html_split_syncs_rendered_scroll_and_source_caret(browser, tmp_path, sandbox_events):
    source = '\n'.join([
        '<!doctype html><style>section { height: 500px; padding: 12px }</style>',
        '<section id="first">First</section>',
        '<!--', *(['unrendered comment line'] * 95), '-->',
        '<section id="second">Second &amp; <strong>nested text</strong></section>',
        '<section id="third">Third</section>',
        '<section id="fourth">Fourth</section>',
        *[f'<div>Tail {number}</div>' for number in range(60)],
    ])
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel?._cmView && !!panel.querySelector('iframe')?.contentDocument?.querySelector('#second');
    """, item))
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      const offset = view.state.doc.toString().indexOf('nested text') + 3;
      view.focus();
      view.dispatch({selection: {anchor: offset}, effects: panel._cmApi.EditorView.scrollIntoView(offset, {y: 'center'})});
    """, item)

    def caret_matches(driver, offset):
        return driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = panel.querySelector('iframe');
      const target = frame.contentDocument.querySelector('#second strong'), frameRect = frame.getBoundingClientRect();
      const mark = panel.querySelector('.html-split-caret');
      if (!mark || mark.hidden) return false;
      const range = frame.contentDocument.createRange(), text = target.firstChild;
      range.setStart(text, arguments[1]);
      range.collapse(true);
      const position = range.getBoundingClientRect(), caret = mark.getBoundingClientRect();
      return position.top >= 0 && position.bottom <= frameRect.height &&
        Math.abs(caret.left - frameRect.left - position.left) < 3 &&
        Math.abs(caret.top - frameRect.top - position.top) < 3;
    """, item, offset)

    wait.until(lambda driver: caret_matches(driver, 3))

    def alignment(driver):
        return driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      return {source: view.coordsAtPos(view.state.selection.main.head).top,
        preview: panel.querySelector('.html-split-caret').getBoundingClientRect().top};
    """, item)

    # The preview follows the source caret on a later frame, which a loaded host can delay.
    try:
        wait.until(lambda driver: abs(alignment(driver)['source'] - alignment(driver)['preview']) < 20)
    except TimeoutException as error:
        raise AssertionError(alignment(browser)) from error
    native_logical_key(browser, 'ArrowRight')
    wait.until(lambda driver: caret_matches(driver, 4))
    wheel = browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('iframe');
      const doc = frame.contentDocument, scroller = doc.scrollingElement, section = doc.querySelector('#third');
      const bounds = frame.getBoundingClientRect();
      return {x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2,
        deltaY: section.getBoundingClientRect().top - scroller.clientHeight / 2};
    """, item)
    browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseWheel', 'deltaX': 0, **wheel})
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      const frame = htmlSplitPreviewFrame(panel);
      const sourceLine = view.state.doc.lineAt(view.state.doc.toString().indexOf('<section id="third">')).number;
      return document.activeElement !== frame &&
        Math.abs(sourcePositionForEditorScroll(view, .5).line - sourceLine) < 2;
    """, item))
    editor_wheel = browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView, scroller = view.scrollDOM;
      const offset = view.state.doc.toString().indexOf('<section id="fourth">');
      const bounds = scroller.getBoundingClientRect();
      return {x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2,
        deltaY: view.lineBlockAt(offset).top - scroller.scrollTop - scroller.clientHeight / 2 + 1};
    """, item)
    browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseWheel', 'deltaX': 0, **editor_wheel})
    reverse = {}

    def reverse_aligned(driver):
        reverse.update(driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), view = panel._cmView;
          const frame = htmlSplitPreviewFrame(panel), doc = frame.contentDocument;
          const source = view.state.doc, editorLine = sourcePositionForEditorScroll(view, .5).line;
          const third = source.lineAt(source.toString().indexOf('<section id="third">')).number;
          const renderedBlocks = doc.querySelectorAll('#third, #fourth, #fourth ~ div');
          const index = Math.floor(editorLine) - third;
          const before = renderedBlocks[index]?.getBoundingClientRect().top;
          const after = renderedBlocks[index + 1]?.getBoundingClientRect().top;
          return {editorLine, third, caretUnchanged: view.state.selection.main.head === source.toString().indexOf('nested text') + 4,
            error: before + (after - before) * (editorLine % 1) - doc.scrollingElement.clientHeight / 2};
        """, item))
        return reverse['caretUnchanged'] and reverse['editorLine'] >= reverse['third'] + 0.5 and (
            reverse['error'] is not None and abs(reverse['error']) < 3
        )

    try:
        wait.until(reverse_aligned, 'TextEdit wheel did not move the same semantic position to the ViewEdit midpoint')
    except TimeoutException as error:
        raise TimeoutException(f'{error.msg}; last reverse sample: {reverse!r}') from error
    assert browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('iframe');
      return frame.getAttribute('sandbox') === 'allow-same-origin' &&
        frame.contentDocument.querySelector('#second strong').textContent === 'nested text';
    """, item)


def test_html_split_caret_tracks_and_clips_to_authored_scroll_container(browser, tmp_path):
    source = ('<div style="height:145px"></div>\n'
              '<div id=scroll style="height:100px;overflow:auto"><div style="height:55px"></div>'
              '<p id=target style="margin:0">Scrollable text</p><div style="height:300px"></div></div>'
              '<div style="height:900px"></div>')
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      if (!frame || !panel._cmView) return false;
      panel._cmView.focus();
      panel._cmView.dispatch({selection: {anchor: arguments[1]}});
      return panel._cmView.hasFocus;
    """, item, source.index('Scrollable text') + 3))
    for scroll, visible in [(0, True), (20, True), (100, False), (0, True)]:
        browser.execute_script("""
          htmlSplitPreviewFrame(panelNodes.get(arguments[0])).contentDocument
            .getElementById('scroll').scrollTop = arguments[1];
        """, item, scroll)
        wait.until(lambda driver: driver.execute_script("""
          const [item, visible] = arguments;
          const panel = panelNodes.get(item), frame = htmlSplitPreviewFrame(panel);
          const marker = panel.querySelector('.html-split-caret');
          if (!visible) return !!marker?.hidden;
          const target = frame.contentDocument.getElementById('target');
          return !!marker && !marker.hidden && panel._cmView.hasFocus &&
            Math.abs(marker.getBoundingClientRect().top - frame.getBoundingClientRect().top
              - target.getBoundingClientRect().top) < 4;
        """, item, visible), f'Caret did not follow authored scrollTop {scroll}')
        if not visible:
            top = browser.execute_script("""
              const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
              const before = frame.contentDocument.scrollingElement.scrollTop;
              const view = panel._cmView;
              view.dispatch({selection: {anchor: view.state.selection.main.head + 1}});
              return before;
            """, item)
            browser.execute_async_script("const done = arguments[0]; requestAnimationFrame(() => requestAnimationFrame(done));")
            assert browser.execute_script("""
              const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
              return frame.contentDocument.scrollingElement.scrollTop === arguments[1] &&
                panel.querySelector('.html-split-caret')?.hidden;
            """, item, top)


def test_html_split_caret_stays_at_entity_boundary_until_semicolon(browser, tmp_path):
    source = '<p id=entity>&copy;abcd</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      if (!frame || !panel._cmView) return false;
      panel._cmView.focus();
      panel._cmView.dispatch({selection: {anchor: arguments[1]}});
      return panel._cmView.hasFocus;
    """, item, source.index('&copy;')))
    for index, rendered_offset in enumerate([0, 0, 0, 0, 0, 0, 1, 2]):
        if index:
            native_logical_key(browser, 'ArrowRight')
        wait.until(lambda driver: driver.execute_script("""
          const [item, renderedOffset] = arguments;
          const panel = panelNodes.get(item), frame = htmlSplitPreviewFrame(panel), doc = frame.contentDocument;
          const marker = panel.querySelector('.html-split-caret');
          const range = doc.createRange();
          range.setStart(doc.getElementById('entity').firstChild, renderedOffset);
          range.collapse(true);
          return !!marker && !marker.hidden && Math.abs(marker.getBoundingClientRect().left
            - frame.getBoundingClientRect().left - range.getBoundingClientRect().left) < 3;
        """, item, rendered_offset), f'HTML caret jumped at source offset {index}')


def test_html_split_caret_follows_text_after_table(browser, tmp_path):
    source = '\n'.join([
        '<!doctype html>',
        '<table><div>Moved before the table</div><tr><td id="cell">In the table</td></tr></table>',
        '<template><h2>Inactive heading</h2><div>Inactive div</div></template>',
        '<h2 id="after">After the table</h2>',
        '<div>Trailing div</div>',
    ])
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      return !!panel._cmView && frame?._htmlPreviewDocument.querySelector('#cell')?.closest('tbody') != null;
    """, item))
    def caret_matches(driver, target, text, offset):
        return driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
          const marker = panel.querySelector('.html-split-caret'), doc = frame?._htmlPreviewDocument;
          const node = doc?.getElementById(arguments[1]).firstChild;
          if (!marker || marker.hidden || node?.data !== arguments[2]) return false;
          const range = doc.createRange();
          range.setStart(node, arguments[3]);
          range.collapse(true);
          const expected = range.getBoundingClientRect(), iframe = frame.getBoundingClientRect();
          const actual = marker.getBoundingClientRect();
          return Math.abs(actual.left - iframe.left - expected.left) < 3 &&
            Math.abs(actual.top - iframe.top - expected.top) < 3;
        """, item, target, text, offset)

    for target, text in [('after', 'After the table'), ('cell', 'In the table'), ('after', 'After the table')]:
        browser.execute_script("""
          const view = panelNodes.get(arguments[0])._cmView;
          view.focus();
          view.dispatch({selection: {anchor: view.state.doc.toString().indexOf(arguments[1]) + 2}});
        """, item, text)
        native_logical_key(browser, 'ArrowRight')
        wait.until(lambda driver: caret_matches(driver, target, text, 3), f'HTML preview caret did not follow to {target}')
    native_logical_key(browser, 'x')
    wait.until(lambda driver: caret_matches(driver, 'after', 'Aftxer the table', 4),
               'HTML preview caret did not resume following after the iframe refreshed')


@pytest.mark.parametrize(
    'opening,closing',
    [('<HTML>', '</HTML>'), ('<html><body>', '</body></html>'), ('<!doctype html>', '')],
    ids=['implicit-body', 'explicit-body', 'no-html-tag'],
)
def test_html_split_caret_follows_plain_text_behind_table(browser, tmp_path, opening, closing):
    source = '\n'.join([
        opening, '', '  Hello world', '  <h1>blah title</h1>',
        '  <table border=1>', '    <tr>', '      <td>hey</td>',
        '      <td>ho</td>', '    </tr>', '    <tr>', '      <td>hey</td>',
        '      <td>huuuo</td>', '      jesus', '    </tr>', '  </table>',
        'Refresh', 'Branch: after the table', '    <br/>', '  <hr>', closing,
    ])
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel._cmView && !!htmlSplitPreviewFrame(panel);
    """, item))
    browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      const source = view.state.doc.toString();
      view.focus();
      view.dispatch({selection: {anchor: source.indexOf('Refresh') - 1}});
    """, item)
    for offset in range(3):
        native_logical_key(browser, 'ArrowRight')
        wait.until(lambda driver: driver.execute_script("""
          const [item, offset] = arguments, panel = panelNodes.get(item);
          const frame = htmlSplitPreviewFrame(panel), doc = frame._htmlPreviewDocument;
          const node = Array.from(doc.body.childNodes).find(node => node.nodeType === 3 && node.data.includes('Refresh'));
          const marker = panel.querySelector('.html-split-caret');
          if (node?.previousElementSibling?.localName !== 'table' || !marker || marker.hidden) return false;
          const range = doc.createRange();
          range.setStart(node, node.data.indexOf('Refresh') + offset);
          range.collapse(true);
          const expected = range.getBoundingClientRect(), iframe = frame.getBoundingClientRect();
          const actual = marker.getBoundingClientRect();
          return Math.abs(actual.left - iframe.left - expected.left) < 3 &&
            Math.abs(actual.top - iframe.top - expected.top) < 3;
        """, item, offset), f'HTML preview caret did not follow plain text after the table at offset {offset}')


def test_html_split_mock_caret_stays_at_hidden_comment(browser, tmp_path):
    source = '\n'.join([
        '<!doctype html>',
        '<p id="inline">Before<!-- inline comment -->After</p>',
        '<hr>',
        '<!--', *(['hidden source'] * 100), 'end of hidden source', '-->',
        '<p id="next">Next visible text</p>',
        '<!-- trailing comment -->',
    ])
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel._cmView && !!htmlSplitPreviewFrame(panel);
    """, item))
    for text, target, expected_offset in [
        ('inline comment', 'inline', 0),
        ('end of hidden source', 'next', 0),
        ('trailing comment', 'next', len('Next visible text')),
        ('After', 'inline', 1),
    ]:
        browser.execute_script("""
          const panel = panelNodes.get(arguments[0]), view = panel._cmView;
          const anchor = view.state.doc.toString().indexOf(arguments[1]);
          view.focus();
          view.dispatch({selection: {anchor}, effects: panel._cmApi.EditorView.scrollIntoView(anchor, {y: 'center'})});
        """, item, text)
        native_logical_key(browser, 'ArrowRight')
        wait.until(lambda driver: driver.execute_script("""
          const [item, target, offset] = arguments, panel = panelNodes.get(item);
          const frame = htmlSplitPreviewFrame(panel), doc = frame._htmlPreviewDocument;
          const marker = panel.querySelector('.html-split-caret');
          if (!marker || marker.hidden) return false;
          const range = doc.createRange();
          range.setStart(doc.getElementById(target).lastChild, offset);
          range.collapse(true);
          const expected = range.getBoundingClientRect(), iframe = frame.getBoundingClientRect();
          const actual = marker.getBoundingClientRect();
          return Math.abs(actual.left - iframe.left - expected.left) < 3 &&
            Math.abs(actual.top - iframe.top - expected.top) < 3;
        """, item, target, expected_offset), f'HTML mock caret did not follow position in {text}')


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'observed-hover'])
def test_html_preview_link_popup_opens_new_tab(browser, tmp_path, sandbox_events):
    wait = WebDriverWait(browser, 10)
    target_page = serve_repo_fixture_page('html-preview-link-target.html', '<p id="destination">Destination</p>')
    url = fixture_page_url(target_page, '#destination')
    source = '<p><a style="font:12px/1 sans-serif" href="' + html.escape(url, quote=True) + '"><strong>Example link</strong></a></p>'
    item = mount_split_file(browser, tmp_path, source, '/home/test/links.html', 'xml', sandbox_events=sandbox_events, mode='preview')
    frame_element = wait_for_html_preview(browser, item, 'strong', require_links=True)
    frame_before = _frame_identity_diagnostics(browser, item, 'before-link-hit-test', enable=True)
    point = wait.until(lambda driver: driver.execute_script("""
      const [item, expectedFrame] = arguments;
      window.__captureHtmlFrameIdentityDiagnostic?.(item, 'before-hit-test');
      const frame = htmlEditorPreviewFrame(panelNodes.get(item));
      if (frame !== expectedFrame) return false;
      const link = frame?.contentDocument?.querySelector('strong');
      if (!link) return false;
      link.addEventListener('pointerover', () => { window.__htmlLinkEntered = performance.now(); }, {once: true});
      const inner = link.getBoundingClientRect(), outer = frame.getBoundingClientRect();
      return {x: outer.x + inner.x + inner.width / 2, y: outer.y + inner.bottom - 1,
        linkTop: outer.y + inner.top, linkBottom: outer.y + inner.bottom};
    """, item, frame_element))
    pointer = {axis: point[axis] for axis in ('x', 'y')}
    browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseMoved', **pointer})
    _frame_identity_diagnostics(browser, item, 'after-pointer-move')
    try:
        popup = wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.viewedit-link-tooltip a'))
    except TimeoutException as error:
        raise TimeoutException(f'{error.msg}; frame identity diagnostics: '
                               f'{_frame_identity_diagnostics(browser, item, "popup-timeout")!r}') from error
    assert popup.text == url, (popup.text, frame_before, _frame_identity_diagnostics(browser, item, 'popup-text'))
    assert popup.get_dom_attribute('target') == '_blank', (frame_before, _frame_identity_diagnostics(browser, item, 'popup-target'))
    assert browser.execute_script('return performance.now() - window.__htmlLinkEntered') >= 1500, (
        frame_before, _frame_identity_diagnostics(browser, item, 'popup-delay'))
    assert browser.execute_script("return panelNodes.get(arguments[0]).querySelector('iframe').getAttribute('sandbox')", item) == 'allow-same-origin', (
        frame_before, _frame_identity_diagnostics(browser, item, 'popup-sandbox'))
    handles = set(browser.window_handles)
    original = browser.current_window_handle
    try:
        popup_box = browser.execute_script('return arguments[0].parentElement.getBoundingClientRect().toJSON()', popup)
        below = popup_box['top'] >= point['y']
        gap = popup_box['top'] - point['linkBottom'] if below else point['linkTop'] - popup_box['bottom']
        assert gap <= 2, (point, popup_box, gap)
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': 'mouseMoved', 'x': point['x'] + 2,
            'y': popup_box['top'] + 2 if below else popup_box['bottom'] - 2,
        })
        _frame_identity_diagnostics(browser, item, 'after-popup-path-hover')
        assert browser.find_elements(By.CSS_SELECTOR, '.viewedit-link-tooltip a'), (
            'Popup closed on the path from its link', frame_before,
            _frame_identity_diagnostics(browser, item, 'popup-path-assertion'))
        ActionChains(browser).move_to_element(popup).pause(0.4).click().perform()
        frame_after_popup_click = _frame_identity_diagnostics(browser, item, 'after-popup-click')
        try:
            added = wait.until(lambda driver: set(driver.window_handles) - handles)
        except TimeoutException as error:
            raise TimeoutException(f'{error.msg}; frame identities before/after popup click: '
                                   f'{frame_before!r}, {frame_after_popup_click!r}') from error
        browser.switch_to.window(added.pop())
        try:
            wait.until(lambda driver: driver.current_url == url)
        except TimeoutException as error:
            raise TimeoutException(f'{error.msg}; frame identities before/after popup click: '
                                   f'{frame_before!r}, {frame_after_popup_click!r}') from error
        assert browser.find_element(By.ID, 'destination').text == 'Destination', (
            frame_before, frame_after_popup_click)
        assert browser.execute_script('return window.opener === null'), (
            frame_before, frame_after_popup_click)
    finally:
        for handle in set(browser.window_handles) - handles:
            browser.switch_to.window(handle)
            browser.close()
        browser.switch_to.window(original)
    if not sandbox_events:
        _cdp_click_point(browser, pointer)
        assert set(browser.window_handles) == handles
        assert browser.execute_script("""
          const frame = panelNodes.get(arguments[0]).querySelector('iframe');
          return frame.contentDocument.URL === 'about:srcdoc' &&
            frame.contentDocument.querySelector('a').target === '_blank';
        """, item), 'A direct click must leave the sandboxed editor document in place'
        diagnostics = [entry for entry in read_browser_console_log(browser) if entry['level'] in {'WARNING', 'SEVERE'}]
        assert len(diagnostics) == 1 and diagnostics[0]['source'] == 'security' and diagnostics[0]['message'] == (
            f"about:srcdoc - Blocked opening '{url}' in a new window because the request was made in a sandboxed "
            "frame whose 'allow-popups' permission is not set."
        ), diagnostics
        return
    for phase in ('mousePressed', 'mouseReleased'):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': phase, 'button': 'right', 'clickCount': 1, **pointer,
        })
    menu = wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.link-context-menu'))
    assert [button.text for button in menu.find_elements(By.TAG_NAME, 'button')] == [
        'Open URL in a new tab', 'Copy URL',
    ]


def test_preview_frame_shared_chrome_keeps_html_and_pdf_height_policies(browser, tmp_path):
    css = app_css()
    page = tmp_path / "preview-frame-sizing.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><style>
        #host {{ display:flex; width:900px; height:600px; }}
        </style></head><body class="theme-dark editor-theme-dark"><div id="host"><iframe id="html" class="file-editor-html-preview"></iframe><iframe id="pdf" class="file-editor-pdf-preview"></iframe></div></body></html>""",
    )
    metrics = browser.execute_script(
        """const get = id => { const node = document.getElementById(id); const style = getComputedStyle(node); return {display: style.display, flex: style.flex, width: style.width, border: style.borderTopWidth, background: style.backgroundColor, colorScheme: style.colorScheme, minHeight: style.minHeight, height: style.height}; }; return {html: get('html'), pdf: get('pdf')};"""
    )
    for key in ("display", "flex", "width", "border", "background", "colorScheme"):
        assert metrics["html"][key] == metrics["pdf"][key], metrics
    assert metrics["html"]["minHeight"] == "0px", metrics
    assert metrics["pdf"]["minHeight"] == "0px", metrics
    assert metrics["html"]["height"] == metrics["pdf"]["height"] == "600px", metrics

def test_diff_added_active_line_uses_same_fill_as_neighbor(browser, tmp_path):
    css = app_css()
    page = tmp_path / "diff-active-line-fill.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style>
        <style>
        body {{ margin: 0; padding: 20px; background: #0f1115; color: #dfe6ef; }}
        .file-editor-diff-codemirror {{ width: 520px; background: var(--editor-scheme-bg); }}
        .cm-editor {{ background: var(--editor-scheme-bg); }}
        .cm-content {{ padding: 0; }}
        .cm-line {{ display: block; min-height: 22px; line-height: 22px; padding-inline: 8px; }}
        .cm-editor .cm-activeLine {{ background-color: rgba(255, 255, 255, 0.04); }}
        </style></head>
        <body class="theme-dark editor-theme-dark">
          <div id="host" class="file-editor-codemirror-panel file-editor-diff-codemirror">
            <div class="cm-editor"><div class="cm-content">
              <div id="added-a" class="cm-line cm-insertedLine">added one</div>
              <div id="added-active" class="cm-line cm-insertedLine cm-activeLine">added <span id="added-match" class="cm-searchMatch">active</span></div>
              <div id="added-selected" class="cm-line cm-insertedLine">added <span id="selected-match" class="cm-searchMatch cm-searchMatch-selected">selected</span></div>
              <div id="plain-active" class="cm-line cm-activeLine">plain active</div>
            </div></div>
          </div>
        </body></html>""",
    )
    metrics = browser.execute_script(
        """
        const {probePaint} = window.__yomuxTestHelpers;
        function bg(selector) {
          return getComputedStyle(document.querySelector(selector)).backgroundColor;
        }
        const dark = {
          added: bg('#added-a'),
          activeAdded: bg('#added-active'),
          plainActive: bg('#plain-active'),
          matchBg: bg('#added-match'),
          matchColor: getComputedStyle(document.querySelector('#added-match')).color,
          matchShadow: getComputedStyle(document.querySelector('#added-match')).boxShadow,
          selectedBg: bg('#selected-match'),
          selectedShadow: getComputedStyle(document.querySelector('#selected-match')).boxShadow,
          addToken: getComputedStyle(document.querySelector('#host')).getPropertyValue('--diff-add-line-bg').trim(),
          removeToken: getComputedStyle(document.querySelector('#host')).getPropertyValue('--diff-remove-line-bg').trim(),
          expectedAdded: probePaint('background-color:var(--diff-add-line-bg)', document.querySelector('#host')).background,
          expectedMatchColor: probePaint('color:var(--diff-search-match-fg)', document.querySelector('#host')).color,
        };
        document.body.classList.remove('editor-theme-dark');
        document.body.classList.add('editor-theme-light');
        const light = {
          added: bg('#added-a'),
          activeAdded: bg('#added-active'),
          matchBg: bg('#added-match'),
          matchColor: getComputedStyle(document.querySelector('#added-match')).color,
          matchShadow: getComputedStyle(document.querySelector('#added-match')).boxShadow,
          selectedBg: bg('#selected-match'),
          addToken: getComputedStyle(document.querySelector('#host')).getPropertyValue('--diff-add-line-bg').trim(),
          expectedAdded: probePaint('background-color:var(--diff-add-line-bg)', document.querySelector('#host')).background,
          expectedMatchColor: probePaint('color:var(--diff-search-match-fg)', document.querySelector('#host')).color,
        };
        return {dark, light};
        """
    )
    for theme in ("dark", "light"):
        assert metrics[theme]["added"] == metrics[theme]["expectedAdded"], f"missing added-line paint: {metrics}"
    assert metrics["dark"]["added"] == metrics["dark"]["activeAdded"], metrics
    assert metrics["dark"]["plainActive"] in ("rgba(0, 0, 0, 0)", "transparent"), metrics
    assert metrics["dark"]["matchBg"] != metrics["dark"]["added"], metrics
    assert metrics["dark"]["matchColor"] == metrics["dark"]["expectedMatchColor"], metrics
    assert metrics["dark"]["matchShadow"] != "none", metrics
    assert metrics["dark"]["selectedBg"] != metrics["dark"]["added"], metrics
    assert metrics["dark"]["selectedShadow"] != "none", metrics
    assert "transparent" not in metrics["dark"]["addToken"], metrics
    assert "transparent" not in metrics["dark"]["removeToken"], metrics
    assert metrics["light"]["added"] == metrics["light"]["activeAdded"], metrics
    assert metrics["light"]["matchBg"] != metrics["light"]["added"], metrics
    assert metrics["light"]["matchColor"] == metrics["light"]["expectedMatchColor"], metrics
    assert metrics["light"]["matchShadow"] != "none", metrics
    assert metrics["light"]["selectedBg"] != metrics["light"]["added"], metrics
    assert metrics["light"]["addToken"] == "#bfeac8", metrics


def test_added_diff_line_gate_rejects_missing_line_background(browser, tmp_path, monkeypatch):
    css = app_css()
    monkeypatch.setitem(globals(), "app_css", lambda: css + "\n.file-editor-diff-codemirror .cm-editor .cm-line.cm-insertedLine { background-color: transparent !important; }")
    with pytest.raises(AssertionError, match="missing added-line paint"):
        test_diff_added_active_line_uses_same_fill_as_neighbor(browser, tmp_path)


def test_readme_diff_waits_for_payload_before_building_codemirror(browser, tmp_path):
    css = app_css()
    bundle_uri = fixture_asset_url("static", "codemirror.js")
    strings = dict(app_english_strings())
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "strings": {"en": strings},
            "codeMirrorAssetUrl": bundle_uri,
        },
        separators=(",", ":"),
    )
    path = str(REPO_ROOT / "README.md")
    original = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
    original_lines = original.splitlines(keepends=True)
    original_lines[0] = original_lines[0].rstrip("\n") + " -- YOmux Deterministic test-only README diff line.\n"
    current = "".join(original_lines)
    diff = "diff --git a/README.md b/README.md\n" + "".join(difflib.unified_diff(
        original.splitlines(keepends=True),
        current.splitlines(keepends=True),
        fromfile="a/README.md",
        tofile="b/README.md",
    ))
    payload = json.dumps(
        {
            "diff": diff,
            "original": original,
            "working": current,
            "repo": str(REPO_ROOT),
            "relative_path": "README.md",
            "from_ref": "HEAD",
            "to_ref": "current",
            "untracked": False,
            "working_missing": False,
        },
        separators=(",", ":"),
    )
    page = tmp_path / "readme-diff-race.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><script src="{bundle_uri}"></script>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #ffffff; }}
        #mount {{ width: 920px; height: 640px; }}
        .file-editor-panel {{ width: 920px; height: 640px; }}
        .file-editor-codemirror-panel {{ height: 100%; }}
        </style></head>
        <body class="theme-light theme-resolved-light editor-theme-light">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>
            window.__readmeDiffPayload = {payload};
            window.__readmeDiffErrors = [];
            window.addEventListener('error', event => window.__readmeDiffErrors.push(event.message || String(event.error || event)));
            window.addEventListener('unhandledrejection', event => window.__readmeDiffErrors.push(String(event.reason || event)));
            function jsonResponse(payload) {{
              const text = JSON.stringify(payload);
              return Promise.resolve({{ok: true, status: 200, headers: {{get: () => 'application/json'}}, json: async () => payload, text: async () => text}});
            }}
            window.fetch = async input => {{
              const url = new URL(String(input), 'https://localhost');
              if (url.pathname === '/api/fs/diff') {{
                window.__readmeDiffRequest = url.search;
                return new Promise(resolve => {{
                  window.__resolveReadmeDiffFetch = () => resolve(jsonResponse(window.__readmeDiffPayload));
                }});
              }}
              return jsonResponse({{}});
            }};
          </script>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__readmeDiffReady = (async () => {{
              const path = {json.dumps(path)};
              const current = {json.dumps(current).replace("</script", "<\\/script")};
              const item = fileEditorItemFor(path);
              setFileState(path, {{
                kind: 'text',
                content: current,
                original: current,
                dirty: false,
                language: 'markdown',
                gitRoot: {json.dumps(str(REPO_ROOT))},
                gitTracked: true,
                gitHasHistory: true,
                gitHistory: [{{sha: 'HEAD'}}],
                diffLoaded: false,
                diffUnavailable: false,
                diff: '',
                diffOriginal: '',
              }});
              setFileEditorViewMode(path, 'diff', item);
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.id = 'readme-diff-panel';
              panel.classList.add('active-pane');
              panelNodes.set(item, panel);
              document.getElementById('mount').append(panel);
              const {{frame}} = window.__yomuxTestHelpers;
              const waitFor = window.__yomuxTestWaitFor;
              renderFileEditorPanel(panel, item);
              await waitFor(() => window.__resolveReadmeDiffFetch);
              await frame();
              await frame();
              const modeWhilePayloadUnresolved = panel._cmMode || '';
              const textWhilePayloadUnresolved = panel._cmView?.state?.doc?.toString?.() || '';
              window.__resolveReadmeDiffFetch();
              const diffLoadedWait = await waitFor(() => fileState.get(path)?.diffLoaded === true);
              const modeBeforeDiffBuildRelease = panel._cmMode || '';
              const finalWait = await waitFor(
                () => panel._cmMode === 'diff' && panel._cmView?.state?.doc?.toString?.().includes('Deterministic test-only README diff line.'),
                {{timeoutMs: 15000, description: 'README diff CodeMirror payload build'}}
              );
              const finalText = panel._cmView?.state?.doc?.toString?.() || '';
              panel._cmView.dispatch({{selection: {{anchor: 3}}}});
              const state = fileState.get(path) || {{}};
              return {{
                modeWhilePayloadUnresolved,
                textWhilePayloadUnresolved,
                diffLoadedWait,
                finalWait,
                modeBeforeDiffBuildRelease,
                finalMode: panel._cmMode || '',
                finalTextLength: finalText.length,
                expectedTextLength: current.length,
                deletedRows: panel.querySelectorAll('.cm-deletedLine').length,
                diffLoaded: state.diffLoaded === true,
                diffLoading: state.diffLoading === true,
                diffUnavailable: state.diffUnavailable === true,
                diffLength: String(state.diff || '').length,
                originalLength: String(state.diffOriginal || '').length,
                viewMode: editorViewModeFor(path, item),
                panelItems: filePanelItemsForPath(path),
                panelConnected: panel.isConnected === true,
                apiHasMergeView: Boolean(window.YOmuxCodeMirror?.MergeView),
                apiHasUnifiedMergeView: Boolean(window.YOmuxCodeMirror?.unifiedMergeView),
                plainFallback: panel._cmPlainFallback === true,
                statusText: panel.querySelector('.file-editor-status-message')?.textContent || '',
                cursor: panel.querySelector('.file-editor-cursor-status')?.textContent,
                request: window.__readmeDiffRequest || '',
                errors: window.__readmeDiffErrors,
              }};
            }})();
          </script>
        </body></html>""",
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        window.__readmeDiffReady.then(done, error => done({error: String(error), errors: window.__readmeDiffErrors || []}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["modeWhilePayloadUnresolved"] != "edit", metrics
    assert "Deterministic test-only README diff line." not in metrics["textWhilePayloadUnresolved"], metrics
    assert metrics["finalMode"] == "diff", json.dumps(metrics, sort_keys=True)
    assert metrics["finalTextLength"] == metrics["expectedTextLength"], metrics
    assert metrics["cursor"] == "1:4", metrics
    assert metrics["deletedRows"] > 0, metrics
    assert metrics["plainFallback"] is False, metrics
    assert "from=HEAD" in metrics["request"] and "to=current" in metrics["request"], metrics
    assert metrics["errors"] == [], metrics


def test_editor_diff_button_waits_for_clean_payload_before_showing_refs(browser, tmp_path):
    css = app_css()
    bundle_uri = fixture_asset_url("static", "codemirror.js")
    strings = dict(app_english_strings())
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "strings": {"en": strings},
            "codeMirrorAssetUrl": bundle_uri,
        },
        separators=(",", ":"),
    )
    path = "/home/test/repo/clean.md"
    content = "clean file\nunchanged line\n"
    payload = json.dumps(
        {
            "diff": "",
            "original": content,
            "working": content,
            "repo": "/home/test/repo",
            "relative_path": "clean.md",
            "from_ref": "HEAD",
            "to_ref": "current",
            "untracked": False,
            "working_missing": False,
        },
        separators=(",", ":"),
    )
    page = tmp_path / "clean-diff-button-race.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><script src="{bundle_uri}"></script>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #ffffff; }}
        #mount {{ width: 920px; height: 520px; }}
        .file-editor-panel {{ width: 920px; height: 520px; }}
        .file-editor-codemirror-panel {{ height: 100%; }}
        </style></head>
        <body class="theme-light theme-resolved-light editor-theme-light">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>
            window.__cleanDiffPayload = {payload};
            window.__cleanDiffErrors = [];
            window.addEventListener('error', event => window.__cleanDiffErrors.push(event.message || String(event.error || event)));
            window.addEventListener('unhandledrejection', event => window.__cleanDiffErrors.push(String(event.reason || event)));
            function jsonResponse(payload) {{
              const text = JSON.stringify(payload);
              return Promise.resolve({{ok: true, status: 200, headers: {{get: () => 'application/json'}}, json: async () => payload, text: async () => text}});
            }}
            window.fetch = async input => {{
              const url = new URL(String(input), 'https://localhost');
              if (url.pathname === '/api/fs/diff') {{
                window.__cleanDiffRequest = url.search;
                return new Promise(resolve => {{
                  window.__resolveCleanDiffFetch = () => resolve(jsonResponse(window.__cleanDiffPayload));
                }});
              }}
              return jsonResponse({{}});
            }};
          </script>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__cleanDiffReady = (async () => {{
              const path = {json.dumps(path)};
              const content = {json.dumps(content)};
              const item = fileEditorItemFor(path);
              setFileState(path, {{
                kind: 'text',
                content,
                original: content,
                dirty: false,
                language: 'markdown',
                gitRoot: '/home/test/repo',
                gitTracked: true,
                gitHasHistory: true,
                gitHistory: [
                  {{ref: 'HEAD', short: 'HEAD', subject: 'current file'}},
                  {{ref: 'abc123def456', short: 'abc123d', subject: 'create file'}}
                ],
                diffLoaded: false,
                diffUnavailable: false,
                diff: '',
                diffOriginal: '',
              }});
              setFileEditorViewMode(path, 'edit', item);
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.id = 'clean-diff-panel';
              panel.classList.add('active-pane');
              panelNodes.set(item, panel);
              document.getElementById('mount').append(panel);
              const {{frame}} = window.__yomuxTestHelpers;
              const waitFor = window.__yomuxTestWaitFor;
              const snapshot = () => {{
                const button = panel.querySelector('.file-editor-diff-panel');
                const refs = panel.querySelector('.file-editor-diff-ref-panel');
                const refInputs = Array.from(refs?.querySelectorAll('.diff-ref-input') || []).map(input => input.value || '');
                const state = fileState.get(path) || {{}};
                return {{
                  viewMode: editorViewModeFor(path, item),
                  cmMode: panel._cmMode || '',
                  buttonHidden: button?.hidden === true,
                  buttonDisabled: button?.disabled === true,
                  buttonTitle: button?.title || '',
                  refsHidden: refs?.hidden === true,
                  refsVisible: refs?.hidden === false,
                  refsText: refs?.textContent || '',
                  refInputs,
                  diffLoaded: state.diffLoaded === true,
                  diffLoading: state.diffLoading === true,
                  diffUnavailable: state.diffUnavailable === true,
                  diffLength: String(state.diff || '').length,
                }};
              }};
              renderFileEditorPanel(panel, item);
              await waitFor(() => panel._cmMode === 'edit' && panel.querySelector('.file-editor-diff-panel')?.hidden === false);
              const beforeClick = snapshot();
              panel.querySelector('.file-editor-diff-panel').click();
              await waitFor(() => window.__resolveCleanDiffFetch && fileState.get(path)?.diffLoading === true);
              await frame();
              await frame();
              const whileUnresolved = snapshot();
              window.__resolveCleanDiffFetch();
              await waitFor(() => fileState.get(path)?.diffLoaded === true && fileState.get(path)?.diffLoading === false && editorViewModeFor(path, item) === 'diff');
              await frame();
              await frame();
              const afterCleanDiff = snapshot();
              return {{
                beforeClick,
                whileUnresolved,
                afterCleanDiff,
                request: window.__cleanDiffRequest || '',
                errors: window.__cleanDiffErrors,
              }};
            }})();
          </script>
        </body></html>""",
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        window.__cleanDiffReady.then(done, error => done({error: String(error), errors: window.__cleanDiffErrors || []}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["beforeClick"]["viewMode"] == "edit", metrics
    assert metrics["beforeClick"]["buttonHidden"] is False, metrics
    assert metrics["beforeClick"]["refsHidden"] is True, metrics
    assert metrics["whileUnresolved"]["viewMode"] == "edit", metrics
    assert metrics["whileUnresolved"]["buttonHidden"] is False, metrics
    assert metrics["whileUnresolved"]["buttonDisabled"] is True, metrics
    assert metrics["whileUnresolved"]["buttonTitle"] == "Loading diff", metrics
    assert metrics["whileUnresolved"]["refsHidden"] is True, metrics
    assert metrics["whileUnresolved"]["refsVisible"] is False, metrics
    assert metrics["afterCleanDiff"]["viewMode"] == "diff", metrics
    assert metrics["afterCleanDiff"]["cmMode"] == "diff", metrics
    assert metrics["afterCleanDiff"]["buttonHidden"] is False, metrics
    assert metrics["afterCleanDiff"]["refsHidden"] is False, metrics
    assert metrics["afterCleanDiff"]["refsVisible"] is True, metrics
    assert metrics["afterCleanDiff"]["refInputs"][:2] == ["HEAD", "current"], metrics
    assert metrics["afterCleanDiff"]["diffLoaded"] is True, metrics
    assert metrics["afterCleanDiff"]["diffLoading"] is False, metrics
    assert metrics["afterCleanDiff"]["diffUnavailable"] is False, metrics
    assert metrics["afterCleanDiff"]["diffLength"] == 0, metrics
    assert "from=HEAD" in metrics["request"] and "to=current" in metrics["request"], metrics
    assert metrics["errors"] == [], metrics


def test_editor_preview_mode_hides_codemirror_only_toolbar_buttons(browser, tmp_path):
    css = app_css()
    strings = dict(app_english_strings())
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "strings": {"en": strings},
        },
        separators=(",", ":"),
    )
    page = tmp_path / "preview-toolbar.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #11151d; }}
        #mount {{ width: 920px; height: 520px; }}
        .file-editor-panel {{ width: 920px; height: 520px; }}
        </style></head>
        <body class="theme-dark editor-theme-dark">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__previewToolbarReady = (() => {{
              const path = '/home/test/repo/DONE.md';
              const item = fileEditorItemFor(path);
              setFileState(path, {{
                kind: 'text',
                content: '# Done\\n\\nSearchable preview text\\n',
                original: '# Done\\n\\nSearchable preview text\\n',
                dirty: false,
                language: 'markdown',
                externalChanged: true,
                gitRoot: '/home/test/repo',
                gitTracked: true,
                gitHasHistory: true,
                gitHistory: [{{ref: 'HEAD'}}, {{ref: 'abc123def'}}],
              }});
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.classList.add('active-pane');
              document.getElementById('mount').append(panel);
              const snapshot = mode => {{
                setFileEditorViewMode(path, mode, item);
                renderFileEditorPanel(panel, item);
                const toolbar = panel.querySelector('.file-editor-toolbar')?.getBoundingClientRect();
                const left = panel.querySelector('.file-editor-toolbar-left')?.getBoundingClientRect();
                const font = panel.querySelector('.file-editor-preview-font-panel')?.getBoundingClientRect();
                const right = panel.querySelector('.file-editor-toolbar-right')?.getBoundingClientRect();
                return {{
                  gutterHidden: panel.querySelector('.file-editor-gutter-panel')?.hidden === true,
                  wrapHidden: panel.querySelector('.file-editor-wrap-panel')?.hidden === true,
                  findHidden: panel.querySelector('.file-editor-find-panel')?.hidden === true,
                  modeHidden: panel.querySelector('.file-editor-mode-control-panel')?.hidden === true,
                  blameHidden: panel.querySelector('.file-editor-blame-panel')?.hidden === true,
                  diffHidden: panel.querySelector('.file-editor-diff-panel')?.hidden === true,
                  diffExpandHidden: panel.querySelector('.file-editor-diff-expand-panel')?.hidden === true,
                  diffRefsHidden: panel.querySelector('.file-editor-diff-ref-panel')?.hidden === true,
                  reloadHidden: panel.querySelector('.file-editor-reload-panel')?.hidden === true,
                  saveHidden: panel.querySelector('.file-editor-save-panel')?.hidden === true,
                  themeHidden: panel.querySelector('.file-editor-theme-panel')?.hidden === true,
                  previewHidden: panel.querySelector('.file-editor-preview-pane-panel')?.hidden === true,
                  fontHidden: panel.querySelector('.file-editor-preview-font-panel')?.hidden === true,
                  pathText: panel.querySelector('.file-editor-path')?.textContent || '',
                  pathTitle: panel.querySelector('.file-editor-path')?.title || '',
                  fontBetweenZones: Boolean(toolbar && left && font && right && left.right <= font.left + 1 && font.right <= right.left + 1),
                }};
              }};
              setFileEditorViewMode(path, 'edit', item);
              renderFileEditorPanel(panel, item);
              return {{
                preview: snapshot('preview'),
                split: snapshot('split'),
                edit: snapshot('edit'),
              }};
            }})();
          </script>
        </body></html>""",
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return window.__previewToolbarReady != null")
    )
    metrics = browser.execute_script("return window.__previewToolbarReady")
    assert metrics["preview"]["previewHidden"] is False, metrics
    assert metrics["preview"]["gutterHidden"] is True, metrics
    assert metrics["preview"]["wrapHidden"] is True, metrics
    assert metrics["preview"]["findHidden"] is False, metrics
    assert metrics["preview"]["modeHidden"] is False, metrics
    assert metrics["preview"]["diffExpandHidden"] is True, metrics
    assert metrics["preview"]["diffRefsHidden"] is True, metrics
    assert metrics["preview"]["themeHidden"] is False, metrics
    assert metrics["preview"]["fontHidden"] is False, metrics
    assert metrics["preview"]["pathText"] == "~/repo/DONE.md", metrics
    assert metrics["preview"]["pathTitle"] == "/home/test/repo/DONE.md", metrics
    assert metrics["preview"]["fontBetweenZones"], metrics
    assert metrics["split"]["modeHidden"] is False, metrics
    assert metrics["split"]["gutterHidden"] is False, metrics
    assert metrics["split"]["wrapHidden"] is False, metrics
    assert metrics["split"]["findHidden"] is False, metrics
    assert metrics["split"]["saveHidden"] is False, metrics


def test_markdown_preview_prosemirror_pure_view_is_visible(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/VIEW.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: '# Visible\\n\\nPreview text', original: '# Visible\\n\\nPreview text', dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel.querySelector('.prosemirror-editor')?.textContent.includes('Preview text'));
            done({
              mode: editorViewModeFor(path, item),
              hidden: panel.querySelector('.file-editor-preview-pane-panel')?.hidden === true,
              text: panel.querySelector('.prosemirror-editor')?.textContent || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["mode"] == "preview", metrics
    assert metrics["hidden"] is False, metrics
    assert "Preview text" in metrics["text"], metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_prosemirror_async_init_keeps_latest_state_and_cancels_detached_panel(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalLoader = window.loadProseMirrorApi;
          try {
            const api = await originalLoader();
            let releaseLatest = null;
            const heldLatest = new Promise(resolve => { releaseLatest = () => resolve(api); });
            window.loadProseMirrorApi = () => heldLatest;
            const path = '/home/test/yolomux.dev/ASYNC-LATEST.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: '# Old state', original: '# Old state', dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await Promise.resolve();
            setFileState(path, {kind: 'text', content: '# Latest state', original: '# Old state', dirty: true, language: 'markdown'});
            renderFileEditorPanel(panel, item);
            releaseLatest();
            await window.__yomuxTestWaitFor(() => panel._pmView?.state?.doc?.textContent === 'Latest state', {
              timeoutMs: 5000,
              description: 'latest generation after delayed ProseMirror load',
            });

            let releaseDetached = null;
            const heldDetached = new Promise(resolve => { releaseDetached = () => resolve(api); });
            window.loadProseMirrorApi = () => heldDetached;
            const detachedPath = '/home/test/yolomux.dev/ASYNC-DETACHED.md';
            const detachedItem = fileEditorItemFor(detachedPath);
            setFileState(detachedPath, {kind: 'text', content: '# Detached', original: '# Detached', dirty: false, language: 'markdown'});
            setFileEditorViewMode(detachedPath, 'preview', detachedItem);
            addFileEditorTabItem(detachedPath, detachedItem);
            const detached = createFileEditorPanel(detachedItem);
            panelNodes.set(detachedItem, detached);
            document.getElementById('grid').append(detached);
            renderFileEditorPanel(detached, detachedItem);
            await Promise.resolve();
            detached.remove();
            destroyProseMirrorPanel(detached);
            releaseDetached();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            window.loadProseMirrorApi = originalLoader;
            const latestState = fileState.get(path);
            latestState.original = latestState.content;
            latestState.dirty = false;
            done({
              latestText: panel._pmView?.state?.doc?.textContent || '',
              oldVisible: panel._pmView?.dom?.textContent?.includes('Old state') || false,
              detachedView: Boolean(detached._pmView),
              detachedError: detached._pmError || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            window.loadProseMirrorApi = originalLoader;
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["latestText"] == "Latest state" and metrics["oldVisible"] is False, metrics
    assert metrics["detachedView"] is False and metrics["detachedError"] == "", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_async_init_survives_transient_tab_detach(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalLoader = window.loadProseMirrorApi;
          try {
            const api = await originalLoader();
            let releaseLoad = null;
            const heldLoad = new Promise(resolve => { releaseLoad = () => resolve(api); });
            window.loadProseMirrorApi = () => heldLoad;
            const path = '/home/test/yolomux.dev/TAB-DETACH.md';
            const item = fileEditorItemFor(path);
            const source = '# Tab detach\\n\\nThe ViewEditor must survive a temporary Dockview detach.';
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await Promise.resolve();

            panel.remove();
            releaseLoad();
            await Promise.resolve();
            document.getElementById('grid').append(panel);

            await window.__yomuxTestWaitFor(() => panel._pmView || panel._pmError, {
              timeoutMs: 5000,
              description: 'ViewEditor after transient tab detach',
            });
            window.loadProseMirrorApi = originalLoader;
            done({
              ready: Boolean(panel._pmView),
              connected: Boolean(panel._pmView?.dom?.isConnected),
              text: panel._pmView?.state?.doc?.textContent || '',
              error: panel._pmError || '',
              state: panel.querySelector('.file-editor-preview-pane-panel')?.dataset.prosemirrorState || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            window.loadProseMirrorApi = originalLoader;
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics or metrics["error"] == "", metrics
    assert metrics["ready"] is True and metrics["connected"] is True, metrics
    assert metrics["text"] == "Tab detachThe ViewEditor must survive a temporary Dockview detach.", metrics
    assert metrics["state"] == "ready", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_async_failure_survives_transient_tab_detach(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalLoader = window.loadProseMirrorApi;
          try {
            let rejectLoad = null;
            const heldLoad = new Promise((_resolve, reject) => { rejectLoad = reject; });
            window.loadProseMirrorApi = () => heldLoad;
            const path = '/home/test/yolomux.dev/TAB-DETACH-FAILURE.md';
            const item = fileEditorItemFor(path);
            const source = '# Tab detach failure';
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await Promise.resolve();

            panel.remove();
            rejectLoad(new Error('specific transient-detach parser failure'));
            await heldLoad.catch(() => {});
            await Promise.resolve();
            document.getElementById('grid').append(panel); const previewPane = panel.querySelector('.file-editor-preview-pane-panel'); const failureNode = previewPane?.querySelector('.file-editor-prosemirror-error'); const previewGeneration = previewPane?._markdownPreviewGeneration || 0; const ensureGeneration = panel._pmEnsureGeneration || 0; renderFileEditorPanel(panel, item); renderFileEditorPanel(panel, item);
            window.loadProseMirrorApi = originalLoader;
            done({
              registered: panelNodes.get(item) === panel,
              connected: panel.isConnected,
              error: panel._pmError || '',
              status: previewPane?.dataset.prosemirrorState || '', stableFailure: previewPane?.querySelector('.file-editor-prosemirror-error') === failureNode, previewGeneration, previewGenerationAfter: previewPane?._markdownPreviewGeneration || 0, ensureGeneration, ensureGenerationAfter: panel._pmEnsureGeneration || 0,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            window.loadProseMirrorApi = originalLoader;
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["registered"] is True and metrics["connected"] is True, metrics
    assert "specific transient-detach parser failure" in metrics["error"], metrics
    assert metrics["status"] == "error" and metrics["stableFailure"] is True and metrics["previewGenerationAfter"] == metrics["previewGeneration"] and metrics["ensureGenerationAfter"] == metrics["ensureGeneration"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_async_init_cancels_closed_tab(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalLoader = window.loadProseMirrorApi;
          try {
            const api = await originalLoader();
            let releaseLoad = null;
            const heldLoad = new Promise(resolve => { releaseLoad = () => resolve(api); });
            window.loadProseMirrorApi = () => heldLoad;
            const path = '/home/test/yolomux.dev/CLOSED-TAB.md';
            const item = fileEditorItemFor(path);
            const source = '# Closed tab';
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await Promise.resolve();

            const generationBeforeClose = panel._pmEnsureGeneration || 0;
            removePanelForItem(item);
            releaseLoad();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            window.loadProseMirrorApi = originalLoader;
            done({
              registered: panelNodes.has(item),
              connected: panel.isConnected,
              ready: Boolean(panel._pmView),
              error: panel._pmError || '',
              generationBeforeClose,
              generationAfterClose: panel._pmEnsureGeneration || 0,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            window.loadProseMirrorApi = originalLoader;
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["registered"] is False and metrics["connected"] is False, metrics
    assert metrics["ready"] is False and metrics["error"] == "", metrics
    assert metrics["generationAfterClose"] > metrics["generationBeforeClose"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_codemirror_async_init_cancels_closed_tab(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalLoader = window.loadCodeMirrorApi;
          try {
            const api = await originalLoader();
            let releaseLoad = null;
            const heldLoad = new Promise(resolve => { releaseLoad = () => resolve(api); });
            window.loadCodeMirrorApi = () => heldLoad;
            const path = '/home/test/yolomux.dev/CLOSED-TAB.js';
            const item = fileEditorItemFor(path);
            const source = 'const closed = true;';
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'javascript'});
            setFileEditorViewMode(path, 'edit', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await Promise.resolve();

            const generationBeforeClose = panel._cmGeneration || 0;
            removePanelForItem(item);
            releaseLoad();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            window.loadCodeMirrorApi = originalLoader;
            done({
              registered: panelNodes.has(item),
              connected: panel.isConnected,
              ready: Boolean(panel._cmView),
              generationBeforeClose,
              generationAfterClose: panel._cmGeneration || 0,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            window.loadCodeMirrorApi = originalLoader;
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["registered"] is False and metrics["connected"] is False, metrics
    assert metrics["ready"] is False, metrics
    assert metrics["generationAfterClose"] > metrics["generationBeforeClose"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_codemirror_async_init_survives_transient_tab_detach(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalLoader = window.loadCodeMirrorApi;
          try {
            const api = await originalLoader();
            let releaseLoad = null;
            const heldLoad = new Promise(resolve => { releaseLoad = () => resolve(api); });
            window.loadCodeMirrorApi = () => heldLoad;
            const path = '/home/test/yolomux.dev/TAB-DETACH.js';
            const item = fileEditorItemFor(path);
            const source = 'const detached = true;';
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'javascript'});
            setFileEditorViewMode(path, 'edit', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await Promise.resolve();

            panel.remove();
            releaseLoad();
            await Promise.resolve();
            document.getElementById('grid').append(panel);
            await window.__yomuxTestWaitFor(() => panel._cmView, {
              timeoutMs: 5000,
              description: 'CodeMirror after transient tab detach',
            });
            window.loadCodeMirrorApi = originalLoader;
            done({
              registered: panelNodes.get(item) === panel,
              connected: panel._cmView?.dom?.isConnected === true,
              text: panel._cmView?.state?.doc?.toString() || '',
              mode: panel._cmMode || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            window.loadCodeMirrorApi = originalLoader;
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["registered"] is True and metrics["connected"] is True, metrics
    assert metrics["text"] == "const detached = true;" and metrics["mode"] == "edit", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_delayed_load_survives_real_dockview_tab_switch(browser, tmp_path):
    paths = [
        '/home/test/yolomux.dev/FIRST.md',
        '/home/test/yolomux.dev/SECOND.md',
    ]
    items = ['file:' + path for path in paths]
    encoded = [quote(item, safe='') for item in items]
    sources = [
        "# File 1\n\n" + "\n".join(f"- Large ViewEditor row {row + 1}" for row in range(1800)),
        "# File 2\n\nDockview tab content 2.",
    ]
    entries = [
        {"name": path.rsplit("/", 1)[-1], "kind": "file", "content": source, "mtime_ns": 1, "size": len(source)}
        for path, source in zip(paths, sources)
    ]
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        f"?sessions=1&layout=left&tabs=left:{encoded[0]}*,{encoded[1]}",
        sessions=["1"],
        fs_entries={"/home/test/yolomux.dev": entries},
    )
    wait_for_dockview(browser, min_tabs=2)
    # The boot tail and its initial auto-status load each call renderAutoApproveButtons. Counting
    # starts only after both have run, so a slow boot cannot land inside a measured tab switch.
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
        "return pageLoadProfileState.emitted === true && loadAutoStatuses.request === null;"))
    initialized = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const api = await loadProseMirrorApi();
            const items = arguments[0];
            for (const [index, item] of items.entries()) {
              const path = fileItemPath(item);
              const source = index === 0
                ? `# File 1\\n\\n${Array.from({length: 1800}, (_, row) => `- Large ViewEditor row ${row + 1}`).join('\\n')}`
                : '# File 2\\n\\nDockview tab content 2.';
              setFileState(path, {...fileStateFor(path), kind: 'text', content: source, original: source,
                dirty: false, language: 'markdown', size: source.length, mtime: 1});
              setFileEditorViewMode(path, 'preview', item);
              const panel = panelNodes.get(item);
              destroyProseMirrorPanel(panel);
              delete panel._pmError;
            }
            const first = panelNodes.get(items[0]);
            renderFileEditorPanel(first, items[0]);
            await window.__yomuxTestWaitFor(() => first._pmView || first._pmError, {
              timeoutMs: 5000,
              description: 'first Dockview ViewEditor',
            });
            let releaseLoad = null;
            const heldLoad = new Promise(resolve => { releaseLoad = () => resolve(api); });
            window.__dockviewOriginalProseMirrorLoader = window.loadProseMirrorApi;
            window.loadProseMirrorApi = () => heldLoad;
            window.__releaseDockviewProseMirrorLoad = releaseLoad;
            done({ready: Boolean(first._pmView), error: first._pmError || '', panels: items.map(item => panelNodes.has(item))});
          } catch (error) {
            done({failure: String(error?.stack || error)});
          }
        })();
        """,
        items,
    )
    assert "failure" not in initialized and initialized["ready"] is True, initialized
    assert initialized["error"] == "" and initialized["panels"] == [True, True], initialized

    probe = browser.execute_script(
        """
        const names = [
          'capturePaneViewState',
          'renderPanels',
          'renderPanelsDockview',
          'dockviewSyncTabShells',
          'dockviewRefreshTabs',
          'dockviewSyncMountedPanels',
          'finishPanelLayoutRender',
          'renderAutoApproveButtons',
        ];
        const counts = Object.fromEntries(names.map(name => [name, 0]));
        const originals = Object.fromEntries(names.map(name => [name, window[name]]));
        for (const name of names) {
          window[name] = (...args) => {
            counts[name] += 1;
            return originals[name](...args);
          };
        }
        window.__dockviewSwitchProbe = {
          counts,
          originals,
          reset() { for (const name of names) counts[name] = 0; },
          snapshot() { return {...counts}; },
          async settledCounts(reset = false) {
            await window.__yomuxTestWaitFor(() => !dockviewLayoutState.tabActivationPerf
              && !dockviewLayoutState.deferredTabRefreshFrame && !dockviewLayoutState.deferredTabRefreshItems.size
              && !dockviewLayoutState.deferredMetadataTabStripTimer && !dockviewLayoutState.syncQueued,
              {timeoutMs:5000,description:'Dockview activation and deferred tab publication'});
            const result = this.snapshot();
            if (reset) this.reset();
            return result;
          },
          restore() { for (const name of names) window[name] = originals[name]; },
        };
        const panel = panelNodes.get(arguments[0]);
        const preview = panel.querySelector('.file-editor-preview-pane-panel');
        preview.scrollTop = Math.min(800, preview.scrollHeight - preview.clientHeight);
        return {
          descendants: panel.querySelectorAll('.ProseMirror *').length,
          scrollTop: preview.scrollTop,
        };
        """,
        items[0],
    )
    assert probe["descendants"] >= 3000 and probe["scrollTop"] > 0, probe
    browser.execute_async_script(
        "const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(done));"
    )
    reset_counts = browser.execute_async_script("""
      const done=arguments[arguments.length-1];
      window.__dockviewSwitchProbe.settledCounts(true).then(done,error=>done({error:String(error.stack||error)}));
    """)
    assert 'error' not in reset_counts, reset_counts

    click_visible_selector(browser, f'[data-pane-tab="{items[1]}"]')
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return activeItemForSide('left') === arguments[0]", items[1])
    )
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "return panelNodes.get(arguments[0])?.querySelector('.file-editor-preview-pane-panel')?.dataset.prosemirrorState === 'loading'",
            items[1],
        )
    )
    browser.execute_async_script(
        "const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(done));"
    )
    first_switch = browser.execute_async_script("""
      const done=arguments[arguments.length-1];
      window.__dockviewSwitchProbe.settledCounts().then(done,error=>done({error:String(error.stack||error)}));
    """)
    assert first_switch == {
        "capturePaneViewState": 1,
        "renderPanels": 0,
        "renderPanelsDockview": 1,
        "dockviewSyncTabShells": 1,
        "dockviewRefreshTabs": 1,
        "dockviewSyncMountedPanels": 1,
        "finishPanelLayoutRender": 0,
        "renderAutoApproveButtons": 0,
    }, first_switch
    browser.execute_script("window.__releaseDockviewProseMirrorLoad()")
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script(
            "const panel = panelNodes.get(arguments[0]); return Boolean(panel?._pmView || panel?._pmError)",
            items[1],
        )
    )
    browser.execute_async_script(
        "const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(done));"
    )
    reset_counts = browser.execute_async_script("""
      const done=arguments[arguments.length-1];
      window.__dockviewSwitchProbe.settledCounts(true).then(done,error=>done({error:String(error.stack||error)}));
    """)
    assert 'error' not in reset_counts, reset_counts
    click_visible_selector(browser, f'[data-pane-tab="{items[0]}"]')
    WebDriverWait(browser, 5).until(
        lambda driver: driver.execute_script("return activeItemForSide('left') === arguments[0]", items[0])
    )
    browser.execute_async_script(
        "const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(done));"
    )
    final_switch = browser.execute_async_script("""
      const done=arguments[arguments.length-1];
      window.__dockviewSwitchProbe.settledCounts().then(done,error=>done({error:String(error.stack||error)}));
    """)
    metrics = browser.execute_script(
        """
        const switchCounts = arguments[1];
        window.__dockviewSwitchProbe.restore();
        delete window.__dockviewSwitchProbe;
        window.loadProseMirrorApi = window.__dockviewOriginalProseMirrorLoader;
        delete window.__dockviewOriginalProseMirrorLoader;
        delete window.__releaseDockviewProseMirrorLoad;
        const panels = arguments[0].map(item => {
          const panel = panelNodes.get(item);
          return {
            ready: Boolean(panel?._pmView),
            connected: Boolean(panel?._pmView?.dom?.isConnected),
            roots: panel?.querySelectorAll('.ProseMirror')?.length || 0,
            error: panel?._pmError || '',
          };
        });
        return {
          switchCounts,
          panels,
          restoredScrollTop: panelNodes.get(arguments[0][0])?.querySelector('.file-editor-preview-pane-panel')?.scrollTop || 0,
        };
        """,
        items, final_switch,
    )
    assert metrics["switchCounts"] == {
        "capturePaneViewState": 1,
        "renderPanels": 0,
        "renderPanelsDockview": 1,
        "dockviewSyncTabShells": 1,
        "dockviewRefreshTabs": 1,
        "dockviewSyncMountedPanels": 1,
        "finishPanelLayoutRender": 0,
        "renderAutoApproveButtons": 0,
    }, metrics
    assert metrics["restoredScrollTop"] == probe["scrollTop"], metrics
    assert metrics["panels"] == [
        {"ready": True, "connected": True, "roots": 1, "error": ""},
        {"ready": True, "connected": True, "roots": 1, "error": ""},
    ], metrics
    app_driven_switch = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const target = arguments[0];
        const api = dockviewLayoutState.api;
        const originalFromJSON = api.fromJSON.bind(api);
        let fromJSONCalls = 0;
        api.fromJSON = (...args) => { fromJSONCalls += 1; return originalFromJSON(...args); };
        activatePaneTab('left', target);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          api.fromJSON = originalFromJSON;
          const panel = panelNodes.get(target);
          done({
            active: activeItemForSide('left'),
            fromJSONCalls,
            ready: Boolean(panel?._pmView),
            roots: panel?.querySelectorAll('.ProseMirror')?.length || 0,
          });
        }));
        """,
        items[1],
    )
    assert app_driven_switch == {
        "active": items[1],
        "fromJSONCalls": 0,
        "ready": True,
        "roots": 1,
    }, app_driven_switch
    failures = browser.execute_script(
        "return {errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')};"
    )
    assert failures == {"errors": [], "rejections": []}


def test_markdown_prosemirror_cancels_detached_local_image_hydration(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalFetch = window.fetchRawFileBlob;
          try {
            await loadProseMirrorApi();
            let releaseFetch = null;
            let fetchSignal = null;
            let fetchStarted = false;
            window.fetchRawFileBlob = (_path, options = {}) => {
              fetchStarted = true;
              fetchSignal = options.signal || null;
              return new Promise(resolve => {
                releaseFetch = () => resolve({ok: true, status: 200, blob: new Blob(['image-bytes'], {type: 'image/png'})});
              });
            };
            const path = '/home/test/yolomux.dev/IMAGE-LIFECYCLE.md';
            const source = '![local](asset.png)';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => fetchStarted && panel._pmView?.dom?.querySelector('img.prosemirror-image'), {
              timeoutMs: 5000,
              description: 'held local image hydration',
            });
            const image = panel._pmView.dom.querySelector('img.prosemirror-image');
            destroyProseMirrorPanel(panel);
            panel.remove();
            releaseFetch();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            window.fetchRawFileBlob = originalFetch;
            done({
              aborted: fetchSignal?.aborted === true,
              connected: image.isConnected,
              objectUrl: image._rawFileObjectUrl || '',
              src: image.getAttribute('src') || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            window.fetchRawFileBlob = originalFetch;
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["aborted"] is True and metrics["connected"] is False, metrics
    assert metrics["objectUrl"] == "" and not metrics["src"].startswith("blob:"), metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


@pytest.mark.parametrize('loaded_before_detach', [False, True])
def test_markdown_viewedit_retains_svg_when_tab_detaches(browser, tmp_path, loaded_before_detach):
    svg = (REPO_ROOT / 'examples' / '31-assets' / 'status-card.svg').read_text(encoding='utf-8')

    def hold_image(driver):
        driver.execute_script("""
          const [svg] = arguments;
          const original = fetchRawFileBlob;
          fetchRawFileBlob = (path, options) => {
            if (!path.endsWith('/status-card.svg')) return original(path, options);
            return new Promise(resolve => {
              window.__releaseStatusCard = () => resolve({ok:true,status:200,blob:new Blob([svg], {type:'image/svg+xml'})});
            });
          };
        """, svg)

    source = '<details>\n<summary>Images</summary>\n\n<img src="status-card.svg" alt="Status card">\n\n</details>'
    item = mount_split_file(browser, tmp_path, source, '/home/test/status.md', 'markdown', before_mount=hold_image)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return typeof window.__releaseStatusCard === "function"'))
    result = browser.execute_async_script("""
      const [item, loadedBeforeDetach, done] = arguments;
      const panel = panelNodes.get(item), pane = fileEditorPanelPreviewPane(panel);
      const view = panel._pmView, image = view.dom.querySelector('img.prosemirror-image');
      const parent = panel.parentNode, sibling = panel.nextSibling;
      (async () => {
        if (loadedBeforeDetach) {
          window.__releaseStatusCard();
          await pane._previewAsync;
        }
        panel.remove();
        try {
          if (!loadedBeforeDetach) {
            window.__releaseStatusCard();
            await pane._previewAsync;
          }
          const objectUrl = image._rawFileObjectUrl;
          restoreProseMirrorPanelDom(panel, {previewPane:pane});
          return {decoded: image.naturalWidth > 0,
            retained: !!objectUrl && image._rawFileObjectUrl === objectUrl,
            sameView: panel._pmView === view && pane.contains(view.dom)};
        } finally {
          parent.insertBefore(panel, sibling);
          delete window.__releaseStatusCard;
        }
      })().then(done, error => done({error: String(error)}));
    """, item, loaded_before_detach)
    assert result == {'decoded': True, 'retained': True, 'sameView': True}, result


def test_markdown_prosemirror_blockquoted_fence_keeps_event_loop_responsive(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/BLOCKQUOTE-FENCE.md';
            const prefix = Array.from({length: 520}, (_, index) => (
              `Paragraph ${index + 1}: this keeps the regression close to the large operator document that exposed the loop.`
            )).join('\\n\\n');
            const source = '# Guided JSON\\n\\n' + prefix + '\\n\\n'
              + '> ```json\\n'
              + '> [\\n'
              + '>   {"name": "get_weather", "arguments": {"city": "Paris"}},\\n'
              + '>   {"arguments": {"city": "Tokyo"}}\\n'
              + '> ]\\n'
              + '> ```\\n';
            const item = fileEditorItemFor(path);
            const originalHljs = window.hljs;
            const api = await loadProseMirrorApi();
            const originalApply = api.EditorState.prototype.apply;
            const NativeMutationObserver = window.MutationObserver;
            let highlightCalls = 0;
            let transactionCount = 0;
            let editableCodeObserverCount = 0;
            api.EditorState.prototype.apply = function(transaction) {
              transactionCount += 1;
              return originalApply.call(this, transaction);
            };
            window.MutationObserver = class extends NativeMutationObserver {
              observe(target, options) {
                if (target?.tagName === 'CODE' && target.closest?.('.ProseMirror')) editableCodeObserverCount += 1;
                return super.observe(target, options);
              }
            };
            window.hljs = {
              highlightElement(block) {
                highlightCalls += 1;
                if (block.dataset.highlighted) return;
                block.innerHTML = `<span class="hljs-string">${block.textContent}</span>`;
                block.dataset.highlighted = 'yes';
              },
            };
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView, {
              timeoutMs: 12000,
              description: 'blockquoted JSON ViewEditor',
            });
            let heartbeat = false;
            setTimeout(() => { heartbeat = true; }, 0);
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            await window.__yomuxTestWaitFor(() => heartbeat, {
              timeoutMs: 1000,
              description: 'event loop after blockquoted JSON ViewEditor',
            });
            const modeButton = panel.querySelector('[data-action="editor-mode"][data-editor-mode="edit"]');
            const actionStarted = performance.now();
            modeButton.click();
            const actionSyncMs = performance.now() - actionStarted;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const actionSettledMs = performance.now() - actionStarted;
            const modeChanged = editorViewModeFor(path, item) === 'split';
            const transactionsAfterAction = transactionCount;
            setFileEditorViewMode(path, 'preview', item);
            const code = panel._pmView.dom.querySelector('pre > code');
            window.hljs = originalHljs;
            window.MutationObserver = NativeMutationObserver;
            api.EditorState.prototype.apply = originalApply;
            done({
              sourceLength: source.length,
              state: panel.querySelector('.file-editor-preview-pane-panel')?.dataset.prosemirrorState || '',
              roots: panel.querySelectorAll('.ProseMirror').length,
              codeText: code?.textContent || '',
              highlighted: code?.dataset.highlighted || '',
              highlightNodes: code?.querySelectorAll('[class^="hljs-"]').length || 0,
              highlightCalls,
              editableCodeObserverCount,
              transactionsAfterAction,
              heartbeat,
              modeChanged,
              actionSyncMs,
              actionSettledMs,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["state"] == "ready" and metrics["roots"] == 1, metrics
    assert metrics["sourceLength"] > 38000, metrics
    assert "get_weather" in metrics["codeText"], metrics
    assert metrics["highlighted"] == "" and metrics["highlightNodes"] == 0, metrics
    assert metrics["highlightCalls"] == 0, metrics
    assert metrics["editableCodeObserverCount"] == 0, metrics
    assert metrics["transactionsAfterAction"] == 0, metrics
    assert metrics["heartbeat"] is True, metrics
    assert metrics["modeChanged"] is True, metrics
    assert_timing(metrics["actionSettledMs"] < 1000, metrics)
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_renders_readme_mermaid_fences_read_only(browser, tmp_path):
    fixture = json.loads((REPO_ROOT / "tests/fixtures/markdown_readme_mermaid_contract.json").read_text(encoding="utf-8"))
    readme = fixture["markdown"]
    diagrams = re.findall(r"```mermaid\s*\n(.*?)\n```", readme, flags=re.DOTALL)
    assert len(diagrams) == 3
    assert len(re.findall(r"```(?:bash|yaml)\s*\n", readme)) >= 10
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    mermaid_uri = fixture_asset_url("static", "vendor", "mermaid.min.js")
    browser.set_script_timeout(15)
    try:
        metrics = browser.execute_async_script(
            """
        const source = arguments[0];
        const mermaidUri = arguments[1];
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/README.md';
            const item = fileEditorItemFor(path);
            await new Promise((resolve, reject) => {
              const script = document.createElement('script');
              script.src = mermaidUri;
              script.onload = resolve;
              script.onerror = () => reject(new Error('failed to load Mermaid'));
              document.head.append(script);
            });
            const started = performance.now();
            let heartbeat = performance.now();
            let maxHeartbeatGap = 0;
            const heartbeatTimer = setInterval(() => {
              const now = performance.now();
              maxHeartbeatGap = Math.max(maxHeartbeatGap, now - heartbeat);
              heartbeat = now;
            }, 25);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.querySelectorAll('img.mermaid-preview-image').length === 3, {
              timeoutMs: 12000,
              description: 'full README Mermaid ViewEdit renders',
            });
            await new Promise(resolve => setTimeout(resolve, 100));
            clearInterval(heartbeatTimer);
            const root = panel._pmView?.dom;
            const preview = panel.querySelector('.file-editor-preview-pane-panel');
            const wheelViewport = root?.querySelector('.file-editor-preview-zoom-viewport');
            const wheelShell = wheelViewport?.closest('.file-editor-preview-zoom-shell');
            await window.__yomuxTestWaitFor(() =>
              wheelViewport?.querySelector('img')?.naturalWidth &&
              !wheelShell.classList.contains('file-editor-preview-zoom-measuring')
            );
            wheelShell?.querySelector('[data-preview-zoom-action="actual"]')?.click();
            const zoomIn = wheelShell.querySelector('[data-preview-zoom-action="in"]');
            for (let index = 0; index < 16 && !zoomIn.disabled && wheelViewport.scrollHeight <= wheelViewport.clientHeight + 240; index += 1) {
              zoomIn.click();
            }
            if (preview && wheelViewport) {
              wheelViewport.dataset.prosemirrorMermaidWheelProbe = '1';
              wheelViewport.scrollIntoView({block: 'center'});
              preview.scrollTop = Math.max(0, Math.min(preview.scrollTop, preview.scrollHeight - preview.clientHeight - 300));
            }
            // Zoom schedules its own scroll positioning. Set the wheel probe after it settles.
            await window.__yomuxTestHelpers.frame();
            await window.__yomuxTestHelpers.frame();
            wheelViewport.scrollTop = (wheelViewport.scrollHeight - wheelViewport.clientHeight) / 2;
            done({
              mode: editorViewModeFor(path, item),
              prosemirror: Boolean(panel._pmView),
              hosts: root?.querySelectorAll('.mermaid-preview-host').length || 0,
              images: root?.querySelectorAll('img.mermaid-preview-image').length || 0,
              mermaidSourceBlocks: root?.querySelectorAll('pre code.language-mermaid').length || 0,
              ordinaryCodeBlocks: root?.querySelectorAll('pre code').length || 0,
              failure: root?.querySelector('.mermaid-preview-error')?.textContent || '',
              elapsedMs: performance.now() - started,
              maxHeartbeatGap,
              wheelReady: Boolean(wheelViewport && preview && preview.scrollHeight > preview.clientHeight),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
            """,
            readme,
            mermaid_uri,
        )
    finally:
        browser.set_script_timeout(30)
    wheel_probe = browser.find_element(By.CSS_SELECTOR, '[data-prosemirror-mermaid-wheel-probe="1"]')
    wheel_before = browser.execute_script(
        """const viewport = arguments[0]; const outer = viewport.closest('.file-editor-preview-pane-panel');
        return {outerTop: outer.scrollTop, outerHeight: outer.scrollHeight, outerClient: outer.clientHeight,
          viewportTop: viewport.scrollTop, viewportHeight: viewport.scrollHeight, viewportClient: viewport.clientHeight,
          viewportOverflow: getComputedStyle(viewport).overflow};""",
        wheel_probe,
    )
    ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(wheel_probe), 0, 220).perform()
    browser.execute_async_script("requestAnimationFrame(() => requestAnimationFrame(arguments[arguments.length - 1]));")
    wheel_after = browser.execute_script(
        """const viewport = arguments[0]; const outer = viewport.closest('.file-editor-preview-pane-panel');
        return {outerTop: outer.scrollTop, viewportTop: viewport.scrollTop};""",
        wheel_probe,
    )
    assert "error" not in metrics, metrics
    assert metrics["mode"] == "preview", metrics
    assert metrics["prosemirror"] is True, metrics
    assert metrics["failure"] == "", metrics
    assert metrics["hosts"] == 3 and metrics["images"] == 3, metrics
    assert metrics["mermaidSourceBlocks"] == 0, metrics
    assert metrics["ordinaryCodeBlocks"] >= 10, metrics
    assert_timing(metrics["elapsedMs"] < 12000, metrics)
    assert_timing(metrics["maxHeartbeatGap"] < 5000, metrics)
    assert metrics["wheelReady"] is True, metrics
    assert wheel_before["outerHeight"] > wheel_before["outerClient"], wheel_before
    # ProseMirror Mermaid surfaces keep the viewport clipped for pan gestures, while custom wheel
    # routing still sends ordinary scrolling to the outer preview pane.
    assert wheel_before["viewportOverflow"] == "hidden", wheel_before
    assert wheel_before["viewportHeight"] > wheel_before["viewportClient"], wheel_before
    assert wheel_before["viewportTop"] > 0, wheel_before
    assert wheel_after["outerTop"] > wheel_before["outerTop"], {"before": wheel_before, "after": wheel_after}
    assert wheel_after["viewportTop"] == wheel_before["viewportTop"], {"before": wheel_before, "after": wheel_after}
    zoom_shell = wheel_probe.find_element(By.XPATH, "ancestor::div[contains(@class, 'file-editor-preview-zoom-shell')]")
    pan_before = browser.execute_script(
        """const shell = arguments[0]; const viewport = shell.querySelector('.file-editor-preview-zoom-viewport');
        viewport.scrollLeft = Math.max(0, (viewport.scrollWidth - viewport.clientWidth) / 2);
        viewport.scrollTop = Math.max(0, (viewport.scrollHeight - viewport.clientHeight) / 2);
        return {left: viewport.scrollLeft, top: viewport.scrollTop, maxLeft: viewport.scrollWidth - viewport.clientWidth,
          maxTop: viewport.scrollHeight - viewport.clientHeight};""",
        zoom_shell,
    )
    ActionChains(browser).move_to_element(wheel_probe).click_and_hold().move_by_offset(-80, -60).release().perform()
    pan_after = browser.execute_script(
        """const shell = arguments[0]; const viewport = shell.querySelector('.file-editor-preview-zoom-viewport');
        return {left: viewport.scrollLeft, top: viewport.scrollTop,
          panning: shell.classList.contains('file-editor-preview-zoom-panning')};""",
        zoom_shell,
    )
    assert pan_before["maxLeft"] > 0 or pan_before["maxTop"] > 0, pan_before
    assert pan_after["left"] > pan_before["left"] or pan_after["top"] > pan_before["top"], {"before": pan_before, "after": pan_after}
    assert pan_after["panning"] is False, pan_after
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_view_editor_search_is_read_only_and_counts_matches(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/SEARCH.md';
            const original = '# Search\\n\\nThe theme has the word the three times.\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel._pmView?.dom?.textContent.includes('The theme'));
            const findButton = panel.querySelector('.file-editor-find-panel');
            findButton.click();
            const input = panel.querySelector('.file-editor-preview-find-panel input');
            input.value = 'the';
            input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: 'the'}));
            await waitFor(() => panel.querySelector('.file-editor-preview-find-count')?.textContent === '1/4');
            const before = fileEditorPanelState(panel).content;
            const view = panel._pmView;
            const afterSearch = {
              count: panel.querySelector('.file-editor-preview-find-count')?.textContent || '',
              contentEditable: view.dom.getAttribute('contenteditable'),
              readOnly: view.props.editable?.(view.state) === false,
              sourceUnchanged: fileEditorPanelState(panel).content === original,
              matchCount: panel.querySelectorAll('.file-editor-preview-find-match').length,
              highlightMatches: CSS.highlights?.get('yomux-find-match')?.size || 0,
            };
            view.dom.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, inputType: 'insertText', data: 'X'}));
            await new Promise(resolve => setTimeout(resolve, 50));
            return {before, afterSearch, finalContent: fileEditorPanelState(panel).content};
          } catch (error) {
            return {error: String(error?.stack || error)};
          }
        })().then(done);
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["afterSearch"]["count"] == "1/4", metrics
    assert metrics["afterSearch"]["contentEditable"] == "false", metrics
    assert metrics["afterSearch"]["readOnly"] is True, metrics
    assert metrics["afterSearch"]["sourceUnchanged"] is True, metrics
    assert metrics["afterSearch"]["matchCount"] == 0, metrics
    assert metrics["afterSearch"]["highlightMatches"] == 4, metrics
    assert metrics["finalContent"] == metrics["before"], metrics


def test_split_search_follows_the_active_editor_surface(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/SPLIT-SEARCH.md';
            const original = '# Split\\n\\nThe left source has alpha.\\nThe right view has alpha.\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel._cmView && panel._pmView);
            panel.querySelector('.file-editor-codemirror-panel').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
            await toggleEditorFind(panel);
            await waitFor(() => panel.querySelector('.cm-search'));
            const leftOpen = {
              surface: panel._fileEditorSearchSurface,
              left: Boolean(panel.querySelector('.cm-search')),
              right: panel.querySelector('.file-editor-preview-find-panel')?.hidden !== false,
            };
            await closeEditorFind(panel);
            rememberFileEditorSearchSurface(panel, 'preview');
            const openedPreview = await toggleEditorFind(panel);
            await new Promise(resolve => setTimeout(resolve, 50));
            const rightOpen = {
              surface: panel._fileEditorSearchSurface,
              opened: openedPreview,
              left: Boolean(panel.querySelector('.cm-search')),
              right: panel.querySelector('.file-editor-preview-find-panel')?.hidden === false,
              hidden: panel.querySelector('.file-editor-preview-find-panel')?.hidden,
            };
            return {leftOpen, rightOpen};
          } catch (error) {
            return {error: String(error?.stack || error)};
          }
        })().then(done);
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["leftOpen"] == {"surface": "editor", "left": True, "right": True}, metrics
    assert metrics["rightOpen"]["surface"] == "preview", metrics
    assert metrics["rightOpen"]["left"] is False, metrics
    assert metrics["rightOpen"]["right"] is True, metrics


def test_split_view_search_stays_open_after_query_redraw(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/SPLIT-SEARCH-REDRAW.md';
            const original = '# Split\\n\\nThe right view has alpha and alpha again.\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel._cmView && panel._pmView);
            rememberFileEditorSearchSurface(panel, 'preview');
            await toggleEditorFind(panel);
            const input = panel.querySelector('.file-editor-preview-find-panel input');
            input.value = 'alpha';
            input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: 'alpha'}));
            await waitFor(() => panel.querySelector('.file-editor-preview-find-count')?.textContent === '1/2');
            renderFileEditorPanel(panel, item, {updateActiveFile: false, captureViewState: false});
            setFileState(path, {kind: 'text', content: original + '\\n', original, dirty: false, language: 'markdown'});
            renderFileEditorPreviewSurface(panel, panel.querySelector('.file-editor-preview-pane-panel'), path, original + '\\n', {force: true});
            await waitFor(() => panel.querySelector('.file-editor-preview-find-panel')?.hidden === false);
            return {
              visible: panel.querySelector('.file-editor-preview-find-panel')?.hidden === false,
              query: panel.querySelector('.file-editor-preview-find-panel input')?.value || '',
              count: panel.querySelector('.file-editor-preview-find-count')?.textContent || '',
              highlights: CSS.highlights?.get('yomux-find-match')?.size || 0,
            };
          } catch (error) {
            return {error: String(error?.stack || error)};
          }
        })().then(done);
        """
    )
    assert "error" not in metrics, metrics
    assert metrics == {"visible": True, "query": "alpha", "count": "1/2", "highlights": 2}, metrics


def test_markdown_view_editor_search_marks_only_the_query_text(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/SEARCH-LO.md';
            const original = '# Search\\n\\nA long line has local color and a label.\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel._pmView?.dom?.textContent.includes('long line'));
            panel.querySelector('.file-editor-find-panel').click();
            const input = panel.querySelector('.file-editor-preview-find-panel input');
            input.value = 'lo';
            input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: 'lo'}));
            await waitFor(() => panel.querySelector('.file-editor-preview-find-count')?.textContent === '1/3');
            return {
              count: panel.querySelector('.file-editor-preview-find-count')?.textContent || '',
              marks: Array.from(panel.querySelectorAll('.file-editor-preview-find-match')).map(node => node.textContent),
              highlightMatches: CSS.highlights?.get('yomux-find-match')?.size || 0,
              source: fileEditorPanelState(panel).content,
            };
          } catch (error) {
            return {error: String(error?.stack || error)};
          }
        })().then(done);
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["count"] == "1/3", metrics
    assert metrics["marks"] == [], metrics
    assert metrics["highlightMatches"] == 3, metrics
    assert metrics["source"] == "# Search\n\nA long line has local color and a label.\n", metrics


def test_markdown_prosemirror_click_enter_and_delayed_source_sync(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/ENTER.md';
            const original = 'The product already works\\n\\nhelloworld';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel._pmView && panel._cmView);
            const view = panel._pmView;
            const paragraph = view.state.doc.lastChild;
            const paragraphStart = view.state.doc.content.size - paragraph.nodeSize + 1;
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, paragraphStart + 5)));
            view.focus();
            const clickEditable = view.dom.getAttribute('contenteditable') === 'true' && document.activeElement === view.dom;
            view.someProp('handleKeyDown', handler => handler(view, new KeyboardEvent('keydown', {key: 'Enter'})));
            const middleSelection = view.state.selection.head;
            const middleDoc = view.state.doc.toJSON();
            await new Promise(resolve => setTimeout(resolve, 1400));
            const middleSource = fileEditorPanelState(panel).content;
            const middleSelectionAfter = view.state.selection.head;
            const middleDom = view.dom.innerHTML;
            const middleConnected = view.dom.isConnected;
            view.dispatch(view.state.tr.insertText('X'));
            setFileEditorViewMode(path, 'edit', item);
            renderFileEditorPanel(panel, item);
            await waitFor(() => panel._cmView && !panel._pmView);
            const modeSwitchSource = panel._cmView.state.doc.toString();
            setFileEditorViewMode(path, 'split', item);
            renderFileEditorPanel(panel, item);
            await waitFor(() => panel._pmView && panel._cmView);
            const resumedView = panel._pmView;
            const saveRequests = [];
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), window.location.href);
              if (url.pathname === '/api/fs/write') {
                saveRequests.push(JSON.parse(String(options.body || '{}')));
                return new Response(JSON.stringify({path, size: saveRequests.at(-1).content.length, mtime: 123.5}), {
                  status: 200,
                  headers: {'Content-Type': 'application/json'},
                });
              }
              return originalFetch(input, options);
            };
            resumedView.dispatch(resumedView.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(resumedView.state.doc, 1)));
            resumedView.dispatch(resumedView.state.tr.insertText('Y'));
            resumedView.someProp('handleKeyDown', handler => handler(resumedView, new KeyboardEvent('keydown', {key: 's', metaKey: isMacPlatform(), ctrlKey: !isMacPlatform()})));
            await waitFor(() => saveRequests.length === 1);
            const savedBeforeDebounce = saveRequests[0].content;

            const end = resumedView.state.doc.content.size - 1;
            resumedView.dispatch(resumedView.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(resumedView.state.doc, end)));
            resumedView.someProp('handleKeyDown', handler => handler(resumedView, new KeyboardEvent('keydown', {key: 'Enter'})));
            resumedView.someProp('handleKeyDown', handler => handler(resumedView, new KeyboardEvent('keydown', {key: 'Enter'})));
            const endSelection = resumedView.state.selection.head;
            const endDoc = resumedView.state.doc.toJSON();
            const endSerializedNow = serializeProseMirrorSource(panel);
            const endConnectedNow = resumedView.dom.isConnected;
            await new Promise(resolve => setTimeout(resolve, 1400));
            const endSource = fileEditorPanelState(panel).content;
            const finalSaveResult = await saveFileEditor(path, panel, {force: true});
            const finalSavedContent = saveRequests.at(-1)?.content || '';
            done({
              clickEditable,
              middleSelection,
              middleSelectionAfter,
              middleDoc,
              middleDom,
              middleConnected,
              middleSource,
              modeSwitchSource,
              savedBeforeDebounce,
              endSelection,
              endDoc,
              endSerializedNow,
              endConnectedNow,
              sameView: panel._pmView === resumedView,
              endSelectionAfter: resumedView.state.selection.head,
              endSource,
              finalSaveResult,
              finalSavedContent,
              dirtyAfterSave: fileState.get(path).dirty,
              cmSource: panel._cmView.state.doc.toString(),
              pmConnected: resumedView.dom.isConnected,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["clickEditable"] is True, metrics
    assert metrics["middleSelectionAfter"] == metrics["middleSelection"], metrics
    assert metrics["middleDoc"]["content"][-2:][0]["type"] == "paragraph", metrics
    assert metrics["middleDoc"]["content"][-2:][1]["type"] == "paragraph", metrics
    assert "data-markdown-soft-break" not in metrics["middleDom"], metrics
    assert "hello\n\nworld" in metrics["middleSource"], metrics
    assert "<br>" not in metrics["middleSource"], metrics
    assert "hello\n\nXworld" in metrics["modeSwitchSource"], metrics
    assert metrics["savedBeforeDebounce"].startswith("YThe product"), metrics
    assert "hello\n\nXworld" in metrics["savedBeforeDebounce"], metrics
    assert metrics["endSelectionAfter"] == metrics["endSelection"], metrics
    assert metrics["endDoc"]["content"][-2:] == [{"type": "paragraph"}, {"type": "paragraph"}], metrics
    assert metrics["endSerializedNow"].endswith("Xworld\n\n\n"), metrics
    assert metrics["endSource"].endswith("Xworld\n\n\n"), metrics
    assert "\\\n" not in metrics["endSource"], metrics
    assert metrics["finalSaveResult"] is True, metrics
    assert metrics["finalSavedContent"] == metrics["endSource"], metrics
    assert metrics["dirtyAfterSave"] is False, metrics
    assert metrics["cmSource"] == metrics["endSource"], metrics
    assert metrics["pmConnected"] is True, metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_prosemirror_preserves_empty_paragraph_spacing_round_trip(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            await loadProseMirrorApi();
            const api = window.YOmuxProseMirror;
            const schema = prosemirrorMarkdownSchema(api);
            const parser = prosemirrorMarkdownParser(api, schema);
            const serializer = prosemirrorMarkdownSerializer(api);
            const cases = {
              adjacent: 'hello\\n\\nworld',
              oneEmpty: 'hello\\n\\n\\nworld',
              twoEmpty: 'hello\\n\\n\\n\\nworld',
              trailingOne: 'hello\\n\\n',
              trailingTwo: 'hello\\n\\n\\n',
              hardBreak: 'hello\\\\\\nworld',
              commentPrefix: '<!-- editor metadata -->\\n# Title',
            };
            const result = Object.fromEntries(Object.entries(cases).map(([name, source]) => {
              const doc = parser.parse(source);
              return [name, {source, serialized: serializer.serialize(doc), doc: doc.toJSON()}];
            }));
            done({result, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    cases = metrics["result"]
    assert cases["adjacent"]["serialized"] == "hello\n\nworld", cases
    assert cases["oneEmpty"]["serialized"] == "hello\n\n\nworld", cases
    assert cases["twoEmpty"]["serialized"] == "hello\n\n\n\nworld", cases
    assert cases["trailingOne"]["serialized"] == "hello\n\n", cases
    assert cases["trailingTwo"]["serialized"] == "hello\n\n\n", cases
    assert cases["hardBreak"]["serialized"] == "hello\\\nworld", cases
    assert cases["commentPrefix"]["serialized"] == "<!-- editor metadata -->\n\n# Title", cases
    assert [node["type"] for node in cases["adjacent"]["doc"]["content"]] == ["paragraph", "paragraph"], cases
    assert [node["type"] for node in cases["oneEmpty"]["doc"]["content"]] == ["paragraph", "paragraph", "paragraph"], cases
    assert [node["type"] for node in cases["twoEmpty"]["doc"]["content"]] == ["paragraph", "paragraph", "paragraph", "paragraph"], cases
    assert [node["type"] for node in cases["trailingOne"]["doc"]["content"]] == ["paragraph", "paragraph"], cases
    assert [node["type"] for node in cases["trailingTwo"]["doc"]["content"]] == ["paragraph", "paragraph", "paragraph"], cases
    assert "hard_break" in str(cases["hardBreak"]["doc"]), cases
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_noop_flush_preserves_source_and_skips_autosave(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/WRITEUP-5403-private.md';
            const original = '# Planning\\n\\nPer the thread, this is ~5 days before publish.\\n\\n1. **First item**\\n2. **Second item**\\n\\nThe WRITEUP-* ticket is private.\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView, {timeoutMs: 12000, description: 'no-op ViewEdit'});
            const writes = [];
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (input, options = {}) => {
              if (new URL(String(input), window.location.href).pathname === '/api/fs/write') writes.push(options.body || '');
              return originalFetch(input, options);
            };
            const view = panel._pmView;
            view.focus();
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.near(view.state.doc.resolve(1))));
            const flushed = flushProseMirrorSource(panel, path);
            const hasPendingAutosave = Boolean(panel._pmAutosaveTimer) || fileEditorAutosaveTimers.has(path);
            destroyProseMirrorPanel(panel);
            const state = fileState.get(path);
            done({
              flushed,
              hasPendingAutosave,
              content: state?.content || '',
              original: state?.original || '',
              dirty: state?.dirty === true,
              writes: writes.length,
              serialized: panel._pmView ? serializeProseMirrorSource(panel) : null,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["content"] == metrics["original"], metrics
    assert metrics["content"].startswith("# Planning"), metrics
    assert metrics["dirty"] is False, metrics
    assert metrics["writes"] == 0, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_renders_single_source_newlines_as_soft_spaces(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/SOFTBREAKS.md';
            const source = '111\\n222\\n333\\n\\nnext paragraph';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView, {timeoutMs: 12000, description: 'softbreak ViewEditor'});
            const paragraphs = [...panel._pmView.dom.querySelectorAll('p')];
            const first = paragraphs[0];
            const softBreaks = [...first.querySelectorAll('[data-markdown-soft-break]')];
            const rects = [...first.childNodes].filter(node => node.nodeType === Node.TEXT_NODE || node.matches?.('[data-markdown-soft-break]')).map(node => {
              const range = document.createRange();
              range.selectNode(node);
              return range.getBoundingClientRect().toJSON();
            });
            done({
              source: serializeProseMirrorSource(panel),
              firstText: first.textContent,
              secondText: paragraphs[1]?.textContent || '',
              softTags: softBreaks.map(node => node.tagName),
              rects,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["source"] == "111\n222\n333\n\nnext paragraph", metrics
    assert metrics["firstText"] == "111 222 333", metrics
    assert metrics["secondText"] == "next paragraph", metrics
    assert metrics["softTags"] == ["SPAN", "SPAN"], metrics
    assert len({round(rect["top"], 2) for rect in metrics["rects"]}) == 1, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_typing_defers_autosave_until_after_pause(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        // This test is about autosave timing, so it needs the product delay, not the fast test one.
        delete bootstrap.testAutosaveDelayMs;
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/DEFERRED.md';
            const original = 'Before typing';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView);
            const writes = [];
            const activityTouches = [];
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), window.location.href);
              if (url.pathname === '/api/activity/touch') {
                activityTouches.push(JSON.parse(String(options.body || '{}')));
                return new Response(JSON.stringify({ok: true}), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
              if (url.pathname === '/api/fs/write') {
                writes.push(JSON.parse(String(options.body || '{}')));
                return new Response(JSON.stringify({path, size: 1, mtime: 2}), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
              return originalFetch(input, options);
            };
            const view = panel._pmView;
            view.dispatch(view.state.tr.insertText(' now'));
            await window.__yomuxTestWaitFor(() => activityTouches.length === 1);
            await new Promise(resolve => setTimeout(resolve, 2500));
            const settledSource = fileEditorPanelState(panel).content;
            const writesBeforeAutosave = writes.length;
            view.someProp('handleKeyDown', handler => handler(view, new KeyboardEvent('keydown', {key: 's', metaKey: isMacPlatform(), ctrlKey: !isMacPlatform()})));
            await window.__yomuxTestWaitFor(() => writes.length === 1);
            done({settledSource, writesBeforeAutosave, saved: writes[0]?.content || '', activityTouches, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["settledSource"] == " nowBefore typing", metrics
    assert metrics["writesBeforeAutosave"] == 0, metrics
    assert metrics["saved"] == " nowBefore typing", metrics
    assert metrics["activityTouches"] == [{"item": "file:/home/test/yolomux.dev/DEFERRED.md"}], metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_prosemirror_image_paste_uses_view_selection(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/PASTE-VIEW.md';
            const original = 'before after';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView);
            const view = panel._pmView;
            const start = 1 + 'before '.length;
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, start)));
            view.focus();
            const originalFetch = window.fetch.bind(window);
            let releaseUpload;
            const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), window.location.href);
              if (url.pathname === '/api/upload') {
                return new Promise(resolve => {
                  releaseUpload = () => resolve(new Response(JSON.stringify({files: [{name: 'screen.png', path: '/home/test/yolomux.dev/PASTE-VIEW/screen.png', relative_path: 'PASTE-VIEW/screen.png'}]}), {status: 200, headers: {'Content-Type': 'application/json'}}));
                });
              }
              if (url.pathname === '/api/fs/raw' && url.searchParams.get('path') === '/home/test/yolomux.dev/PASTE-VIEW/screen.png') {
                return new Response(png, {status: 200, headers: {'Content-Type': 'image/png'}});
              }
              return originalFetch(input, options);
            };
            const transfer = new DataTransfer();
            transfer.items.add(new File([png], 'screen.png', {type: 'image/png'}));
            const event = new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: transfer});
            document.dispatchEvent(event);
            await window.__yomuxTestWaitFor(() => typeof releaseUpload === 'function');
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, 1)));
            releaseUpload();
            const expectedMarkdown = '![screen](PASTE-VIEW/screen.png)';
            await window.__yomuxTestWaitFor(() => fileEditorPanelState(panel).content.includes(expectedMarkdown)
              && panel._pmView.dom.querySelector('img'), {timeoutMs: 8000, description: 'pasted Markdown image and source'});
            const image = panel._pmView.dom.querySelector('img');
            await image.decode();
            const afterPaste = {source: fileEditorPanelState(panel).content, serialized: serializeProseMirrorSource(panel), image: Boolean(image), imageSource: image?.dataset.resolvedPath || '', imageReady: image?.naturalWidth > 0, pmText: panel._pmView.state.doc.textContent};
            if (!afterPaste.source.includes('![screen](PASTE-VIEW/screen.png)')) throw new Error(JSON.stringify(afterPaste));
            done({prevented: event.defaultPrevented, source: afterPaste.source, serialized: afterPaste.serialized, image: afterPaste.image, imageSource: afterPaste.imageSource, imageReady: afterPaste.imageReady, pmText: afterPaste.pmText, cm: panel._cmView.state.doc.toString(), selection: panel._pmView.state.selection.from, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["prevented"] is True, metrics
    assert "before ![screen](PASTE-VIEW/screen.png)after" in metrics["source"], metrics
    assert "before ![screen](PASTE-VIEW/screen.png)after" in metrics["serialized"], metrics
    assert metrics["image"] is True, metrics
    assert metrics["imageSource"] == "/home/test/yolomux.dev/PASTE-VIEW/screen.png", metrics
    assert metrics["imageReady"] is True, metrics
    assert metrics["cm"] == metrics["source"], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_prosemirror_inline_images_match_source_flow(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/INLINE-IMAGES.md';
            const source = 'blah ![first](static/first.png)123![second](static/second.png) end';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '1200px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), window.location.href);
              if (url.pathname === '/api/fs/raw' && ['/home/test/yolomux.dev/static/first.png', '/home/test/yolomux.dev/static/second.png'].includes(url.searchParams.get('path'))) {
                return new Response(png, {status: 200, headers: {'Content-Type': 'image/png'}});
              }
              return originalFetch(input, options);
            };
            renderFileEditorPanel(panel, item);
            const previewPane = panel.querySelector('.file-editor-preview-pane-panel');
            if (previewPane?._previewAsync) await previewPane._previewAsync;
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.isConnected === true && panel._pmView.dom.getBoundingClientRect().width > 0 && panel._pmView.dom.querySelectorAll('img').length === 2, {timeoutMs: 12000, description: 'inline ProseMirror images'});
            const viewAtWait = panel._pmView;
            const rootAtWait = viewAtWait.dom;
            const initialParagraph = rootAtWait.querySelector('p');
            const initialImages = [...initialParagraph.querySelectorAll('img')];
            await Promise.all(initialImages.map(image => image.naturalWidth > 0 ? Promise.resolve() : new Promise(resolve => image.addEventListener('load', resolve, {once: true}))));
            await window.__yomuxTestWaitFor(() => rootAtWait.isConnected
              && rootAtWait.querySelectorAll('img').length === 2
              && [...rootAtWait.querySelectorAll('img')].every(image => image.naturalWidth > 0), {description: 'current inline ProseMirror images'});
            const paragraph = rootAtWait.querySelector('p');
            const images = [...paragraph.querySelectorAll('img')];
            const imageBoxes = images.map(image => image.getBoundingClientRect().toJSON());
            const textNodes = [...paragraph.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent);
            const style = getComputedStyle(images[0]);
            done({
              source: serializeProseMirrorSource(panel),
              textNodes,
              imageBoxes,
              paragraphBox: paragraph.getBoundingClientRect().toJSON(),
              display: style.display,
              verticalAlign: style.verticalAlign,
              firstReady: images[0].naturalWidth > 0,
              secondReady: images[1].naturalWidth > 0,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["source"] == "blah ![first](static/first.png)123![second](static/second.png) end", metrics
    assert metrics["textNodes"] == ["blah ", "123", " end"], metrics
    assert metrics["display"] == "inline-block" and metrics["verticalAlign"] == "text-bottom", metrics
    assert metrics["firstReady"] and metrics["secondReady"], metrics
    assert all(metrics["paragraphBox"]["top"] <= box["top"] <= metrics["paragraphBox"]["bottom"] for box in metrics["imageBoxes"]), metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_codemirror_idle_draft_survives_background_render_without_cursor_reset(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    # This test checks that background rendering preserves a pending source-serialization timer.
    browser.execute_script('delete bootstrap.testAutosaveDelayMs')
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/IDLE-CURSOR.md';
            const original = Array.from({length: 400}, (_, index) => `line ${index} content`).join('\\n');
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'edit', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._cmView, {timeoutMs: 12000, description: 'idle cursor CodeMirror'});
            const view = panel._cmView;
            const caret = view.state.doc.line(300).from + 5;
            view.dispatch({selection: {anchor: caret}});
            view.focus();
            view.dispatch({changes: {from: caret, insert: 'X'}, selection: {anchor: caret + 1}});
            const before = {doc: view.state.doc.toString(), source: fileEditorPanelState(panel).content, caret: view.state.selection.main.head, timer: Boolean(panel._cmSerializeTimer)};
            renderFileEditorPanel(panel, item, {updateActiveFile: false});
            const after = {doc: panel._cmView.state.doc.toString(), source: fileEditorPanelState(panel).content, caret: panel._cmView.state.selection.main.head, timer: Boolean(panel._cmSerializeTimer)};
            done({before, after, original, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["before"]["doc"] != metrics["before"]["source"] and metrics["before"]["timer"], metrics
    assert metrics["after"]["doc"] == metrics["before"]["doc"], metrics
    assert metrics["after"]["source"] == metrics["original"], metrics
    assert metrics["after"]["caret"] == metrics["before"]["caret"] > 0, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_vieweditor_failure_claims_image_paste_without_terminal_fallback(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/FAILED-VIEW.md';
            const api = await loadProseMirrorApi();
            const originalMarkdownParser = api.MarkdownParser;
            api.MarkdownParser = class ForcedMarkdownParser {
              constructor() { throw new Error('forced parser failure for paste ownership'); }
            };
            const source = '<span class="unsupported">View failure</span>';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmError && panel.querySelector('.file-editor-prosemirror-error'), {timeoutMs: 12000, description: 'ProseMirror failure'});
            api.MarkdownParser = originalMarkdownParser;
            focusedTerminal = '1';
            const terminalUploads = [];
            const originalUploadFiles = uploadFiles;
            window.uploadFiles = (...args) => { terminalUploads.push(args); return Promise.resolve(); };
            const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), byte => byte.charCodeAt(0));
            const transfer = new DataTransfer();
            transfer.items.add(new File([png], 'screen.png', {type: 'image/png'}));
            const event = new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: transfer});
            panel.querySelector('[data-editor-surface="view-editor"]').dispatchEvent(event);
            window.uploadFiles = originalUploadFiles;
            done({prevented: event.defaultPrevented, terminalUploads: terminalUploads.length, error: panel._pmError, status: document.getElementById('status')?.textContent || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["prevented"] is True and metrics["terminalUploads"] == 0, metrics
    assert "ProseMirror ViewEditor failed" in metrics["error"] and metrics["error"] in metrics["status"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_ignores_incomplete_html_fragment_in_prose(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/INCOMPLETE-TAG.md';
            const source = 'Parser note with a literal `</th\\n\\n'
              + 'and a later marker `<think>` on another line.\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView || panel._pmError, {timeoutMs: 12000, description: 'incomplete tag ViewEditor'});
            done({ready: Boolean(panel._pmView), error: panel._pmError || '', state: panel.querySelector('.file-editor-preview-pane-panel')?.dataset.prosemirrorState || '', text: panel.querySelector('[data-editor-surface="view-editor"]')?.textContent || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["ready"] and not metrics["error"], metrics
    assert metrics["state"] == "ready" and "</th" in metrics["text"] and "<think>" in metrics["text"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_prosemirror_supports_safe_html_round_trip(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/SAFE-HTML.md';
            const source = [
              'before<br>after',
              '',
              '<mark>highlight</mark> <kbd>Ctrl</kbd> <sup>2</sup> <img src="static/brand.css" alt="brand" title="Brand">',
              'Run <code>npm test</code> to check the changes.',
              '',
              '<details>',
              '<summary>More details</summary>',
              '',
              'Inside details.',
              '',
              '</details>',
            ].join('\\n');
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView || panel._pmError,
              {timeoutMs: 12000, description: 'safe HTML ProseMirror initialization'});
            if (!panel._pmView) throw new Error(panel._pmError || 'safe HTML ProseMirror ViewEditor did not initialize');
            await window.__yomuxTestWaitFor(() => panel._pmView.dom.querySelector('details > summary')
              && panel._pmView.dom.querySelector('mark') && panel._pmView.dom.querySelector('img'),
              {timeoutMs: 5000, description: 'safe HTML ViewEdit DOM'});
            const serialized = serializeProseMirrorSource(panel);
            const dom = panel._pmView.dom;
            const reopened = prosemirrorMarkdownParser(window.YOmuxProseMirror, prosemirrorMarkdownSchema(window.YOmuxProseMirror)).parse(serialized);
            done({
              serialized,
              inlineCode: dom.querySelector('code')?.textContent || '',
              codeRoundTrip: JSON.stringify(reopened.toJSON()) === JSON.stringify(panel._pmView.state.doc.toJSON()),
              br: dom.querySelectorAll('br').length,
              mark: dom.querySelector('mark')?.textContent || '',
               kbd: dom.querySelector('kbd')?.textContent || '',
               sup: dom.querySelector('sup')?.textContent || '',
                  image: dom.querySelector('img')?.dataset.originalSrc || '',
              imageAlt: dom.querySelector('img')?.getAttribute('alt') || '',
              details: dom.querySelector('details > summary')?.textContent || '',
              detailsBody: dom.querySelector('details')?.textContent || '',
              pmError: panel._pmError || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert "<br>" not in metrics["serialized"] and "\\\n" in metrics["serialized"], metrics
    assert "<mark>highlight</mark>" in metrics["serialized"], metrics
    assert "<kbd>Ctrl</kbd>" in metrics["serialized"], metrics
    assert "<sup>2</sup>" in metrics["serialized"], metrics
    assert "`npm test`" in metrics["serialized"], metrics
    assert metrics["inlineCode"] == "npm test" and metrics["codeRoundTrip"], metrics
    assert '![brand](static/brand.css "Brand")' in metrics["serialized"], metrics
    assert "<details>" in metrics["serialized"] and "<summary>More details</summary>" in metrics["serialized"], metrics
    assert metrics["br"] >= 1 and metrics["mark"] == "highlight" and metrics["kbd"] == "Ctrl" and metrics["sup"] == "2", metrics
    assert metrics["image"] == "static/brand.css" and metrics["imageAlt"] == "brand", metrics
    assert metrics["details"] == "More details" and "Inside details." in metrics["detailsBody"], metrics
    assert metrics["pmError"] == "", metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_prosemirror_supports_tables_round_trip(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/TABLE.md';
            const source = ['| Name | Count | Note |', '| :--- | ---: | :---: |', '| Alpha | 12 | **bold** |', '| Bravo | 7 | `code` |'].join('\\n');
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView || panel._pmError,
              {timeoutMs: 12000, description: 'table ProseMirror initialization'});
            if (!panel._pmView) throw new Error(panel._pmError || 'table ProseMirror ViewEditor did not initialize');
            await window.__yomuxTestWaitFor(() => panel._pmView.dom.querySelectorAll('th').length === 3
              && panel._pmView.dom.querySelectorAll('tr').length === 3,
              {timeoutMs: 5000, description: 'table ViewEdit DOM'});
            const dom = panel._pmView.dom;
            done({
              serialized: serializeProseMirrorSource(panel),
              headers: [...dom.querySelectorAll('th')].map(cell => cell.textContent),
              rows: [...dom.querySelectorAll('tr')].slice(1).map(row => [...row.cells].map(cell => cell.textContent)),
              align: [...dom.querySelectorAll('th,td')].map(cell => cell.style.textAlign),
              bold: dom.querySelector('strong')?.textContent || '',
              code: dom.querySelector('code')?.textContent || '',
              pmError: panel._pmError || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["headers"] == ["Name", "Count", "Note"], metrics
    assert metrics["rows"] == [["Alpha", "12", "bold"], ["Bravo", "7", "code"]], metrics
    assert metrics["align"] == ["left", "right", "center", "left", "right", "center", "left", "right", "center"], metrics
    assert metrics["bold"] == "bold" and metrics["code"] == "code", metrics
    assert "| Name | Count | Note |" in metrics["serialized"], metrics
    assert "| :--- | ---: | :---: |" in metrics["serialized"], metrics
    assert "| Alpha | 12 | **bold** |" in metrics["serialized"], metrics
    assert "| Bravo | 7 | `code` |" in metrics["serialized"], metrics
    assert metrics["pmError"] == "", metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_vieweditor_comments_preserve_source_without_hr_gaps_and_map_scroll_semantically(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"], grid_width=980, grid_height=620)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const comment = ['<!--', ...Array.from({length: 50}, (_, index) => `hidden ${index + 1}`), '-->'];
            const path = '/home/test/yolomux.dev/COMMENT-SCROLL.md';
            const tallImage = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22120%22 height=%22900%22%3E%3Crect width=%22120%22 height=%22900%22 fill=%22white%22/%3E%3C/svg%3E';
            const preamble = Array.from({length: 10}, (_, index) => [`Preamble ${index + 1}`, '']).flat();
            const source = ['# Top', '', ...comment, '', '---', '', ...preamble, '## Middle', '', ...Array.from({length: 30}, (_, index) => `Paragraph ${index + 1}`), '', `Image: <img src="${tallImage}" alt="tall">`, '', '## Bottom'].join('\\n');
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '940px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView && panel._pmSourceLines?.length > 2);
            const preview = panel.querySelector('.file-editor-preview-pane-panel');
            const hr = preview.querySelector('hr');
            const anchors = previewScrollAnchors(preview);
            const topAnchor = anchors[0];
            const middleAnchor = anchors.find(anchor => anchor.element.tagName === 'H2');
            const bottomAnchor = anchors.find(anchor => anchor.element.tagName === 'H2' && anchor !== middleAnchor);
            const commentLine = Math.floor((panel._pmIgnoredCommentRanges[0].from + panel._pmIgnoredCommentRanges[0].to) / 2);
            const commentTarget = previewScrollTopForSourcePosition(preview, {line: commentLine});
            const preCommentTarget = previewScrollTopForSourcePosition(preview, {line: topAnchor.line});
            const nextRenderedTarget = previewScrollTopForSourcePosition(preview, {line: middleAnchor.line});
            const imageLine = panel._cmView.state.doc.toString().split('\\n').findIndex(line => line.startsWith('Image:')) + 1;
            preview.scrollTop = Math.max(0, preview.scrollHeight - preview.clientHeight);
            const imageMidLine = sourcePositionForPreviewScroll(preview)?.line || imageLine;
            done({
              serialized: serializeProseMirrorSource(panel),
              commentText: panel._pmView.dom.querySelector('[data-markdown-comment]')?.textContent || '',
              emptyBeforeHr: hr.previousElementSibling?.matches('p:empty') || false,
              emptyAfterHr: hr.nextElementSibling?.matches('p:empty') || false,
              hrMargin: getComputedStyle(hr).marginBlockStart,
              commentTarget, preCommentTarget, nextRenderedTarget,
              imageMidLine,
              imageLine,
              bottomLine: bottomAnchor.line,
            });
          } catch (error) { done({error: String(error?.stack || error)}); }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert "hidden 25" in metrics["serialized"], metrics
    assert metrics["commentText"] == "", metrics
    assert metrics["emptyBeforeHr"] is False and metrics["emptyAfterHr"] is False, metrics
    assert float(metrics["hrMargin"].removesuffix("px")) <= 3, metrics
    assert metrics["commentTarget"] == metrics["preCommentTarget"], metrics
    assert metrics["nextRenderedTarget"] > metrics["commentTarget"], metrics
    assert metrics["imageLine"] <= metrics["imageMidLine"] <= metrics["bottomLine"], metrics


def test_markdown_vieweditor_date_headings_keep_source_line_anchors_after_comments(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"], grid_width=980, grid_height=620)
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const hidden = ['<!--', ...Array.from({length: 90}, (_, index) => `comment ${index}`), '-->'];
            const source = ['### 2026-06-02 Tue', '', 'June content', '', ...hidden, '', '### 2026-04-03 Fri', '', 'April content', '', '### 2026-03-20 Fri', '', 'March content'].join('\\n');
            const path = '/home/test/yolomux.dev/date-anchor.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '940px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
                await window.__yomuxTestWaitFor(() => panel._pmView, {timeoutMs: 15000, description: 'date heading ViewEditor'});
                    const children = [...panel._pmView.dom.children];
                    done({
                      headings: [...panel._pmView.dom.querySelectorAll('h3')].map(node => ({
                        text: node.textContent.trim(),
                        line: Number(panel._pmSourceLines[children.indexOf(node)]),
                      })),
                      comments: panel._pmIgnoredCommentRanges,
                    });
          } catch (error) { done({error: String(error?.stack || error)}); }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert [(row["text"], row["line"]) for row in metrics["headings"]] == [
        ("2026-06-02 Tue", 1),
        ("2026-04-03 Fri", 98),
        ("2026-03-20 Fri", 102),
    ], metrics


def test_markdown_vieweditor_repeated_nested_headings_use_distinct_source_lines(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const source = ['- first', '  ### Repeat', '  first body', '- second', '  ### Repeat', '  second body'].join('\\n');
            const path = '/home/test/yolomux.dev/repeated-heading-anchor.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.querySelectorAll('h3[data-source-line]').length === 2);
            done({
              lines: [...panel._pmView.dom.querySelectorAll('h3')].map(node => Number(node.dataset.sourceLine)),
              text: [...panel._pmView.dom.querySelectorAll('h3')].map(node => node.textContent.trim()),
            });
          } catch (error) { done({error: String(error?.stack || error)}); }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["text"] == ["Repeat", "Repeat"], metrics
    assert metrics["lines"] == [2, 5], metrics


def test_markdown_vieweditor_task_source_lines_refresh_after_edit_above(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const path = '/home/test/yolomux.dev/task-line-refresh.md';
          const item = fileEditorItemFor(path);
          let result;
          try {
            const source = '- [ ] first task\\n- [x] second task';
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.querySelectorAll('input.markdown-task-checkbox').length === 2);
            const inserted = panel._pmSchema.nodes.paragraph.create(null, panel._pmSchema.text('Inserted before tasks'));
            panel._pmView.dispatch(panel._pmView.state.tr.insert(0, inserted));
            await window.__yomuxTestWaitFor(() => (
              [...panel._pmView.dom.querySelectorAll('input.markdown-task-checkbox')]
                .map(input => input.dataset.sourceLine)
                .join(',') === '3,4'
            ), {timeoutMs: 5000, description: 'task source-line metadata refresh'});
            const inputs = [...panel._pmView.dom.querySelectorAll('input.markdown-task-checkbox')];
            result = {
              lines: inputs.map(input => input.dataset.sourceLine),
              labels: inputs.map(input => input.getAttribute('aria-label')),
              serialized: serializeProseMirrorSource(panel),
            };
          } finally {
            if (panelNodes.has(item)) await removeOpenFile(path, {item, confirmDirty: false});
          }
          done(result);
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["lines"] == ["3", "4"], metrics
    assert all(line in label for line, label in zip(("3", "4"), metrics["labels"], strict=True)), metrics
    assert metrics["serialized"] == "Inserted before tasks\n\n- [ ] first task\n- [x] second task", metrics


def test_markdown_prosemirror_native_enter_keeps_typing_and_codemirror_keeps_view(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    setup = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/NATIVE-ENTER.md';
            const original = 'The product already works\\n\\nhelloworld';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            window.__nativeMarkdownPanel = panel;
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView);
            const viewEditLabel = editorModeLabel('preview');
            const view = panel._pmView;
            const paragraph = view.state.doc.lastChild;
            const start = view.state.doc.content.size - paragraph.nodeSize + 1;
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, start + 5)));
            view.focus();
            window.__nativeMarkdownViewEditLabel = viewEditLabel;
            done({ready: true});
          } catch (error) {
            done({error: String(error?.stack || error)});
          }
        })();
        """
    )
    assert setup == {"ready": True}, setup
    browser.switch_to.active_element.send_keys(Keys.ENTER, "Z")
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const panel = window.__nativeMarkdownPanel;
          const view = panel._pmView;
          await new Promise(resolve => setTimeout(resolve, 2150));
          const afterNative = {
            source: fileEditorPanelState(panel).content,
            text: view.state.doc.textContent,
            active: document.activeElement === view.dom,
            connected: view.dom.isConnected,
          };
          const cm = panel._cmView;
          cm.dispatch({changes: {from: cm.state.doc.length, insert: '\\nCodeMirror added'}});
          await new Promise(resolve => setTimeout(resolve, 2150));
          done({
            afterNative,
            viewTextAfterCodeMirror: panel._pmView?.state.doc.textContent || '',
            viewConnectedAfterCodeMirror: panel._pmView?.dom.isConnected === true,
            prosemirrorRoots: panel.querySelectorAll('[data-editor-surface="view-editor"] .ProseMirror').length,
            sameView: panel._pmView === view,
            sourceAfterCodeMirror: fileEditorPanelState(panel).content,
            cmSourceAfterCodeMirror: cm.state.doc.toString(),
            viewEditLabel: window.__nativeMarkdownViewEditLabel,
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })();
        """
    )
    assert metrics["afterNative"]["source"].endswith("hello\n\nZworld"), metrics
    assert "<br>" not in metrics["afterNative"]["source"], metrics
    assert metrics["afterNative"]["text"].endswith("helloZworld"), metrics
    assert metrics["afterNative"]["active"] is True, metrics
    assert metrics["afterNative"]["connected"] is True, metrics
    assert metrics["viewTextAfterCodeMirror"].endswith("CodeMirror added"), metrics
    assert metrics["viewConnectedAfterCodeMirror"] is True, metrics
    assert metrics["prosemirrorRoots"] == 1, metrics
    assert metrics["sameView"] is True, metrics
    assert metrics["sourceAfterCodeMirror"].endswith("CodeMirror added"), metrics
    assert metrics["cmSourceAfterCodeMirror"] == metrics["sourceAfterCodeMirror"], metrics
    assert metrics["viewEditLabel"] == "ViewEdit", metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_split_native_click_typing_syncs_textedit_and_viewedit(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    set_browser_visual_profile(browser, viewport=(1440, 1000))
    setup = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/NATIVE-CLICK.md';
            const original = 'alpha bravo';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            window.__nativeClickPanel = panel;
            document.getElementById('grid').append(panel);
            panel.style.width = Math.min(980, innerWidth - panel.getBoundingClientRect().left - 24) + 'px';
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView);
            done({ready: true});
          } catch (error) {
            done({error: String(error?.stack || error)});
          }
        })();
        """
    )
    assert setup == {"ready": True}, setup

    def split_caret(driver, target, offset, rich_offset=None):
        return driver.execute_script("""
          const panel = window.__nativeClickPanel;
          const [target, offset, richOffset] = arguments;
          const text = panel._cmView, rich = panel._pmView;
          const markers = [...panel.querySelectorAll('.split-editor-caret')]
            .filter(marker => marker.getClientRects().length);
          if (markers.length !== 1) return false;
          const marker = markers[0];
          const targetDOM = target === 'text' ? text.scrollDOM : rich.dom;
          const ink = getComputedStyle(marker, '::before');
          if (!targetDOM.contains(marker) || getComputedStyle(marker).opacity !== '1' ||
              ink.animationName !== 'none' || ink.left !== '0px' || ink.borderLeftStyle !== 'dashed') return false;
          const boundary = target === 'text' ? text.coordsAtPos(offset) : rich.coordsAtPos(richOffset);
          if (!boundary || Math.abs(marker.getBoundingClientRect().left - boundary.left) > 1) return false;
          if (target === 'text') {
            return rich.hasFocus() && rich.state.selection.head === richOffset &&
              !text.contentDOM.contains(marker) && Math.abs(marker.getBoundingClientRect().top - boundary.top) < 1;
          }
          return text.hasFocus && text.state.selection.main.head === offset &&
            rich.posAtDOM(marker, 0) === richOffset;
        """, target, offset, offset + 1 if rich_offset is None else rich_offset)

    browser.execute_script("""
      const text = window.__nativeClickPanel._cmView;
      text.focus();
      text.dispatch({selection: {anchor: 2}});
    """)
    WebDriverWait(browser, 4).until(lambda driver: split_caret(driver, "view", 2))
    native_logical_key(browser, "ArrowRight", commands=["moveRight"])
    WebDriverWait(browser, 4).until(lambda driver: split_caret(driver, "view", 3))
    assert browser.execute_script("""
      return window.__nativeClickPanel.querySelector('.file-editor-cursor-status').textContent;
    """) == "1:4"
    browser.execute_script("""
      const rich = window.__nativeClickPanel._pmView;
      rich.focus();
      rich.dispatch(rich.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(rich.state.doc, 5)));
    """)
    WebDriverWait(browser, 4).until(lambda driver: split_caret(driver, "text", 4))

    view_text = browser.execute_script("return window.__nativeClickPanel._pmView.dom.querySelector('p')")
    ActionChains(browser).move_to_element_with_offset(view_text, 8, 8).click().send_keys("V", Keys.ENTER, "W").perform()
    browser.find_element(By.CSS_SELECTOR, ".file-editor-toolbar").click()
    WebDriverWait(browser, 4).until(
        lambda driver: not driver.find_elements(By.CSS_SELECTOR, ".split-editor-caret")
    )
    time.sleep(0.5)
    debug = browser.execute_script(
        """
        const panel = window.__nativeClickPanel;
        return {active: document.activeElement?.outerHTML?.slice(0, 200), pm: panel._pmView.state.doc.textContent, cm: panel._cmView.state.doc.toString()};
        """
    )
    assert "V" in debug["pm"] and "W" in debug["pm"], debug
    WebDriverWait(browser, 4).until(
        lambda driver: driver.execute_script("return window.__nativeClickPanel._cmView.state.doc.toString().includes('V')")
    )
    text_edit = browser.execute_script("return window.__nativeClickPanel._cmView.contentDOM")
    ActionChains(browser).move_to_element_with_offset(text_edit, 8, 8).click().send_keys(Keys.END, "T").perform()
    browser.find_element(By.CSS_SELECTOR, ".file-editor-toolbar").click()
    WebDriverWait(browser, 4).until(
        lambda driver: driver.execute_script("return window.__nativeClickPanel._pmView.state.doc.textContent.includes('T')")
    )
    metrics = browser.execute_script(
        """
        const panel = window.__nativeClickPanel;
        return {
            source: fileEditorPanelState(panel).content,
            textEdit: panel._cmView.state.doc.toString(),
            viewEdit: panel._pmView.state.doc.textContent,
            viewConnected: panel._pmView.dom.isConnected,
            textSurfaceLabel: panel.querySelector('[data-editor-surface="text-editor"]')?.getAttribute('aria-label'),
            viewSurfaceLabel: panel.querySelector('[data-editor-surface="view-editor"]')?.getAttribute('aria-label'),
            textEditLabel: editorModeLabel('edit'),
          viewEditLabel: editorModeLabel('preview'),
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
        };
        """
    )
    assert "V" in metrics["source"] and "W" in metrics["source"] and metrics["source"].endswith("T"), metrics
    assert metrics["textEdit"] == metrics["source"], metrics
    assert "V" in metrics["viewEdit"] and metrics["viewEdit"].endswith("T"), metrics
    assert metrics["viewConnected"] is True, metrics
    assert metrics["textSurfaceLabel"] == "TextEditor", metrics
    assert metrics["viewSurfaceLabel"] == "ViewEditor", metrics
    assert metrics["textEditLabel"] == "TextEdit", metrics
    assert metrics["viewEditLabel"] == "ViewEdit", metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics

    browser.execute_script("window.__nativeClickPanel._pmView.focus()")
    native_logical_key(browser, "z", modifiers=[native_editor_modifier(browser)])
    undone = browser.execute_script("return window.__nativeClickPanel._pmView.state.doc.textContent")
    assert undone.endswith("T") and ("V" not in undone or "W" not in undone), undone
    browser.find_element(By.CSS_SELECTOR, ".file-editor-toolbar").click()

    source, rich_offset, expected_view = browser.execute_async_script("""
      const panel = window.__nativeClickPanel;
      const source = ['- [first](https://example.com) tail',
        '- Second itemXXX has an entity &amp; and an inline comment <!-- hidden text for cursor testing -->.',
        '- Third item [XYZ-5394] DD_SSU11T'].join('\\n');
      const text = panel._cmView;
      text.dispatch({changes: {from: 0, to: text.state.doc.length, insert: source}});
      const done = arguments[0];
      window.__yomuxTestWaitFor(() => panel._pmSource === source).then(() => {
        let position;
        panel._pmView.state.doc.descendants((node, offset) => {
          if (node.isText && node.text.includes('XXX')) position = offset + node.text.indexOf('XXX');
        });
        done([source, position, panel._pmView.state.doc.toJSON()]);
      });
    """)
    source_offset = source.index("XXX")
    for side, opposite in (("text", "view"), ("view", "text")):
        for offset in (1, 4):
            x, y, hit_editor = browser.execute_script("""
              const panel = window.__nativeClickPanel;
              const inText = arguments[0] === 'text';
              const view = inText ? panel._cmView : panel._pmView;
              const rect = view.coordsAtPos(inText ? arguments[1] : arguments[2]);
              const x = rect.left, y = (rect.top + rect.bottom) / 2;
              return [x, y, view.dom.contains(document.elementFromPoint(x, y))];
            """, side, source_offset + offset, rich_offset + offset)
            assert hit_editor, (side, x, y)
            for event in ("mousePressed", "mouseReleased"):
                browser.execute_cdp_cmd("Input.dispatchMouseEvent", {
                    "type": event, "x": x, "y": y, "button": "left", "clickCount": 1,
                })
            def followed(driver, expected=offset):
                return split_caret(driver, opposite, source_offset + expected, rich_offset + expected)

            def expect_followed(expected):
                try:
                    WebDriverWait(browser, 4).until(lambda driver: followed(driver, expected))
                except TimeoutException as error:
                    raise AssertionError((side, expected, source_offset, rich_offset, observed_carets())) from error

            def observed_carets():
                observed = browser.execute_script("""
                  const panel = window.__nativeClickPanel;
                  const text = panel._cmView, rich = panel._pmView;
                  return {
                    hit: document.elementFromPoint(arguments[0], arguments[1])?.className,
                    text: [text.hasFocus, text.state.selection.main.head],
                    view: [rich.hasFocus(), rich.state.selection.head],
                    markers: [...panel.querySelectorAll('.split-editor-caret')].map(node =>
                      rich.dom.contains(node) ? ['view', rich.posAtDOM(node, 0)] : ['text', node.style.left, node.style.top]),
                  };
                """, x, y)
                return observed

            expect_followed(offset)
            if side == "view":
                # ProseMirror's focus handler re-applies its selection to the DOM in a 20 ms timer. A key
                # that moves the caret before that timer runs loses its move, which no person can trigger
                # within 20 ms of pressing the mouse. Timers fire in order, so a later 20 ms timer runs
                # after ProseMirror's.
                browser.execute_async_script("setTimeout(arguments[arguments.length - 1], 20)")
            native_logical_key(browser, "ArrowRight", commands=["moveRight"])
            expect_followed(offset + 1)
            assert browser.execute_script("""
              const panel = window.__nativeClickPanel;
              return [panel._cmView.state.doc.toString(), panel._pmView.state.doc.toJSON()];
            """) == [source, expected_view]


def test_markdown_split_click_lines_up_both_sides_like_html(browser, tmp_path):
    """A click on either side scrolls the other so both carets sit at the same height, as in HTML."""
    paragraphs = [f"Paragraph {index} words.\n" for index in range(120)]
    source = "\n".join(["<!--" + "\n" * 9 + "-->\n", *paragraphs[:60], "# Split-view scratchpad\n", *paragraphs[60:]])
    item = mount_split_file(browser, tmp_path, source, "/home/test/yolomux.dev/LINE-UP.md", "markdown")
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel?._pmView?.dom.querySelector('h1') && !!panel._cmView
        && elementCanScroll(fileEditorSourceElement(panel, 'preview')) && elementCanScroll(panel._cmView.scrollDOM);
    """, item))

    def carets(driver):
        return driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), text = panel._cmView, rich = panel._pmView;
          // The unfocused side draws a guide caret instead of moving its own selection.
          const marker = [...rich.dom.querySelectorAll('.split-editor-caret')].find(node => node.getClientRects().length);
          const layer = splitCodeMirrorCarets.get(text), guide = layer && text.state.field(layer.field);
          const head = text.hasFocus ? text.state.selection.main.head : guide?.head;
          const toolbar = panel.querySelector('.file-editor-toolbar');
          return {
            textFocused: text.hasFocus, richFocused: rich.hasFocus(),
            text: Number.isInteger(head) ? text.coordsAtPos(head)?.top : null,
            rich: rich.hasFocus() ? rich.coordsAtPos(rich.state.selection.head).top : marker?.getBoundingClientRect().top,
            line: Number.isInteger(head) ? text.state.doc.lineAt(head).text : null,
            toolbar: toolbar && {height: toolbar.getBoundingClientRect().height, hidden: toolbar.hidden, undoHidden: toolbar.querySelector('[data-editor-undo]')?.hidden},
          };
        """, item)

    def wait_lined_up(focused, line):
        def lined_up(driver):
            state = carets(driver)
            return (state[focused] and state["line"] == line and state["text"] is not None
                    and state["rich"] is not None and abs(state["text"] - state["rich"]) < 6)
        try:
            # The line-up runs after the click's own scroll and layout; allow the file's usual deadline.
            WebDriverWait(browser, 10).until(lined_up)
        except TimeoutException as error:
            raise AssertionError(carets(browser)) from error

    # ViewEdit to TextEdit: TextEdit starts at the top, the heading sits low in ViewEdit.
    heading = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), scroller = fileEditorSourceElement(panel, 'preview');
      const heading = panel._pmView.dom.querySelector('h1');
      scroller.scrollTop += heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * 0.7;
      panel._cmView.scrollDOM.scrollTop = 0;
      const bounds = heading.getBoundingClientRect();
      return {x: bounds.left + 30, y: bounds.top + bounds.height / 2};
    """, item)
    _cdp_click_point(browser, heading)
    wait_lined_up("richFocused", "# Split-view scratchpad")

    # TextEdit to ViewEdit: a line low in TextEdit while ViewEdit is scrolled back to the top.
    offset = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), text = panel._cmView;
      const offset = text.state.doc.toString().indexOf('Paragraph 90 words.') + 4;
      text.dispatch({effects: panel._cmApi.EditorView.scrollIntoView(offset, {y: 'start', yMargin: text.scrollDOM.clientHeight * 0.6})});
      fileEditorSourceElement(panel, 'preview').scrollTop = 0;
      return offset;
    """, item)
    point = WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("""
      const text = panelNodes.get(arguments[0])._cmView;
      const coords = text.coordsAtPos(arguments[1]);
      if (!coords) return null;
      const x = coords.left + 1, y = (coords.top + coords.bottom) / 2;
      const bounds = text.scrollDOM.getBoundingClientRect();
      const hit = text.posAtCoords({x, y});
      return coords.top >= bounds.top && coords.bottom <= bounds.bottom
        && Number.isInteger(hit) && Math.abs(hit - arguments[1]) <= 1 ? {x, y} : null;
    """, item, offset))
    _cdp_click_point(browser, point)
    wait_lined_up("textFocused", "Paragraph 90 words.")


def test_markdown_split_source_and_viewedit_converge_after_each_surface_blurs(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const path = '/home/test/yolomux.dev/BLUR-SYNC.md';
          const original = 'one two';
          const item = fileEditorItemFor(path);
          setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
          setFileEditorViewMode(path, 'split', item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panel.classList.add('active-pane');
          panel.style.width = '980px';
          panel.style.height = '560px';
          panelNodes.set(item, panel);
          window.__blurSyncPanel = panel;
          document.getElementById('grid').append(panel);
          renderFileEditorPanel(panel, item);
          await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView);
          panel._pmView.dispatch(panel._pmView.state.tr.insertText('V'));
          panel._pmView.dom.dispatchEvent(new FocusEvent('blur', {bubbles: false}));
          await window.__yomuxTestWaitFor(() => fileEditorPanelState(panel).content === 'Vone two'
            && panel._cmView.state.doc.toString() === 'Vone two',
            {timeoutMs: 5000, description: 'ViewEdit blur source and TextEdit synchronization'});
          const afterViewBlur = {source: fileEditorPanelState(panel).content, cm: panel._cmView.state.doc.toString()};
          panel._cmView.dispatch({changes: {from: panel._cmView.state.doc.length, insert: ' T'}});
          panel._cmView.contentDOM.dispatchEvent(new FocusEvent('blur', {bubbles: false}));
          await window.__yomuxTestWaitFor(() => fileEditorPanelState(panel).content === 'Vone two T'
            && panel._pmView.state.doc.textContent === 'Vone two T',
            {timeoutMs: 5000, description: 'TextEdit blur source and ViewEdit synchronization'});
          done({
            afterViewBlur,
            source: fileEditorPanelState(panel).content,
            cm: panel._cmView.state.doc.toString(),
            pm: panel._pmView.state.doc.textContent,
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })();
        """
    )
    assert metrics["afterViewBlur"]["source"].startswith("Vone"), metrics
    assert metrics["afterViewBlur"]["cm"].startswith("Vone"), metrics
    assert metrics["source"].endswith(" T"), metrics
    assert metrics["cm"] == metrics["source"], metrics
    assert metrics["pm"].endswith(" T"), metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_split_enter_middle_and_end_have_distinct_markdown_results(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const makePanel = async (path, text) => {
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: text, original: text, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView);
            return panel;
          };
          const middle = await makePanel('/home/test/yolomux.dev/MIDDLE.md', 'helloworld');
          const middleView = middle._pmView;
          middleView.dispatch(middleView.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(middleView.state.doc, 6)));
          middleView.someProp('handleKeyDown', handler => handler(middleView, new KeyboardEvent('keydown', {key: 'Enter'})));
          middleView.dom.dispatchEvent(new FocusEvent('blur'));
          const paragraphBreak = String.fromCharCode(10).repeat(2);
          await window.__yomuxTestWaitFor(() => fileEditorPanelState(middle).content === `hello${paragraphBreak}world`
            && middle._cmView.state.doc.toString() === `hello${paragraphBreak}world`,
            {timeoutMs: 5000, description: 'middle Enter source and TextEdit synchronization'});
          const middleSource = fileEditorPanelState(middle).content;
          const end = await makePanel('/home/test/yolomux.dev/END.md', 'helloworld');
          const endView = end._pmView;
          endView.dispatch(endView.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(endView.state.doc, endView.state.doc.content.size - 1)));
          endView.someProp('handleKeyDown', handler => handler(endView, new KeyboardEvent('keydown', {key: 'Enter'})));
          endView.dom.dispatchEvent(new FocusEvent('blur'));
          await window.__yomuxTestWaitFor(() => fileEditorPanelState(end).content.endsWith(paragraphBreak)
            && end._cmView.state.doc.toString() === fileEditorPanelState(end).content,
            {timeoutMs: 5000, description: 'end Enter source and TextEdit synchronization'});
          const endSource = fileEditorPanelState(end).content;
          endView.dispatch(endView.state.tr.insertText('typed'));
          endView.dom.dispatchEvent(new FocusEvent('blur'));
          await window.__yomuxTestWaitFor(() => fileEditorPanelState(end).content.includes('typed')
            && end._cmView.state.doc.toString() === fileEditorPanelState(end).content
            && serializeProseMirrorSource(end) === fileEditorPanelState(end).content,
            {timeoutMs: 5000, description: 'end paragraph typing source and TextEdit synchronization'});
          const result = {
            middleSource,
            endSource,
            endAfterTyping: fileEditorPanelState(end).content,
            middleTextEdit: middle._cmView.state.doc.toString(),
            endTextEdit: end._cmView.state.doc.toString(),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          };
          for (const panel of [middle, end]) {
            await removeOpenFile(panel.dataset.filePath, {confirmDirty: false});
          }
          done(result);
        })().catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["middleSource"] == "hello\n\nworld", metrics
    assert metrics["endSource"].endswith("\n\n"), metrics
    assert "<br>" not in metrics["endAfterTyping"], metrics
    assert metrics["middleTextEdit"] == metrics["middleSource"], metrics
    assert metrics["endTextEdit"] == metrics["endAfterTyping"], metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_viewedit_never_renders_literal_br_and_keeps_explicit_breaks(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const path = '/home/test/yolomux.dev/BR-MIGRATION.md';
          const source = 'before<br>\\nafter';
          const item = fileEditorItemFor(path);
          setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
          setFileEditorViewMode(path, 'split', item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panel.classList.add('active-pane');
          panel.style.width = '980px';
          panel.style.height = '560px';
              panelNodes.set(item, panel);
              document.getElementById('grid').append(panel);
              renderFileEditorPanel(panel, item);
              await window.__yomuxTestWaitFor(() => panel._pmView && panel._cmView);
              panel._pmView.dispatch(panel._pmView.state.tr.insertText('!', panel._pmView.state.doc.content.size - 1));
              await window.__yomuxTestWaitFor(() => fileEditorPanelState(panel).content.includes('!'));
              panel._pmView.dom.dispatchEvent(new FocusEvent('blur'));
          const explicitBreak = `before<br>${String.fromCharCode(10)}after!`;
          await window.__yomuxTestWaitFor(() => fileEditorPanelState(panel).content === explicitBreak
            && panel._cmView.state.doc.toString() === explicitBreak,
            {timeoutMs: 5000, description: 'explicit break blur source and TextEdit synchronization'});
          const metrics = {
            html: panel._pmView.dom.innerHTML,
            text: panel._pmView.state.doc.textContent,
            source: fileEditorPanelState(panel).content,
            cm: panel._cmView.state.doc.toString(),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          };
          // This fixture has no file on disk. Mark the draft saved so leaving the page does not prompt.
          const state = fileEditorPanelState(panel);
          state.original = state.content;
          state.dirty = false;
          done(metrics);
        })();
        """
    )
    assert "&lt;br&gt;" not in metrics["html"] and ">br<" not in metrics["html"], metrics
    assert metrics["text"] == "beforeafter!", metrics
    # An explicit <br> before a source newline is kept; a backslash break there would split the paragraph.
    assert metrics["source"] == "before<br>\nafter!", metrics
    assert metrics["source"] == metrics["cm"], metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_viewedit_second_contextmenu_and_touch_longpress_keep_shared_menu(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const path = '/home/test/yolomux.dev/CONTEXT.md';
          const item = fileEditorItemFor(path);
          setFileState(path, {kind: 'text', content: 'bold words here', original: 'bold words here', dirty: false, language: 'markdown'});
          setFileEditorViewMode(path, 'split', item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panel.classList.add('active-pane');
          panel.style.width = '980px';
          panel.style.height = '560px';
          panelNodes.set(item, panel);
          document.getElementById('grid').append(panel);
          renderFileEditorPanel(panel, item);
          await window.__yomuxTestWaitFor(() => panel._pmView);
          const view = panel._pmView;
          const p = view.dom.querySelector('p');
          const select = () => view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, 1, 5)));
          const fire = (type, extra = {}) => view.dom.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, clientX: 20, clientY: 20, ...extra}));
          select();
          view.dispatch(view.state.tr.addMark(1, 5, view.state.schema.marks.strong.create()));
          view.dispatch(view.state.tr.addMark(1, 5, view.state.schema.marks.strike.create()));
          view.dispatch(view.state.tr.addMark(1, 5, view.state.schema.marks.underline.create()));
          select();
          const first = fire('contextmenu');
          const firstMenu = document.querySelector('.markdown-preview-context-menu');
          const firstBoldChecked = firstMenu?.querySelector('[data-markdown-command="bold"]')?.getAttribute('aria-checked');
          firstMenu?.remove();
          select();
          const second = fire('contextmenu');
          const secondMenu = document.querySelector('.markdown-preview-context-menu');
          const secondBoldChecked = secondMenu?.querySelector('[data-markdown-command="bold"]')?.getAttribute('aria-checked');
          const secondStrikeChecked = secondMenu?.querySelector('[data-markdown-command="strike"]')?.getAttribute('aria-checked');
          const secondUnderlineChecked = secondMenu?.querySelector('[data-markdown-command="underline"]')?.getAttribute('aria-checked');
          secondMenu?.remove();
          select();
          const touchEvent = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20});
              touchEvent.yomuxTouchLongPress = true;
          const touchHandled = view.dom.dispatchEvent(touchEvent);
          done({
            firstPrevented: first === false,
            secondPrevented: second === false,
            touchPrevented: touchHandled === false,
            firstMenu: Boolean(firstMenu),
            secondMenu: Boolean(secondMenu),
            firstBoldChecked,
            secondBoldChecked,
            secondStrikeChecked,
            secondUnderlineChecked,
            marks: view.state.doc.firstChild.firstChild.marks.map(mark => mark.type.name),
            serialized: serializeProseMirrorSource(panel),
            touchMenu: Boolean(document.querySelector('.markdown-preview-context-menu')),
            errors: jsDebugFailureEvents('error'),
            rejections: jsDebugFailureEvents('rejection'),
          });
        })();
        """
    )
    assert metrics["firstPrevented"] is True, metrics
    assert metrics["secondPrevented"] is True, metrics
    assert metrics["touchPrevented"] is True, metrics
    assert metrics["firstMenu"] is True, metrics
    assert metrics["secondMenu"] is True, metrics
    assert metrics["firstBoldChecked"] == "true", metrics
    assert metrics["secondBoldChecked"] == "true", metrics
    assert metrics["secondStrikeChecked"] == "true", metrics
    assert metrics["secondUnderlineChecked"] == "true", metrics
    assert "strike" in metrics["marks"] and "underline" in metrics["marks"], metrics


def test_markdown_viewedit_link_context_menu_offers_url_actions(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/LINK.md';
            const source = '[YOmux](https://example.com/docs)';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('a[href]'));
            const link = panel._pmView.dom.querySelector('a[href]');
            const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20});
            const prevented = !link.dispatchEvent(event);
           const menu = document.querySelector('.markdown-preview-context-menu');
           const modify = [...(menu?.querySelectorAll('button') || [])].find(button => button.textContent.trim() === 'Edit URL');
           modify?.click();
           await window.__yomuxTestWaitFor(() => document.querySelector('.markdown-link-url-dialog [data-markdown-link-url-input]'));
           const urlDialog = document.querySelector('.markdown-link-url-dialog');
           const urlInput = urlDialog.querySelector('[data-markdown-link-url-input]');
           const dialogWidth = urlDialog.getBoundingClientRect().width;
           const inputWidth = urlInput.getBoundingClientRect().width;
           urlInput.value = 'https://example.com/updated';
           urlInput.dispatchEvent(new Event('input', {bubbles: true}));
           urlInput.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
           await window.__yomuxTestWaitFor(() => serializeProseMirrorSource(panel).includes('https://example.com/updated'));
           const modified = serializeProseMirrorSource(panel);
           const updatedLink = panel._pmView.dom.querySelector('a[href="https://example.com/updated"]');
           updatedLink.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
           const remove = [...document.querySelectorAll('.markdown-preview-context-menu button')].find(button => button.textContent.trim() === 'Remove URL');
           remove?.click();
           await window.__yomuxTestWaitFor(() => !serializeProseMirrorSource(panel).includes('https://example.com/updated'));
           done({
              prevented,
              labels: [...(menu?.children || [])].map(node => node.matches('button') ? node.textContent.trim() : node.querySelector(':scope > button')?.textContent.trim()).filter(Boolean),
             copyPaste: [...(menu?.querySelectorAll('.markdown-context-submenu-popover > button') || [])].map(button => button.textContent.trim()),
             modified,
             removed: serializeProseMirrorSource(panel),
             popup: Boolean(urlDialog),
             dialogWidth,
             inputWidth,
             errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["prevented"] is True, metrics
    assert metrics["labels"][:4] == ["Open URL in a new tab", "Copy URL", "Edit URL", "Remove URL"], metrics
    assert metrics["labels"][4:7] == ["Copy text", "Copy with format", "Paste"], metrics
    assert "https://example.com/updated" in metrics["modified"], metrics
    assert metrics["removed"] == "YOmux", metrics
    assert metrics["dialogWidth"] >= 700, metrics
    assert metrics["inputWidth"] >= 650, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_relative_link_context_menu_opens_yomux_editor(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/repo/README.md';
            const source = '[Development](docs/DEVELOPMENT.md)';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            const openedFiles = [];
            const openedUrls = [];
            const originalOpenFileInEditor = window.openFileInEditor;
            const originalWindowOpen = window.open;
            window.openFileInEditor = async (...args) => { openedFiles.push(args); return true; };
            window.open = (...args) => { openedUrls.push(args); return {}; };
            const originalMarked = window.marked;
            window.marked = {...window.marked, parse: () => '<p><a href="docs/DEVELOPMENT.md">Development</a></p>'};
            const previewPanel = document.createElement('div');
            previewPanel.className = 'file-editor-panel';
            previewPanel.dataset.filePath = path;
            const preview = document.createElement('div');
            preview.className = 'file-editor-preview-pane-panel markdown-body';
            previewPanel.append(preview);
            document.getElementById('grid').replaceChildren(previewPanel);
            renderMarkdownPreviewInto(preview, source, path, {context: 'local-link-menu'});
            if (preview._previewAsync) await preview._previewAsync;
            window.marked = originalMarked;
            const link = preview.querySelector('a[href]');
            link.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            const previewMenu = document.querySelector('.markdown-preview-context-menu');
            const previewLabels = [...(previewMenu?.querySelectorAll('button') || [])].map(button => button.textContent.trim());
            previewMenu?.querySelector('button')?.click();
            window.marked = {...window.marked, parse: () => '<p><a href="docs/DEVELOPMENT.md">Development</a></p>'};
            renderMarkdownPreviewInto(preview, source, path, {context: 'local-link-menu-readonly', readOnly: true});
            if (preview._previewAsync) await preview._previewAsync;
            window.marked = originalMarked;
            const readOnlyLink = preview.querySelector('a[href]');
            readOnlyLink.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            const readOnlyMenu = document.querySelector('.link-context-menu');
            const readOnlyLabels = [...(readOnlyMenu?.querySelectorAll('button') || [])].map(button => button.textContent.trim());
            readOnlyMenu?.querySelector('button')?.click();
            window.marked = {...window.marked, parse: () => '<p><a href="https://example.com/docs">External</a></p>'};
            renderMarkdownPreviewInto(preview, '[External](https://example.com/docs)', path, {context: 'external-link-menu', readOnly: true});
            if (preview._previewAsync) await preview._previewAsync;
            const externalLink = preview.querySelector('a[href]');
            const externalClickPrevented = !externalLink.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));
            window.marked = originalMarked;
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').replaceChildren(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('a[href]'));
            const viewEditLink = panel._pmView.dom.querySelector('a[href]');
            viewEditLink.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            const viewEditMenu = document.querySelector('.markdown-preview-context-menu');
            const viewEditLabels = [...(viewEditMenu?.querySelectorAll('button') || [])].map(button => button.textContent.trim());
            viewEditMenu?.querySelector('button')?.click();
            await Promise.resolve();
            window.openFileInEditor = originalOpenFileInEditor;
            window.open = originalWindowOpen;
            done({
              previewLabels,
              readOnlyLabels,
              viewEditLabels,
              externalClickPrevented,
              openedFiles: openedFiles.map(args => ({path: args[0], title: args[1], viewMode: args[2]?.viewMode})),
              openedUrls,
              anchorHref: link?.href || '',
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["previewLabels"][0] == "Open in a new Editor", metrics
    assert metrics["readOnlyLabels"][0] == "Open in a new Editor", metrics
    assert metrics["viewEditLabels"][:3] == ["Open in a new Editor", "Copy URL", "Edit URL"], metrics
    assert metrics["externalClickPrevented"] is True, metrics
    assert metrics["openedUrls"] == [["https://example.com/docs", "_blank", "noopener,noreferrer"]], metrics
    assert metrics["openedFiles"] == [
        {"path": "/home/test/repo/docs/DEVELOPMENT.md", "title": "DEVELOPMENT.md", "viewMode": "preview"},
        {"path": "/home/test/repo/docs/DEVELOPMENT.md", "title": "DEVELOPMENT.md", "viewMode": "preview"},
        {"path": "/home/test/repo/docs/DEVELOPMENT.md", "title": "DEVELOPMENT.md", "viewMode": "preview"},
    ], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_link_context_menu_selects_link_without_prior_highlight(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/LINK_DIRECT.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: '[Link](https://example.com)', original: '', dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('a[href]'));
            const view = panel._pmView;
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, 1, 1)));
            const link = view.dom.querySelector('a[href]');
            link.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            const menu = document.querySelector('.markdown-preview-context-menu');
            done({
              selectedText: view.state.doc.textBetween(view.state.selection.from, view.state.selection.to, '\\n'),
              labels: [...(menu?.querySelectorAll('button') || [])].map(button => button.textContent.trim()),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["selectedText"] == "Link", metrics
    assert metrics["labels"][:4] == ["Open URL in a new tab", "Copy URL", "Edit URL", "Remove URL"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_table_link_context_menu_opens(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/TABLE_LINK.md';
            const source = '| Name | Link |\\n| --- | --- |\\n| Example | [Link](https://example.com) |';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('table a[href]'));
            const view = panel._pmView;
            const link = view.dom.querySelector('table a[href]');
            const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20});
            const prevented = !link.dispatchEvent(event);
            const menu = document.querySelector('.markdown-preview-context-menu');
            done({
              prevented,
              labels: [...(menu?.querySelectorAll('button') || [])].map(button => button.textContent.trim()),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["prevented"] is True, metrics
    assert metrics["labels"][:2] == ["Open URL in a new tab", "Copy URL"], metrics
    assert [label for label in metrics["labels"] if label.startswith("Insert ")] == [
        "Insert column left", "Insert column right", "Insert row above", "Insert row below",
    ], metrics
    assert metrics["labels"][-2:] == ["Delete row", "Delete column"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


@pytest.mark.parametrize("action", ["add", "edit"])
@pytest.mark.parametrize("mutation", ["before", "replace", "remark", "destroy"])
def test_markdown_link_dialog_tracks_its_original_target(browser, tmp_path, action, mutation):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const [action, mutation, done] = arguments;
        (async () => {
          const originalDialog = showFileEditorDecisionDialog;
          let cleanupPath = null, cleanupItem = null, cleanupSource = null;
          let finish = null, pending = null, result = null;
          try {
            const path = '/fixture/link-dialog.md', source = action === 'edit'
              ? 'Before [target](https://example.com/old) after' : 'Before target after';
            const item = fileEditorItemFor(path);
            cleanupPath = path;
            cleanupItem = item;
            cleanupSource = source;
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView);
            const view = panel._pmView;
            showFileEditorDecisionDialog = () => new Promise(resolve => { finish = resolve; });
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, 8, 14)));
            pending = action === 'edit' ? modifyMarkdownLinkUrl(view, view.dom.querySelector('a')) : addMarkdownLinkUrl(view);
            if (mutation === 'before') view.dispatch(view.state.tr.insertText('new ', 1));
            if (mutation === 'replace') view.dispatch(view.state.tr.insertText('CHANGED', 8, 14));
            if (mutation === 'remark') view.dispatch(view.state.tr.addMark(8, 14, view.state.schema.marks.strong.create()));
            const before = view.state.doc.toJSON();
            if (mutation === 'destroy') destroyProseMirrorPanel(panel);
            view._markdownLinkUrlDialogValue = 'https://example.com/new';
            finish('save');
            finish = null;
            const applied = await pending;
            result = {applied, before, after: view.state.doc.toJSON(), text: view.state.doc.textContent,
              links: JSON.stringify(view.state.doc.toJSON()), errors: jsDebugFailureEvents('error')};
          } catch (error) { result = {failure: String(error.stack || error)}; }
          finally {
            showFileEditorDecisionDialog = originalDialog;
            if (finish) {
              finish('cancel');
              finish = null;
            }
            if (pending) await Promise.allSettled([pending]);
            if (cleanupPath && cleanupItem) {
              clearFileAutosaveTimer(cleanupPath);
              releaseFileEditorItem(cleanupPath, cleanupItem);
              clearFileAutosaveTimer(cleanupPath);
              const state = fileStateFor(cleanupPath);
              if (state) {
                state.content = cleanupSource;
                state.original = cleanupSource;
                state.dirty = false;
              }
              deleteFileState(cleanupPath);
            }
          }
          done(result);
        })();
        """, action, mutation,
    )
    assert "failure" not in metrics, metrics
    assert metrics["applied"] is (mutation == "before"), metrics
    if mutation == "before":
        assert metrics["text"] == "new Before target after", metrics
        assert 'https://example.com/new' in metrics["links"], metrics
        text_nodes = metrics["after"]["content"][0]["content"]
        assert [node["text"] for node in text_nodes if any(mark["type"] == "link" for mark in node.get("marks", []))] == ["target"], metrics
    else:
        assert metrics["after"] == metrics["before"], metrics
    assert metrics["errors"] == [], metrics


def test_markdown_viewedit_selected_text_context_menu_adds_url(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/ADD_LINK.md';
            const source = 'Link this text';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView);
            const view = panel._pmView;
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, 1, 5)));
            const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20});
            const prevented = !view.dom.dispatchEvent(event);
            const menu = document.querySelector('.markdown-preview-context-menu');
            const add = [...(menu?.querySelectorAll('button') || [])].find(button => button.textContent.trim() === 'Add URL');
            add?.click();
            await window.__yomuxTestWaitFor(() => document.querySelector('.markdown-link-url-dialog [data-markdown-link-url-input]'));
            const dialog = document.querySelector('.markdown-link-url-dialog');
            const input = dialog.querySelector('[data-markdown-link-url-input]');
            input.value = 'https://example.com/added';
            input.dispatchEvent(new Event('input', {bubbles: true}));
            dialog.querySelector('[data-dialog-action="save"]').click();
            await window.__yomuxTestWaitFor(() => serializeProseMirrorSource(panel).includes('https://example.com/added'));
            done({
              prevented,
              labels: [...(menu?.querySelectorAll('button') || [])].map(button => button.textContent.trim()),
              source: serializeProseMirrorSource(panel),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["prevented"] is True, metrics
    assert metrics["labels"][0] == "Add URL", metrics
    assert "[Link](https://example.com/added)" in metrics["source"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_url_actions_do_not_show_i18n_keys(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/LINK_FALLBACK.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: '[Link](https://example.com)', original: '', dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('a[href]'));
            const originalT = window.t;
            window.t = key => key;
            panel._pmView.dom.querySelector('a[href]').dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            const labels = [...document.querySelectorAll('.markdown-preview-context-menu button')].map(button => button.textContent.trim());
            window.t = originalT;
            done({labels, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["labels"][:4] == ["Open URL in a new tab", "Copy URL", "Edit URL", "Remove URL"], metrics
    assert not any(label.startswith("contextmenu.") for label in metrics["labels"]), metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_copy_image_uses_clipboard_formats(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalWrite = navigator.clipboard.write;
          try {
            const path = '/home/test/yolomux.dev/IMAGE_COPY.md';
            const source = '![table](table.png)';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item); addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item); panel.classList.add('active-pane'); panelNodes.set(item, panel); document.getElementById('grid').append(panel); renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('img'));
            const image = panel._pmView.dom.querySelector('img');
            await window.__yomuxTestWaitFor(() => image.complete && image.naturalWidth > 0, {description: 'decoded ViewEditor image'});
            const writes = [];
            navigator.clipboard.write = async items => { await Promise.all(items[0].types.map(type => items[0].getType(type))); writes.push(items[0].types.slice()); };
            image.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            const labels = [...document.querySelectorAll('.markdown-preview-context-menu button')].map(node => node.textContent.trim());
            const button = [...document.querySelectorAll('.markdown-preview-context-menu button')].find(node => node.textContent.trim() === 'Copy image');
            button?.click();
            await window.__yomuxTestWaitFor(() => writes.length === 1, {description: "decoded image clipboard write"});
            done({labels, writes, src: image.src, currentSrc: image.currentSrc, complete: image.complete, naturalWidth: image.naturalWidth, secure: globalThis.isSecureContext, hasClipboardItem: Boolean(globalThis.ClipboardItem), hasWrite: Boolean(navigator.clipboard?.write), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) { done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}); }
          finally { navigator.clipboard.write = originalWrite; }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert "Copy image" in metrics["labels"], metrics
    assert metrics["writes"] and {"image/png", "text/html", "text/plain"} <= set(metrics["writes"][0]), metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


@pytest.mark.parametrize("kind", ["image", "selection"])
@pytest.mark.parametrize("failure", ["permission", "decode"])
def test_markdown_clipboard_failures_are_visible_without_unhandled_rejections(browser, tmp_path, kind, failure):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const kind = arguments[0], failure = arguments[1], done = arguments[arguments.length - 1];
        (async () => {
          const originalWrite = navigator.clipboard.write;
          const originalFetch = window.fetch;
          try {
            const path = '/home/test/yolomux.dev/CLIPBOARD_FAILURE.md';
            const source = 'Before ![table](table.png) after';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item); addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item); panel.classList.add('active-pane');
            panelNodes.set(item, panel); document.getElementById('grid').append(panel); renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('img')?.naturalWidth > 0);
            const image = panel._pmView.dom.querySelector('img');
            if (failure === 'decode') window.fetch = (input, options) => new URL(String(input), location.href).pathname === '/api/fs/raw'
              ? Promise.resolve(new Response('invalid clipboard image', {headers: {'Content-Type': 'image/webp'}}))
              : originalFetch(input, options);
            navigator.clipboard.write = async items => {
              if (failure === 'permission') throw new DOMException('clipboard permission sentinel', 'NotAllowedError');
              await Promise.all(items[0].types.map(type => items[0].getType(type)));
            };
            if (kind === 'image') {
              image.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            } else {
              const range = document.createRange(); range.selectNodeContents(panel._pmView.dom.querySelector('p'));
              const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
              panel._pmView.dom.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            }
            const label = kind === 'image' ? 'Copy image' : 'Copy with format';
            [...document.querySelectorAll('.markdown-preview-context-menu button')].find(node => node.textContent.trim() === label).click();
            await window.__yomuxTestWaitFor(() => jsDebugFailureEvents('rejection').length
              || document.querySelector('#status .err')?.textContent.includes('copy failed'),
              {description: 'clipboard failure outcome'});
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return {notices: document.querySelector('#status .err')?.textContent || '',
              errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')};
          } finally {
            navigator.clipboard.write = originalWrite;
            window.fetch = originalFetch;
          }
        })().then(done, error => done({failure: String(error?.stack || error), rejections: jsDebugFailureEvents('rejection')}));
        """, kind, failure,
    )
    assert "failure" not in metrics, metrics
    assert "copy failed" in metrics["notices"], metrics
    assert ("clipboard permission sentinel" if failure == "permission" else "decoded") in metrics["notices"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_copy_mixed_text_and_image_uses_rich_clipboard(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const originalWrite = navigator.clipboard.write;
          try {
            const path = '/home/test/yolomux.dev/MIXED_COPY.md';
            const source = 'Before ![table](table.png) after';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item); addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item); panel.classList.add('active-pane'); panelNodes.set(item, panel); document.getElementById('grid').append(panel); renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('img'));
            const view = panel._pmView; const paragraph = view.dom.querySelector('p');
            await window.__yomuxTestWaitFor(() => [...paragraph.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0), {description: 'decoded ViewEditor selection images'});
            const range = document.createRange(); range.selectNodeContents(paragraph);
            const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
            const writes = [];
            navigator.clipboard.write = async items => { await Promise.all(items[0].types.map(type => items[0].getType(type))); writes.push(items[0].types.slice()); };
            const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20});
            view.dom.dispatchEvent(event);
            const button = [...document.querySelectorAll('.markdown-preview-context-menu button')].find(node => node.textContent.trim() === 'Copy with format');
            button?.click(); await window.__yomuxTestWaitFor(() => writes.length === 1, {description: "decoded rich clipboard write"});
            done({writes, text: selection.toString(), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) { done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}); }
          finally { navigator.clipboard.write = originalWrite; }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert "Before" in metrics["text"] and "after" in metrics["text"], metrics
    assert metrics["writes"] and {"text/plain", "text/html", "image/png"} <= set(metrics["writes"][0]), metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_link_context_menu_survives_panel_capture(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/LINK_CAPTURE.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: '[Link](https://example.com)', original: '', dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('a[href]'));
            const link = panel._pmView.dom.querySelector('a[href]');
            let captured = false;
            panel._pmPreviewPane.addEventListener('contextmenu', event => { captured = event.defaultPrevented; }, true);
            link.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20}));
            done({captured, menu: Boolean(document.querySelector('.markdown-preview-context-menu')), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["captured"] is True, metrics
    assert metrics["menu"] is True, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_viewedit_global_link_guard_suppresses_native_menu(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/LINK_GUARD.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: '[Link](https://example.com)', original: '', dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom.querySelector('a[href]'));
            const link = panel._pmView.dom.querySelector('a[href]');
            let prevented = false;
            document.addEventListener('contextmenu', event => { prevented = event.defaultPrevented; }, true);
            const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 20, clientY: 20});
            link.dispatchEvent(event);
            done({prevented: event.defaultPrevented, observed: prevented, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert metrics["prevented"] is True and metrics["observed"] is True, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_editor_preview_direct_media_formats_use_shared_dispatch(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
        const originalFetch = window.fetch;
        try {
                const rawRequests = [];
                const fixturePng = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), ch => ch.charCodeAt(0));
                const externalDataUrl = `data:image/png;base64,${btoa(String.fromCharCode(...fixturePng))}`;
                window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), window.location.href);
                if (url.pathname === '/api/fs/raw') {
                  rawRequests.push(`${url.pathname}${url.search}`);
                  if (String(url.searchParams.get('path') || '').endsWith('/diagram.svg')) {
                    return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1200" viewBox="0 0 1800 1200"><rect width="1800" height="1200" fill="#202938"/><rect x="160" y="160" width="420" height="200" fill="#3c78d8"/><text x="370" y="275" fill="white" font-size="64" text-anchor="middle">Start</text><rect x="1220" y="820" width="420" height="200" fill="#38845f"/><text x="1430" y="935" fill="white" font-size="64" text-anchor="middle">Finish</text></svg>', {status: 200, headers: {'Content-Type': 'image/svg+xml'}});
                  }
                  if (!['.mp3', '.mp4'].some(suffix => String(url.searchParams.get('path') || '').toLowerCase().endsWith(suffix))) {
                    return new Response(fixturePng, {status: 200, headers: {'Content-Type': 'image/png'}});
                  }
          }
          return originalFetch(input, options);
        };
        const mount = document.getElementById('grid');
        const waitImage = image => new Promise(resolve => {
          if (!image) return resolve(false);
          if (image.complete && image.naturalWidth > 0) return resolve(true);
          const finish = () => resolve(image.naturalWidth > 0);
          image.addEventListener('load', finish, {once: true});
          image.addEventListener('error', finish, {once: true});
        });
        const makePanel = (path, state, mode = 'preview') => {
          const item = fileEditorItemFor(path);
          setFileState(path, state);
          setFileEditorViewMode(path, mode, item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panel.classList.add('active-pane');
          panel.style.width = '860px';
          panel.style.height = '420px';
          panelNodes.set(item, panel);
          mount.append(panel);
          renderFileEditorPanel(panel, item);
          return {item, panel};
        };
        const png = makePanel('/home/test/repo/assets/photo.png', {kind: 'image', mtime: 11, size: 1234, content: '', original: '', dirty: false});
        const apng = makePanel('/home/test/repo/assets/animation.apng', {kind: 'image', mtime: 111, size: 1534, content: '', original: '', dirty: false});
        const jpg = makePanel('/home/test/repo/assets/photo.jpg', {kind: 'image', mtime: 12, size: 2234, content: '', original: '', dirty: false});
        const gif = makePanel('/home/test/repo/assets/spinner.gif', {kind: 'image', mtime: 13, size: 3234, content: '', original: '', dirty: false});
        const webp = makePanel('/home/test/repo/assets/photo.webp', {kind: 'image', mtime: 131, size: 3334, content: '', original: '', dirty: false});
        const bmp = makePanel('/home/test/repo/assets/photo.bmp', {kind: 'image', mtime: 132, size: 3434, content: '', original: '', dirty: false});
        const ico = makePanel('/home/test/repo/assets/favicon.ico', {kind: 'image', mtime: 133, size: 3534, content: '', original: '', dirty: false});
        const avif = makePanel('/home/test/repo/assets/photo.avif', {kind: 'image', mtime: 134, size: 3634, content: '', original: '', dirty: false});
        const svg = makePanel('/home/test/repo/assets/diagram.svg', {kind: 'image', mtime: 14, size: 4234, content: '', original: '', dirty: false});
        const pdf = makePanel('/home/test/repo/spec.pdf', {kind: 'media', mediaKind: 'pdf', mtime: 15, size: 5234, content: '', original: '', dirty: false});
        const audio = makePanel('/home/test/repo/sound.mp3', {kind: 'media', mediaKind: 'audio', mtime: 151, size: 6234, content: '', original: '', dirty: false});
        const video = makePanel('/home/test/repo/movie.mp4', {kind: 'media', mediaKind: 'video', mtime: 152, size: 7234, content: '', original: '', dirty: false});
        const tiff = makePanel('/home/test/repo/assets/photo.tiff', {kind: 'media', mediaKind: 'unsupported-image', mime: 'image/tiff', mtime: 153, size: 8234, content: '', original: '', dirty: false});
        const archive = makePanel('/home/test/repo/archive.zip', {kind: 'media', mediaKind: 'unsupported-archive', mime: 'application/zip', mtime: 154, size: 9234, content: '', original: '', dirty: false});
        const parquet = makePanel('/home/test/repo/data.parquet', {kind: 'media', mediaKind: 'unsupported-data', mime: 'application/vnd.apache.parquet', mtime: 155, size: 10234, content: '', original: '', dirty: false});
        const code = makePanel('/home/test/repo/app.py', {kind: 'text', mtime: 16, size: 64, content: 'print("hello")\\n', original: 'print("hello")\\n', dirty: false, language: 'python'});
        const text = makePanel('/home/test/repo/notes.txt', {kind: 'text', mtime: 17, size: 24, content: 'plain notes\\n', original: 'plain notes\\n', dirty: false, language: 'text'});
        const unsupported = makePanel('/home/test/repo/archive.bin', {kind: 'too-large', size: 999999, maxBytes: 1024, error: 'binary preview blocked'});
        const initialPngPane = png.panel.querySelector('.file-editor-image-panel');
        if (initialPngPane?._previewAsync) await initialPngPane._previewAsync;
        const initialPngImage = initialPngPane?.querySelector('img.file-editor-image');
        await waitImage(initialPngImage);
        const initialPngSrc = initialPngImage?.getAttribute('src') || '';
        setFileState('/home/test/repo/assets/photo.png', {kind: 'image', mtime: 11, mtime_ns: 11000000001, size: 1234, content: '', original: '', dirty: false});
        renderFileEditorPanel(png.panel, png.item);
        const imagePanes = [png, apng, jpg, gif, webp, bmp, ico, avif, svg]
          .map(({panel}) => panel.querySelector('.file-editor-image-panel'));
        const mediaPanes = [
          audio.panel.querySelector('.file-editor-preview-pane-panel'),
          video.panel.querySelector('.file-editor-preview-pane-panel'),
        ];
        const pendingPanes = imagePanes.concat(mediaPanes);
        await Promise.all(pendingPanes.map(pane => pane?._previewAsync).filter(Boolean));
        await window.__yomuxTestWaitFor(() => mediaPanes.every(pane => pane.querySelector('audio, video')?.readyState >= 1),
          {description: 'decoded native audio and video metadata'});
        await Promise.all(imagePanes.map(pane => waitImage(pane?.querySelector('img'))));
        const refreshedPngImage = png.panel.querySelector('.file-editor-image-panel img.file-editor-image');
        const imageInfo = ({panel}) => {
          const img = panel.querySelector('.file-editor-image-panel img.file-editor-image');
          return {
            imagePaneHidden: panel.querySelector('.file-editor-image-panel')?.hidden === true,
            previewPaneHidden: panel.querySelector('.file-editor-preview-pane-panel')?.hidden === true,
            src: img?.getAttribute('src') || '',
            naturalWidth: img?.naturalWidth || 0,
            naturalHeight: img?.naturalHeight || 0,
            hasInlineSvg: Boolean(panel.querySelector('svg')),
            mode: editorViewModeFor(panel.dataset.filePath, panel.dataset.layoutItem),
            editButtonHidden: panel.querySelector('[data-editor-mode="edit"]')?.hidden === true,
            splitButtonAbsent: !panel.querySelector('[data-editor-mode="split"]'),
            previewButtonHidden: panel.querySelector('[data-editor-mode="preview"]')?.hidden === true,
            zoomToolbarExists: Boolean(panel.querySelector('.file-editor-image-panel .file-editor-preview-zoom-toolbar')),
            zoomActions: Array.from(panel.querySelectorAll('.file-editor-image-panel [data-preview-zoom-action]')).map(button => button.dataset.previewZoomAction),
            zoomPan: panel.querySelector('.file-editor-image-panel')?.dataset.previewZoomPan || '',
          };
        };
        const fallbackInfo = ({panel}) => ({
          previewPaneHidden: panel.querySelector('.file-editor-preview-pane-panel')?.hidden === true,
          title: panel.querySelector('.file-editor-preview-fallback .file-editor-empty-title')?.textContent || '',
          text: panel.querySelector('.file-editor-preview-fallback')?.textContent || '',
          modeControlHidden: panel.querySelector('.file-editor-mode-control-panel')?.hidden === true,
        });
        const pdfFrame = pdf.panel.querySelector('.file-editor-pdf-preview');
        const editorOnlyInfo = ({panel}) => ({
          mode: editorViewModeFor(panel.dataset.filePath, panel.dataset.layoutItem),
          previewPaneHidden: panel.querySelector('.file-editor-preview-pane-panel')?.hidden === true,
          codeMirrorHidden: panel.querySelector('.file-editor-codemirror-panel')?.hidden === true,
          modeControlHidden: panel.querySelector('.file-editor-mode-control-panel')?.hidden === true,
        });
        const result = {
          png: imageInfo(png),
          apng: imageInfo(apng),
          jpg: imageInfo(jpg),
          gif: imageInfo(gif),
          webp: imageInfo(webp),
          bmp: imageInfo(bmp),
          ico: imageInfo(ico),
          avif: imageInfo(avif),
          svg: imageInfo(svg),
          pdf: {
            previewPaneHidden: pdf.panel.querySelector('.file-editor-preview-pane-panel')?.hidden === true,
            iframeSrc: pdfFrame?.getAttribute('src') || '',
            sandbox: pdfFrame?.getAttribute('sandbox'),
            fallbackText: pdf.panel.querySelector('.file-editor-preview-fallback')?.textContent || '',
            editButtonHidden: pdf.panel.querySelector('[data-editor-mode="edit"]')?.hidden === true,
            splitButtonAbsent: !pdf.panel.querySelector('[data-editor-mode="split"]'),
            previewButtonHidden: pdf.panel.querySelector('[data-editor-mode="preview"]')?.hidden === true,
          },
          audio: {
            mediaSrc: audio.panel.querySelector('audio.file-editor-native-media')?.getAttribute('src') || '',
            controls: audio.panel.querySelector('audio.file-editor-native-media')?.controls === true,
            fallbackText: audio.panel.querySelector('.file-editor-preview-fallback')?.textContent || '',
          },
          video: {
            mediaSrc: video.panel.querySelector('video.file-editor-native-media')?.getAttribute('src') || '',
            controls: video.panel.querySelector('video.file-editor-native-media')?.controls === true,
            autoplay: video.panel.querySelector('video.file-editor-native-media')?.autoplay === true,
            fallbackText: video.panel.querySelector('.file-editor-preview-fallback')?.textContent || '',
          },
          tiff: fallbackInfo(tiff),
          archive: fallbackInfo(archive),
          parquet: fallbackInfo(parquet),
          code: editorOnlyInfo(code),
          text: editorOnlyInfo(text),
          unsupported: {
            imagePaneHidden: unsupported.panel.querySelector('.file-editor-image-panel')?.hidden === true,
            previewPaneHidden: unsupported.panel.querySelector('.file-editor-preview-pane-panel')?.hidden === true,
            text: unsupported.panel.textContent || '',
            modeControlHidden: unsupported.panel.querySelector('.file-editor-mode-control-panel')?.hidden === true,
          },
          pngRefresh: {
            before: initialPngSrc,
            after: refreshedPngImage?.getAttribute('src') || '',
            version: png.panel.querySelector('.file-editor-image-panel')?.dataset.imageVersion || '',
          },
          rawRequests,
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
        };
        done(result);
        } catch (error) {
          done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        } finally { window.fetch = originalFetch; }
        })();
        """
    )
    assert "error" not in metrics, metrics
    for key in ("png", "apng", "jpg", "gif", "webp", "bmp", "ico", "avif", "svg"):
        assert metrics[key]["imagePaneHidden"] is False, metrics
        assert metrics[key]["previewPaneHidden"] is True, metrics
        assert metrics[key]["src"].startswith("blob:"), f"{key}: {metrics[key]!r}; requests={metrics['rawRequests']!r}"
        assert metrics[key]["naturalWidth"] > 0 and metrics[key]["naturalHeight"] > 0, (key, metrics[key])
        assert metrics[key]["mode"] == "preview", metrics
        assert metrics[key]["previewButtonHidden"] is False, metrics
        assert metrics[key]["editButtonHidden"] is True, metrics
        assert metrics[key]["splitButtonAbsent"] is True, metrics
        assert metrics[key]["zoomToolbarExists"] is True, metrics
        assert metrics[key]["zoomActions"] == ["out", "fit", "actual", "in"], metrics
        assert metrics[key]["zoomPan"] == "1", metrics
    assert metrics["pngRefresh"]["before"].startswith("blob:"), metrics
    assert metrics["pngRefresh"]["after"].startswith("blob:"), metrics
    assert metrics["pngRefresh"]["before"] != metrics["pngRefresh"]["after"], metrics
    assert metrics["pngRefresh"]["version"] == '["","11000000001",1234]', metrics
    requested_media = {
        (query["path"][0], query["v"][0])
        for request in metrics["rawRequests"]
        if (query := parse_qs(urlparse(request).query)).get("path") and query.get("v")
    }
    for expected in (
        ("/home/test/repo/assets/photo.png", '["","11",1234]'),
        ("/home/test/repo/assets/photo.png", '["","11000000001",1234]'),
        ("/home/test/repo/assets/animation.apng", '["","111",1534]'),
        ("/home/test/repo/assets/photo.jpg", '["","12",2234]'),
        ("/home/test/repo/assets/spinner.gif", '["","13",3234]'),
        ("/home/test/repo/assets/photo.webp", '["","131",3334]'),
        ("/home/test/repo/assets/photo.bmp", '["","132",3434]'),
        ("/home/test/repo/assets/favicon.ico", '["","133",3534]'),
        ("/home/test/repo/assets/photo.avif", '["","134",3634]'),
        ("/home/test/repo/assets/diagram.svg", '["","14",4234]'),
        ("/home/test/repo/sound.mp3", '["","151",6234]'),
        ("/home/test/repo/movie.mp4", '["","152",7234]'),
    ):
        assert expected in requested_media, metrics
    assert metrics["svg"]["hasInlineSvg"] is False, metrics
    assert metrics["pdf"]["previewPaneHidden"] is False, metrics
    assert metrics["pdf"]["iframeSrc"].startswith("/static/vendor/pdfjs/web/viewer.html?file="), metrics
    assert "spec.pdf" in metrics["pdf"]["iframeSrc"], metrics
    assert metrics["pdf"]["sandbox"] is None, metrics
    assert "Open" in metrics["pdf"]["fallbackText"] and "Download" in metrics["pdf"]["fallbackText"], metrics
    assert metrics["pdf"]["editButtonHidden"] is True and metrics["pdf"]["splitButtonAbsent"] is True, metrics
    assert metrics["pdf"]["previewButtonHidden"] is False, metrics
    assert metrics["audio"]["mediaSrc"].startswith("blob:"), metrics
    assert metrics["audio"]["controls"] is True, metrics
    assert "Open" in metrics["audio"]["fallbackText"] and "Download" in metrics["audio"]["fallbackText"], metrics
    assert metrics["video"]["mediaSrc"].startswith("blob:"), metrics
    assert metrics["video"]["controls"] is True and metrics["video"]["autoplay"] is False, metrics
    assert "Open" in metrics["video"]["fallbackText"] and "Download" in metrics["video"]["fallbackText"], metrics
    assert metrics["tiff"]["previewPaneHidden"] is False, metrics
    assert "recognized but not previewable" in metrics["tiff"]["title"], metrics
    assert "image/tiff" in metrics["tiff"]["text"] and "Open" in metrics["tiff"]["text"] and "Download" in metrics["tiff"]["text"], metrics
    assert "Archive preview is not expanded" in metrics["archive"]["title"], metrics
    assert "application/zip" in metrics["archive"]["text"], metrics
    assert "external viewer" in metrics["parquet"]["title"], metrics
    assert "application/vnd.apache.parquet" in metrics["parquet"]["text"], metrics
    assert metrics["code"]["mode"] == "preview", metrics
    assert metrics["code"]["previewPaneHidden"] is False, metrics
    assert metrics["code"]["modeControlHidden"] is False, metrics
    assert metrics["text"]["mode"] == "preview", metrics
    assert metrics["text"]["previewPaneHidden"] is False, metrics
    assert metrics["text"]["modeControlHidden"] is False, metrics
    assert metrics["unsupported"]["modeControlHidden"] is True, metrics
    assert "File is too large to preview" in metrics["unsupported"]["text"], metrics
    assert "binary preview blocked" in metrics["unsupported"]["text"], metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics

    image_viewport = browser.find_element(
        By.CSS_SELECTOR,
        '[data-file-path="/home/test/repo/assets/diagram.svg"] .file-editor-preview-zoom-viewport',
    )
    # The format inventory mounts many panels; stage only this image for the native gesture.
    browser.execute_script("document.getElementById('grid').replaceChildren(arguments[0].closest('.panel'))", image_viewport)
    pan_before = browser.execute_script(
        """const viewport = arguments[0];
        const shell = viewport.closest('.file-editor-preview-zoom-shell');
        for (let index = 0; index < 4; index += 1) shell.querySelector('[data-preview-zoom-action="in"]').click();
        viewport.scrollLeft = Math.max(0, (viewport.scrollWidth - viewport.clientWidth) / 2);
        viewport.scrollTop = Math.max(0, (viewport.scrollHeight - viewport.clientHeight) / 2);
        return {left: viewport.scrollLeft, top: viewport.scrollTop, maxLeft: viewport.scrollWidth - viewport.clientWidth,
          maxTop: viewport.scrollHeight - viewport.clientHeight};""",
        image_viewport,
    )
    hit = browser.execute_script("const v=arguments[0],r=v.getBoundingClientRect(),n=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {inside:v.contains(n),tag:n?.tagName,cls:n?.className,rect:r.toJSON()}", image_viewport)
    assert hit['inside'], hit
    ActionChains(browser).move_to_element(image_viewport).click_and_hold().move_by_offset(-90, -70).release().perform()
    pan_after = browser.execute_script(
        """const viewport = arguments[0]; return {left: viewport.scrollLeft, top: viewport.scrollTop,
        panning: viewport.closest('.file-editor-preview-zoom-shell')?.classList.contains('file-editor-preview-zoom-panning')};""",
        image_viewport,
    )
    assert pan_before["maxLeft"] > 0 or pan_before["maxTop"] > 0, pan_before
    assert pan_after["left"] > pan_before["left"] or pan_after["top"] > pan_before["top"], {"before": pan_before, "after": pan_after}
    assert pan_after["panning"] is False, pan_after


def test_editor_opens_mermaid_source_preview_by_default(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const originalFetch = window.fetch.bind(window);
            const path = '/home/test/repo/chart.mmd';
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), 'https://localhost');
              if (url.pathname === '/api/fs/info') {
                if ((url.searchParams.get('path') || '') !== path) {
                  return new Response(JSON.stringify({error: 'unexpected fixture path'}), {
                    status: 404,
                    headers: {'Content-Type': 'application/json'},
                  });
                }
                return new Response(JSON.stringify({path, name: 'chart.mmd', kind: 'file', realpath: path, repo_root: '/home/test/repo', relative_path: 'chart.mmd'}), {
                  status: 200,
                  headers: {'Content-Type': 'application/json'},
                });
              }
              if (url.pathname === '/api/fs/read') {
                return new Response(JSON.stringify({
                  path,
                  name: 'chart.mmd',
                  size: 17,
                  mtime: 20,
                  content: 'graph TD; A-->B;',
                }), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
              return originalFetch(input, options);
            };
            const mermaidCalls = [];
            window.mermaid = {
              initialize(config) {
                window.__directMermaidConfig = config;
              },
              async render(id, source) {
                mermaidCalls.push({id, source});
                return {svg: '<svg viewBox="0 0 100 40"><text>Direct Mermaid</text></svg>'};
              },
            };
            const item = await openFileInEditor(path, {name: 'chart.mmd', size: 17, mtime: 20}, {userInitiated: true});
            const panel = panelNodes.get(item);
            const preview = panel?.querySelector('.file-editor-preview-pane-panel');
            if (preview?._previewAsync) await preview._previewAsync;
            await frame();
            await frame();
            setFileEditorViewMode(path, 'edit', item);
            const modeAfterEditRequest = editorViewModeFor(path, item);
            setFileEditorViewMode(path, 'split', item);
            const modeAfterSplitRequest = editorViewModeFor(path, item);
            done({
              item,
              mode: editorViewModeFor(path, item),
              previewHidden: preview?.hidden === true,
              modeControlHidden: panel?.querySelector('.file-editor-mode-control-panel')?.hidden === true,
              modeAfterEditRequest,
              modeAfterSplitRequest,
              imageExists: Boolean(preview?.querySelector('img.mermaid-preview-image')),
              imageSrcPrefix: String(preview?.querySelector('img.mermaid-preview-image')?.getAttribute('src') || '').slice(0, 5),
              calls: mermaidCalls,
              config: window.__directMermaidConfig || {},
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
    assert metrics["mode"] == "preview", metrics
    assert metrics["previewHidden"] is False, metrics
    assert metrics["modeControlHidden"] is True, metrics
    assert metrics["modeAfterEditRequest"] == "preview", metrics
    assert metrics["modeAfterSplitRequest"] == "preview", metrics
    assert metrics["imageExists"] is True, metrics
    assert metrics["imageSrcPrefix"] in ("blob:", "data:"), metrics
    assert metrics["calls"], metrics
    assert {call["source"] for call in metrics["calls"]} == {"graph TD; A-->B;"}, metrics
    assert metrics["config"]["startOnLoad"] is False, metrics
    assert metrics["config"]["securityLevel"] == "strict", metrics
    assert metrics["config"]["htmlLabels"] is False, metrics
    assert metrics["config"]["flowchart"]["htmlLabels"] is False, metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_vieweditor_renders_mermaid_code_blocks_read_only(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/repo/README.md';
            const source = '# Diagram\\n\\n```mermaid\\nflowchart TD\\n  A[Source] --> B[Rendered]\\n```\\n';
            const mermaidCalls = [];
            window.mermaid = {
              initialize(config) { window.__viewEditorMermaidConfig = config; },
              async render(id, diagram) {
                mermaidCalls.push({id, diagram});
                return {svg: '<svg viewBox="0 0 200 50"><text>Rendered Mermaid</text></svg>'};
              },
            };
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '900px';
            panel.style.height = '520px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.querySelector('img.mermaid-preview-image'), {timeoutMs: 12000, description: 'ViewEditor Mermaid render'});
            const host = panel._pmView.dom.querySelector('.mermaid-preview-host');
            const firstCallCount = mermaidCalls.length;
            syncProseMirrorPanelSource(panel, path, fileEditorPanelState(panel));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            done({
              imageExists: Boolean(host?.querySelector('img.mermaid-preview-image')),
              preExists: Boolean(host?.querySelector('pre, code')),
              zoomViewport: Boolean(host?.querySelector('.file-editor-preview-zoom-viewport')),
              zoomToolbar: Boolean(host?.querySelector('.file-editor-preview-zoom-toolbar')),
              zoomActions: [...(host?.querySelectorAll('[data-preview-zoom-action]') || [])].map(button => button.dataset.previewZoomAction),
              contentEditable: host?.contentEditable || '',
              stateText: panel._pmView.state.doc.textContent || '',
              calls: mermaidCalls,
              firstCallCount,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["imageExists"] is True, metrics
    assert metrics["preExists"] is False, metrics
    assert metrics["zoomViewport"] is True, metrics
    assert metrics["zoomToolbar"] is True, metrics
    assert metrics["zoomActions"] == ["out", "fit", "actual", "in"], metrics
    assert metrics["contentEditable"] == "false", metrics
    assert "Source" in metrics["stateText"] and "Rendered" in metrics["stateText"], metrics
    assert {call["diagram"] for call in metrics["calls"]} == {"flowchart TD\n  A[Source] --> B[Rendered]"}, metrics
    assert len(metrics["calls"]) == metrics["firstCallCount"] == 1, metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_editor_opens_markdown_and_html_in_viewedit_by_default(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const originals = new Map([
              ['/home/test/repo/README.md', {name: 'README.md', content: '# Hello ViewEdit'}],
              ['/home/test/repo/page.html', {name: 'page.html', content: '<h1>Hello ViewEdit</h1>'}],
            ]);
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), 'https://localhost');
              const path = url.searchParams.get('path') || '';
              const entry = originals.get(path);
              if (url.pathname === '/api/fs/info') {
                if (!entry) return new Response(JSON.stringify({error: 'unexpected fixture path'}), {status: 404});
                return new Response(JSON.stringify({path, name: entry.name, kind: 'file', realpath: path}), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
              if (url.pathname === '/api/fs/read') {
                if (!entry) return new Response(JSON.stringify({error: 'unexpected fixture path'}), {status: 404});
                return new Response(JSON.stringify({path, name: entry.name, size: entry.content.length, mtime: 20, content: entry.content}), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
              return originalFetch(input, options);
            };
            const opened = [];
            for (const [path, entry] of originals) {
              const item = await openFileInEditor(path, {name: entry.name, size: entry.content.length, mtime: 20}, {userInitiated: true});
              await frame();
              const panel = panelNodes.get(item);
              const preview = panel?.querySelector('.file-editor-preview-pane-panel');
              opened.push({
                name: entry.name,
                mode: editorViewModeFor(path, item),
                previewVisible: preview?.hidden === false,
                editorHidden: panel?.querySelector('.file-editor-codemirror-panel')?.hidden === true,
              });
            }
            done({opened, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["opened"] == [
        {"name": "README.md", "mode": "preview", "previewVisible": True, "editorHidden": True},
        {"name": "page.html", "mode": "preview", "previewVisible": True, "editorHidden": True},
    ], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_editor_opens_jsonl_table_preview_by_default_and_keeps_raw_edit(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const originalFetch = window.fetch.bind(window);
            const path = '/home/test/repo/transcript.jsonl';
            const content = [
              JSON.stringify({type: 'session_meta', session: {id: 's1'}}),
              JSON.stringify({type: 'assistant', message: {text: 'hello'}}),
              '{still-streaming',
            ].join('\\n');
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), 'https://localhost');
              if (url.pathname === '/api/fs/info') {
                if ((url.searchParams.get('path') || '') !== path) {
                  return new Response(JSON.stringify({error: 'unexpected fixture path'}), {
                    status: 404,
                    headers: {'Content-Type': 'application/json'},
                  });
                }
                return new Response(JSON.stringify({path, name: 'transcript.jsonl', kind: 'file', realpath: path, repo_root: '/home/test/repo', relative_path: 'transcript.jsonl'}), {
                  status: 200,
                  headers: {'Content-Type': 'application/json'},
                });
              }
              if (url.pathname === '/api/fs/read') {
                return new Response(JSON.stringify({path, name: 'transcript.jsonl', size: content.length, mtime: 20, content}), {
                  status: 200,
                  headers: {'Content-Type': 'application/json'},
                });
              }
              return originalFetch(input, options);
            };
            const item = await openFileInEditor(path, {name: 'transcript.jsonl', size: content.length, mtime: 20}, {userInitiated: true});
            await frame();
            const panel = panelNodes.get(item);
            const preview = panel?.querySelector('.file-editor-preview-pane-panel');
            const initial = {
              mode: editorViewModeFor(path, item),
              previewHidden: preview?.hidden === true,
              headers: Array.from(preview?.querySelectorAll('.file-editor-jsonl-preview th') || []).map(node => node.textContent),
              rows: preview?.querySelectorAll('.file-editor-jsonl-preview tbody tr').length || 0,
              unparsed: preview?.querySelector('[data-unparsed-line]')?.textContent || '',
            };
            const editButton = panel?.querySelector('[data-editor-mode="edit"]');
            editButton?.click();
            await frame();
            const afterTextEdit = editorViewModeFor(path, item);
            panel?.querySelector('[data-editor-mode="preview"]')?.click();
            await frame();
            done({
              initial,
              editButtonVisible: editButton?.hidden === false,
              afterTextEdit,
              finalMode: editorViewModeFor(path, item),
              editorHidden: panel?.querySelector('.file-editor-codemirror-panel')?.hidden === true,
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
    assert metrics["initial"]["mode"] == "preview" and metrics["initial"]["previewHidden"] is False, metrics
    assert metrics["initial"]["headers"] == ["type", "session", "message"], metrics
    assert metrics["initial"]["rows"] == 3 and metrics["initial"]["unparsed"] == "{still-streaming", metrics
    assert metrics["editButtonVisible"] is True, metrics
    assert metrics["afterTextEdit"] == "split", metrics
    assert metrics["finalMode"] == "edit" and metrics["editorHidden"] is False, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_direct_mermaid_network_topology_uses_native_svg_labels(browser, tmp_path):
    browser.set_window_size(1200, 900)
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    mermaid_uri = fixture_asset_url("static", "vendor", "mermaid.min.js")
    linux_port = str(7769 + 1)
    linux_port_range = f"{linux_port}-{int(linux_port) + 3}"
    mac_port_range = f"{int(linux_port) + 1110}-{int(linux_port) + 1113}"
    mermaid_source = f"""flowchart TB
    relay[\"ereview.com relay<br/>account: conway\"]
    linux[\"keivenc-linux1<br/>YOmux: 127.0.0.1:{linux_port_range}<br/>yo{linux_port}-yo{int(linux_port) + 3}\"]
    mac[\"Mac<br/>YOmux: 0.0.0.0:{mac_port_range}<br/>yo{int(linux_port) + 1110}-yo{int(linux_port) + 1113}\"]
    macForward[\"Mac Linux-forward listener<br/>localhost/LAN:{linux_port_range}\"]
    home[\"Home client<br/>192.168.1.x\"]
    internet[\"Internet client\"]

    linux -->|\"autossh -R: ereview:{linux_port_range}\"| relay
    mac -->|\"autossh -R: ereview:{mac_port_range}\"| relay
    macForward -->|\"autossh -L direct, no relay: Linux 127.0.0.1:{linux_port_range}\"| linux
    mac --- macForward
    home --> mac
    home --> linux
    internet --> relay
    """
    metrics = browser.execute_async_script(
        """
        const mermaidUri = arguments[0];
        const mermaidSource = arguments[1];
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const waitFor = window.__yomuxTestWaitFor;
            const waitImage = image => new Promise(resolve => {
              if (!image) return resolve(false);
              if (image.complete && image.naturalWidth > 0) return resolve(true);
              image.addEventListener('load', () => resolve(image.naturalWidth > 0), {once: true});
              image.addEventListener('error', () => resolve(false), {once: true});
            });
            const readBlobText = url => new Promise((resolve, reject) => {
              const request = new XMLHttpRequest();
              request.open('GET', url);
              request.onload = () => resolve(String(request.responseText || ''));
              request.onerror = () => reject(new Error('failed to read preview SVG'));
              request.send();
            });
            await new Promise((resolve, reject) => {
              const script = document.createElement('script');
              script.src = mermaidUri;
              script.onload = resolve;
              script.onerror = () => reject(new Error('failed to load Mermaid'));
              document.head.append(script);
            });
            window.mermaid.initialize(mermaidPreviewConfig());
            const raw = await window.mermaid.render('yolomux-network-topology-probe', mermaidSource);
            const rawSvg = typeof raw === 'string' ? raw : raw?.svg || '';
            const path = '/home/test/repo/docs/network-topology.mmd';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: mermaidSource, original: mermaidSource, dirty: false, language: 'mermaid'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '960px';
            panel.style.height = '620px';
            panelNodes.set(item, panel);
            document.getElementById('grid').replaceChildren(panel);
            renderFileEditorPanel(panel, item);
            const preview = panel.querySelector('.file-editor-preview-pane-panel');
            if (preview._previewAsync) await preview._previewAsync;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            await waitFor(
              () => !preview.classList.contains('file-editor-preview-zoom-measuring'),
              {description: 'network topology Mermaid preview reveal'}
            );
            const image = preview.querySelector('img.mermaid-preview-image');
            await waitImage(image);
            const previewSvg = image?.src ? await readBlobText(image.src) : '';
            const previewNativeLabelTexts = Array.from(new DOMParser().parseFromString(previewSvg, 'image/svg+xml').querySelectorAll('text'))
              .map(node => String(node.textContent || '').replace(/\\s+/g, ' ').trim())
              .filter(Boolean);
            done({
              rawForeignObjects: (rawSvg.match(/<foreignObject\\b/gi) || []).length,
              previewForeignObjects: (previewSvg.match(/<foreignObject\\b/gi) || []).length,
              previewHasCollapsedMacLabel: previewSvg.includes('MacYOmux:'),
              previewHasCollapsedForwardLabel: previewSvg.includes('Mac Linux-forward listenerlocalhost/LAN'),
              previewNativeLabelTexts,
              naturalWidth: image?.naturalWidth || 0,
              naturalHeight: image?.naturalHeight || 0,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || ''});
          }
        })();
        """,
        mermaid_uri,
        mermaid_source,
    )
    browser.save_screenshot(str(tmp_path / "yolomux-mermaid-network-topology-after.png"))
    assert "error" not in metrics, metrics
    assert metrics["rawForeignObjects"] == 0, metrics
    assert metrics["previewForeignObjects"] == 0, metrics
    assert metrics["previewHasCollapsedMacLabel"] is False, metrics
    assert metrics["previewHasCollapsedForwardLabel"] is False, metrics
    preview_label_text = " ".join(metrics["previewNativeLabelTexts"]).replace(" ", "")
    assert "Homeclient" in preview_label_text, metrics
    assert "Internetclient" in preview_label_text, metrics
    assert metrics["naturalWidth"] > 0 and metrics["naturalHeight"] > 0, metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_direct_mermaid_sample_real_bundle_keeps_svg_text_labels(browser, tmp_path):
    browser.set_window_size(1200, 900)
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    mermaid_uri = fixture_asset_url("static", "vendor", "mermaid.min.js")
    mermaid_source = (REPO_ROOT / "examples" / "14-mermaid.mmd").read_text(encoding="utf-8")
    assert "flowchart TD" in mermaid_source
    assert "direction LR" in mermaid_source
    assert "subgraph MarkdownFlow" in mermaid_source
    assert "subgraph MermaidFlow" in mermaid_source
    assert "subgraph MediaFlow" in mermaid_source
    metrics = browser.execute_async_script(
        """
        const mermaidUri = arguments[0];
        const mermaidSource = arguments[1];
        const done = arguments[arguments.length - 1];
            (async () => {
              try {
                const {frame} = window.__yomuxTestHelpers;
                const waitFor = window.__yomuxTestWaitFor;
                const waitImage = image => new Promise(resolve => {
                  if (!image) {
                    resolve(false);
                    return;
                  }
                  if (image.complete && image.naturalWidth > 0) {
                    resolve(true);
                    return;
                  }
                  const finish = () => resolve(image.naturalWidth > 0);
                  image.addEventListener('load', finish, {once: true});
                  image.addEventListener('error', finish, {once: true});
                });
                const {rect} = window.__yomuxTestHelpers;
                const readBlobText = url => new Promise((resolve, reject) => {
                  const request = new XMLHttpRequest();
                  request.open('GET', url);
                  request.onload = () => resolve(String(request.responseText || ''));
                  request.onerror = () => reject(new Error(`failed to read ${url}`));
                  request.send();
                });
                await new Promise((resolve, reject) => {
              const script = document.createElement('script');
              script.src = mermaidUri;
              script.onload = resolve;
              script.onerror = () => reject(new Error(`failed to load ${mermaidUri}`));
              document.head.append(script);
            });
            window.mermaid.initialize(mermaidPreviewConfig());
            const probeResult = await window.mermaid.render('yolomux-mermaid-probe', mermaidSource);
            const probeSvgText = typeof probeResult === 'string' ? probeResult : probeResult?.svg || '';
            const probeNativeLabelTexts = Array.from(new DOMParser().parseFromString(probeSvgText, 'image/svg+xml').querySelectorAll('text'))
              .map(node => String(node.textContent || '').trim())
              .filter(Boolean);
            const path = '/home/test/repo/examples/14-mermaid.mmd';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: mermaidSource, original: mermaidSource, dirty: false, language: 'mermaid'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '960px';
            panel.style.height = '620px';
            panelNodes.set(item, panel);
            const grid = document.getElementById('grid');
            grid.replaceChildren(panel);
            renderFileEditorPanel(panel, item);
            const preview = panel.querySelector('.file-editor-preview-pane-panel');
            if (preview._previewAsync) await preview._previewAsync;
            await frame();
            await frame();
            const image = preview.querySelector('img.mermaid-preview-image');
            await waitImage(image);
            await frame();
            await frame();
            // Idempotent re-render: a periodic pane refresh re-runs renderEditorPreviewPane with the
            // SAME source. Tag the rendered diagram, re-run, and the SAME <img> must survive — a
            // rebuild here is what flashed the diagram on every refresh tick.
            image.dataset.idemTag = 'keep';
            renderEditorPreviewPane(preview, path, mermaidSource, {context: 'preview'});
            if (preview._previewAsync) await preview._previewAsync;
            await frame();
            const idempotentRerender = Boolean(preview.querySelector('img.mermaid-preview-image[data-idem-tag="keep"]'));
            const svgText = image?.src ? await readBlobText(image.src) : '';
            const previewNativeLabelTexts = Array.from(new DOMParser().parseFromString(svgText, 'image/svg+xml').querySelectorAll('text'))
              .map(node => String(node.textContent || '').replace(/[\\t\\r\\n ]+/g, ' ').trim())
              .filter(Boolean);
            const viewport = preview.querySelector('.file-editor-preview-zoom-viewport');
            const zoomIn = preview.querySelector('[data-preview-zoom-action="in"]');
            const zoomActual = preview.querySelector('[data-preview-zoom-action="actual"]');
            const zoomValueBefore = preview.querySelector('.file-editor-preview-zoom-value')?.textContent || '';
            const imageRectFit = rect(image);
            const wheelRect = rect(viewport);
            const wheelEvent = new WheelEvent('wheel', {
              deltaY: -160,
              clientX: wheelRect.left + (wheelRect.width * 0.5),
              clientY: wheelRect.top + (wheelRect.height * 0.5),
              bubbles: true,
              cancelable: true,
            });
            const wheelPrevented = !viewport.dispatchEvent(wheelEvent);
            await frame();
            await frame();
            const imageRectAfterWheel = rect(image);
            zoomActual?.click();
            await frame();
            await frame();
            const imageRectActual = rect(image);
            for (let index = 0; index < 8 && zoomIn && !zoomIn.disabled; index += 1) {
              zoomIn.click();
              await frame();
            }
            await frame();
            await frame();
            const imageRectAfterZoom = rect(image);
            const zoomValueAfterManual = preview.querySelector('.file-editor-preview-zoom-value')?.textContent || '';
            const zoomModeAfterManual = preview.dataset.previewZoomMode || '';
            if (viewport) {
              viewport.scrollLeft = Math.min(80, Math.max(0, viewport.scrollWidth - viewport.clientWidth));
              viewport.scrollTop = Math.min(80, Math.max(0, viewport.scrollHeight - viewport.clientHeight));
            }
            const viewportAfterManual = viewport ? {
              clientWidth: viewport.clientWidth,
              clientHeight: viewport.clientHeight,
              scrollWidth: viewport.scrollWidth,
              scrollHeight: viewport.scrollHeight,
              scrollLeft: viewport.scrollLeft,
              scrollTop: viewport.scrollTop,
            } : null;
            setFileEditorViewMode(path, 'split', item);
            renderFileEditorPanel(panel, item);
            const splitPreview = panel.querySelector('.file-editor-preview-pane-panel');
            if (splitPreview._previewAsync) await splitPreview._previewAsync;
            await frame();
            await frame();
            const splitImage = splitPreview.querySelector('img.mermaid-preview-image');
            await waitImage(splitImage);
            await frame();
            // Wait for the zoom surface to reveal (measuring class cleared) so geometry/pixels are
            // sampled at the settled size, not a transient pre-settle size that is hidden anyway.
            await waitFor(
              () => !splitPreview.classList.contains('file-editor-preview-zoom-measuring'),
              {description: 'split Mermaid zoom measurement'}
            );
            await frame();
            const splitMeasuring = splitPreview.classList.contains('file-editor-preview-zoom-measuring');
            const splitViewport = splitPreview.querySelector('.file-editor-preview-zoom-viewport');
            const splitImageRect = rect(splitImage);
            const splitZoomValueBeforeWheel = splitPreview.querySelector('.file-editor-preview-zoom-value')?.textContent || '';
            const splitToolbarButtons = Array.from(splitPreview.querySelectorAll('[data-preview-zoom-action]'));
            const splitWheelRect = rect(splitViewport);
            const splitViewportBeforeWheel = splitViewport ? {
              clientWidth: splitViewport.clientWidth,
              clientHeight: splitViewport.clientHeight,
              scrollWidth: splitViewport.scrollWidth,
              scrollHeight: splitViewport.scrollHeight,
              scrollLeft: splitViewport.scrollLeft,
              scrollTop: splitViewport.scrollTop,
            } : null;
            const splitWheelEvent = new WheelEvent('wheel', {
              deltaY: -160,
              clientX: splitWheelRect.left + (splitWheelRect.width * 0.55),
              clientY: splitWheelRect.top + (splitWheelRect.height * 0.45),
              bubbles: true,
              cancelable: true,
            });
            const splitWheelPrevented = !splitViewport.dispatchEvent(splitWheelEvent);
            await frame();
            await frame();
            const splitImageRectAfterWheel = rect(splitImage);
            const splitZoomIn = splitPreview.querySelector('[data-preview-zoom-action="in"]');
            for (let index = 0; index < 4 && splitZoomIn && !splitZoomIn.disabled; index += 1) {
              splitZoomIn.click();
              await frame();
            }
            await frame();
            const splitImageRectAfterManualZoom = rect(splitImage);
            // Start the pan from the top-left corner so the drag (which increases scroll) always
            // has headroom after the explicit toolbar zoom.
            splitViewport.scrollLeft = 0;
            splitViewport.scrollTop = 0;
            await frame();
            const splitPanStart = {
              scrollLeft: splitViewport.scrollLeft,
              scrollTop: splitViewport.scrollTop,
              clientX: splitWheelRect.left + (splitWheelRect.width * 0.5),
              clientY: splitWheelRect.top + (splitWheelRect.height * 0.5),
            };
            splitViewport.dispatchEvent(new PointerEvent('pointerdown', {
              pointerId: 9,
              pointerType: 'mouse',
              button: 0,
              buttons: 1,
              clientX: splitPanStart.clientX,
              clientY: splitPanStart.clientY,
              bubbles: true,
              cancelable: true,
            }));
            splitViewport.dispatchEvent(new PointerEvent('pointermove', {
              pointerId: 9,
              pointerType: 'mouse',
              buttons: 1,
              clientX: splitPanStart.clientX - 90,
              clientY: splitPanStart.clientY - 70,
              bubbles: true,
              cancelable: true,
            }));
            splitViewport.dispatchEvent(new PointerEvent('pointerup', {
              pointerId: 9,
              pointerType: 'mouse',
              button: 0,
              buttons: 0,
              clientX: splitPanStart.clientX - 90,
              clientY: splitPanStart.clientY - 70,
              bubbles: true,
              cancelable: true,
            }));
            await frame();
            const nodeContrast = (() => {
              // Parse the rendered SVG and verify every node label contrasts with its node's own
              // background shape fill (the dark-on-dark Mermaid readability bug). Light text on a dark
              // default node and dark text on a light classDef node must both clear WCAG-ish 3:1.
              const lum = hx => { const m = /^#([0-9a-f]{6})$/i.exec(hx || ''); if (!m) return null;
                const n = parseInt(m[1], 16), r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
                const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
                return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
              const con = (a, b) => { const la = lum(a), lb = lum(b); if (la == null || lb == null) return null;
                return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
              const norm = c => { if (!c) return c; const m = /^#([0-9a-f]{3})$/i.exec(c);
                return m ? '#' + m[1].split('').map(x => x + x).join('') : c; };
              const fillOf = el => { const s = (el && el.getAttribute && el.getAttribute('style')) || '';
                const m = /fill:\\s*(#[0-9a-fA-F]{3,8})/.exec(s); return norm(m ? m[1] : ((el && el.getAttribute && el.getAttribute('fill')) || '')); };
              const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
              const bgFor = node => { for (const sh of node.querySelectorAll('rect,polygon,path,circle,ellipse')) {
                if (sh.closest('.label')) continue; const f = fillOf(sh); if (/^#[0-9a-f]{6}$/i.test(f)) return f; } return null; };
              const fails = []; let minc = 99;
              doc.querySelectorAll('.node text').forEach(t => {
                const tf = fillOf(t); const bg = bgFor(t.closest('.node'));
                if (!/^#[0-9a-f]{6}$/i.test(tf || '') || !bg) return;
                const c = con(tf, bg); if (c == null) return; if (c < minc) minc = c;
                if (c < 3) fails.push({text: (t.textContent || '').trim().slice(0, 24), tf, bg, c: Math.round(c * 100) / 100});
              });
              return {minContrast: minc === 99 ? null : Math.round(minc * 100) / 100, failCount: fails.length, failures: fails.slice(0, 8)};
            })();
            const result = {
              nodeContrast,
              idempotentRerender,
              imageExists: Boolean(image),
              imageSrcPrefix: String(image?.getAttribute('src') || '').slice(0, 5),
              imageRect: rect(image),
              imageRectFit,
              wheelPrevented,
              imageRectAfterWheel,
              imageRectActual,
              imageRectAfterZoom,
              naturalWidth: image?.naturalWidth || 0,
              naturalHeight: image?.naturalHeight || 0,
              zoomToolbarExists: Boolean(preview.querySelector('.file-editor-preview-zoom-toolbar')),
              zoomValueBefore,
              zoomValueAfter: zoomValueAfterManual,
              zoomModeAfter: zoomModeAfterManual,
              viewport: viewportAfterManual,
              split: {
                mode: editorViewModeFor(path, item),
                contentSplit: panel.querySelector('.file-editor-content')?.classList.contains('split-preview') === true,
                zoomMode: splitPreview.dataset.previewZoomMode || '',
                zoomValue: splitPreview.querySelector('.file-editor-preview-zoom-value')?.textContent || '',
                toolbarActions: splitToolbarButtons.map(button => button.dataset.previewZoomAction),
                toolbarLabels: splitToolbarButtons.map(button => button.textContent),
                toolbarRects: splitToolbarButtons.map(button => rect(button)),
                imageRect: splitImageRect,
                paneRect: rect(splitPreview),
                contentRect: rect(panel.querySelector('.file-editor-content')),
                measuring: splitMeasuring,
                viewportBeforeWheel: splitViewportBeforeWheel,
                wheelPrevented: splitWheelPrevented,
                zoomValueBeforeWheel: splitZoomValueBeforeWheel,
                imageRectAfterWheel: splitImageRectAfterWheel,
                imageRectAfterManualZoom: splitImageRectAfterManualZoom,
                panStart: splitPanStart,
                panAfter: {
                  scrollLeft: splitViewport.scrollLeft,
                  scrollTop: splitViewport.scrollTop,
                },
                viewport: splitViewport ? {
                  clientWidth: splitViewport.clientWidth,
                  clientHeight: splitViewport.clientHeight,
                  scrollWidth: splitViewport.scrollWidth,
                  scrollHeight: splitViewport.scrollHeight,
                } : null,
              },
              svgText,
              probeSvgText,
              probeNativeLabelTexts,
              previewNativeLabelTexts,
              config: window.mermaid?.mermaidAPI?.getConfig?.() || {},
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            };
            // Bright/Vanilla preview: the diagram's lines and labels must follow the white preview
            // surface (dark on white), not the dark app theme; the app `--text` (light) would paint
            // illegible light-gray lines on white. Run LAST (it re-renders the pane) so it does not
            // detach the split elements measured above. (User-reported gray-on-white.)
            let brightContrast = null;
            try {
              if (typeof setFileEditorPreviewDisplayMode === 'function') {
                await waitFor(() => !previewScrollUserOwnsElementNow(panel.querySelector('.file-editor-preview-pane-panel')),
                  {description: 'Mermaid pan ownership release before theme change'});
                setFileEditorPreviewDisplayMode('vanilla');
                const bp = panel.querySelector('.file-editor-preview-pane-panel');
                renderEditorPreviewPane(bp, path, mermaidSource, {context: 'split'});
                if (bp._previewAsync) await bp._previewAsync;
                await waitFor(() => {
                  const shell = bp.querySelector('.file-editor-preview-zoom-shell');
                  return !shell || !shell.classList.contains('file-editor-preview-zoom-measuring');
                }, {description: 'bright Mermaid zoom measurement'});
                const bImg = bp.querySelector('img.mermaid-preview-image');
                await waitImage(bImg);
                const bTxt = bImg && bImg.src ? await readBlobText(bImg.src) : '';
                const bDoc = new DOMParser().parseFromString(bTxt, 'image/svg+xml');
                const ep = bDoc.querySelector('.edgePaths path, .edgePath path, path.flowchart-link');
                const edgeStroke = ep ? (((/stroke:\\s*(#[0-9a-fA-F]{3,8})/.exec(ep.getAttribute('style') || '') || [])[1]) || ep.getAttribute('stroke') || '') : '';
                const labelFills = Array.from(bDoc.querySelectorAll('.node text')).slice(0, 6)
                  .map(t => (/fill:\\s*(#[0-9a-fA-F]{3,8})/.exec(t.getAttribute('style') || '') || [])[1] || '');
                brightContrast = {
                  mode: typeof editorPreviewThemeState === 'function' ? editorPreviewThemeState() : '?',
                  paneBg: getComputedStyle(bp).backgroundColor,
                  edgeStroke,
                  labelFills,
                };
              }
                } catch (error) { brightContrast = {error: String(error)}; }
                result.brightContrast = brightContrast;
                const wheelProbe = panel.querySelector('.file-editor-preview-pane-panel .file-editor-preview-zoom-viewport');
                const wheelProbeImage = wheelProbe?.querySelector('.mermaid-preview-image');
                const wheelProbeShell = wheelProbe?.closest('.file-editor-preview-zoom-shell');
                wheelProbeShell?.querySelector('[data-preview-zoom-action="in"]')?.click();
                wheelProbeShell?.querySelector('[data-preview-zoom-action="in"]')?.click();
                await frame();
                await frame();
                if (wheelProbe && wheelProbeImage) wheelProbe.dataset.previewWheelProbe = 'mermaid';
            done(result);
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """,
        mermaid_uri,
        mermaid_source,
    )
    wheel_probe = browser.find_element(By.CSS_SELECTOR, '[data-preview-wheel-probe="mermaid"]')
    native_wheel_before = browser.execute_script(
        """const viewport = arguments[0]; const image = viewport.querySelector('.mermaid-preview-image');
        viewport.scrollTop = 0;
        const rect = image.getBoundingClientRect();
        return {scrollTop: viewport.scrollTop, scrollHeight: viewport.scrollHeight, clientHeight: viewport.clientHeight,
          image: {width: rect.width, height: rect.height}};""",
        wheel_probe,
    )
    ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(wheel_probe), 0, 220).perform()
    browser.execute_async_script("requestAnimationFrame(() => requestAnimationFrame(arguments[arguments.length - 1]));")
    native_wheel_after = browser.execute_script(
        """const viewport = arguments[0]; const image = viewport.querySelector('.mermaid-preview-image');
        const rect = image.getBoundingClientRect();
        return {scrollTop: viewport.scrollTop, image: {width: rect.width, height: rect.height}};""",
        wheel_probe,
    )
    assert "error" not in metrics, metrics
    assert metrics["imageExists"] is True, metrics
    assert metrics["imageSrcPrefix"] in ("blob:", "data:"), metrics
    assert metrics["naturalWidth"] > 0 and metrics["naturalHeight"] > 0, metrics
    assert metrics["imageRectFit"]["height"] > 340, metrics
    assert metrics["imageRectFit"]["height"] >= metrics["viewport"]["clientHeight"] - 40, metrics
    assert metrics["wheelPrevented"] is False, metrics
    assert abs(metrics["imageRectAfterWheel"]["width"] - metrics["imageRectFit"]["width"]) <= 1, metrics
    assert metrics["imageRectActual"]["height"] < metrics["imageRectFit"]["height"], metrics
    assert metrics["imageRectAfterZoom"]["height"] > metrics["imageRectActual"]["height"], metrics
    assert metrics["zoomToolbarExists"] is True, metrics
    assert metrics["zoomValueBefore"].endswith("%"), metrics
    assert metrics["zoomValueAfter"].endswith("%"), metrics
    assert metrics["zoomModeAfter"] == "manual", metrics
    assert metrics["viewport"]["scrollHeight"] > metrics["viewport"]["clientHeight"], metrics
    assert metrics["viewport"]["scrollTop"] > 0, metrics
    # Mermaid ViewEdit is read-only preview-only, so an attempted split request stays preview.
    assert metrics["split"]["mode"] == "preview", metrics
    assert metrics["split"]["contentSplit"] is False, metrics
    assert metrics["split"]["toolbarActions"] == ["out", "fit", "actual", "in"], metrics
    assert metrics["split"]["toolbarLabels"] == ["-", "Fit", "1:1", "+"], metrics
    for toolbar_rect in metrics["split"]["toolbarRects"]:
        assert toolbar_rect["width"] > 0 and toolbar_rect["height"] > 0, metrics
    assert metrics["split"]["zoomValueBeforeWheel"].endswith("%"), metrics
    assert metrics["split"]["wheelPrevented"] is False, metrics
    assert metrics["split"]["zoomMode"] == "manual", metrics
    # Mermaid is read-only preview-only, so an attempted split request remains a full-width preview.
    split_pane = metrics["split"]["paneRect"]
    split_content = metrics["split"]["contentRect"]
    # The diagram must reveal (not stay hidden) once its size settles; the reveal gate hides it only
    # while the pane height is still settling so it does not visibly jump from a transient fit size.
    assert metrics["split"]["measuring"] is False, metrics
    assert split_content["width"] > 0, metrics
    pane_ratio = split_pane["width"] / split_content["width"]
    assert 0.9 <= pane_ratio <= 1.0, {"pane_ratio": pane_ratio, "pane": split_pane, "content": split_content}
    assert abs(split_pane["left"] - split_content["left"]) <= 2, {"pane": split_pane, "content": split_content}
    assert split_pane["right"] <= split_content["right"] + 2, {"pane": split_pane, "content": split_content}
    assert metrics["split"]["imageRect"]["width"] <= metrics["split"]["viewport"]["clientWidth"] + 2, metrics
    assert metrics["split"]["imageRect"]["height"] > 0, metrics
    # The diagram must fit inside the visible content area, not extend past its right edge.
    assert metrics["split"]["imageRect"]["right"] <= split_content["right"] + 2, {"image": metrics["split"]["imageRect"], "content": split_content}
    # Mermaid rejects split mode and keeps the existing read-only preview surface, so an attempted
    # mode switch must preserve the user's current pan position rather than rebuilding the viewport.
    assert metrics["split"]["viewportBeforeWheel"]["scrollLeft"] == metrics["viewport"]["scrollLeft"], metrics
    assert metrics["split"]["viewportBeforeWheel"]["scrollTop"] == metrics["viewport"]["scrollTop"], metrics
    assert abs(metrics["split"]["imageRectAfterWheel"]["width"] - metrics["split"]["imageRect"]["width"]) <= 1, metrics
    assert metrics["split"]["imageRectAfterManualZoom"]["width"] > metrics["split"]["imageRect"]["width"], metrics
    assert native_wheel_before["scrollHeight"] > native_wheel_before["clientHeight"], native_wheel_before
    assert native_wheel_after["scrollTop"] > native_wheel_before["scrollTop"], {
        "before": native_wheel_before,
        "after": native_wheel_after,
    }
    assert abs(native_wheel_after["image"]["width"] - native_wheel_before["image"]["width"]) <= 1, {
        "before": native_wheel_before,
        "after": native_wheel_after,
    }
    assert abs(native_wheel_after["image"]["height"] - native_wheel_before["image"]["height"]) <= 1, {
        "before": native_wheel_before,
        "after": native_wheel_after,
    }
    assert (
        metrics["split"]["panAfter"]["scrollLeft"] > metrics["split"]["panStart"]["scrollLeft"]
        or metrics["split"]["panAfter"]["scrollTop"] > metrics["split"]["panStart"]["scrollTop"]
    ), metrics
    probe_label_text = " ".join(metrics["probeNativeLabelTexts"])
    for label in ("Markdown pipeline", "Mermaid pipeline", "Media pipeline", "Preview pane", "Visible result"):
        assert label.replace(" ", "") in probe_label_text.replace(" ", ""), metrics
    assert "<foreignObject" not in metrics["svgText"], metrics
    preview_label_text = " ".join(metrics["previewNativeLabelTexts"])
    for label in ("Markdown pipeline", "Mermaid pipeline", "Media pipeline", "Preview pane", "Visible result"):
        assert label.replace(" ", "") in preview_label_text.replace(" ", ""), metrics
    assert "font-family:" in metrics["svgText"], metrics
    assert "font-weight:400" in metrics["svgText"], metrics
    assert re.search(r'fill="(?:#[0-9a-fA-F]{3,8}|rgb)', metrics["svgText"]), metrics
    assert metrics["config"]["htmlLabels"] is False, metrics
    # Dark-on-dark readability: every node label must contrast with its node's own background fill.
    # This catches the bug where default (dark-fill) nodes rendered dark text -> invisible, while the
    # label-presence/font assertions above still passed. Both light-on-dark and dark-on-light qualify.
    # Re-rendering identical Mermaid source must NOT rebuild the diagram (it flashed on every periodic
    # pane refresh because the reveal gate re-hid the rebuilt SVG). The tagged <img> must survive.
    assert metrics["idempotentRerender"] is True, metrics
    assert metrics["nodeContrast"]["failCount"] == 0, metrics["nodeContrast"]
    assert metrics["nodeContrast"]["minContrast"] is not None and metrics["nodeContrast"]["minContrast"] >= 3.0, metrics["nodeContrast"]
    # Bright/Vanilla preview: diagram lines and labels must follow the white preview surface (dark on
    # white), not the dark app theme that would paint illegible light-gray lines. (User-reported.)
    bright = metrics.get("brightContrast")
    assert bright and "error" not in bright, bright
    assert bright["mode"] in ("vanilla", "light"), bright
    edge_contrast = wcag_contrast_ratio(bright["edgeStroke"], bright["paneBg"])
    assert edge_contrast >= 3.0, {"edgeStroke": bright["edgeStroke"], "paneBg": bright["paneBg"], "contrast": edge_contrast}
    for fill in bright["labelFills"]:
        if not fill:
            continue
        label_contrast = wcag_contrast_ratio(fill, bright["paneBg"])
        assert label_contrast >= 3.0, {"labelFill": fill, "paneBg": bright["paneBg"], "contrast": label_contrast}
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics

    # Ensure the diagram has revealed (reveal gate cleared) before pixel-sampling the screenshot.
    WebDriverWait(browser, 3).until(lambda drv: drv.execute_script(
        "const s=document.querySelector('.file-editor-preview-pane-panel.file-editor-preview-zoom-shell');"
        " return !!s && !s.classList.contains('file-editor-preview-zoom-measuring');"))
    screenshot = browser_screenshot_rgb(browser)
    dpr = browser.execute_script("return window.devicePixelRatio || 1") or 1
    bright_pixels, bright_samples = count_rect_region_pixels(
        screenshot,
        dpr,
        metrics["split"]["imageRect"],
        {"left": 0.02, "top": 0.02, "right": 0.98, "bottom": 0.98},
        lambda pixel: max(pixel) > 145 and sum(pixel) > 390,
    )
    saturated_pixels, saturated_samples = count_rect_region_pixels(
        screenshot,
        dpr,
        metrics["split"]["imageRect"],
        {"left": 0.02, "top": 0.02, "right": 0.98, "bottom": 0.98},
        lambda pixel: max(pixel) - min(pixel) > 35 and max(pixel) > 110,
    )
    assert bright_pixels > 120, {"matches": bright_pixels, "samples": bright_samples, "rect": metrics["split"]["imageRect"]}
    assert saturated_pixels > 120, {"matches": saturated_pixels, "samples": saturated_samples, "rect": metrics["split"]["imageRect"]}


def test_editor_open_misleading_binary_uses_sniffed_preview_mime(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const originalFetch = window.fetch.bind(window);
            const path = '/home/test/repo/renamed.bin';
            const rawRequests = [];
            const fixturePng = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), ch => ch.charCodeAt(0));
            const waitImage = image => new Promise(resolve => {
              if (!image) return resolve(false);
              if (image.complete && image.naturalWidth > 0) return resolve(true);
              const finish = () => resolve(image.naturalWidth > 0);
              image.addEventListener('load', finish, {once: true});
              image.addEventListener('error', finish, {once: true});
            });
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), 'https://localhost');
              if (url.pathname === '/api/fs/read') {
                return new Response(JSON.stringify({error: 'file appears to be binary'}), {status: 415, headers: {'Content-Type': 'application/json'}});
              }
              if (url.pathname === '/api/fs/info') {
                return new Response(JSON.stringify({
                  path,
                  name: 'renamed.bin',
                  kind: 'file',
                  size: 18,
                  mtime: 33,
                  mtime_ns: 33000000000,
                  preview_mime: 'image/png',
                  realpath: path,
                  file_id: '1:2',
                  file_identity: 'id:1:2',
                }), {status: 200, headers: {'Content-Type': 'application/json'}});
              }
              if (url.pathname === '/api/fs/raw') {
                rawRequests.push(`${url.pathname}${url.search}`);
                return new Response(fixturePng, {status: 200, headers: {'Content-Type': 'image/png'}});
              }
              return originalFetch(input, options);
            };
            const item = await openFileInEditor(path, {name: 'renamed.bin', size: 18, mtime: 33}, {userInitiated: true});
            const panel = panelNodes.get(item);
            const preview = panel?.querySelector('.file-editor-preview-pane-panel');
            if (preview?._previewAsync) await preview._previewAsync;
            const image = preview?.querySelector('img.file-editor-preview-image');
            await waitImage(image);
            const state = fileStateFor(path);
            done({
              stateKind: state?.kind || '',
              mediaKind: state?.mediaKind || '',
              mime: state?.mime || '',
              previewHidden: preview?.hidden === true,
              imageSrc: image?.getAttribute('src') || '',
              imageNaturalWidth: image?.naturalWidth || 0,
              imageNaturalHeight: image?.naturalHeight || 0,
              rawRequests,
              mode: editorViewModeFor(path, item),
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
    assert metrics["stateKind"] == "media", metrics
    assert metrics["mediaKind"] == "image", metrics
    assert metrics["mime"] == "image/png", metrics
    assert metrics["previewHidden"] is False, metrics
    assert metrics["imageSrc"].startswith("blob:"), metrics
    assert metrics["imageNaturalWidth"] > 0 and metrics["imageNaturalHeight"] > 0, metrics
    raw_queries = [parse_qs(urlparse(request).query) for request in metrics["rawRequests"]]
    assert {"path": ["/home/test/repo/renamed.bin"], "v": ['["id:1:2","33",18]']} in raw_queries, metrics
    assert metrics["mode"] == "preview", metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_preview_registry_structured_table_and_offline_markdown(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
        try {
        const originalFetch = window.fetch.bind(window);
        const rawRequests = [];
        const fixturePng = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), ch => ch.charCodeAt(0));
        const waitImage = image => new Promise(resolve => {
          if (!image) return resolve(false);
          if (image.complete && image.naturalWidth > 0) return resolve(true);
          const finish = () => resolve(image.naturalWidth > 0);
          image.addEventListener('load', finish, {once: true});
          image.addEventListener('error', finish, {once: true});
        });
        window.fetch = async (input, options = {}) => {
          const url = new URL(String(input), window.location.href);
          if (url.pathname === '/api/fs/raw') {
            rawRequests.push(`${url.pathname}${url.search}`);
            return new Response(fixturePng, {status: 200, headers: {'Content-Type': 'image/png'}});
          }
          return originalFetch(input, options);
        };
        const mount = document.getElementById('grid');
        const makePanel = (path, state, mode = 'preview') => {
          const item = fileEditorItemFor(path);
          setFileState(path, state);
          setFileEditorViewMode(path, mode, item);
          addFileEditorTabItem(path, item);
          const panel = createFileEditorPanel(item);
          panel.classList.add('active-pane');
          panel.style.width = '920px';
          panel.style.height = '520px';
          panelNodes.set(item, panel);
          mount.append(panel);
          renderFileEditorPanel(panel, item);
          return {item, panel};
        };
        delete window.marked;
        delete window.hljs;
        const mdText = [
          '# Offline Preview',
          '',
          '| A | B |',
          '|---|---|',
          '| 1 | 2 |',
          '',
          '- [ ] task one',
          '',
          '![local](./asset dir/a.png "title")',
          '',
          '<script>bad()</script><svg><script>bad()</script></svg>',
          '',
          '```js',
          'const value = 1;',
          '```',
          '',
        ].join('\\n');
        const markdown = makePanel('/home/test/repo/docs/README.md', {kind: 'text', content: mdText, original: mdText, dirty: false, language: 'markdown'});
        const validJson = makePanel('/home/test/repo/config.json', {kind: 'text', content: '{"b":2,"a":1}', original: '{"b":2,"a":1}', dirty: false, language: 'json'});
        const invalidJson = makePanel('/home/test/repo/bad.json', {kind: 'text', content: '{"b":', original: '{"b":', dirty: false, language: 'json'});
        const jsonl = makePanel('/home/test/repo/events.jsonl', {kind: 'text', content: [
          JSON.stringify({timestamp: '2026-07-12T19:00:00Z', type: 'assistant', payload: {message: 'short'}}),
          JSON.stringify({timestamp: '2026-07-12T19:00:01Z', type: 'tool', payload: {message: 'x'.repeat(120)}}),
        ].join('\\n'), original: '', dirty: false, language: 'json'});
        const badJsonl = makePanel('/home/test/repo/bad.jsonl', {kind: 'text', content: '{"id":1}\\n{"id":\\n', original: '', dirty: false, language: 'json'});
        const geojson = makePanel('/home/test/repo/map.geojson', {kind: 'text', content: '{"type":"FeatureCollection","features":[]}', original: '', dirty: false, language: 'json'});
        const notebookText = JSON.stringify({cells: [{cell_type: 'markdown', source: ['# Title\\n']}, {cell_type: 'code', source: ['print(1)\\n'], outputs: [{output_type: 'stream'}]}]});
        const notebook = makePanel('/home/test/repo/notebook.ipynb', {kind: 'text', content: notebookText, original: '', dirty: false, language: 'json'});
        const yaml = makePanel('/home/test/repo/config.yaml', {kind: 'text', content: 'name: test\\nitems:\\n  - one\\n', original: '', dirty: false, language: 'yaml'});
        const toml = makePanel('/home/test/repo/config.toml', {kind: 'text', content: 'name = "test"\\ncount = 2\\n', original: '', dirty: false, language: 'toml'});
        const xml = makePanel('/home/test/repo/layout.drawio', {kind: 'text', content: '<mxfile><diagram>safe</diagram></mxfile>', original: '', dirty: false, language: 'xml'});
        const envFile = makePanel('/home/test/repo/.env', {kind: 'text', content: 'A=1\\nB=two\\n', original: '', dirty: false, language: 'ini'});
        const csv = makePanel('/home/test/repo/table.csv', {kind: 'text', content: 'name,count\\nalpha,1\\n"beta,gamma",2\\n', original: '', dirty: false, language: 'text'});
        const tsv = makePanel('/home/test/repo/table.tsv', {kind: 'text', content: 'name\\tcount\\nalpha\\t1\\n', original: '', dirty: false, language: 'text'});
        const mdPreview = markdown.panel.querySelector('.file-editor-preview-pane-panel');
        if (mdPreview?._previewAsync) await mdPreview._previewAsync;
        const image = mdPreview.querySelector('img[alt="local"]');
        await waitImage(image);
        const jsonlThemeMetrics = light => {
          document.body.classList.toggle('theme-light', light);
          document.body.classList.toggle('editor-theme-light', light);
          const heading = jsonl.panel.querySelector('.file-editor-jsonl-preview th');
          const cell = jsonl.panel.querySelector('.file-editor-jsonl-preview td');
          const headingRect = heading.getBoundingClientRect();
          const cellRect = cell.getBoundingClientRect();
          return {
            headingLeft: headingRect.left,
            cellLeft: cellRect.left,
            headingWidth: headingRect.width,
            cellWidth: cellRect.width,
            headingBackground: getComputedStyle(heading).backgroundColor,
            cellColor: getComputedStyle(cell).color,
          };
        };
        const jsonlDarkTheme = jsonlThemeMetrics(false);
        const jsonlLightTheme = jsonlThemeMetrics(true);
        const jsonlLayout = () => {
          const preview = jsonl.panel.querySelector('.file-editor-jsonl-preview');
          const table = preview?.querySelector('table');
          const payload = preview?.querySelector('th.file-editor-jsonl-payload');
          const compact = preview?.querySelector('th.file-editor-jsonl-compact-column');
          const previewRect = preview?.getBoundingClientRect();
          const tableRect = table?.getBoundingClientRect();
          const payloadRect = payload?.getBoundingClientRect();
          const compactRect = compact?.getBoundingClientRect();
          return {
            previewWidth: previewRect?.width || 0,
            tableWidth: tableRect?.width || 0,
            payloadWidth: payloadRect?.width || 0,
            compactWidth: compactRect?.width || 0,
            payloadTitle: Array.from(preview?.querySelectorAll('td.file-editor-jsonl-payload') || []).at(-1)?.title || '',
          };
        };
        const jsonlWideLayout = jsonlLayout();
        jsonl.panel.style.width = '460px';
        const jsonlNarrowLayout = jsonlLayout();
        document.body.classList.remove('theme-light', 'editor-theme-light');
        const result = {
          markdown: {
            heading: mdPreview.querySelector('h1')?.textContent || '',
            tableCells: Array.from(mdPreview.querySelectorAll('table th, table td')).map(node => node.textContent),
            checkboxCount: mdPreview.querySelectorAll('input.markdown-task-checkbox').length,
            imageSrc: image?.getAttribute('src') || '',
            imageNaturalWidth: image?.naturalWidth || 0,
            imageNaturalHeight: image?.naturalHeight || 0,
            imageTitle: image?.getAttribute('title') || '',
            scriptCount: mdPreview.querySelectorAll('script').length,
            svgCount: mdPreview.querySelectorAll('svg').length,
            codeHtml: mdPreview.querySelector('pre code')?.innerHTML || '',
          },
          validJson: {
            kind: previewKindForPath('/home/test/repo/config.json'),
            header: validJson.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            text: validJson.panel.querySelector('.file-editor-data-preview code')?.textContent || '',
          },
          invalidJson: {
            header: invalidJson.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            error: invalidJson.panel.querySelector('.file-editor-preview-error')?.textContent || '',
          },
          jsonl: {
            header: jsonl.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            headers: Array.from(jsonl.panel.querySelectorAll('.file-editor-jsonl-preview th')).map(node => node.textContent),
            cells: Array.from(jsonl.panel.querySelectorAll('.file-editor-jsonl-preview td')).map(node => node.textContent),
            modeButtons: Array.from(jsonl.panel.querySelectorAll('[data-editor-mode]')).filter(node => !node.hidden).map(node => node.dataset.editorMode),
            tableOverflowX: getComputedStyle(jsonl.panel.querySelector('.file-editor-jsonl-preview')).overflowX,
            darkTheme: jsonlDarkTheme,
            lightTheme: jsonlLightTheme,
            wideLayout: jsonlWideLayout,
            narrowLayout: jsonlNarrowLayout,
          },
          badJsonl: {
            header: badJsonl.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            unparsed: badJsonl.panel.querySelector('[data-unparsed-line]')?.textContent || '',
            unparsedLine: badJsonl.panel.querySelector('[data-unparsed-line]')?.dataset.unparsedLine || '',
          },
          geojson: {
            header: geojson.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            text: geojson.panel.querySelector('.file-editor-data-preview code')?.textContent || '',
          },
          notebook: {
            header: notebook.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            text: notebook.panel.querySelector('.file-editor-data-preview code')?.textContent || '',
          },
          yaml: {
            header: yaml.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            text: yaml.panel.querySelector('.file-editor-data-preview code')?.textContent || '',
          },
          toml: {
            header: toml.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            text: toml.panel.querySelector('.file-editor-data-preview code')?.textContent || '',
          },
          xml: {
            header: xml.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            text: xml.panel.querySelector('.file-editor-data-preview code')?.textContent || '',
            scriptCount: xml.panel.querySelectorAll('script').length,
          },
          envFile: {
            header: envFile.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            text: envFile.panel.querySelector('.file-editor-data-preview code')?.textContent || '',
          },
          csv: {
            header: csv.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            cells: Array.from(csv.panel.querySelectorAll('.file-editor-table-preview th, .file-editor-table-preview td')).map(node => node.textContent),
          },
          tsv: {
            header: tsv.panel.querySelector('.file-editor-data-preview-header')?.textContent || '',
            cells: Array.from(tsv.panel.querySelectorAll('.file-editor-table-preview th, .file-editor-table-preview td')).map(node => node.textContent),
          },
          rawRequests,
          errors: jsDebugFailureEvents('error'),
          rejections: jsDebugFailureEvents('rejection'),
        };
        done(result);
        } catch (error) {
          done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
        }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["markdown"]["heading"] == "Offline Preview", metrics
    assert metrics["markdown"]["tableCells"] == ["A", "B", "1", "2"], metrics
    assert metrics["markdown"]["checkboxCount"] == 1, metrics
    assert metrics["markdown"]["imageSrc"].startswith("blob:"), metrics
    assert "/api/fs/raw?path=%2Fhome%2Ftest%2Frepo%2Fdocs%2Fasset%20dir%2Fa.png" in metrics["rawRequests"], metrics
    assert metrics["markdown"]["imageNaturalWidth"] > 0 and metrics["markdown"]["imageNaturalHeight"] > 0, metrics
    assert metrics["markdown"]["imageTitle"] == "title", metrics
    assert metrics["markdown"]["scriptCount"] == 0 and metrics["markdown"]["svgCount"] == 0, metrics
    assert metrics["markdown"]["codeHtml"] != "const value = 1;", metrics
    assert "code-keyword" in metrics["markdown"]["codeHtml"] and "const" in metrics["markdown"]["codeHtml"], metrics
    assert metrics["validJson"]["kind"] == "structured", metrics
    assert "JSON preview" in metrics["validJson"]["header"], metrics
    assert '"a": 1' in metrics["validJson"]["text"], metrics
    assert "JSON parse error" in metrics["invalidJson"]["header"], metrics
    assert metrics["invalidJson"]["error"], metrics
    assert "JSONL preview" in metrics["jsonl"]["header"], metrics
    assert metrics["jsonl"]["headers"] == ["timestamp", "type", "payload"], metrics
    assert metrics["jsonl"]["cells"][0:3] == ["2026-07-12T19:00:00Z", "assistant", '{"message":"short"}'], metrics
    assert metrics["jsonl"]["modeButtons"] == ["edit", "preview"], metrics
    assert metrics["jsonl"]["tableOverflowX"] == "auto", metrics
    for theme in ("darkTheme", "lightTheme"):
        assert abs(metrics["jsonl"][theme]["headingLeft"] - metrics["jsonl"][theme]["cellLeft"]) < 0.5, metrics
        assert abs(metrics["jsonl"][theme]["headingWidth"] - metrics["jsonl"][theme]["cellWidth"]) < 0.5, metrics
        assert metrics["jsonl"][theme]["headingBackground"] != "rgba(0, 0, 0, 0)", metrics
        assert metrics["jsonl"][theme]["cellColor"] != "rgba(0, 0, 0, 0)", metrics
    wide = metrics["jsonl"]["wideLayout"]
    narrow = metrics["jsonl"]["narrowLayout"]
    assert abs(wide["tableWidth"] - wide["previewWidth"]) < 1.5, metrics
    assert abs(narrow["tableWidth"] - narrow["previewWidth"]) < 1.5, metrics
    assert narrow["payloadWidth"] < wide["payloadWidth"], metrics
    assert wide["payloadWidth"] > wide["compactWidth"], metrics
    assert len(wide["payloadTitle"]) > 120, metrics
    assert metrics["badJsonl"]["unparsed"] == '{"id":' and metrics["badJsonl"]["unparsedLine"] == "2", metrics
    assert "GeoJSON preview" in metrics["geojson"]["header"] and '"FeatureCollection"' in metrics["geojson"]["text"], metrics
    assert "Notebook preview" in metrics["notebook"]["header"], metrics
    assert "2 cells" in metrics["notebook"]["text"] and "outputs hidden" in metrics["notebook"]["text"], metrics
    assert "YAML preview" in metrics["yaml"]["header"] and "items" in metrics["yaml"]["text"], metrics
    assert "TOML preview" in metrics["toml"]["header"] and "count" in metrics["toml"]["text"], metrics
    assert "Draw.io XML preview" in metrics["xml"]["header"] and "mxfile" in metrics["xml"]["text"], metrics
    assert metrics["xml"]["scriptCount"] == 0, metrics
    assert "Config preview" in metrics["envFile"]["header"] and "A=1" in metrics["envFile"]["text"], metrics
    assert "CSV preview" in metrics["csv"]["header"], metrics
    assert metrics["csv"]["cells"][:6] == ["name", "count", "alpha", "1", "beta,gamma", "2"], metrics
    assert "TSV preview" in metrics["tsv"]["header"], metrics
    assert metrics["tsv"]["cells"][:4] == ["name", "count", "alpha", "1"], metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_preview_media_and_mermaid_rendering(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const originalFetch = window.fetch.bind(window);
            const originalFetchRawFileBlob = window.fetchRawFileBlob;
            const rawRequests = [];
            const failedRawPaths = [];
            const fixturePng = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), ch => ch.charCodeAt(0));
            const externalDataUrl = `data:image/png;base64,${btoa(String.fromCharCode(...fixturePng))}`;
            window.fetchRawFileBlob = async (path, options = {}) => {
              if (path === '/home/test/repo/docs/missing.png') {
                failedRawPaths.push(path);
                return {ok: false, status: 404, error: {message: 'not found'}};
              }
              return originalFetchRawFileBlob(path, options);
            };
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), window.location.href);
              if (url.pathname === '/api/fs/raw') {
                rawRequests.push(`${url.pathname}${url.search}`);
                return new Response(fixturePng, {status: 200, headers: {'Content-Type': 'image/png'}});
              }
              return originalFetch(input, options);
            };
            const escapeHtml = value => String(value || '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
            window.marked = {...window.marked,
              parse(markdown) {
                const parts = [];
                for (const line of String(markdown || '').split('\\n')) {
                  if (line.startsWith('<img ')) {
                    parts.push(line);
                    continue;
                  }
                  if (line.startsWith('![')) {
                    const match = line.match(/^!\\[([^\\]]*)\\]\\(([^)]+)\\)/);
                    if (match) parts.push(`<p><img alt="${escapeHtml(match[1])}" src="${escapeHtml(match[2])}"></p>`);
                    continue;
                  }
                  if (line.startsWith('```mermaid')) {
                    window.__mermaidFenceOpen = true;
                    window.__mermaidSource = [];
                    continue;
                  }
                  if (line.startsWith('```') && window.__mermaidFenceOpen) {
                    parts.push(`<pre><code class="language-mermaid">${escapeHtml(window.__mermaidSource.join('\\n'))}</code></pre>`);
                    window.__mermaidFenceOpen = false;
                    window.__mermaidSource = [];
                    continue;
                  }
                  if (window.__mermaidFenceOpen) {
                    window.__mermaidSource.push(line);
                    continue;
                  }
                  if (line.trim()) parts.push(`<p>${escapeHtml(line)}</p>`);
                }
                return parts.join('');
              },
            };
            const pngDataUrl = (width, height, color) => {
              const canvas = document.createElement('canvas');
              canvas.width = width;
              canvas.height = height;
              const ctx = canvas.getContext('2d');
              ctx.fillStyle = color;
              ctx.fillRect(0, 0, width, height);
              return canvas.toDataURL('image/png');
            };
            const waitImage = image => new Promise(resolve => {
              if (!image) {
                resolve(false);
                return;
              }
                  if (image.complete && image.naturalWidth > 0) {
                    resolve(image.naturalWidth > 0);
                    return;
                  }
              const finish = () => resolve(image.naturalWidth > 0);
              image.addEventListener('load', finish, {once: true});
              image.addEventListener('error', finish, {once: true});
            });
            const mermaidCalls = [];
            window.mermaid = {
              initialize(config) {
                window.__mermaidConfig = config;
              },
              async render(id, source) {
                mermaidCalls.push({id, source});
                if (source.includes('BROKEN')) throw new Error('parse failed for test');
                return {
                  svg: '<svg onclick="evil()" viewBox="0 0 100 40"><script>alert(1)</script><foreignObject>x</foreignObject><image href="https://evil.test/a.png"/><a href="#local"><text>Graph OK</text></a><style>@import url(https://evil.test/x.css); .a { fill: red; }</style></svg>',
                };
              },
            };
            const path = '/home/test/repo/docs/README.md';
            const wideFixed = pngDataUrl(720, 120, '#f97316');
            const tallFixed = pngDataUrl(120, 720, '#14b8a6');
            const content = [
              '# Preview Media',
                  '![local](./images/local.png?cache=1#frag)',
              '![bare](images/bare.png)',
              '![svg](../assets/logo.svg)',
              `![external](${externalDataUrl})`,
              '![unsafe](javascript:alert(1))',
              '![missing](./missing.png)',
              '<img alt="html bare" src="images/html-bare.png" width="300">',
              `<img alt="fixed wide" src="${wideFixed}" width="220">`,
              `<img alt="fixed tall" src="${tallFixed}" width="220">`,
              '```mermaid',
              'graph TD; A-->B;',
              '```',
              '```mermaid',
              'BROKEN',
              '```',
              '',
            ].join('\\n');
            const preview = document.createElement('article');
            preview.className = 'file-editor-preview-pane-panel markdown-body';
            preview.style.cssText = 'width:900px;height:520px;overflow:auto;';
            document.getElementById('grid').replaceChildren(preview);
            renderMarkdownPreviewInto(preview, content, path, {context: 'direct-preview', readOnly: true});
            const imageSnapshot = label => {
              const img = preview.querySelector(`img[alt="${label}"]`);
              const box = img?.getBoundingClientRect();
              return {
                exists: Boolean(img),
                src: img?.getAttribute('src') || '',
                resolvedPath: img?.dataset?.resolvedPath || '',
                originalSrc: img?.dataset?.originalSrc || '',
                className: img?.className || '',
                hasSrc: img?.hasAttribute('src') === true,
                widthAttr: img?.getAttribute('width') || '',
                renderedWidth: box?.width || 0,
                renderedHeight: box?.height || 0,
                naturalWidth: img?.naturalWidth || 0,
                naturalHeight: img?.naturalHeight || 0,
              };
            };
            const fixedImages = Array.from(preview.querySelectorAll('img[alt^="fixed "]'));
            const externalImage = preview.querySelector('img[alt="external"]');
                const externalCompletion = waitImage(externalImage);
            if (preview._previewAsync) await preview._previewAsync;
            await Promise.all(Array.from(preview.querySelectorAll('img.markdown-preview-image'))
              .filter(image => image.alt !== 'missing')
              .map(waitImage));
            await Promise.all(fixedImages.map(waitImage));
            await externalCompletion;
            const initialImages = {
              local: imageSnapshot('local'),
              bare: imageSnapshot('bare'),
              htmlBare: imageSnapshot('html bare'),
              svg: imageSnapshot('svg'),
                  external: imageSnapshot('external'),
              unsafe: imageSnapshot('unsafe'),
              missing: imageSnapshot('missing'),
              fixedWide: imageSnapshot('fixed wide'),
              fixedTall: imageSnapshot('fixed tall'),
            };
            const brokenText = Array.from(preview.querySelectorAll('.markdown-image-error'))
              .find(node => String(node.textContent || '').includes('/home/test/repo/docs/missing.png'))?.textContent || '';
            await frame();
            await frame();
            const mermaidImage = preview.querySelector('.mermaid-preview-host img.mermaid-preview-image');
            const mermaidError = preview.querySelector('.mermaid-preview-error');
            done({
                  initialImages,
                  brokenText,
                  failedRawPaths,
              mermaid: {
                imageExists: Boolean(mermaidImage),
                imageSrcPrefix: String(mermaidImage?.getAttribute('src') || '').slice(0, 5),
                errorText: mermaidError?.textContent || '',
                hostCount: preview.querySelectorAll('.mermaid-preview-host').length,
                inlineSvgCount: preview.querySelectorAll('svg').length,
                scriptCount: preview.querySelectorAll('script').length,
                calls: mermaidCalls,
                config: window.__mermaidConfig || {},
              },
              previewText: preview.textContent || '',
              rawRequests,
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
    assert metrics["initialImages"]["local"]["exists"] is True, metrics
    assert metrics["initialImages"]["local"]["src"].startswith("blob:"), metrics
    assert "/api/fs/raw?path=%2Fhome%2Ftest%2Frepo%2Fdocs%2Fimages%2Flocal.png" in metrics["rawRequests"], metrics
    assert metrics["initialImages"]["local"]["naturalWidth"] > 0 and metrics["initialImages"]["local"]["naturalHeight"] > 0, metrics
    assert metrics["initialImages"]["local"]["resolvedPath"] == "/home/test/repo/docs/images/local.png", metrics
    assert metrics["initialImages"]["local"]["originalSrc"] == "./images/local.png?cache=1#frag", metrics
    assert "markdown-preview-image" in metrics["initialImages"]["local"]["className"], metrics
    assert metrics["initialImages"]["bare"]["src"].startswith("blob:"), metrics
    assert metrics["initialImages"]["bare"]["naturalWidth"] > 0 and metrics["initialImages"]["bare"]["naturalHeight"] > 0, metrics
    assert metrics["initialImages"]["bare"]["resolvedPath"] == "/home/test/repo/docs/images/bare.png", metrics
    assert metrics["initialImages"]["bare"]["originalSrc"] == "images/bare.png", metrics
    assert "markdown-preview-image" in metrics["initialImages"]["bare"]["className"], metrics
    assert metrics["initialImages"]["htmlBare"]["src"].startswith("blob:"), metrics
    assert metrics["initialImages"]["htmlBare"]["naturalWidth"] > 0 and metrics["initialImages"]["htmlBare"]["naturalHeight"] > 0, metrics
    assert metrics["initialImages"]["htmlBare"]["resolvedPath"] == "/home/test/repo/docs/images/html-bare.png", metrics
    assert metrics["initialImages"]["htmlBare"]["originalSrc"] == "images/html-bare.png", metrics
    assert metrics["initialImages"]["htmlBare"]["widthAttr"] == "300", metrics
    assert "markdown-preview-image" in metrics["initialImages"]["htmlBare"]["className"], metrics
    assert metrics["initialImages"]["fixedWide"]["exists"] is True, metrics
    assert metrics["initialImages"]["fixedTall"]["exists"] is True, metrics
    assert metrics["initialImages"]["fixedWide"]["widthAttr"] == "220", metrics
    assert metrics["initialImages"]["fixedTall"]["widthAttr"] == "220", metrics
    assert "markdown-preview-image" in metrics["initialImages"]["fixedWide"]["className"], metrics
    assert "markdown-preview-image" in metrics["initialImages"]["fixedTall"]["className"], metrics
    assert metrics["initialImages"]["fixedWide"]["naturalWidth"] == 720 and metrics["initialImages"]["fixedWide"]["naturalHeight"] == 120, metrics
    assert metrics["initialImages"]["fixedTall"]["naturalWidth"] == 120 and metrics["initialImages"]["fixedTall"]["naturalHeight"] == 720, metrics
    assert abs(metrics["initialImages"]["fixedWide"]["renderedWidth"] - 220) <= 1, metrics
    assert abs(metrics["initialImages"]["fixedTall"]["renderedWidth"] - 220) <= 1, metrics
    assert metrics["initialImages"]["svg"]["src"].startswith("blob:"), metrics
    assert metrics["initialImages"]["svg"]["naturalWidth"] > 0 and metrics["initialImages"]["svg"]["naturalHeight"] > 0, metrics
    assert metrics["initialImages"]["svg"]["resolvedPath"] == "/home/test/repo/assets/logo.svg", metrics
    for expected in (
            "/api/fs/raw?path=%2Fhome%2Ftest%2Frepo%2Fdocs%2Fimages%2Flocal.png",
        "/api/fs/raw?path=%2Fhome%2Ftest%2Frepo%2Fdocs%2Fimages%2Fbare.png",
        "/api/fs/raw?path=%2Fhome%2Ftest%2Frepo%2Fdocs%2Fimages%2Fhtml-bare.png",
        "/api/fs/raw?path=%2Fhome%2Ftest%2Frepo%2Fassets%2Flogo.svg",
    ):
        assert expected in metrics["rawRequests"], metrics
    assert metrics["initialImages"]["external"]["src"].startswith("data:image/png;base64,"), metrics
    assert metrics["initialImages"]["external"]["resolvedPath"] == "", metrics
    # The legacy renderer removes unsafe nodes and replaces a failed authenticated image fetch without a synthetic img error.
    assert metrics["initialImages"]["unsafe"]["exists"] is False, metrics
    assert metrics["initialImages"]["unsafe"]["hasSrc"] is False, metrics
    assert metrics["initialImages"]["missing"]["exists"] is False, metrics
    assert metrics["failedRawPaths"] == ["/home/test/repo/docs/missing.png"], metrics
    assert metrics["brokenText"].startswith("Image unavailable: /home/test/repo/docs/missing.png"), metrics
    assert metrics["brokenText"].endswith("Open · Download"), metrics
    assert metrics["mermaid"]["imageExists"] is True, metrics
    assert metrics["mermaid"]["imageSrcPrefix"] in ("blob:", "data:"), metrics
    assert "Mermaid diagram could not be rendered" in metrics["mermaid"]["errorText"], metrics
    assert "BROKEN" in metrics["mermaid"]["errorText"], metrics
    assert metrics["mermaid"]["hostCount"] == 2, metrics
    assert metrics["mermaid"]["inlineSvgCount"] == 0, metrics
    assert metrics["mermaid"]["scriptCount"] == 0, metrics
    assert len(metrics["mermaid"]["calls"]) == 2, metrics
    assert metrics["mermaid"]["config"]["startOnLoad"] is False, metrics
    assert metrics["mermaid"]["config"]["securityLevel"] == "strict", metrics
    assert metrics["mermaid"]["config"]["deterministicIds"] is True, metrics
    assert metrics["mermaid"]["config"]["htmlLabels"] is False, metrics
    assert metrics["mermaid"]["config"]["flowchart"]["htmlLabels"] is False, metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_tex_vieweditor_native_typing_preserves_math(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    source = (Path(__file__).resolve().parents[1] / "examples/30-tex/math.md").read_text()
    ready = browser.execute_async_script(
        r"""
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            await Promise.all(['/static/vendor/katex/katex.min.js', '/static/vendor/katex/auto-render.min.js'].map(src => new Promise((resolve, reject) => {
              const script = document.createElement('script'); script.src = src; script.onload = resolve; script.onerror = reject; document.head.append(script);
            })));
            const path = '/home/test/yolomux.dev/TEX-TYPING.md';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: arguments[0], original: arguments[0], dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.id = 'tex-typing-panel';
            panel.classList.add('active-pane');
            panel.style.cssText = 'position:fixed;inset:60px 20px 20px;display:flex;z-index:1000';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView || panel._pmError);
            if (panel._pmError) throw new Error(panel._pmError);
            done({count: panel.querySelectorAll('.katex').length, errors: panel.querySelectorAll('.katex-error').length});
          } catch (error) { done({error: String(error)}); }
        })();
        """, source,
    )
    assert ready == {"count": 7, "errors": 0}, ready
    editor = browser.find_element("css selector", "#tex-typing-panel .ProseMirror")
    editor.click()
    for character in "hello":
        editor.send_keys(character)
        observed = browser.execute_script("const panel = document.getElementById('tex-typing-panel'); return {count: panel.querySelectorAll('.katex').length, errors: panel.querySelectorAll('.katex-error').length};")
        assert observed == ready, observed
    final = browser.execute_script(r"""
      const panel = document.getElementById('tex-typing-panel');
      const path = '/home/test/yolomux.dev/TEX-TYPING.md';
      flushProseMirrorSource(panel, path);
      const source = fileStateFor(path).content;
      const math = [];
      panel._pmView.state.doc.descendants(node => { if (node.type.name.startsWith('tex_math')) math.push(node.attrs.source); });
      fileStateFor(path).dirty = false;
      destroyProseMirrorPanel(panel);
      panel.remove();
      return {source, math};
    """)
    assert "hello" in final["source"], final
    assert len(final["math"]) == 7, final
    assert all(math in final["source"] for math in final["math"]), {"missing": [math for math in final["math"] if math not in final["source"]], "source": final["source"]}


def test_tex_source_and_embedded_math_rendering(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const loadScript = src => new Promise((resolve, reject) => {
              const script = document.createElement('script');
              script.src = src;
              script.onload = resolve;
              script.onerror = () => reject(new Error(`Could not load ${src}`));
              document.head.append(script);
            });
            await loadScript('/static/vendor/marked.min.js');
            await loadScript('/static/vendor/katex/katex.min.js');
            await loadScript('/static/vendor/katex/auto-render.min.js');
            const mathStylesheet = document.createElement('link');
            mathStylesheet.rel = 'stylesheet';
            mathStylesheet.href = '/static/vendor/katex/katex.min.css';
            mathStylesheet.dataset.katexStylesheet = '1';
            document.head.append(mathStylesheet);

            const markdown = document.createElement('div');
            markdown.className = 'markdown-body';
            document.getElementById('grid').append(markdown);
            const source = [
              'Inline math $x^2$ and $y + 1$.',
              '',
              'Bracketed inline \\\\(a_1 + b_1\\\\).',
              '',
              '$$\\\\int_0^1 x^2 \\\\, dx$$',
              '',
              '\\\\[\\\\sum_{n=1}^{4} n\\\\]',
              '',
              'Prices are $5 and $10.',
              '',
              'Literal `$notMath$`.',
              '',
              '```tex',
              '$alsoNotMath$',
              '\\\\(alsoLiteral\\\\)',
              '```',
            ].join('\\n');
            renderMarkdownPreviewInto(markdown, source, '/repo/math.md');
            await markdown._previewAsync;

            const htmlContainer = document.createElement('div');
            document.getElementById('grid').append(htmlContainer);
            renderHtmlPreviewInto(htmlContainer, '/repo/math.html', '<!doctype html><html><head><title>Math</title></head><body><p>HTML math $a^2$ and \\\\[b + 1\\\\].</p><code>$literal$</code></body></html>');
            const frame = htmlContainer.querySelector('iframe');
            await new Promise(resolve => frame.addEventListener('load', resolve, {once: true}));
            const frameDocument = frame.contentDocument;

            const literalCases = [
              ['attribute', '<span title="\\\\(literal\\\\)">label</span>'],
              ['privateUse', 'Literal \\uE000 character and prices $5 and $10.'],
              ['escaped', String.raw`\\\\(literal\\\\)`],
              ['escapedBracket', String.raw`fix \\[P2\\] reject`],
              ['escapedBracketLine', String.raw`\\[P2\\] reject`],
              ['code', '`\\\\(code\\\\)` and \\uE000'],
            ];
            const literalResults = {};
            for (const [name, source] of literalCases) {
              const host = document.createElement('div');
              renderMarkdownPreviewInto(host, source, '/repo/literal.md');
              literalResults[name] = {text: host.textContent, title: host.querySelector('span')?.getAttribute('title'), math: host.querySelectorAll('.katex').length};
            }

            const mathCases = [
              String.raw`$a*b*c$`,
              String.raw`$\\{1,2\\}$`,
              '$$\\n' + String.raw`\\begin{matrix} a & b \\\\ c & d \\end{matrix}` + '\\n$$',
              String.raw`\\[\\frac{1}{2}\\]`,
              '$$\\nx\\n> 0\\n\\ny\\n$$',
              String.raw`$a<b>c$`,
            ];
            const mathResults = mathCases.map(source => {
              const host = document.createElement('div');
              renderMarkdownPreviewInto(host, source, '/repo/math.md');
              return {count: host.querySelectorAll('.katex').length, errors: host.querySelectorAll('.katex-error').length, source: host.querySelector('annotation')?.textContent || ''};
            });
            const escapedHost = document.createElement('div');
            renderMarkdownPreviewInto(escapedHost, String.raw`Literal \\$x\\$ stays literal.`, '/repo/math.md');

            const pmApi = await loadProseMirrorApi();
            const pmPath = '/home/test/yolomux.dev/TEX-AUDIT.md';
            const pmItem = fileEditorItemFor(pmPath);
            const pmSource = '# Math\\n\\n' + mathCases.join('\\n\\n') + '\\n\\nLiteral `$code$` and \\\\$literal\\\\$.\\n';
            setFileState(pmPath, {kind: 'text', content: pmSource, original: pmSource, dirty: false, language: 'markdown'});
            setFileEditorViewMode(pmPath, 'preview', pmItem);
            addFileEditorTabItem(pmPath, pmItem);
            const pmPanel = createFileEditorPanel(pmItem);
            pmPanel.classList.add('active-pane');
            panelNodes.set(pmItem, pmPanel);
            document.getElementById('grid').append(pmPanel);
            renderFileEditorPanel(pmPanel, pmItem);
            await window.__yomuxTestWaitFor(() => pmPanel._pmView || pmPanel._pmError);
            if (pmPanel._pmError) throw new Error(pmPanel._pmError);
            const pmView = pmPanel._pmView;
            const pmBefore = pmView.dom.querySelectorAll('.katex').length;
            pmView.dispatch(pmView.state.tr.insertText('Edited ', 1));
            flushProseMirrorSource(pmPanel, pmPath);
            const serialized = prosemirrorMarkdownSerializer(pmApi).serialize(pmView.state.doc);
            const reopened = prosemirrorMarkdownParser(pmApi, pmPanel._pmSchema).parse(serialized);
            const pmResult = {
              before: pmBefore,
              after: pmView.dom.querySelectorAll('.katex').length,
              sourcesKept: mathCases.every(source => serialized.includes(source)),
              reopenedEqual: reopened.eq(pmView.state.doc),
              errors: pmView.dom.querySelectorAll('.katex-error').length,
            };

            fileStateFor(pmPath).dirty = false;
            destroyProseMirrorPanel(pmPanel);
            pmPanel.remove();

            const api = await loadCodeMirrorBundleScript();
            const texExtension = codeMirrorLanguageExtension(api, '/repo/equation.tex');
            const texState = api.EditorState.create({doc: '\\\\section{Title}\\n\\\\begin{equation}x^2\\\\end{equation}', extensions: [texExtension]});
            const texTree = api.ensureSyntaxTree(texState, texState.doc.length, 1000);
            done({
              katexAvailable: typeof window.katex?.render === 'function',
              autoRenderAvailable: typeof window.renderMathInElement === 'function',
              markdownMathCount: markdown.querySelectorAll('.katex').length,
              markdownDisplayMathCount: markdown.querySelectorAll('.katex-display').length,
              markdownLiteralInline: markdown.textContent.includes('$notMath$'),
              markdownLiteralCode: markdown.textContent.includes('$alsoNotMath$'),
              markdownLiteralTexCode: markdown.textContent.includes('\\\\(alsoLiteral\\\\)'),
              markdownCurrencyText: markdown.textContent.includes('Prices are $5 and $10.'),
              texPreviewKind: previewKindForPath('/repo/equation.tex', {kind: 'text'}),
              texSyntaxLanguage: syntaxLanguageForPath('/repo/equation.tex'),
              latexProjectFiles: Object.fromEntries(['.tex', '.ltx', '.dtx', '.cls', '.sty', '.ins', '.bbl', '.bib', '.bst'].map(extension => {
                const path = `/repo/paper${extension}`;
                return [extension, {previewKind: previewKindForPath(path, {kind: 'text'}), language: syntaxLanguageForPath(path)}];
              })),
              literalResults, mathResults, pmResult, escapedMath: escapedHost.querySelectorAll('.katex').length,
              texSyntaxTree: texTree?.toString() || '',
              htmlMathCount: frameDocument?.querySelectorAll('.katex').length || 0,
              htmlLiteralCode: frameDocument?.querySelector('code')?.textContent || '',
              htmlStylesheet: Boolean(frameDocument?.querySelector('link[data-katex-stylesheet]')),
              htmlSandbox: frame.getAttribute('sandbox'),
              htmlScriptsAllowed: frame.getAttribute('sandbox').split(/\\s+/).includes('allow-scripts'),
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || ''});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["katexAvailable"] is True, metrics
    assert metrics["autoRenderAvailable"] is True, metrics
    assert metrics["markdownMathCount"] == 5, metrics
    assert metrics["markdownDisplayMathCount"] == 2, metrics
    assert metrics["markdownLiteralInline"] is True, metrics
    assert metrics["markdownLiteralCode"] is True, metrics
    assert metrics["markdownLiteralTexCode"] is True, metrics
    assert metrics["markdownCurrencyText"] is True, metrics
    assert metrics["texPreviewKind"] == "tex", metrics
    assert metrics["texSyntaxLanguage"] == "stex", metrics
    assert metrics["latexProjectFiles"] == {
        ".tex": {"previewKind": "tex", "language": "stex"},
        ".ltx": {"previewKind": "tex", "language": "stex"},
        ".dtx": {"previewKind": "text", "language": "stex"},
        ".cls": {"previewKind": "text", "language": "stex"},
        ".sty": {"previewKind": "text", "language": "stex"},
        ".ins": {"previewKind": "text", "language": "stex"},
        ".bbl": {"previewKind": "text", "language": "stex"},
        ".bib": {"previewKind": "text", "language": "text"},
        ".bst": {"previewKind": "text", "language": "text"},
    }, metrics
    assert metrics["literalResults"]["attribute"]["title"] == r"\(literal\)", metrics
    assert metrics["literalResults"]["privateUse"]["text"].strip() == "Literal \uE000 character and prices $5 and $10.", metrics
    assert metrics["literalResults"]["escaped"]["math"] == 0, metrics
    for name, text in (("escapedBracket", "fix [P2] reject"), ("escapedBracketLine", "[P2] reject")):
        assert metrics["literalResults"][name]["math"] == 0 and metrics["literalResults"][name]["text"].strip() == text, metrics
    assert metrics["literalResults"]["code"]["text"].strip() == "\\(code\\) and \uE000", metrics
    assert all(result["count"] == 1 and result["errors"] == 0 for result in metrics["mathResults"]), metrics
    assert metrics["mathResults"][0]["source"] == "a*b*c", metrics
    assert metrics["mathResults"][1]["source"] == r"\{1,2\}", metrics
    assert metrics["escapedMath"] == 0, metrics
    assert metrics["pmResult"] == {"before": 6, "after": 6, "sourcesKept": True, "reopenedEqual": True, "errors": 0}, metrics
    assert metrics["texSyntaxTree"], metrics
    assert metrics["htmlMathCount"] == 2, metrics
    assert metrics["htmlLiteralCode"] == "$literal$", metrics
    assert metrics["htmlStylesheet"] is True, metrics
    assert metrics["htmlSandbox"] == "allow-same-origin", metrics
    assert metrics["htmlScriptsAllowed"] is False, metrics


def test_preview_touch_claim_rejects_a_deferred_stale_scroll_restore_across_frames(browser, tmp_path, request):
    browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 1})
    request.addfinalizer(
        lambda: browser.execute_cdp_cmd("Emulation.setTouchEmulationEnabled", {"enabled": False})
    )
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"], grid_width=720, grid_height=520)
    geometry = browser.execute_script(
        """
        const preview = document.createElement('article');
        preview.id = 'mobile-preview-scroll-owner';
        preview.className = 'file-editor-preview-pane-panel markdown-body';
        preview.style.cssText = 'display:block;position:fixed;left:80px;top:80px;width:480px;height:320px;overflow:auto;touch-action:pan-y;';
        preview.innerHTML = Array.from({length: 180}, (_, index) => `<p style="height:24px;margin:0">Preview row ${index + 1}</p>`).join('');
        const path = '/tmp/mobile-preview-scroll-owner.md';
        const item = fileEditorItemFor(path);
        setFileState(path, {kind: 'text', content: '# Mobile', original: '# Mobile', dirty: false, language: 'markdown'});
        setFileEditorViewMode(path, 'split', item);
        const panel = document.createElement('section');
        panel.className = 'file-editor-panel';
        panel.dataset.layoutItem = item;
        panel.dataset.filePath = path;
        const content = document.createElement('div');
        content.className = 'file-editor-content split-preview';
        const editor = document.createElement('div');
        editor.style.cssText = 'position:fixed;left:-2000px;top:0;width:480px;height:320px;overflow:auto;';
        editor.innerHTML = '<div style="height:4320px"></div>';
        content.append(editor, preview);
        panel.append(content);
        panel._cmView = {scrollDOM: editor};
        document.body.append(panel);
        panelNodes.set(item, panel);
        editor.scrollTop = 80;
        preview.scrollTop = 100;
        const held = [];
        const nativeRaf = window.requestAnimationFrame;
        window.requestAnimationFrame = callback => {
          held.push(callback);
          return held.length;
        };
        restoreElementScrollPosition(preview, 100, 0, {owner: 'browser-preview-restore', previewSurface: 'markdown'});
        window.requestAnimationFrame = nativeRaf;
        window.__mobilePreviewHeldFrames = held;
        window.__mobilePreviewNativeRaf = nativeRaf;
        window.__mobilePreviewSplitPanel = panel;
        const rect = preview.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2,
          startY: rect.top + 230,
          endY: rect.top + 150,
          held: held.length,
          initialTop: preview.scrollTop,
          initialGeneration: previewScrollUserOwnershipGeneration(preview),
        };
        """
    )
    assert geometry["held"] == 1 and geometry["initialTop"] == 100, geometry

    def touch_point(y):
        return {"x": geometry["x"], "y": y, "radiusX": 1, "radiusY": 1, "force": 1, "id": 1}

    browser.execute_cdp_cmd(
        "Input.dispatchTouchEvent",
        {"type": "touchStart", "touchPoints": [touch_point(geometry["startY"])]},
    )
    browser.execute_cdp_cmd(
        "Input.dispatchTouchEvent",
        {"type": "touchMove", "touchPoints": [touch_point(geometry["endY"])]},
    )
    claimed = browser.execute_script(
        """
        const preview = document.getElementById('mobile-preview-scroll-owner');
        preview.scrollTop = 260;
        preview.dispatchEvent(new Event('scroll', {bubbles: false}));
        const panel = window.__mobilePreviewSplitPanel;
        panel._previewLayoutScrollUntil = performance.now() + fileEditorPreviewLayoutScrollSyncMs;
        const syncSource = fileEditorPreviewScrollSyncSource(panel);
        scheduleFileEditorSplitScrollSync(panel, syncSource);
        return {top: preview.scrollTop, generation: previewScrollUserOwnershipGeneration(preview), syncSource};
        """
    )
    assert claimed["top"] == 260 and claimed["syncSource"] == "preview", claimed
    assert claimed["generation"] > geometry["initialGeneration"], {"initial": geometry, "claimed": claimed}
    browser.execute_cdp_cmd("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    try:
        browser.execute_cdp_cmd(
            "Emulation.setDeviceMetricsOverride",
            {"width": 720, "height": 420, "deviceScaleFactor": 1, "mobile": True},
        )
        WebDriverWait(browser, 5).until(
            lambda driver: driver.execute_script("return visualViewport.height <= 420;")
        )
        frames = browser.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            const preview = document.getElementById('mobile-preview-scroll-owner');
            const held = window.__mobilePreviewHeldFrames.splice(0);
            const tops = [preview.scrollTop];
            for (const callback of held) {
              callback(performance.now());
              tops.push(preview.scrollTop);
            }
            const collect = remaining => {
              tops.push(preview.scrollTop);
              if (remaining <= 0) return done(tops);
              window.__mobilePreviewNativeRaf(() => collect(remaining - 1));
            };
            collect(4);
            """
        )
    finally:
        browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})
    assert len(frames) == 7, frames
    assert frames[0] >= 260 and frames[1] >= frames[0], frames
    assert all(current >= previous for previous, current in zip(frames, frames[1:])), frames
    assert 100 not in frames, frames


@pytest.mark.parametrize("hold_layout_frame", [False, True])
def test_markdown_split_viewedit_scroll_sync_tracks_source_lines_with_tall_images(browser, tmp_path, hold_layout_frame):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"], grid_width=920, grid_height=620)
    metrics = browser.execute_async_script(
        """
        const neutralDark = arguments[0];
        const holdLayoutFrame = arguments[1];
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const canvas = document.createElement('canvas');
            canvas.width = 120;
            canvas.height = 720;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#14b8a6';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = neutralDark;
            ctx.font = '700 20px Arial';
            ctx.fillText('TALL', 30, 360);
            const tallImage = URL.createObjectURL(await new Promise(resolve => canvas.toBlob(resolve, 'image/png')));
            const path = '/home/test/repo/docs/media-scroll.md';
            const intro = Array.from({length: 18}, (_, index) => `Intro paragraph ${index + 1} before the expandable image block.`);
            const content = [
              '# Source Line Sync',
              '',
              ...intro.flatMap(line => [line, '']),
              '<details>',
              '<summary>Expandable image block</summary>',
              '',
              'Hidden paragraph before the tall image.',
              '',
              `<img alt="tall media" src="${tallImage}" width="420">`,
              '',
              'Hidden paragraph after the tall image.',
              '',
              '</details>',
              '',
              '## 2. Target Section',
              '',
              'The editor and preview should agree that this is the current section.',
              '',
              ...Array.from({length: 30}, (_, index) => [`Tail paragraph ${index + 1}`, '']).flat(),
              '',
            ].join('\\n');
            const targetLine = content.split('\\n').findIndex(line => line.startsWith('## 2.')) + 1;
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content, original: content, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '900px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            for (let attempt = 0; attempt < 120; attempt += 1) {
              const image = panel.querySelector('img[alt="tall media"]');
              const preview = panel.querySelector('.file-editor-preview-pane-panel');
              if (panel._pmView?.dom && panel._cmView?.scrollDOM && preview && !preview.hidden && image?.complete && image.naturalHeight > 0 && preview.scrollHeight > preview.clientHeight) break;
              await frame();
            }
            if (!panel._pmView?.dom) throw new Error('ProseMirror ViewEditor did not load: ' + panel._pmError);
            const editorScroller = panel._cmView.scrollDOM;
            const preview = panel.querySelector('.file-editor-preview-pane-panel');
            const targetHeading = preview.querySelector(`h2[data-source-line="${targetLine}"]`);
            if (!targetHeading) throw new Error('target heading missing: ' + JSON.stringify({targetLine, headings: [...preview.querySelectorAll('h2')].map(node => ({text: node.textContent, line: node.dataset.sourceLine})), pmError: panel._pmError}));
            const tall = preview.querySelector('img[alt="tall media"]');
            if (!tall) throw new Error('tall image missing: ' + JSON.stringify({images: [...preview.querySelectorAll('img')].map(image => ({alt: image.alt, height: image.naturalHeight})), details: preview.querySelector('details')?.outerHTML.slice(0, 500), nodes: panel._pmView.state.doc.content.content.map(node => ({type: node.type.name, text: node.textContent.slice(0, 100)})).slice(15,30)}));
            const details = preview.querySelector('details');
            const summary = details?.querySelector('summary');
            const maxScroll = element => Math.max(0, Number(element.scrollHeight || 0) - Number(element.clientHeight || 0));
            // Each next layout mutation starts after both scroll owners release stable coordinates.
            const settle = () => window.__yomuxTestWaitFor(async () => {
              const editorTop = editorScroller.scrollTop;
              const previewTop = preview.scrollTop;
              await frame();
              await frame();
              return !panel._splitScrollFrame && !fileEditorScrollSyncBlocked(panel)
                && panel._splitScrollBottomConvergence == null
                && editorScroller.scrollTop === editorTop && preview.scrollTop === previewTop;
            });
            const centerDelta = () => {
              const previewBox = preview.getBoundingClientRect();
              const headingBox = targetHeading.getBoundingClientRect();
              return headingBox.top - (previewBox.top + (preview.clientHeight / 4));
            };
            const editorCenterLine = () => {
              const block = panel._cmView.lineBlockAtHeight(editorScroller.scrollTop + (editorScroller.clientHeight / 4));
              return panel._cmView.state.doc.lineAt(block.from).number;
            };
            const snapshot = () => ({
              editorTop: editorScroller.scrollTop,
              previewTop: preview.scrollTop,
              targetCenterDelta: centerDelta(),
              editorCenterLine: editorCenterLine(),
              detailsOpen: details?.open === true, editorLines: panel._cmView.state.doc.lines, editorTextMatches: panel._cmView.state.doc.toString() === content, editorMax: maxScroll(editorScroller), targetBlock: panel._cmView.lineBlockAt(panel._cmView.state.doc.line(targetLine).from).top,
              tallHeight: tall.getBoundingClientRect().height,
              previewClientHeight: preview.clientHeight,
            });
            const centerEditorOnTarget = async () => {
              panel._cmView.dispatch({effects: panel._cmView.constructor.scrollIntoView(panel._cmView.state.doc.line(targetLine).from, {y: 'start', yMargin: editorScroller.clientHeight / 4})});
              await settle();
              editorScroller.dispatchEvent(new Event('scroll', {bubbles: true}));
              await settle();
              return snapshot();
            };
            if (details.open) summary.click();
            await settle();
            const afterClosedEditorDrive = await centerEditorOnTarget();
            summary.click();
            await settle();
            for (let attempt = 0; attempt < 120; attempt += 1) {
              if (details.open && tall.complete && tall.naturalHeight > 0 && tall.getBoundingClientRect().height > preview.clientHeight) break;
              await frame();
            }
            await settle();
            const afterOpenToggle = snapshot();
            const nativeRaf = window.requestAnimationFrame;
            const originalLayoutSync = scheduleFileEditorPreviewLayoutSync;
            let heldFrame = null;
            let releasedByClamp = false;
            const releaseOnClamp = () => {
              if (!heldFrame) return;
              const callback = heldFrame;
              heldFrame = null;
              releasedByClamp = true;
              nativeRaf(callback);
            };
            if (holdLayoutFrame) {
              scheduleFileEditorPreviewLayoutSync = host => {
                if (host !== panel) return originalLayoutSync(host);
                window.requestAnimationFrame = callback => { heldFrame = callback; return -734; };
                try { return originalLayoutSync(host); }
                finally { window.requestAnimationFrame = nativeRaf; }
              };
              preview.addEventListener('scroll', releaseOnClamp);
            }
            let afterCloseToggle;
            try {
              summary.click();
              await settle(80);
              afterCloseToggle = snapshot();
            } finally {
              scheduleFileEditorPreviewLayoutSync = originalLayoutSync;
              window.requestAnimationFrame = nativeRaf;
              preview.removeEventListener('scroll', releaseOnClamp);
              if (heldFrame) nativeRaf(heldFrame);
            }
            panel._previewLayoutScrollUntil = 0;
            preview.scrollTop = Math.min(maxScroll(preview), Math.max(0, scrollTopForPreviewElement(preview, targetHeading) - (preview.clientHeight / 4)));
            preview.dispatchEvent(new Event('scroll', {bubbles: true}));
            await settle();
            done({
              targetLine,
              releasedByClamp,
              afterClosedEditorDrive,
              afterOpenToggle,
              afterCloseToggle,
              afterPreviewDrive: {
                previewTop: preview.scrollTop,
                editorTop: editorScroller.scrollTop,
                editorCenterLine: editorCenterLine(),
              },
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """,
        ui_pin("paneMetaPathLight"), hold_layout_frame,
    )
    assert "error" not in metrics, metrics.get("error", metrics)
    if hold_layout_frame:
        assert metrics["releasedByClamp"] is True, metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics
    assert metrics["afterClosedEditorDrive"]["detailsOpen"] is False, metrics
    assert metrics["afterOpenToggle"]["detailsOpen"] is True, metrics
    assert metrics["afterCloseToggle"]["detailsOpen"] is False, metrics
    assert metrics["afterOpenToggle"]["tallHeight"] > metrics["afterOpenToggle"]["previewClientHeight"], metrics
    assert metrics["afterClosedEditorDrive"]["previewTop"] > 0, metrics
    assert metrics["afterOpenToggle"]["previewTop"] > metrics["afterClosedEditorDrive"]["previewTop"], metrics
    assert abs(metrics["afterClosedEditorDrive"]["targetCenterDelta"]) <= 32, json.dumps(metrics)
    assert abs(metrics["afterOpenToggle"]["targetCenterDelta"]) <= 32, metrics
    assert abs(metrics["afterCloseToggle"]["targetCenterDelta"]) <= 32, metrics
    assert metrics["targetLine"] <= metrics["afterPreviewDrive"]["editorCenterLine"] <= metrics["targetLine"] + 1, metrics


def test_markdown_preview_visual_rendering_has_mermaid_labels_and_media(browser, tmp_path):
    browser.set_window_size(1200, 1200)
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"], grid_width=1000, grid_height=980)
    metrics = browser.execute_async_script(
        """
        const neutralDark = arguments[0];
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const waitImage = image => new Promise(resolve => {
              if (!image) {
                resolve(false);
                return;
              }
              if (image.complete && image.naturalWidth > 0) {
                resolve(true);
                return;
              }
              const finish = () => resolve(image.naturalWidth > 0);
              image.addEventListener('load', finish, {once: true});
              image.addEventListener('error', finish, {once: true});
            });
            const {rect} = window.__yomuxTestHelpers;
            const readBlobText = url => new Promise((resolve, reject) => {
              const request = new XMLHttpRequest();
              request.open('GET', url);
              request.onload = () => resolve(String(request.responseText || ''));
              request.onerror = () => reject(new Error(`failed to read ${url}`));
              request.send();
            });
            const canvas = document.createElement('canvas');
            canvas.width = 120;
            canvas.height = 64;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#f97316';
            ctx.fillRect(0, 0, 60, 64);
            ctx.fillStyle = '#14b8a6';
            ctx.fillRect(60, 0, 60, 64);
            ctx.fillStyle = neutralDark;
            ctx.font = '700 18px Arial';
            ctx.fillText('PNG', 36, 38);
            const mediaDataUrl = canvas.toDataURL('image/png');
            delete window.marked;
            delete window.hljs;
            const mermaidCalls = [];
            window.mermaid = {
              initialize(config) {
                window.__visualMermaidConfig = config;
              },
              async render(id, source) {
                mermaidCalls.push({id, source});
                return {
                  svg: `
                    <svg xmlns="http://www.w3.org/2000/svg" width="720" height="260" viewBox="0 0 720 260">
                      <style>
                        .node rect { fill: #151922; stroke: #020617; stroke-width: 3px; }
                        .nodeLabel { color: #020617; font-family: Arial, sans-serif; font-size: 22px; font-weight: 700; }
                        .flowchart-link { stroke: #020617; stroke-width: 4px; fill: none; }
                        marker path { fill: #020617; stroke: #020617; }
                      </style>
                      <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z"/></marker></defs>
                      <rect x="1" y="1" width="718" height="258" rx="10" fill="#151922" stroke="#334155" stroke-width="2"/>
                      <g class="node"><rect x="32" y="74" width="150" height="58" rx="8"/><g class="label"><foreignObject x="32" y="74" width="150" height="58"><div><span class="nodeLabel">Data file</span></div></foreignObject></g></g>
                      <g class="node"><rect x="286" y="74" width="160" height="58" rx="8"/><g class="label"><foreignObject x="286" y="74" width="160" height="58"><div><span class="nodeLabel">Registry</span></div></foreignObject></g></g>
                      <g class="node"><rect x="542" y="34" width="150" height="58" rx="8"/><g class="label"><foreignObject x="542" y="34" width="150" height="58"><div><span class="nodeLabel">Preview</span></div></foreignObject></g></g>
                      <g class="node"><rect x="542" y="154" width="150" height="58" rx="8"/><g class="label"><foreignObject x="542" y="154" width="150" height="58"><div><span class="nodeLabel">Fallback</span></div></foreignObject></g></g>
                      <path class="flowchart-link" d="M182 103L286 103" marker-end="url(#arrow)"/>
                      <path class="flowchart-link" d="M446 86L542 63" marker-end="url(#arrow)"/>
                      <path class="flowchart-link" d="M446 120L542 183" marker-end="url(#arrow)"/>
                    </svg>
                  `,
                };
              },
            };
            const path = '/home/test/repo/docs/visual.md';
            const content = [
              '# Visual Preview',
              '',
              '| Format | Status |',
              '|---|---|',
              '| PNG | rendered |',
              '| Mermaid | labels visible |',
              '',
              `![generated media](${mediaDataUrl})`,
              '',
              '```mermaid',
              'flowchart LR',
              '  Data[Data file] --> Registry[Registry]',
              '  Registry --> Preview[Preview]',
              '  Registry --> Fallback[Fallback]',
              '```',
              '',
            ].join('\\n');
            const grid = document.getElementById('grid');
            grid.replaceChildren();
            const preview = document.createElement('article');
            preview.className = 'file-editor-preview-pane-panel markdown-body';
            preview.style.cssText = 'width:960px;height:620px;overflow:auto;';
            grid.append(preview);
            renderMarkdownPreviewInto(preview, content, path, {context: 'direct-visual-preview', readOnly: true});
            if (preview._previewAsync) await preview._previewAsync;
            await frame();
            await frame();
            const mediaImage = preview.querySelector('img[alt="generated media"]');
            const mermaidImage = preview.querySelector('img.mermaid-preview-image');
            await Promise.all([waitImage(mediaImage), waitImage(mermaidImage)]);
            await frame();
            await frame();
            const mermaidSvgText = mermaidImage?.src ? await readBlobText(mermaidImage.src) : '';
            done({
              previewText: preview.textContent || '',
              tableCells: Array.from(preview.querySelectorAll('table th, table td')).map(node => node.textContent),
              mediaRect: rect(mediaImage),
              mediaNaturalWidth: mediaImage?.naturalWidth || 0,
              mediaNaturalHeight: mediaImage?.naturalHeight || 0,
              mermaidRect: rect(mermaidImage),
              mermaidNaturalWidth: mermaidImage?.naturalWidth || 0,
              mermaidNaturalHeight: mermaidImage?.naturalHeight || 0,
              mermaidCalls,
              mermaidSvgText,
              mermaidConfig: window.__visualMermaidConfig || {},
              labelRegions: {
                data: {left: 0.08, top: 0.35, right: 0.24, bottom: 0.46},
                registry: {left: 0.42, top: 0.35, right: 0.60, bottom: 0.46},
                preview: {left: 0.77, top: 0.19, right: 0.95, bottom: 0.31},
                fallback: {left: 0.76, top: 0.65, right: 0.96, bottom: 0.77},
              },
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """,
        ui_pin("paneMetaPathLight"),
    )
    assert "error" not in metrics, metrics
    assert metrics["tableCells"] == ["Format", "Status", "PNG", "rendered", "Mermaid", "labels visible"], metrics
    assert metrics["mediaNaturalWidth"] == 120 and metrics["mediaNaturalHeight"] == 64, metrics
    assert metrics["mermaidNaturalWidth"] >= 700 and metrics["mermaidNaturalHeight"] >= 250, metrics
    assert metrics["mermaidCalls"] and "Data[Data file]" in metrics["mermaidCalls"][0]["source"], metrics
    assert "<foreignObject" not in metrics["mermaidSvgText"], metrics
    assert "Data file" in metrics["mermaidSvgText"], metrics
    assert "fill:#e4e8ee" in metrics["mermaidSvgText"], metrics
    assert "stroke:#e4e8ee" in metrics["mermaidSvgText"], metrics
    assert "font-weight:400" in metrics["mermaidSvgText"], metrics
    assert "stroke:none" in metrics["mermaidSvgText"], metrics
    assert metrics["mermaidConfig"]["flowchart"]["htmlLabels"] is False, metrics
    assert metrics["mermaidConfig"]["htmlLabels"] is False, metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics

    # Wait for every zoom surface (the embedded Mermaid diagram) to reveal before pixel-sampling;
    # the reveal gate keeps the diagram hidden until its size settles so it does not visibly jump.
    WebDriverWait(browser, 3).until(lambda drv: drv.execute_script(
        "return Array.from(document.querySelectorAll('.file-editor-preview-zoom-shell'))"
        ".every(s => !s.classList.contains('file-editor-preview-zoom-measuring'));"))
    screenshot = browser_screenshot_rgb(browser)
    dpr = browser.execute_script("return window.devicePixelRatio || 1") or 1
    saturated_media, media_samples = count_rect_region_pixels(
        screenshot,
        dpr,
        metrics["mediaRect"],
        {"left": 0.02, "top": 0.02, "right": 0.98, "bottom": 0.98},
        lambda pixel: max(pixel) - min(pixel) > 70 and max(pixel) > 150,
    )
    assert saturated_media > 300, {"matches": saturated_media, "samples": media_samples, "rect": metrics["mediaRect"]}

    bright_mermaid, mermaid_samples = count_rect_region_pixels(
        screenshot,
        dpr,
        metrics["mermaidRect"],
        {"left": 0.04, "top": 0.04, "right": 0.96, "bottom": 0.96},
        lambda pixel: max(pixel) > 155 and sum(pixel) > 390,
    )
    assert bright_mermaid > 300, {"matches": bright_mermaid, "samples": mermaid_samples, "rect": metrics["mermaidRect"]}


def test_preview_popout_snapshot_waits_for_media_and_mermaid(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const originalFetch = window.fetch.bind(window);
            const rawRequests = [];
            window.fetch = async (input, options = {}) => {
              const url = new URL(String(input), window.location.href);
              if (url.pathname === '/api/fs/raw') rawRequests.push(`${url.pathname}${url.search}`);
              return originalFetch(input, options);
            };
            const escapeHtml = value => String(value || '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
            window.marked = {...window.marked,
              parse(markdown) {
                const lines = String(markdown || '').split('\\n');
                const parts = [];
                for (let index = 0; index < lines.length; index += 1) {
                  const line = lines[index];
                  const image = line.match(/^!\\[([^\\]]*)\\]\\(([^)]+)\\)/);
                  if (image) {
                    parts.push(`<p><img alt="${escapeHtml(image[1])}" src="${escapeHtml(image[2])}"></p>`);
                    continue;
                  }
                  if (line.startsWith('```mermaid')) {
                    const code = [];
                    index += 1;
                    while (index < lines.length && !lines[index].startsWith('```')) {
                      code.push(lines[index]);
                      index += 1;
                    }
                    parts.push(`<pre><code class="language-mermaid">${escapeHtml(code.join('\\n'))}</code></pre>`);
                    continue;
                  }
                  if (line.trim()) parts.push(`<p>${escapeHtml(line)}</p>`);
                }
                return parts.join('');
              },
            };
            window.mermaid = {
              initialize(config) {
                window.__popoutMermaidConfig = config;
              },
              async render() {
                await frame();
                return {svg: '<svg viewBox="0 0 100 40"><text>Popout Graph</text></svg>'};
              },
            };
            const path = '/home/test/repo/docs/README.md';
            const content = [
              '# Popout Preview',
              '![local](./assets/popout.png)',
              '```mermaid',
              'graph TD; A-->B;',
              '```',
              '',
            ].join('\\n');
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content, original: content, dirty: false, language: 'markdown'});
            const iframe = document.createElement('iframe');
            iframe.style.width = '900px';
            iframe.style.height = '520px';
            document.body.append(iframe);
            const immediate = renderedPreviewSnapshot(path, content);
            const completed = await renderedPreviewSnapshotAsync(path, content);
            writeFilePreviewPopoutDocument(path, iframe.contentWindow, completed);
            const doc = iframe.contentDocument;
            const root = doc.querySelector('[data-preview-root]');
            const rawImage = root?.querySelector('img[alt="local"]');
            done({
              immediateText: immediate.html,
              completedText: completed.html,
              rootClass: root?.className || '',
              rootHtml: root?.innerHTML || '',
              rawImageSrc: rawImage?.getAttribute('src') || '',
              rawRequests,
              mermaidExists: Boolean(root?.querySelector('img.mermaid-preview-image')),
              mermaidSrcPrefix: String(root?.querySelector('img.mermaid-preview-image')?.getAttribute('src') || '').slice(0, 5),
              toolbarText: doc.querySelector('.file-preview-popout-title')?.textContent || '',
              bodyClass: doc.body?.className || '',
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
    assert "Rendering Mermaid diagram" in metrics["immediateText"], metrics
    # The "Rendering..." placeholder reuses the shared blinking-ellipsis loader, not a static string.
    assert "moving-ellipsis" in metrics["immediateText"], metrics
    assert "Rendering Mermaid diagram" not in metrics["completedText"], metrics
    assert metrics["rawImageSrc"].startswith("/api/fs/raw?path="), metrics
    assert "/api/fs/raw?path=%2Fhome%2Ftest%2Frepo%2Fdocs%2Fassets%2Fpopout.png" in metrics["rawImageSrc"], metrics
    assert metrics["mermaidExists"] is True, metrics
    assert metrics["mermaidSrcPrefix"] in ("blob:", "data:"), metrics
    assert "README.md" in metrics["toolbarText"], metrics
    assert "file-preview-popout-window" in metrics["bodyClass"], metrics
    assert "markdown-body" in metrics["rootClass"], metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_preview_popout_zoom_controls_are_hydrated(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const neutralDark = arguments[0];
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const waitImage = image => new Promise(resolve => {
              if (!image) {
                resolve(false);
                return;
              }
              if (image.complete && image.naturalWidth > 0) {
                resolve(true);
                return;
              }
              const finish = () => resolve(image.naturalWidth > 0);
              image.addEventListener('load', finish, {once: true});
              image.addEventListener('error', finish, {once: true});
            });
            const {rect} = window.__yomuxTestHelpers;
            window.mermaid = {
              initialize(config) {
                window.__popoutZoomMermaidConfig = config;
              },
              async render() {
                return {
                  svg: `
                    <svg xmlns="http://www.w3.org/2000/svg" width="900" height="520" viewBox="0 0 900 520">
                      <rect x="1" y="1" width="898" height="518" fill="#f8fafc" stroke="#334155" stroke-width="2"/>
                      <rect x="120" y="120" width="240" height="90" fill="#dbeafe" stroke="#1d4ed8" stroke-width="4"/>
                      <text x="240" y="172" text-anchor="middle" font-family="Arial" font-size="34" font-weight="700">Popout</text>
                      <rect x="540" y="310" width="240" height="90" fill="#dcfce7" stroke="#166534" stroke-width="4"/>
                      <text x="660" y="362" text-anchor="middle" font-family="Arial" font-size="34" font-weight="700">Zoom</text>
                      <line x1="360" y1="165" x2="540" y2="355" stroke="${neutralDark}" stroke-width="6"/>
                    </svg>
                  `,
                };
              },
            };
            const path = '/home/test/repo/docs/popout.mmd';
            const content = 'flowchart LR\\n  Popout --> Zoom\\n';
            setFileState(path, {kind: 'text', content, original: content, dirty: false, language: 'mermaid'});
            const iframe = document.createElement('iframe');
            iframe.style.width = '980px';
            iframe.style.height = '720px';
            document.body.append(iframe);
            const snapshot = await renderedPreviewSnapshotAsync(path, content);
            writeFilePreviewPopoutDocument(path, iframe.contentWindow, snapshot);
            const doc = iframe.contentDocument;
            const win = iframe.contentWindow;
            await frame(win);
            await frame(win);
            const root = doc.querySelector('[data-preview-root]');
            const image = root.querySelector('img.mermaid-preview-image');
            await waitImage(image);
            await frame(win);
            await frame(win);
            const viewport = root.querySelector('.file-editor-preview-zoom-viewport');
            const value = () => root.querySelector('.file-editor-preview-zoom-value')?.textContent || '';
            const click = async action => {
              root.querySelector(`[data-preview-zoom-action="${action}"]`)?.click();
              await frame(win);
              await frame(win);
            };
            const initial = {value: value(), mode: root.dataset.previewZoomMode || '', rect: rect(image), viewport: rect(viewport)};
            await click('actual');
            const actual = {value: value(), mode: root.dataset.previewZoomMode || '', rect: rect(image)};
            const wheelRect = rect(viewport);
            const wheelEvent = new win.WheelEvent('wheel', {
              deltaY: -160,
              clientX: wheelRect.left + (wheelRect.width * 0.52),
              clientY: wheelRect.top + (wheelRect.height * 0.48),
              bubbles: true,
              cancelable: true,
            });
            const wheelPrevented = !viewport.dispatchEvent(wheelEvent);
            await frame(win);
            await frame(win);
            const wheelUnchanged = {value: value(), mode: root.dataset.previewZoomMode || '', rect: rect(image)};
            await click('in');
            await click('in');
            const zoomed = {
              value: value(),
              mode: root.dataset.previewZoomMode || '',
              rect: rect(image),
              stageRect: rect(root.querySelector('.file-editor-preview-zoom-stage')),
              viewportScrollWidth: viewport.scrollWidth,
              viewportClientWidth: viewport.clientWidth,
              viewportScrollHeight: viewport.scrollHeight,
              viewportClientHeight: viewport.clientHeight,
            };
            const panBefore = {
              scrollLeft: Math.max(0, (viewport.scrollWidth - viewport.clientWidth) / 2),
              scrollTop: Math.max(0, (viewport.scrollHeight - viewport.clientHeight) / 2),
              maxScrollLeft: Math.max(0, viewport.scrollWidth - viewport.clientWidth),
              maxScrollTop: Math.max(0, viewport.scrollHeight - viewport.clientHeight),
              clientX: wheelRect.left + (wheelRect.width * 0.5),
              clientY: wheelRect.top + (wheelRect.height * 0.5),
            };
            viewport.scrollLeft = panBefore.scrollLeft;
            viewport.scrollTop = panBefore.scrollTop;
            await frame(win);
            const panStart = {scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop};
            const pointerDownPrevented = !viewport.dispatchEvent(new win.PointerEvent('pointerdown', {
              pointerId: 4,
              pointerType: 'mouse',
              button: 0,
              buttons: 1,
              clientX: panBefore.clientX,
              clientY: panBefore.clientY,
              bubbles: true,
              cancelable: true,
            }));
            const pointerMovePrevented = !doc.dispatchEvent(new win.PointerEvent('pointermove', {
              pointerId: 4,
              pointerType: 'mouse',
              buttons: 1,
              clientX: panBefore.clientX - 90,
              clientY: panBefore.clientY - 70,
              bubbles: true,
              cancelable: true,
            }));
            doc.dispatchEvent(new win.PointerEvent('pointerup', {
              pointerId: 4,
              pointerType: 'mouse',
              button: 0,
              buttons: 0,
              clientX: panBefore.clientX - 90,
              clientY: panBefore.clientY - 70,
              bubbles: true,
              cancelable: true,
            }));
            await frame(win);
            const panAfter = {
              scrollLeft: viewport.scrollLeft,
              scrollTop: viewport.scrollTop,
              panning: root.classList.contains('file-editor-preview-zoom-panning'),
            };
            await click('fit');
            const fit = {value: value(), mode: root.dataset.previewZoomMode || '', rect: rect(image)};
            done({
              rootClass: root.className || '',
              imageExists: Boolean(image),
              naturalWidth: image?.naturalWidth || 0,
              naturalHeight: image?.naturalHeight || 0,
              toolbarActions: Array.from(root.querySelectorAll('[data-preview-zoom-action]')).map(button => button.dataset.previewZoomAction),
              zoomPan: root.dataset.previewZoomPan || '',
              initial,
              actual,
              wheelPrevented,
              wheelUnchanged,
              zoomed,
            pointerDownPrevented,
            pointerMovePrevented,
            panBefore,
            panStart,
            panAfter,
              fit,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """,
        ui_pin("paneMetaPathLight"),
    )
    assert "error" not in metrics, metrics
    assert "file-editor-preview-zoom-shell" in metrics["rootClass"], metrics
    assert metrics["imageExists"] is True, metrics
    assert metrics["naturalWidth"] == 900 and metrics["naturalHeight"] == 520, metrics
    assert metrics["toolbarActions"] == ["out", "fit", "actual", "in"], metrics
    assert metrics["zoomPan"] == "1", metrics
    assert metrics["initial"]["mode"] == "fit", metrics
    assert metrics["actual"]["mode"] == "actual", metrics
    assert metrics["actual"]["value"] == "100%", metrics
    assert metrics["wheelPrevented"] is False, metrics
    assert metrics["wheelUnchanged"]["mode"] == "actual", metrics
    assert abs(metrics["wheelUnchanged"]["rect"]["width"] - metrics["actual"]["rect"]["width"]) <= 1, metrics
    assert metrics["zoomed"]["mode"] == "manual", metrics
    assert metrics["zoomed"]["rect"]["width"] > metrics["actual"]["rect"]["width"], metrics
    assert metrics["zoomed"]["viewportScrollWidth"] > metrics["zoomed"]["viewportClientWidth"] or metrics["zoomed"]["viewportScrollHeight"] > metrics["zoomed"]["viewportClientHeight"], metrics
    assert metrics["pointerDownPrevented"] is True, metrics
    assert metrics["pointerMovePrevented"] is True, metrics
    assert metrics["panAfter"]["scrollLeft"] > metrics["panStart"]["scrollLeft"] or metrics["panAfter"]["scrollTop"] > metrics["panStart"]["scrollTop"], (
        f"zoomed={metrics['zoomed']} panBefore={metrics['panBefore']} panStart={metrics['panStart']} panAfter={metrics['panAfter']}"
    )
    assert metrics["panAfter"]["panning"] is False, metrics
    assert metrics["fit"]["mode"] == "fit", metrics
    assert metrics["fit"]["rect"]["width"] <= metrics["initial"]["viewport"]["width"] + 2, metrics
    popout_frame = browser.find_element(By.CSS_SELECTOR, "iframe")
    browser.switch_to.frame(popout_frame)
    zoom_viewport = browser.find_element(By.CSS_SELECTOR, ".file-editor-preview-zoom-viewport")
    real_pan_before = browser.execute_script(
        """const viewport = arguments[0];
        for (let index = 0; index < 4; index += 1) {
          viewport.closest('.file-editor-preview-zoom-shell')?.querySelector('[data-preview-zoom-action="in"]')?.click();
        }
        viewport.scrollLeft = Math.max(0, (viewport.scrollWidth - viewport.clientWidth) / 2);
        viewport.scrollTop = Math.max(0, (viewport.scrollHeight - viewport.clientHeight) / 2);
        return {left: viewport.scrollLeft, top: viewport.scrollTop, maxLeft: viewport.scrollWidth - viewport.clientWidth,
          maxTop: viewport.scrollHeight - viewport.clientHeight};""",
        zoom_viewport,
    )
    ActionChains(browser).move_to_element(zoom_viewport).click_and_hold().move_by_offset(-90, -70).release().perform()
    real_pan_after = browser.execute_script(
        """const viewport = arguments[0]; return {left: viewport.scrollLeft, top: viewport.scrollTop,
        panning: viewport.closest('.file-editor-preview-zoom-shell')?.classList.contains('file-editor-preview-zoom-panning')};""",
        zoom_viewport,
    )
    browser.switch_to.default_content()
    assert real_pan_before["maxLeft"] > 0 or real_pan_before["maxTop"] > 0, real_pan_before
    assert real_pan_after["left"] > real_pan_before["left"] or real_pan_after["top"] > real_pan_before["top"], {
        "before": real_pan_before,
        "after": real_pan_after,
    }
    assert real_pan_after["panning"] is False, real_pan_after
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_preview_numbered_tasks_preserve_labels_and_real_nested_lists(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const markdown = [
              '- [ ] 1. Render `serversLoad` as small multiples: one labeled row per daemon, one common time domain across every row, and one independently labeled zero-based y-scale per row. A busy daemon may not set the scale for quieter rows, and independent normalization may not erase the displayed percent values.',
              '- [x] 2. Keep the second number.',
              '- [ ] 3) Keep the third delimiter.',
              '- [x] 2.not-a-list',
              '- [ ] Parent task',
              '  1. genuine nested one',
              '  2. genuine nested two',
            ].join('\\n');
            delete window.marked;
            await new Promise((resolve, reject) => {
              const script = document.createElement('script');
              script.src = `/static/vendor/marked.min.js?numbered-task-test=${Date.now()}`;
              script.onload = resolve;
              script.onerror = () => reject(new Error('vendored marked parser failed to load'));
              document.head.append(script);
            });
            if (typeof window.marked?.parse !== 'function') throw new Error('vendored marked parser is unavailable');
            const preview = document.createElement('div');
            preview.className = 'markdown-body file-editor-preview-pane-panel';
            preview.style.cssText = 'display:block; width:900px; padding:16px;';
            document.getElementById('grid').append(preview);
            renderMarkdownPreviewInto(preview, markdown, '/repo/DOIT.md');
            await preview._previewAsync;
            const items = Array.from(preview.querySelectorAll('ul.contains-task-list > li.task-list-item'));
            const item = items[0];
            const label = item?.querySelector(':scope > .markdown-task-label');
            const code = label?.querySelector('code');
            const labels = items.map(task => task.querySelector(':scope > .markdown-task-label'));
            const genuineNested = labels[4]?.querySelector('ol');
            const box = node => {
              const rect = node?.getBoundingClientRect?.();
              return rect ? {left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height} : null;
            };
            done({
              html: preview.innerHTML,
              parsed: window.marked.parse(markdown, {gfm: true, breaks: true}),
              itemCount: items.length,
              item: box(item),
              label: box(label),
              code: box(code),
              labelText: label?.textContent || '',
              numberTexts: labels.slice(0, 3).map(node => node?.querySelector('.markdown-task-number')?.textContent || ''),
              malformedText: labels[3]?.textContent || '',
              malformedNumberCount: labels[3]?.querySelectorAll('.markdown-task-number').length || 0,
              genuineNestedCount: genuineNested?.children.length || 0,
              genuineNestedNumberCount: labels[4]?.querySelectorAll('.markdown-task-number').length || 0,
              directLabelCount: item?.querySelectorAll(':scope > .markdown-task-label').length || 0,
              codeDisplay: code ? getComputedStyle(code).display : '',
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
    assert metrics["directLabelCount"] == 1, {"itemCount": metrics["itemCount"], "html": metrics["html"], "parsed": metrics["parsed"]}
    assert metrics["labelText"].lstrip().startswith("1. Render serversLoad as small multiples:"), metrics
    assert metrics["numberTexts"] == ["1. ", "2. ", "3) "], metrics
    assert metrics["malformedText"].lstrip().startswith("2.not-a-list"), metrics
    assert metrics["malformedNumberCount"] == 0, metrics
    assert metrics["genuineNestedCount"] == 2, metrics
    assert metrics["genuineNestedNumberCount"] == 0, metrics
    assert metrics["codeDisplay"] == "inline", metrics
    assert metrics["label"]["width"] >= metrics["item"]["width"] * 0.9, metrics
    assert metrics["code"]["width"] < metrics["label"]["width"] * 0.25, metrics
    assert metrics["label"]["height"] < 120, metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_vieweditor_task_items_keep_source_and_split_surface(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/TODO.md';
            const original = '- [ ] 2. first task\\n- [x] 3) second task\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {
              kind: 'text',
              content: original,
              original,
              dirty: false,
              language: 'markdown',
              gitRoot: '/home/test/yolomux.dev',
              gitTracked: true,
              gitHasHistory: true,
              gitHistory: [{ref: 'HEAD'}],
            });
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            const ready = await waitFor(() => panel._pmView?.dom?.textContent?.includes('first task') && panel._cmView?.state?.doc?.toString?.().includes('first task'));
            const checkboxCounts = () => ({
              legacyCheckboxes: [...panel.querySelectorAll('.file-editor-preview-pane-panel input.markdown-task-checkbox')]
                .filter(input => !input.closest('.ProseMirror')).length,
              prosemirrorCheckboxes: panel.querySelectorAll('.file-editor-preview-pane-panel .ProseMirror input.markdown-task-checkbox').length,
            });
            const before = {
              ready,
              content: fileState.get(path)?.content || '',
              ...checkboxCounts(),
              viewText: panel._pmView?.dom?.textContent || '',
              cmText: panel._cmView?.state?.doc?.toString?.() || '',
            };
            const after = {
              content: fileState.get(path)?.content || '',
              dirty: fileState.get(path)?.dirty === true,
              ...checkboxCounts(),
              cmText: panel._cmView?.state?.doc?.toString?.() || '',
              previewText: panel.querySelector('.file-editor-preview-pane-panel')?.textContent || '',
              mode: editorViewModeFor(path, item),
              splitVisible: panel.querySelector('.file-editor-content')?.classList.contains('split-preview') === true,
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            };
            done({before, after});
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["before"]["ready"] is True, metrics
    assert metrics["before"]["legacyCheckboxes"] == 0, metrics
    assert metrics["before"]["prosemirrorCheckboxes"] == 2, metrics
    assert "2. first task" in metrics["before"]["viewText"], metrics
    assert metrics["after"]["content"] == "- [ ] 2. first task\n- [x] 3) second task\n", metrics
    assert metrics["after"]["dirty"] is False, metrics
    assert metrics["after"]["legacyCheckboxes"] == 0, metrics
    assert metrics["after"]["prosemirrorCheckboxes"] == 2, metrics
    assert metrics["after"]["cmText"] == metrics["after"]["content"], metrics
    assert "first task" in metrics["after"]["previewText"], metrics
    assert metrics["after"]["mode"] == "split", metrics
    assert metrics["after"]["splitVisible"] is True, metrics
    assert metrics["after"]["errors"] == [], metrics
    assert metrics["after"]["rejections"] == [], metrics


def test_markdown_viewedit_prosemirror_edits_simple_text_and_inline_formatting(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        let debugPanel = null;
        let debugView = null;
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/PREVIEW.md';
            const original = '# Title\\nHello world\\n';
            const item = fileEditorItemFor(path);
            setFileState(path, {
              kind: 'text', content: original, original, dirty: false, language: 'markdown',
              gitRoot: '/home/test/yolomux.dev', gitTracked: true, gitHasHistory: true,
              gitHistory: [{ref: 'HEAD'}],
            });
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            debugPanel = panel;
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel._pmView);
            const view = panel._pmView;
            debugView = view;
            const paragraph = view.state.doc.lastChild;
            const paragraphStart = view.state.doc.content.size - paragraph.nodeSize + 1;
            const nextText = 'Changed wording';
            const transaction = view.state.tr
              .insertText(nextText, paragraphStart, paragraphStart + paragraph.content.size)
              .addMark(paragraphStart, paragraphStart + nextText.length, view.state.schema.marks.em.create());
            view.dispatch(transaction);
            await waitFor(() => fileState.get(path)?.content === '# Title\\n\\n*Changed wording*\\n');
            done({
              content: fileState.get(path)?.content || '',
              dirty: fileState.get(path)?.dirty === true,
              editable: view.dom.getAttribute('contenteditable') === 'true',
              serialized: serializeProseMirrorSource(panel),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({
              error: String(error?.stack || error),
              diagnostics: {
                content: fileState.get('/home/test/yolomux.dev/PREVIEW.md')?.content || '',
                serialized: debugPanel && typeof serializeProseMirrorSource === 'function' ? serializeProseMirrorSource(debugPanel) : '',
                pmSource: debugPanel?._pmSource || '',
                documentText: debugView?.state?.doc?.textContent || '',
              },
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["content"] == "# Title\n\n*Changed wording*\n", metrics
    assert metrics["dirty"] is True, metrics
    assert metrics["editable"] is True, metrics
    assert metrics["serialized"] == "# Title\n\n*Changed wording*\n", metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_viewedit_prosemirror_enter_splits_paragraph_at_caret(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/ENTER.md';
            const original = 'Before and after';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: original, original, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '980px';
            panel.style.height = '560px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            const waitFor = window.__yomuxTestWaitFor;
            await waitFor(() => panel._pmView);
            const view = panel._pmView;
            const paragraph = view.state.doc.lastChild;
            const paragraphStart = view.state.doc.content.size - paragraph.nodeSize + 1;
            view.dispatch(view.state.tr.setSelection(YOmuxProseMirror.TextSelection.create(view.state.doc, paragraphStart + 6)));
            view.someProp('handleKeyDown', handler => handler(view, new KeyboardEvent('keydown', {key: 'Enter'})));
            await waitFor(() => fileEditorPanelState(panel).content === 'Before\\n\\n and after');
            done({
              content: fileState.get(path)?.content || '',
              blocks: Array.from(view.dom.querySelectorAll('p')).map(node => node.textContent),
              selectionParent: view.state.selection.$from.parent.type.name,
              hasSoftBreak: Boolean(view.dom.querySelector('[data-markdown-soft-break]')),
              hasLiteralBreak: Boolean(view.dom.querySelector('br')),
              serialized: serializeProseMirrorSource(panel),
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
            });
          } catch (error) {
            done({error: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["content"] == "Before\n\n and after", metrics
    assert metrics["blocks"] == ["Before", " and after"], metrics
    assert metrics["selectionParent"] == "paragraph", metrics
    assert metrics["hasSoftBreak"] is False, metrics
    assert metrics["hasLiteralBreak"] is False, metrics
    assert metrics["serialized"] == "Before\n\n and after", metrics
    assert metrics["errors"] == [], metrics
    assert metrics["rejections"] == [], metrics


def test_markdown_preview_html_callout_uses_dark_highlight_in_dark_mode(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_script(
        """
        document.body.classList.remove('theme-light', 'editor-theme-light');
        document.body.classList.add('theme-dark', 'editor-theme-dark');
        const highlightCss = document.createElement('style');
        highlightCss.textContent = 'pre code.hljs { display: block; overflow-x: auto; padding: 1em; }';
        document.head.append(highlightCss);
        window.hljs = {highlightElement(block) { block.classList.add('hljs'); }};
        window.marked = {...window.marked,
          Marked: class { parse(...args) { return window.marked.parse(...args); } },
          parse() {
            return `
              <table id="normal"><tr><td id="normal-cell">Normal dark preview table</td></tr></table>
              <blockquote id="md-warning">
                <p>[!WARNING] There is no one way.</p>
                <p><strong id="md-warning-strong">IMPORTANT NOTE:</strong> run <code id="md-warning-code">check GPU metrics</code> before continuing.</p>
              </blockquote>
              <blockquote id="md-caution">
                <p>[!CAUTION] Do not skip.</p>
                <p><strong id="md-caution-strong">IMPORTANT NOTE:</strong> read <code id="md-caution-code">OSS and OSRB</code> before continuing.</p>
                <pre><code id="md-caution-block-code">
oss scan
</code></pre>
              </blockquote>
              <blockquote id="md-caution-break">
                <p>[!CAUTION]<br><strong id="md-caution-break-strong">Familiarity with Docker is absolutely necessary.</strong></p>
              </blockquote>
              <blockquote id="md-caution-list">
                <p>[!CAUTION]<br><strong id="md-caution-list-strong">Familiarity with Docker is absolutely necessary.</strong> At minimum, understand Docker basics.</p>
                <ul id="md-caution-list-items">
                  <li>Docker images are static snapshots.</li>
                  <li>Runtime containers are live instances.</li>
                </ul>
              </blockquote>
              <pre id="edge-pre"><code id="edge-code">
python -V
</code></pre>
              <blockquote id="md-caution-direct">
                [!CAUTION]<br>
                <strong id="md-caution-direct-strong">IMPORTANT NOTE:</strong> protect the GPU.
              </blockquote>
              <table id="callout" bgcolor="#fff8cc" border="0" cellpadding="10" cellspacing="0" width="100%">
                <tr>
                  <td width="50" align="center">&#9888;</td>
                  <td id="callout-cell">There is no one way.<br><br><strong id="callout-strong">IMPORTANT NOTE:</strong> run <code id="callout-code">check GPU metrics</code> before continuing.</td>
                </tr>
              </table>
            `;
          },
        };
        const path = '/home/test/repo/CALLOUT.md';
        const content = 'legacy html callout';
        setFileState(path, {kind: 'text', content, original: content, dirty: false, language: 'markdown'});
        const container = document.createElement('div');
        container.className = 'file-editor-content';
        container.style.position = 'static';
        container.style.width = '900px';
        container.style.height = '520px';
        const preview = document.createElement('article');
        preview.id = 'preview';
        preview.className = 'file-editor-preview-pane-panel markdown-body';
        preview.style.position = 'static';
        container.append(preview);
        document.querySelector('#grid').replaceChildren(container);
        renderEditorPreviewPane(preview, path, content, {context: 'preview', force: true});
        document.querySelectorAll('.markdown-html-light-bg').forEach(element => element.classList.remove('markdown-html-light-bg'));
        const alertSourceAnchor = document.createElement('span');
        alertSourceAnchor.className = 'markdown-source-anchor';
        alertSourceAnchor.dataset.sourceLine = '1';
        const cautionList = document.querySelector('#md-caution-list');
        if (!cautionList) throw new Error(`missing rendered callout; marked=${typeof window.marked}/${typeof window.marked?.parse}/${typeof window.marked?.Marked}; parser=${markdownPreviewHtml(content).slice(0, 500)}; preview=${preview.innerHTML.slice(0, 500)}`);
        cautionList.append(alertSourceAnchor);
        const style = selector => getComputedStyle(document.querySelector(selector));
        const firstVisibleNode = selector => {
          const element = document.querySelector(selector);
          for (const node of element.childNodes) {
            if (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim()) return '#text';
            if (node.nodeType === Node.ELEMENT_NODE && !node.classList.contains('markdown-source-anchor')) return node.tagName;
          }
          return '';
        };
        const tailGap = (containerSelector, lastSelector) => {
          const containerRect = document.querySelector(containerSelector).getBoundingClientRect();
          const lastRect = document.querySelector(lastSelector).getBoundingClientRect();
          return Math.round(containerRect.bottom - lastRect.bottom);
        };
        const calloutStyle = style('#callout');
        const calloutCellStyle = style('#callout-cell');
        const calloutCodeStyle = style('#callout-code');
        const mdWarningStyle = style('#md-warning');
        const mdWarningCodeStyle = style('#md-warning-code');
        const mdCautionStyle = style('#md-caution');
        const mdCautionCodeStyle = style('#md-caution-code');
        const mdCautionBreakStyle = style('#md-caution-break');
        const mdCautionDirectStyle = style('#md-caution-direct');
        const {probePaint} = window.__yomuxTestHelpers;
            const expectedPreview = probePaint('color:var(--text);background:var(--markdown-preview-bg);border:1px solid var(--line)', preview);
        const expectedWarning = probePaint('color:var(--markdown-html-dark-text);background:var(--markdown-html-dark-bg);border:1px solid var(--markdown-html-dark-border)');
        const expectedCaution = probePaint('color:var(--markdown-html-dark-text);background:var(--markdown-alert-caution-dark-bg)');
        const expectedCode = probePaint('color:var(--markdown-html-dark-code);background:var(--markdown-html-dark-code-bg);border:1px solid var(--markdown-html-dark-code-border)');
        return {
          expectedPreview,
          expectedWarning,
          expectedCaution,
          expectedCode,
          lightClass: document.querySelector('#callout').classList.contains('markdown-html-light-bg'),
          mdWarningClass: document.querySelector('#md-warning').classList.contains('markdown-alert-warning'),
          mdWarningText: document.querySelector('#md-warning').textContent,
          mdWarningBg: mdWarningStyle.backgroundColor,
          mdWarningBorderLeftWidth: mdWarningStyle.borderLeftWidth,
          mdWarningColor: mdWarningStyle.color,
          mdWarningStrongColor: style('#md-warning-strong').color,
          mdWarningCodeColor: mdWarningCodeStyle.color,
          mdWarningCodeBg: mdWarningCodeStyle.backgroundColor,
          mdCautionClass: document.querySelector('#md-caution').classList.contains('markdown-alert-caution'),
          mdCautionText: document.querySelector('#md-caution').textContent,
          mdCautionBg: mdCautionStyle.backgroundColor,
          mdCautionBorderLeftWidth: mdCautionStyle.borderLeftWidth,
          mdCautionColor: mdCautionStyle.color,
          mdCautionStrongColor: style('#md-caution-strong').color,
          mdCautionCodeColor: mdCautionCodeStyle.color,
          mdCautionCodeBg: mdCautionCodeStyle.backgroundColor,
          mdCautionBlockCodeText: document.querySelector('#md-caution-block-code').textContent,
          mdCautionBreakClass: document.querySelector('#md-caution-break').classList.contains('markdown-alert-caution'),
          mdCautionBreakText: document.querySelector('#md-caution-break').textContent,
          mdCautionBreakBg: mdCautionBreakStyle.backgroundColor,
          mdCautionBreakFirstVisibleNode: firstVisibleNode('#md-caution-break > p'),
          mdCautionListClass: document.querySelector('#md-caution-list').classList.contains('markdown-alert-caution'),
          mdCautionListText: document.querySelector('#md-caution-list').textContent,
          mdCautionListFirstVisibleNode: firstVisibleNode('#md-caution-list > p'),
          mdCautionListTailGap: tailGap('#md-caution-list', '#md-caution-list-items'),
          alertSourceAnchorDisplay: style('#md-caution-list > .markdown-source-anchor').display,
          edgeCodeText: document.querySelector('#edge-code').textContent,
          edgeCodePaddingTop: style('#edge-code').paddingTop,
          edgeCodeDisplay: style('#edge-code').display,
          edgePreTailGap: tailGap('#edge-pre', '#edge-code'),
          mdCautionDirectClass: document.querySelector('#md-caution-direct').classList.contains('markdown-alert-caution'),
          mdCautionDirectText: document.querySelector('#md-caution-direct').textContent,
          mdCautionDirectBg: mdCautionDirectStyle.backgroundColor,
          mdCautionDirectStrongColor: style('#md-caution-direct-strong').color,
          mdCautionDirectFirstVisibleNode: firstVisibleNode('#md-caution-direct'),
          previewBg: style('#preview').backgroundColor,
          previewColor: style('#preview').color,
          normalColor: style('#normal-cell').color,
          normalBorderColor: style('#normal-cell').borderTopColor,
          calloutBg: calloutStyle.backgroundColor,
          calloutCellBg: calloutCellStyle.backgroundColor,
          calloutColor: calloutCellStyle.color,
          calloutStrongColor: style('#callout-strong').color,
          calloutCodeColor: calloutCodeStyle.color,
          calloutCodeBg: calloutCodeStyle.backgroundColor,
          calloutCodeBorderColor: calloutCodeStyle.borderTopColor,
          calloutBorderColor: calloutCellStyle.borderTopColor,
          calloutPaddingTop: calloutCellStyle.paddingTop,
        };
        """
    )
    assert metrics["lightClass"] is False, metrics
    assert metrics["previewBg"] == metrics["expectedPreview"]["background"], metrics
    assert metrics["previewColor"] == metrics["expectedPreview"]["color"], metrics
    assert metrics["normalColor"] == metrics["expectedPreview"]["color"], metrics
    assert metrics["normalBorderColor"] == metrics["expectedPreview"]["border"], metrics
    assert metrics["mdWarningClass"] is True, metrics
    assert "[!WARNING]" not in metrics["mdWarningText"], metrics
    assert metrics["mdWarningBg"] == metrics["expectedWarning"]["background"], metrics
    assert metrics["mdWarningBorderLeftWidth"] == "0px", metrics
    assert metrics["mdWarningColor"] == metrics["expectedWarning"]["color"], metrics
    assert metrics["mdWarningStrongColor"] == metrics["expectedWarning"]["color"], metrics
    assert metrics["mdWarningCodeColor"] == metrics["expectedCode"]["color"], metrics
    assert metrics["mdWarningCodeBg"] == metrics["expectedCode"]["background"], metrics
    assert metrics["mdCautionClass"] is True, metrics
    assert "[!CAUTION]" not in metrics["mdCautionText"], metrics
    assert metrics["mdCautionBg"] == metrics["expectedCaution"]["background"], metrics
    assert metrics["mdCautionBorderLeftWidth"] == "0px", metrics
    assert metrics["mdCautionColor"] == metrics["expectedCaution"]["color"], metrics
    assert metrics["mdCautionStrongColor"] == metrics["expectedCaution"]["color"], metrics
    assert metrics["mdCautionCodeColor"] == metrics["expectedCode"]["color"], metrics
    assert metrics["mdCautionCodeBg"] == metrics["expectedCode"]["background"], metrics
    assert metrics["mdCautionBlockCodeText"] == "oss scan", metrics
    assert metrics["mdCautionBreakClass"] is True, metrics
    assert "[!CAUTION]" not in metrics["mdCautionBreakText"], metrics
    assert metrics["mdCautionBreakBg"] == metrics["expectedCaution"]["background"], metrics
    assert metrics["mdCautionBreakFirstVisibleNode"] == "STRONG", metrics
    assert metrics["mdCautionListClass"] is True, metrics
    assert "[!CAUTION]" not in metrics["mdCautionListText"], metrics
    assert metrics["mdCautionListFirstVisibleNode"] == "STRONG", metrics
    assert metrics["mdCautionListTailGap"] <= 12, metrics
    assert metrics["alertSourceAnchorDisplay"] == "none", metrics
    assert metrics["edgeCodeText"] == "python -V", metrics
    assert metrics["edgeCodePaddingTop"] == "0px", metrics
    assert metrics["edgeCodeDisplay"] == "inline", metrics
    assert metrics["edgePreTailGap"] <= 8, metrics
    assert metrics["mdCautionDirectClass"] is True, metrics
    assert "[!CAUTION]" not in metrics["mdCautionDirectText"], metrics
    assert metrics["mdCautionDirectBg"] == metrics["expectedCaution"]["background"], metrics
    assert metrics["mdCautionDirectStrongColor"] == metrics["expectedCaution"]["color"], metrics
    assert metrics["mdCautionDirectFirstVisibleNode"] == "STRONG", metrics
    assert metrics["calloutBg"] == metrics["expectedWarning"]["background"], metrics
    assert metrics["calloutCellBg"] == metrics["expectedWarning"]["background"], metrics
    assert metrics["calloutColor"] == metrics["expectedWarning"]["color"], metrics
    assert metrics["calloutStrongColor"] == metrics["expectedWarning"]["color"], metrics
    assert metrics["calloutCodeColor"] == metrics["expectedCode"]["color"], metrics
    assert metrics["calloutCodeBg"] == metrics["expectedCode"]["background"], metrics
    assert metrics["calloutCodeBorderColor"] == metrics["expectedCode"]["border"], metrics
    assert metrics["calloutBorderColor"] == metrics["expectedWarning"]["border"], metrics
    assert metrics["calloutPaddingTop"] == "10px", metrics


def test_markdown_preview_code_block_background_is_grayer_only_in_dark_mode(browser, tmp_path):
    page = tmp_path / "preview-code-block-bg.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{app_css()}</style></head>
        <body class="theme-dark editor-theme-dark">
          <div class="file-editor-content">
            <article id="preview" class="file-editor-preview-pane-panel markdown-body" style="position: static">
              <table id="callout" bgcolor="#fff8cc">
                <tr><td id="callout-cell"><strong id="callout-strong">IMPORTANT NOTE:</strong> run <code id="callout-code">check GPU metrics</code>.</td></tr>
              </table>
              <pre id="code-block"><code>echo hello</code></pre>
            </article>
          </div>
        </body></html>""",
    )
    metrics = browser.execute_script(
        """
        const preview = document.querySelector('#preview');
        const pre = document.querySelector('#code-block');
        const {probePaint} = window.__yomuxTestHelpers;
        const read = () => ({
          preview: getComputedStyle(preview).backgroundColor,
          code: getComputedStyle(pre).backgroundColor,
          callout: getComputedStyle(document.querySelector('#callout')).backgroundColor,
          calloutCell: getComputedStyle(document.querySelector('#callout-cell')).backgroundColor,
          calloutText: getComputedStyle(document.querySelector('#callout-cell')).color,
          calloutStrong: getComputedStyle(document.querySelector('#callout-strong')).color,
          calloutCode: getComputedStyle(document.querySelector('#callout-code')).color,
          calloutCodeBg: getComputedStyle(document.querySelector('#callout-code')).backgroundColor,
          expectedPreview: probePaint(
                `background:var(${document.body.classList.contains('editor-theme-light') ? '--editor-preview-bg' : '--markdown-preview-bg'})`,
            preview,
          ).background,
          expectedCode: probePaint(
            `background:var(${document.body.classList.contains('editor-theme-light') ? '--lt-panel' : '--markdown-code-block-bg'})`,
            preview,
          ).background,
          expectedDarkCallout: probePaint('color:var(--markdown-html-dark-text);background:var(--markdown-html-dark-bg)', preview),
          expectedLightCallout: probePaint('color:var(--markdown-html-light-text)', preview),
          expectedInlineCode: probePaint('color:var(--code-inline);background:var(--code-inline-bg)', document.querySelector('#callout-cell')),
        });
        const dark = read();
        document.body.classList.remove('theme-dark', 'editor-theme-dark');
        document.body.classList.add('theme-light', 'editor-theme-light');
        document.documentElement.style.setProperty('--lt-editor-preview-bg', '#fff6df');
        const light = read();
        document.body.classList.add('editor-preview-vanilla');
        return {dark, light, vanilla: getComputedStyle(preview).backgroundColor};
        """
    )
    assert metrics["dark"]["preview"] == metrics["dark"]["expectedPreview"], metrics
    assert metrics["dark"]["code"] == metrics["dark"]["expectedCode"], metrics
    assert metrics["dark"]["code"] != metrics["dark"]["preview"], metrics
    assert metrics["dark"]["callout"] == metrics["dark"]["expectedDarkCallout"]["background"], metrics
    assert metrics["dark"]["calloutCell"] == metrics["dark"]["expectedDarkCallout"]["background"], metrics
    assert metrics["dark"]["calloutText"] == metrics["dark"]["expectedDarkCallout"]["color"], metrics
    assert metrics["dark"]["calloutStrong"] == metrics["dark"]["expectedDarkCallout"]["color"], metrics
    assert metrics["dark"]["calloutCode"] == metrics["dark"]["expectedInlineCode"]["color"], metrics
    assert metrics["dark"]["calloutCodeBg"] == metrics["dark"]["expectedInlineCode"]["background"], metrics
    assert metrics["light"]["preview"] == metrics["light"]["expectedPreview"] == "rgb(255, 246, 223)", metrics
    assert metrics["vanilla"] == "rgb(255, 255, 255)", metrics
    assert metrics["light"]["code"] == metrics["light"]["expectedCode"], metrics
    # This native bgcolor comes from the HTML fixture. It deliberately proves that a vanilla
    # HTML table retains its authored paint in light mode; it is not a product design token.
    assert metrics["light"]["callout"] == "rgb(255, 248, 204)", metrics
    assert metrics["light"]["calloutText"] == metrics["light"]["expectedLightCallout"]["color"], metrics
    assert metrics["light"]["calloutStrong"] == metrics["light"]["expectedLightCallout"]["color"], metrics
    assert metrics["light"]["calloutCode"] == metrics["light"]["expectedInlineCode"]["color"], metrics
    assert metrics["light"]["calloutCodeBg"] == metrics["light"]["expectedInlineCode"]["background"], metrics


def test_preview_popout_toolbar_and_state_sync(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1",
        settings={"appearance": {"editor_font_size": 14, "preview_font_size": 16, "sync_font_sizes": False}},
        sessions=["1"],
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
            (async () => {
              try {
                const {frame} = window.__yomuxTestHelpers;
                const waitFor = window.__yomuxTestWaitFor;
                let scrollSyncWaitIndex = 0;
                const waitForScrollSyncReady = (...records) => {
                  const waitIndex = ++scrollSyncWaitIndex;
                  return waitFor(
                    () => records.every(record => !fileEditorScrollSyncBlocked(record)
                      && (!record?.window || filePreviewPopoutScrollSyncReady(record))),
                    {timeoutMs: 500, description: `editor scroll-sync readiness ${waitIndex}`}
                  ).catch(error => {
                    const diagnostics = records.map(record => ({
                      blocked: fileEditorScrollSyncBlocked(record),
                      hasWindow: Boolean(record?.window),
                      ready: !record?.window || filePreviewPopoutScrollSyncReady(record),
                      syncFrame: Boolean(record?.scrollSyncFrame),
                      convergenceFrame: Boolean(record?.scrollConvergenceFrame),
                      convergence: record?.scrollConvergence || null,
                      previewAsync: Boolean(record?.previewAsync),
                      snapshotApply: Boolean(record?.snapshotApply),
                      navigationWrite: Boolean(record?.navigationWrite),
                    }));
                    throw new Error(`${error.message}; diagnostics=${JSON.stringify(diagnostics)}`);
                  });
                };
                const escapeHtml = value => String(value || '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
            window.marked = {...window.marked,
              parse(markdown) {
                const lines = String(markdown || '').split('\\n');
                const parts = [];
                for (let index = 0; index < lines.length; index += 1) {
                  const line = lines[index];
                  if (!line.trim()) continue;
                  if (line.startsWith('# ')) {
                    parts.push(`<h1>${escapeHtml(line.slice(2))}</h1>`);
                    continue;
                  }
                  if (line.startsWith('```')) {
                    const lang = escapeHtml(line.slice(3).trim() || 'text');
                    const code = [];
                    index += 1;
                    while (index < lines.length && !lines[index].startsWith('```')) {
                      code.push(lines[index]);
                      index += 1;
                    }
                    parts.push(`<pre><code class="language-${lang}">${escapeHtml(code.join('\\n'))}</code></pre>`);
                    continue;
                  }
                  parts.push(`<p>${escapeHtml(line)}</p>`);
                }
                return parts.join('');
              },
            };
            window.hljs = {
              highlightElement(block) {
                if (block.classList.contains('language-rust')) {
                  block.classList.add('hljs');
                  return;
                }
                block.classList.add('hljs');
                block.innerHTML = '<span class="hljs-keyword">function</span> <span class="hljs-title function_">paint</span>() { <span class="hljs-keyword">return</span> <span class="hljs-string">"blue"</span>; }';
              },
            };
            const path = '/home/test/repo/README.md';
            const longTail = Array.from({length: 42}, (_, index) => `Paragraph ${index + 1} pop-out scroll sync text`).join('\\n\\n');
            const original = `# Preview\\n\\nOriginal pop-out text\\n\\n\\`\\`\\`javascript\\nfunction paint() { return "blue"; }\\n\\`\\`\\`\\n\\n\\`\\`\\`rust\\npub fn main() { let value: Option<u32> = Some(1); }\\n\\`\\`\\`\\n\\n${longTail}\\n`;
            const updated = original.replace('Original pop-out text', 'Updated pop-out text');
            const item = fileEditorItemFor(path);
            setFileEditorThemeMode('yomux-light');
            setFileState(path, {
              kind: 'text',
              gitRoot: '/home/test/repo',
              gitTracked: true,
              gitHasHistory: true,
              gitHistory: [{ref: 'HEAD'}, {ref: 'abc123def'}],
              content: original,
              original,
              dirty: false,
              language: 'markdown',
            });
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '900px';
            panel.style.height = '520px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            await waitFor(() => panel._pmView?.dom, {description: 'ViewEditor before popout'});
            const syntaxPreview = document.createElement('div');
            syntaxPreview.className = 'file-editor-preview-pane-panel markdown-body';
            syntaxPreview.style.cssText = 'position:fixed;left:-10000px;top:0;width:900px;height:520px;';
            document.body.append(syntaxPreview);
            renderMarkdownPreviewInto(syntaxPreview, original, path, {context: 'syntax-check', readOnly: true});
            const iframe = document.createElement('iframe');
            iframe.style.width = '900px';
            iframe.style.height = '520px';
            iframe.style.position = 'absolute';
            iframe.style.left = '0';
            iframe.style.top = '0';
            document.body.append(iframe);
            setFileEditorViewMode(path, 'preview', item);
            renderFileEditorPanel(panel, item);
            filePreviewPopouts.set(path, {window: iframe.contentWindow});
            writeFilePreviewPopoutDocument(path, iframe.contentWindow, renderedPreviewSnapshot(path, original));
            await frame();
            await frame();
            const popupDoc = iframe.contentDocument;
            const popupValue = () => popupDoc.querySelector('.file-editor-preview-font-value')?.textContent?.trim() || '';
            const editorValue = () => panel.querySelector('.file-editor-preview-font-value')?.textContent?.trim() || '';
            const popupThemeButton = () => popupDoc.querySelector('[data-preview-popout-theme]');
            const popupThemeText = () => popupThemeButton()?.dataset?.editorThemeShort || '';
            const popupScroller = () => popupDoc.scrollingElement || popupDoc.documentElement;
            const maxScrollTop = element => Math.max(0, Number(element?.scrollHeight || 0) - Number(element?.clientHeight || 0));
            const scrollRatio = element => {
              const max = maxScrollTop(element);
              return max > 0 ? Number(element.scrollTop || 0) / max : 0;
            };
            const visibleCenterRatio = element => {
              const size = Math.max(0, Number(element?.scrollHeight || 0));
              if (size <= 0) return 0;
              return (Number(element.scrollTop || 0) + Number(element.clientHeight || 0) / 2) / size;
            };
            const editorKeyword = () => {
              const node = panel._pmView?.dom?.querySelector('code.language-javascript .code-keyword');
              return node ? getComputedStyle(node).color : '';
            };
            const popupKeyword = () => getComputedStyle(popupDoc.querySelector('code.language-javascript .code-keyword')).color;
            const editorRustControl = () => panel._pmView?.dom?.querySelector('code.language-rust .code-control')?.textContent || '';
            const popupRustControl = () => popupDoc.querySelector('code.language-rust .code-control')?.textContent || '';
            const popupRustControlColor = () => getComputedStyle(popupDoc.querySelector('code.language-rust .code-control')).color;
            const popupRustType = () => popupDoc.querySelector('code.language-rust .code-type')?.textContent || '';
            const popupRustTypeColor = () => getComputedStyle(popupDoc.querySelector('code.language-rust .code-type')).color;
            const snapshotGeometry = () => {
              const header = popupDoc.querySelector('.file-preview-popout-title').getBoundingClientRect();
              const pathNode = popupDoc.querySelector('.file-preview-popout-title-path').getBoundingClientRect();
              const font = popupDoc.querySelector('.file-editor-preview-font-panel').getBoundingClientRect();
              const theme = popupThemeButton().getBoundingClientRect();
              return {
                headerLeft: header.left,
                headerRight: header.right,
                headerCenter: header.left + header.width / 2,
                pathLeft: pathNode.left,
                pathRight: pathNode.right,
                fontLeft: font.left,
                fontCenter: font.left + font.width / 2,
                themeRight: theme.right,
                themeLeft: theme.left,
                headerTop: header.top,
              };
            };
            const initialGeometry = snapshotGeometry();
            const initial = {
              popupValue: popupValue(),
              editorValue: editorValue(),
              popupText: popupDoc.querySelector('[data-preview-root]')?.textContent || '',
              popupBodyClass: popupDoc.body.className,
              popupThemeClass: popupThemeButton().className,
              popupThemeText: popupThemeText(),
              editorKeywordColor: editorKeyword(),
              popupKeywordColor: popupKeyword(),
              editorRustControl: editorRustControl(),
              popupRustControl: popupRustControl(),
              popupRustControlColor: popupRustControlColor(),
              popupRustType: popupRustType(),
              popupRustTypeColor: popupRustTypeColor(),
              editorCodeClass: panel.querySelector('pre code')?.className || '',
              popupCodeClass: popupDoc.querySelector('pre code')?.className || '',
            };
            setEditorPreviewFontSize(19);
            await frame();
            await frame();
            const afterEditorFont = {
              popupValue: popupValue(),
              editorValue: editorValue(),
              popupStyle: popupDoc.body.getAttribute('style') || '',
              editorFontSize: getComputedStyle(document.documentElement).getPropertyValue('--editor-font-size').trim(),
            };
            handleFileEditorContentChanged(panel, path, updated, {syntax: false});
            await waitFor(() => (popupDoc.querySelector('[data-preview-root]')?.textContent || '').includes('Updated pop-out text'));
            const afterEditorContent = popupDoc.querySelector('[data-preview-root]')?.textContent || '';
            setFileEditorThemeMode(configuredEditorSchemeForMode(false));
            await frame();
            await frame();
            const afterEditorTheme = {
              popupBodyClass: popupDoc.body.className,
              editorThemeClass: panel.querySelector('.file-editor-theme-panel')?.className || '',
              popupThemeClass: popupThemeButton().className,
              popupThemeText: popupThemeText(),
            };
            popupDoc.querySelector('[data-editor-preview-font-step="1"]').click();
            await frame();
            await frame();
            const afterPopupFont = {
              popupValue: popupValue(),
              editorValue: editorValue(),
            };
                popupThemeButton().click();
                await frame();
                await frame();
                const previewPane = panel.querySelector('.file-editor-preview-pane-panel');
                panel._previewLayoutScrollUntil = performance.now() + fileEditorPreviewLayoutScrollSyncMs;
                previewPane.scrollTop = Math.round(maxScrollTop(previewPane) * 0.38);
                previewPane.dispatchEvent(new Event('scroll', {bubbles: true}));
                await frame();
                await frame();
            const afterEditorScroll = {
              previewTop: previewPane.scrollTop,
              popupTop: popupScroller().scrollTop,
              previewRatio: scrollRatio(previewPane),
              popupRatio: scrollRatio(popupScroller()),
              previewCenterRatio: visibleCenterRatio(previewPane),
              popupCenterRatio: visibleCenterRatio(popupScroller()),
            };
                await waitForScrollSyncReady(panel, filePreviewPopouts.get(path));
            previewPane.scrollTop = 0;
            previewPane.dispatchEvent(new Event('scroll', {bubbles: true}));
            await frame();
            await frame();
            const afterEditorTopScroll = {
              previewTop: previewPane.scrollTop,
              popupTop: popupScroller().scrollTop,
            };
                await waitForScrollSyncReady(panel, filePreviewPopouts.get(path));
            previewPane.scrollTop = maxScrollTop(previewPane);
            previewPane.dispatchEvent(new Event('scroll', {bubbles: true}));
            await frame();
            const delayedPopupGrowth = popupDoc.createElement('div');
            delayedPopupGrowth.style.height = '240px';
            delayedPopupGrowth.dataset.previewDelayedGrowth = 'true';
            popupDoc.querySelector('[data-preview-root]').append(delayedPopupGrowth);
            await frame();
            await waitForScrollSyncReady(panel, filePreviewPopouts.get(path));
            const afterEditorBottomScroll = {
              previewTop: previewPane.scrollTop,
              previewMax: maxScrollTop(previewPane),
              popupTop: popupScroller().scrollTop,
              popupMax: maxScrollTop(popupScroller()),
              completedGeneration: filePreviewPopouts.get(path)?.scrollConvergenceCompletedGeneration || 0,
              stableSnapshots: filePreviewPopouts.get(path)?.scrollConvergenceStableSnapshots || 0,
            };
            const popupBefore = popupScroller().scrollTop;
            popupScroller().scrollTop = Math.round(maxScrollTop(popupScroller()) * 0.61);
            popupDoc.defaultView.dispatchEvent(new WheelEvent('wheel', {deltaY: -1, bubbles: true}));
            popupScroller().dispatchEvent(new Event('scroll', {bubbles: true}));
            popupDoc.defaultView.dispatchEvent(new Event('scroll'));
            await frame();
            await frame();
            const afterPopupScroll = {
              popupBefore,
              popupTop: popupScroller().scrollTop,
              previewTop: previewPane.scrollTop,
              popupRatio: scrollRatio(popupScroller()),
              previewRatio: scrollRatio(previewPane),
              popupCenterRatio: visibleCenterRatio(popupScroller()),
              previewCenterRatio: visibleCenterRatio(previewPane),
              headerTop: snapshotGeometry().headerTop,
              owner: filePreviewPopouts.get(path)?.scrollSyncOwner?.kind || '',
            };
                await waitForScrollSyncReady(panel, filePreviewPopouts.get(path));
            popupScroller().scrollTop = 0;
            popupScroller().dispatchEvent(new Event('scroll', {bubbles: true}));
            popupDoc.defaultView.dispatchEvent(new Event('scroll'));
            await frame();
            await frame();
            const afterPopupTopScroll = {
              popupTop: popupScroller().scrollTop,
              previewTop: previewPane.scrollTop,
            };
                await waitForScrollSyncReady(panel, filePreviewPopouts.get(path));
            popupScroller().scrollTop = maxScrollTop(popupScroller());
            popupScroller().dispatchEvent(new Event('scroll', {bubbles: true}));
            popupDoc.defaultView.dispatchEvent(new Event('scroll'));
            await frame();
            await frame();
            const afterPopupBottomScroll = {
              popupTop: popupScroller().scrollTop,
              popupMax: maxScrollTop(popupScroller()),
              previewTop: previewPane.scrollTop,
              previewMax: maxScrollTop(previewPane),
            };
            const afterPopupTheme = {
              bodyClass: document.body.className,
              popupBodyClass: popupDoc.body.className,
              editorThemeClass: panel.querySelector('.file-editor-theme-panel')?.className || '',
              popupThemeClass: popupThemeButton().className,
              editorThemeText: panel.querySelector('.file-editor-theme-panel')?.dataset?.editorThemeShort || '',
              popupThemeText: popupThemeText(),
            };
            popupThemeButton().click();
            await frame();
            await frame();
            await waitFor(
              () => popupDoc.body.classList.contains('editor-theme-dark')
                && document.body.classList.contains('editor-theme-dark'),
              {timeoutMs: 1000, description: 'deferred popout dark-theme repaint after scroll input'},
            );
            const afterPopupThemeDark = {
              bodyClass: document.body.className,
              popupBodyClass: popupDoc.body.className,
              editorThemeClass: panel.querySelector('.file-editor-theme-panel')?.className || '',
              popupThemeClass: popupThemeButton().className,
              editorThemeText: panel.querySelector('.file-editor-theme-panel')?.dataset?.editorThemeShort || '',
              popupThemeText: popupThemeText(),
            };
            setFileEditorViewMode(path, 'edit', item);
            renderFileEditorPanel(panel, item);
            let stableEditorMax = -1;
            for (let attempt = 0; attempt < 120; attempt += 1) {
              await frame();
              const candidateScroller = panel._cmView?.scrollDOM;
              const candidateMax = maxScrollTop(candidateScroller);
              if (candidateScroller?.isConnected && candidateMax > 0 && candidateMax === stableEditorMax) break;
              stableEditorMax = candidateMax;
            }
            const editorScroller = panel._cmView?.scrollDOM;
            popupScroller().scrollTop = maxScrollTop(popupScroller());
            popupScroller().dispatchEvent(new Event('scroll', {bubbles: true}));
            popupDoc.defaultView.dispatchEvent(new WheelEvent('wheel', {deltaY: 0, bubbles: true}));
            popupDoc.defaultView.dispatchEvent(new Event('scroll'));
            await frame();
            await frame();
            await waitForScrollSyncReady(panel, filePreviewPopouts.get(path));
            const afterPopupBottomScrollEditMode = {
              mode: editorViewModeFor(path, item),
              popupTop: popupScroller().scrollTop,
              popupMax: maxScrollTop(popupScroller()),
              editorTop: editorScroller?.scrollTop || 0,
              editorMax: maxScrollTop(editorScroller),
            };
            setEditorPreviewFontSize(14);
            await frame();
            await frame();
            const splitPath = '/home/test/repo/SPLIT_SCROLL.md';
            const splitTail = Array.from({length: 120}, (_, index) => `Split paragraph ${index + 1} smooth scroll text`).join('\\n\\n');
            const splitOriginal = `# Split Scroll\n\n${splitTail}\n`;
            const splitItem = fileEditorItemFor(splitPath);
            setFileState(splitPath, {
              kind: 'text',
              gitRoot: '/home/test/repo',
              gitTracked: true,
              gitHasHistory: true,
              gitHistory: [{ref: 'HEAD'}, {ref: 'abc123def'}],
              content: splitOriginal,
              original: splitOriginal,
              dirty: false,
              language: 'markdown',
            });
            setFileEditorViewMode(splitPath, 'split', splitItem);
            addFileEditorTabItem(splitPath, splitItem);
            const splitPanel = createFileEditorPanel(splitItem);
            splitPanel.classList.add('active-pane');
            splitPanel.style.width = '900px';
            splitPanel.style.height = '520px';
            panelNodes.set(splitItem, splitPanel);
            document.getElementById('grid').append(splitPanel);
            renderFileEditorPanel(splitPanel, splitItem);
            for (let attempt = 0; attempt < 120; attempt += 1) {
              const candidateScroller = splitPanel._cmView?.scrollDOM;
              const candidatePreview = splitPanel.querySelector('.file-editor-preview-pane-panel');
              if (candidateScroller?.isConnected && maxScrollTop(candidateScroller) > 0 && candidatePreview && !candidatePreview.hidden && maxScrollTop(candidatePreview) > 0) break;
              await frame();
            }
            await frame();
            await frame();
            const splitEditorScroller = splitPanel._cmView?.scrollDOM;
            const splitPreviewPane = splitPanel.querySelector('.file-editor-preview-pane-panel');
            splitEditorScroller.scrollTop = Math.round(maxScrollTop(splitEditorScroller) * 0.37);
            splitEditorScroller.dispatchEvent(new Event('scroll', {bubbles: true}));
            await frame();
            await frame();
            const afterSplitEditorScroll = {
              editorTop: splitEditorScroller.scrollTop,
              previewTop: splitPreviewPane.scrollTop,
              editorCenterRatio: visibleCenterRatio(splitEditorScroller),
              previewCenterRatio: visibleCenterRatio(splitPreviewPane),
            };
                await waitForScrollSyncReady(splitPanel);
            splitEditorScroller.scrollTop = 0;
            splitEditorScroller.dispatchEvent(new Event('scroll', {bubbles: true}));
            await frame();
            await frame();
            const afterSplitEditorTopScroll = {
              editorTop: splitEditorScroller.scrollTop,
              previewTop: splitPreviewPane.scrollTop,
            };
                await waitForScrollSyncReady(splitPanel);
            splitEditorScroller.scrollTop = maxScrollTop(splitEditorScroller);
            splitEditorScroller.dispatchEvent(new Event('scroll', {bubbles: true}));
            await frame();
            await frame();
            const afterSplitEditorBottomScroll = {
              editorTop: splitEditorScroller.scrollTop,
              editorMax: maxScrollTop(splitEditorScroller),
              previewTop: splitPreviewPane.scrollTop,
              previewMax: maxScrollTop(splitPreviewPane),
            };
                await waitForScrollSyncReady(splitPanel);
            splitPreviewPane.scrollTop = Math.round(maxScrollTop(splitPreviewPane) * 0.63);
            splitPreviewPane.dispatchEvent(new Event('scroll', {bubbles: true}));
            await frame();
            await frame();
            const afterSplitPreviewScroll = {
              previewTop: splitPreviewPane.scrollTop,
              editorTop: splitEditorScroller.scrollTop,
              previewCenterRatio: visibleCenterRatio(splitPreviewPane),
              editorCenterRatio: visibleCenterRatio(splitEditorScroller),
            };
                await waitForScrollSyncReady(splitPanel);
            splitPreviewPane.scrollTop = 0;
            splitPreviewPane.dispatchEvent(new Event('scroll', {bubbles: true}));
            await frame();
            await frame();
            const afterSplitPreviewTopScroll = {
              previewTop: splitPreviewPane.scrollTop,
              editorTop: splitEditorScroller.scrollTop,
            };
                await waitForScrollSyncReady(splitPanel);
            splitPreviewPane.scrollTop = maxScrollTop(splitPreviewPane);
            splitPreviewPane.dispatchEvent(new Event('scroll', {bubbles: true}));
            const finalSplitOwnerBeforeWait = {
              pending: Boolean(splitPanel._splitScrollFrame),
              previewTop: splitPreviewPane.scrollTop,
              previewMax: maxScrollTop(splitPreviewPane),
              editorTop: splitEditorScroller.scrollTop,
              editorMax: maxScrollTop(splitEditorScroller),
            };
            await waitFor(
              () => !splitPanel._splitScrollFrame
                && !fileEditorScrollSyncBlocked(splitPanel)
                && splitPanel._splitScrollBottomConvergence == null,
              {timeoutMs: 500, description: 'final measured split-preview scroll-sync owner'},
            );
            const splitBottomSnapshots = [];
            for (let snapshot = 0; snapshot < 2; snapshot += 1) {
              await frame();
              splitBottomSnapshots.push({
                previewTop: splitPreviewPane.scrollTop,
                previewMax: maxScrollTop(splitPreviewPane),
                editorTop: splitEditorScroller.scrollTop,
                editorMax: maxScrollTop(splitEditorScroller),
              });
            }
            if (splitBottomSnapshots.some(snapshot => snapshot.previewTop !== snapshot.previewMax || snapshot.editorTop !== snapshot.editorMax)
                || JSON.stringify(splitBottomSnapshots[0]) !== JSON.stringify(splitBottomSnapshots[1])) {
              throw new Error(`split preview bottom did not remain exact across measured frames: ${JSON.stringify(splitBottomSnapshots)}`);
            }
            const afterSplitPreviewBottomScroll = {
              previewTop: splitPreviewPane.scrollTop,
              previewMax: maxScrollTop(splitPreviewPane),
              editorTop: splitEditorScroller.scrollTop,
              editorMax: maxScrollTop(splitEditorScroller),
              stableSnapshots: splitBottomSnapshots.length,
            };
            let splitCloseCount = 0;
            const splitWindow = {closed: false, close() { splitCloseCount += 1; this.closed = true; }};
            filePreviewPopouts.set(path, {window: splitWindow});
            setFileEditorViewMode(path, 'split', item);
            const afterSplitModeClose = {
              mode: editorViewModeFor(path, item),
              closed: splitWindow.closed,
              closeCount: splitCloseCount,
              hasRecord: filePreviewPopouts.has(path),
            };
            let previewCloseCount = 0;
            const previewWindow = {closed: false, close() { previewCloseCount += 1; this.closed = true; }};
            filePreviewPopouts.set(path, {window: previewWindow});
            setFileEditorViewMode(path, 'preview', item);
            const afterPreviewModeClose = {
              mode: editorViewModeFor(path, item),
              closed: previewWindow.closed,
              closeCount: previewCloseCount,
              hasRecord: filePreviewPopouts.has(path),
            };
            deleteFileState(path);
            done({
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
              initialGeometry,
              initial,
              afterEditorFont,
              afterEditorContent,
              afterEditorTheme,
              afterPopupFont,
              afterEditorScroll,
              afterEditorTopScroll,
              afterEditorBottomScroll,
              afterPopupScroll,
              afterPopupTopScroll,
              afterPopupBottomScroll,
              afterPopupTheme,
              afterPopupThemeDark,
              afterPopupBottomScrollEditMode,
              afterSplitEditorScroll,
              afterSplitEditorTopScroll,
              afterSplitEditorBottomScroll,
              afterSplitPreviewScroll,
              afterSplitPreviewTopScroll,
              finalSplitOwnerBeforeWait,
              afterSplitPreviewBottomScroll,
              afterSplitModeClose,
              afterPreviewModeClose,
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    geometry = metrics["initialGeometry"]
    assert geometry["pathLeft"] <= geometry["headerLeft"] + 2, metrics
    assert geometry["pathRight"] <= geometry["fontLeft"] - 8, metrics
    assert abs(geometry["fontCenter"] - geometry["headerCenter"]) <= 3, metrics
    assert geometry["themeRight"] >= geometry["headerRight"] - 2, metrics
    assert geometry["themeLeft"] > geometry["fontCenter"], metrics
    assert abs(geometry["headerTop"]) <= 1, metrics
    assert metrics["initial"]["popupValue"] == "14", metrics
    assert metrics["initial"]["editorValue"] == "14", metrics
    assert "Original pop-out text" in metrics["initial"]["popupText"], metrics
    assert metrics["initial"]["popupThemeText"] == "Bright", metrics
    assert "hljs" in metrics["initial"]["popupCodeClass"], metrics
    # The main Markdown surface is ProseMirror-owned and intentionally does not imperatively
    # rewrite code-block descendants. The detached popout remains the read-only HTML snapshot and
    # keeps its own syntax highlighting.
    assert metrics["initial"]["editorKeywordColor"] == "", metrics
    assert metrics["initial"]["popupKeywordColor"] == "rgb(0, 0, 255)", metrics
    assert metrics["initial"]["popupRustControl"] == "pub", metrics
    assert metrics["initial"]["popupRustControlColor"] == "rgb(175, 0, 219)", metrics
    assert metrics["initial"]["popupRustType"] == "Option", metrics
    assert metrics["initial"]["popupRustTypeColor"] == "rgb(0, 128, 128)", metrics
    assert metrics["afterEditorFont"]["popupValue"] == "19", metrics
    assert metrics["afterEditorFont"]["editorValue"] == "19", metrics
    assert "--editor-preview-font-size: 19px" in metrics["afterEditorFont"]["popupStyle"], metrics
    assert metrics["afterEditorFont"]["editorFontSize"] == "19px", metrics
    assert "Updated pop-out text" in metrics["afterEditorContent"], metrics
    assert "editor-theme-light" in metrics["afterEditorTheme"]["popupBodyClass"], metrics
    assert "theme-light" in metrics["afterEditorTheme"]["popupThemeClass"], metrics
    assert metrics["afterEditorTheme"]["popupThemeText"] == "Bright", metrics
    assert metrics["afterPopupFont"]["popupValue"] == "20", metrics
    assert metrics["afterPopupFont"]["editorValue"] == "20", metrics
    assert metrics["afterEditorScroll"]["previewTop"] > 0, metrics
    assert metrics["afterEditorScroll"]["popupTop"] > 0, metrics
    assert abs(metrics["afterEditorScroll"]["previewCenterRatio"] - metrics["afterEditorScroll"]["popupCenterRatio"]) <= 0.05, metrics
    assert metrics["afterEditorTopScroll"]["previewTop"] == 0, metrics
    assert metrics["afterEditorTopScroll"]["popupTop"] == 0, metrics
    # Bottom-scroll settle tolerance is 3px, not 1px: under heavy machine load the smooth-scroll
    # settles 1-2px short of scrollTopMax (recurring flake, 4 observed). Direction/sync checks stay exact.
    assert abs(metrics["afterEditorBottomScroll"]["previewTop"] - metrics["afterEditorBottomScroll"]["previewMax"]) <= 3, metrics
    assert abs(metrics["afterEditorBottomScroll"]["popupTop"] - metrics["afterEditorBottomScroll"]["popupMax"]) <= 3, metrics
    assert metrics["afterEditorBottomScroll"]["completedGeneration"] > 0, metrics
    assert metrics["afterEditorBottomScroll"]["stableSnapshots"] >= 2, metrics
    assert metrics["afterPopupScroll"]["popupTop"] < metrics["afterPopupScroll"]["popupBefore"], metrics
    assert metrics["afterPopupScroll"]["previewTop"] < metrics["afterEditorBottomScroll"]["previewTop"], metrics
    assert abs(metrics["afterPopupScroll"]["popupCenterRatio"] - metrics["afterPopupScroll"]["previewCenterRatio"]) <= 0.05, metrics
    assert abs(metrics["afterPopupScroll"]["headerTop"]) <= 1, metrics
    assert metrics["afterPopupScroll"]["owner"] == "popout", metrics
    assert metrics["afterPopupTopScroll"]["popupTop"] == 0, metrics
    assert metrics["afterPopupTopScroll"]["previewTop"] == 0, metrics
    assert abs(metrics["afterPopupBottomScroll"]["popupTop"] - metrics["afterPopupBottomScroll"]["popupMax"]) <= 3, metrics
    assert abs(metrics["afterPopupBottomScroll"]["previewTop"] - metrics["afterPopupBottomScroll"]["previewMax"]) <= 3, metrics
    assert metrics["afterPopupBottomScrollEditMode"]["mode"] == "edit", metrics
    assert abs(metrics["afterPopupBottomScrollEditMode"]["popupTop"] - metrics["afterPopupBottomScrollEditMode"]["popupMax"]) <= 3, metrics
    assert abs(metrics["afterPopupBottomScrollEditMode"]["editorTop"] - metrics["afterPopupBottomScrollEditMode"]["editorMax"]) <= 3, metrics
    assert metrics["afterSplitEditorScroll"]["editorTop"] > 0, metrics
    assert metrics["afterSplitEditorScroll"]["previewTop"] > 0, metrics
    assert abs(metrics["afterSplitEditorScroll"]["editorCenterRatio"] - metrics["afterSplitEditorScroll"]["previewCenterRatio"]) <= 0.05, metrics
    assert metrics["afterSplitEditorTopScroll"]["editorTop"] == 0, metrics
    assert metrics["afterSplitEditorTopScroll"]["previewTop"] == 0, metrics
    assert abs(metrics["afterSplitEditorBottomScroll"]["editorTop"] - metrics["afterSplitEditorBottomScroll"]["editorMax"]) <= 3, metrics
    assert abs(metrics["afterSplitEditorBottomScroll"]["previewTop"] - metrics["afterSplitEditorBottomScroll"]["previewMax"]) <= 3, metrics
    assert metrics["afterSplitPreviewScroll"]["previewTop"] < metrics["afterSplitEditorBottomScroll"]["previewTop"], metrics
    assert metrics["afterSplitPreviewScroll"]["editorTop"] < metrics["afterSplitEditorBottomScroll"]["editorTop"], metrics
    assert abs(metrics["afterSplitPreviewScroll"]["previewCenterRatio"] - metrics["afterSplitPreviewScroll"]["editorCenterRatio"]) <= 0.05, metrics
    assert metrics["afterSplitPreviewTopScroll"]["previewTop"] == 0, metrics
    assert metrics["afterSplitPreviewTopScroll"]["editorTop"] == 0, metrics
    assert metrics["finalSplitOwnerBeforeWait"]["pending"] is True, metrics
    assert metrics["finalSplitOwnerBeforeWait"]["editorTop"] < metrics["finalSplitOwnerBeforeWait"]["editorMax"], metrics
    assert abs(metrics["afterSplitPreviewBottomScroll"]["previewTop"] - metrics["afterSplitPreviewBottomScroll"]["previewMax"]) <= 1, metrics
    assert abs(metrics["afterSplitPreviewBottomScroll"]["editorTop"] - metrics["afterSplitPreviewBottomScroll"]["editorMax"]) <= 1, metrics
    assert metrics["afterSplitPreviewBottomScroll"]["stableSnapshots"] >= 2, metrics
    assert "editor-preview-vanilla" in metrics["afterPopupTheme"]["popupBodyClass"], metrics
    assert "editor-preview-vanilla" in metrics["afterPopupTheme"]["bodyClass"], metrics
    assert "theme-vanilla" in metrics["afterPopupTheme"]["editorThemeClass"], metrics
    assert "theme-vanilla" in metrics["afterPopupTheme"]["popupThemeClass"], metrics
    assert metrics["afterPopupTheme"]["editorThemeText"] == "Vanilla", metrics
    assert metrics["afterPopupTheme"]["popupThemeText"] == "Vanilla", metrics
    assert "editor-theme-dark" in metrics["afterPopupThemeDark"]["popupBodyClass"], metrics
    assert "editor-theme-dark" in metrics["afterPopupThemeDark"]["bodyClass"], metrics
    assert "theme-dark" in metrics["afterPopupThemeDark"]["editorThemeClass"], metrics
    assert "theme-dark" in metrics["afterPopupThemeDark"]["popupThemeClass"], metrics
    assert metrics["afterPopupThemeDark"]["editorThemeText"] == "Dark", metrics
    assert metrics["afterPopupThemeDark"]["popupThemeText"] == "Dark", metrics
    assert metrics["afterSplitModeClose"] == {"mode": "split", "closed": True, "closeCount": 1, "hasRecord": False}, metrics
    assert metrics["afterPreviewModeClose"] == {"mode": "preview", "closed": True, "closeCount": 1, "hasRecord": False}, metrics


def test_preview_popout_delayed_navigation_write_is_generation_bound(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          const path = '/home/test/repo/DELAYED.md';
          const writes = [];
          const loadCallbacks = [];
          const asyncControls = new Map();
          const originalRendered = renderedPreviewSnapshot;
          const originalRenderedAsync = renderedPreviewSnapshotAsync;
          const originalWrite = writeFilePreviewPopoutDocument;
          try {
            renderedPreviewSnapshot = (_path, text) => ({className: '', dataAttributes: {}, html: `sync:${text}`});
            renderedPreviewSnapshotAsync = (_path, text) => new Promise((resolve, reject) => asyncControls.set(text, {resolve, reject}));
            writeFilePreviewPopoutDocument = (_path, _previewWindow, snapshot) => {
              writes.push(snapshot.html);
              return true;
            };
            const previewWindow = {
              closed: false,
              location: {pathname: '/pending-preview'},
              document: {readyState: 'loading', URL: 'about:blank', querySelector: () => ({})},
              addEventListener(type, callback) {
                if (type === 'load') loadCallbacks.push(callback);
              },
              focus() {},
            };
            filePreviewPopouts.set(path, {window: previewWindow});
            writeFilePreviewPopoutWhenReady(path, previewWindow, 'old');
            writeFilePreviewPopoutWhenReady(path, previewWindow, 'new');

            loadCallbacks[0]();
            const staleWritesAfterOldLoad = [...writes];
            asyncControls.get('old').resolve({className: '', dataAttributes: {}, html: 'async:old'});
            await Promise.resolve();
            await Promise.resolve();
            const callbacksAfterOldAsync = loadCallbacks.length;

            asyncControls.get('new').resolve({className: '', dataAttributes: {}, html: 'async:new'});
            await Promise.resolve();
            await Promise.resolve();
            const record = filePreviewPopouts.get(path);
            const readyBeforeWinningLoad = filePreviewPopoutScrollSyncReady(record);
            const winningCompletion = record.previewAsync.promise;
            const winningLoadIndex = loadCallbacks.length - 1;
            previewWindow.document.readyState = 'complete';
            previewWindow.document.URL = 'https://localhost/preview-popout';
            loadCallbacks[winningLoadIndex]();
            await winningCompletion;
            await Promise.resolve();
            const writesAfterWinningLoad = [...writes];
            const readyAfterWinningLoad = filePreviewPopoutScrollSyncReady(record);

            previewWindow.document.readyState = 'loading';
            previewWindow.document.URL = 'about:blank';
            writeFilePreviewPopoutWhenReady(path, previewWindow, 'reject');
            const rejectedCompletion = record.previewAsync.promise;
            asyncControls.get('reject').reject(new Error('expected async render rejection'));
            await rejectedCompletion;
            await Promise.resolve();
            const readyAfterRejectBeforeInitialLoad = filePreviewPopoutScrollSyncReady(record);
            previewWindow.document.readyState = 'complete';
            previewWindow.document.URL = 'https://localhost/preview-popout';
            loadCallbacks[loadCallbacks.length - 1]();
            await Promise.resolve();
            done({
              staleWritesAfterOldLoad,
              callbacksAfterOldAsync,
              readyBeforeWinningLoad,
              writesAfterWinningLoad,
              readyAfterWinningLoad,
              readyAfterRejectBeforeInitialLoad,
              writesAfterRejectedInitialLoad: [...writes],
              readyAfterRejectedInitialLoad: filePreviewPopoutScrollSyncReady(record),
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', writes: [...writes]});
          } finally {
            renderedPreviewSnapshot = originalRendered;
            renderedPreviewSnapshotAsync = originalRenderedAsync;
            writeFilePreviewPopoutDocument = originalWrite;
            filePreviewPopouts.delete(path);
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["staleWritesAfterOldLoad"] == [], metrics
    assert metrics["callbacksAfterOldAsync"] == 2, metrics
    assert metrics["readyBeforeWinningLoad"] is False, metrics
    assert metrics["writesAfterWinningLoad"] == ["async:new"], metrics
    assert metrics["readyAfterWinningLoad"] is True, metrics
    assert metrics["readyAfterRejectBeforeInitialLoad"] is False, metrics
    assert metrics["writesAfterRejectedInitialLoad"] == ["async:new", "sync:reject"], metrics
    assert metrics["readyAfterRejectedInitialLoad"] is True, metrics


def test_light_editor_and_preview_share_python_fence_token_colors(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?sessions=1",
        settings={"appearance": {"editor_font_size": 16, "preview_font_size": 16}},
        sessions=["1"],
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const {frame} = window.__yomuxTestHelpers;
            const escapeHtml = value => String(value || '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
            window.marked = {...window.marked,
              parse(markdown) {
                const lines = String(markdown || '').split('\\n');
                const parts = [];
                for (let index = 0; index < lines.length; index += 1) {
                  const line = lines[index];
                  if (line.startsWith('```')) {
                    const lang = escapeHtml(line.slice(3).trim() || 'text');
                    const code = [];
                    index += 1;
                    while (index < lines.length && !lines[index].startsWith('```')) {
                      code.push(lines[index]);
                      index += 1;
                    }
                    parts.push(`<pre><code class="language-${lang}">${escapeHtml(code.join('\\n'))}</code></pre>`);
                  }
                }
                return parts.join('');
              },
            };
            window.hljs = {
              highlightElement(block) {
                block.classList.add('hljs');
                block.innerHTML = escapeHtml(block.textContent || '')
                  .replace(/\\bclass\\b/g, '<span class="hljs-keyword">class</span>')
                  .replace(/\\bdef\\b/g, '<span class="hljs-keyword">def</span>')
                  .replace(/\\breturn\\b/g, '<span class="hljs-keyword">return</span>')
                  .replace(/\\bextract_tool_calls\\b/g, '<span class="hljs-title function_">extract_tool_calls</span>');
              },
            };
            setFileEditorThemeMode('yomux-light');
            const path = '/home/test/repo/README.md';
            const content = [
              '```python',
              'class ToolParser:',
              '    def extract_tool_calls(self, model_output: str) -> DeltaMessage | None:',
              '        return None',
              '    def extract_tool_calls_streaming(',
              '        self,',
              '        previous_text: str, current_text: str, delta_text: str,',
              '        previous_token_ids, current_token_ids, delta_token_ids,',
              '        request,',
              '    ) -> DeltaMessage | None:',
              '        return None',
              '',
              'class DeltaFunctionCall(BaseModel):',
              '    name: str | None = None',
              '    arguments: str | None = None',
              '',
              'class DeltaToolCall(OpenAIBaseModel):',
              '    id: str | None = None',
              '    type: Literal["function"] | None = None',
              '    index: int',
              '    function: DeltaFunctionCall | None = None',
              '',
              'class DeltaMessage(OpenAIBaseModel):',
              '    role: str | None = None',
              '    content: str | None = None',
              '    reasoning: str | None = None',
              '    tool_calls: list[DeltaToolCall] = []',
              '```',
              '',
            ].join('\\n');
            const item = fileEditorItemFor(path);
            setFileState(path, {
              kind: 'text',
              gitRoot: '/home/test/repo',
              gitTracked: true,
              gitHasHistory: true,
              gitHistory: [{ref: 'HEAD'}, {ref: 'abc123def'}],
              content,
              original: content,
              dirty: false,
              language: 'markdown',
            });
            setFileEditorViewMode(path, 'split', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane');
            panel.style.width = '1160px';
            panel.style.height = '520px';
            panelNodes.set(item, panel);
            document.getElementById('grid').append(panel);
            renderFileEditorPanel(panel, item);
            for (let attempt = 0; attempt < 160; attempt += 1) {
              if (panel._pmView && panel._cmView) break;
              await frame();
            }
            const syntaxPreview = document.createElement('div');
            syntaxPreview.className = 'file-editor-preview-pane-panel markdown-body';
            syntaxPreview.style.cssText = 'position:fixed;left:-10000px;top:0;width:900px;height:520px;';
            document.body.append(syntaxPreview);
            renderMarkdownPreviewInto(syntaxPreview, content, path, {context: 'syntax-check', readOnly: true});
            const rootStyle = getComputedStyle(document.documentElement);
            const visibleSpans = selector => Array.from(panel.querySelectorAll(selector))
              .filter(node => node.textContent && node.getClientRects().length);
            const editorByClassText = (className, text, occurrence = 0) => {
              const nodes = visibleSpans(`.cm-content .${className}`).filter(candidate => candidate.textContent === text);
              const node = nodes[occurrence] || nodes[0] || null;
              if (!node) return {text: '', color: '', leafColor: ''};
              const descendants = Array.from(node.querySelectorAll('span')).filter(candidate => candidate.textContent === text);
              const leaf = descendants[descendants.length - 1] || node;
              return {text: node.textContent, color: getComputedStyle(node).color, leafColor: getComputedStyle(leaf).color};
            };
            const previewByClassText = (className, text, occurrence = 0) => {
              const nodes = Array.from(panel._pmView?.dom?.querySelectorAll(`code.language-python .${className}`) || []).filter(candidate => candidate.textContent === text);
              const node = nodes[occurrence] || nodes[0] || null;
              return node ? {text: node.textContent, color: getComputedStyle(node).color} : {text: '', color: ''};
            };
            done({
              errors: jsDebugFailureEvents('error'),
              rejections: jsDebugFailureEvents('rejection'),
              editor: {
                keyword: editorByClassText('code-keyword', 'class'),
                type: editorByClassText('code-type', 'ToolParser'),
                functionName: editorByClassText('code-function', 'extract_tool_calls'),
                streamingFunctionName: editorByClassText('code-function', 'extract_tool_calls_streaming'),
                property: editorByClassText('code-property', 'model_output'),
                request: editorByClassText('code-variable', 'request'),
                previousText: editorByClassText('code-property', 'previous_text'),
                currentText: editorByClassText('code-property', 'current_text'),
                deltaText: editorByClassText('code-property', 'delta_text'),
                previousTokenIds: editorByClassText('code-variable', 'previous_token_ids'),
                currentTokenIds: editorByClassText('code-variable', 'current_token_ids'),
                deltaTokenIds: editorByClassText('code-variable', 'delta_token_ids'),
                functionField: editorByClassText('code-property', 'function'),
                annotation: editorByClassText('code-type', 'str'),
                deltaMessage: editorByClassText('code-type', 'DeltaMessage'),
                deltaFunctionCall: editorByClassText('code-type', 'DeltaFunctionCall'),
                literalType: editorByClassText('code-type', 'Literal'),
                atom: editorByClassText('code-constant', 'None'),
              },
              preview: {
                keyword: previewByClassText('code-keyword', 'class'),
                type: previewByClassText('code-type', 'ToolParser'),
                functionName: previewByClassText('code-function', 'extract_tool_calls'),
                streamingFunctionName: previewByClassText('code-function', 'extract_tool_calls_streaming'),
                property: previewByClassText('code-property', 'model_output'),
                request: previewByClassText('code-variable', 'request'),
                previousText: previewByClassText('code-property', 'previous_text'),
                currentText: previewByClassText('code-property', 'current_text'),
                deltaText: previewByClassText('code-property', 'delta_text'),
                previousTokenIds: previewByClassText('code-variable', 'previous_token_ids'),
                currentTokenIds: previewByClassText('code-variable', 'current_token_ids'),
                deltaTokenIds: previewByClassText('code-variable', 'delta_token_ids'),
                functionField: previewByClassText('code-property', 'function'),
                annotation: previewByClassText('code-type', 'str'),
                deltaMessage: previewByClassText('code-type', 'DeltaMessage'),
                deltaFunctionCall: previewByClassText('code-type', 'DeltaFunctionCall'),
                literalType: previewByClassText('code-type', 'Literal'),
                atom: previewByClassText('code-constant', 'None'),
              },
              vars: {
                keyword: rootStyle.getPropertyValue('--code-keyword').trim(),
                type: rootStyle.getPropertyValue('--code-type').trim(),
                functionName: rootStyle.getPropertyValue('--code-function').trim(),
                property: rootStyle.getPropertyValue('--code-property').trim(),
                atom: rootStyle.getPropertyValue('--code-atom').trim(),
              },
              editorHtml: panel.querySelector('.cm-content')?.innerHTML || '',
              previewHtml: panel._pmView?.dom?.querySelector('code.language-python')?.innerHTML || '',
            });
          } catch (error) {
            done({error: String(error), stack: error?.stack || '', errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          }
        })();
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["errors"] == []
    assert metrics["rejections"] == []
    # CodeMirror owns editable syntax highlighting. ProseMirror owns the Markdown ViewEditor DOM;
    # it leaves ordinary code-block descendants untouched so external DOM mutation cannot
    # destabilize the editor or recreate the hangs this suite guards against.
    assert metrics["vars"]["keyword"] and metrics["editor"]["keyword"]["color"], metrics
    assert metrics["vars"]["type"] and metrics["editor"]["type"]["color"], metrics
    assert metrics["vars"]["functionName"] and metrics["editor"]["functionName"]["color"], metrics
    assert metrics["preview"]["keyword"] == {"text": "", "color": ""}, metrics
    assert metrics["preview"]["type"] == {"text": "", "color": ""}, metrics
    assert metrics["preview"]["functionName"] == {"text": "", "color": ""}, metrics
    assert "class ToolParser:" in metrics["previewHtml"], metrics
    assert metrics["editor"]["keyword"]["text"] == "class", metrics
    assert metrics["editor"]["type"]["text"] == "ToolParser", metrics
    assert metrics["editor"]["functionName"]["text"] == "extract_tool_calls", metrics
    assert metrics["editor"]["streamingFunctionName"]["text"] == "extract_tool_calls_streaming", metrics
    assert metrics["editor"]["property"]["text"] == "model_output", metrics
    assert metrics["editor"]["request"]["text"] == "request", metrics
    assert metrics["editor"]["previousTokenIds"]["text"] == "previous_token_ids", metrics
    assert metrics["editor"]["atom"]["text"] == "None", metrics


def test_editor_preview_vanilla_mode_uses_neutral_email_friendly_styles(browser, tmp_path):
    css = app_css()
    strings = dict(app_english_strings())
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "proseMirrorAssetUrl": fixture_asset_url("static", "prosemirror.js"),
            "strings": {"en": strings},
        },
        separators=(",", ":"),
    )
    page = tmp_path / "preview-vanilla.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #ffffff; }}
        #mount {{ width: 760px; height: 420px; }}
        .file-editor-panel {{ width: 760px; height: 420px; }}
        </style></head>
        <body class="theme-light theme-resolved-light editor-theme-light">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.marked = {{
              Marked: class {{ parse(...args) {{ return window.marked.parse(...args); }} }},
              parse() {{
                return '<h1>Heading</h1><p><strong>Bold</strong> and <a href="https://example.com">link</a></p><pre><code>const x = 1;</code></pre>';
              }}
            }};
            window.hljs = {{
              highlightElement(block) {{
                block.innerHTML = '<span class="hljs-keyword" style="color: rgb(255, 0, 0)">const</span> x = 1;';
              }}
            }};
                    window.__previewVanillaReady = null;
                    let previewPanel = null;
                    (async () => {{
              const path = '/home/test/repo/README.md';
              const content = '# Heading\\n\\n**Bold** and [link](https://example.com)\\n\\n```js\\nconst x = 1;\\n```\\n';
              const item = fileEditorItemFor(path);
              setFileEditorThemeMode('yomux-light');
              setFileState(path, {{
                kind: 'text',
                content,
                original: content,
                dirty: false,
                language: 'markdown',
              }});
              setFileEditorViewMode(path, 'preview', item);
              addFileEditorTabItem(path, item);
                  const panel = createFileEditorPanel(item);
                  previewPanel = panel;
              panel.classList.add('active-pane');
              panelNodes.set(item, panel);
                  document.getElementById('mount').append(panel);
                  renderFileEditorPanel(panel, item);
                  await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.querySelector('pre'), {{timeoutMs: 12000, description: 'vanilla preview ViewEditor'}});
              const {{probePaint}} = window.__yomuxTestHelpers;
                  const read = () => {{
                    const preview = panel.querySelector('.file-editor-preview-pane-panel');
                    const previewSurface = panel._pmView?.dom || preview.querySelector('[data-prosemirror-editor]') || preview;
                    const headingNode = previewSurface.querySelector('h1');
                    const linkNode = previewSurface.querySelector('a');
                const heading = headingNode ? getComputedStyle(headingNode) : {{color: '', backgroundColor: ''}};
                const link = linkNode ? getComputedStyle(linkNode) : {{color: ''}};
                    const codeSpan = previewSurface.querySelector('pre code span');
                return {{
                      previewBg: getComputedStyle(previewSurface).backgroundColor,
                      previewColor: getComputedStyle(previewSurface).color,
                  headingColor: heading.color,
                  headingBg: heading.backgroundColor,
                      linkColor: link.color,
                          codeSpanColor: codeSpan ? getComputedStyle(codeSpan).color : '',
                          codeText: previewSurface.querySelector('pre code')?.textContent || '',
                  expectedVanilla: {{
                        preview: probePaint('color:var(--markdown-html-light-text);background:var(--paint-white)', previewSurface),
                        link: probePaint('color:var(--vanilla-preview-link)', previewSurface).color,
                      }},
                      vanillaClass: previewSurface.classList.contains('vanilla-preview-body'),
                  buttonTheme: panel.querySelector('.file-editor-theme-panel')?.dataset.editorTheme || '',
                  buttonTitle: panel.querySelector('.file-editor-theme-panel')?.title || '',
                }};
              }};
                      const normal = read();
                      setFileEditorPreviewDisplayMode('vanilla');
                      await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.classList.contains('vanilla-preview-body'), {{timeoutMs: 12000, description: 'vanilla ViewEditor refresh'}});
                      const vanilla = read();
                  window.__previewVanillaReady = {{normal, vanilla}};
                }})().catch(error => {{
                  window.__previewVanillaReady = {{error: String(error), stack: error?.stack || '', panelError: previewPanel?._pmError || '', panelHtml: previewPanel?.innerHTML.slice(0, 5000) || '', prosemirrorLoaded: Boolean(window.ProseMirror), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}};
                }});
          </script>
        </body></html>""",
    )
    WebDriverWait(browser, 15).until(
        lambda driver: driver.execute_script("return window.__previewVanillaReady?.normal != null || window.__previewVanillaReady?.error != null")
    )
    metrics = browser.execute_script("return window.__previewVanillaReady")
    assert "error" not in metrics, metrics
    assert metrics["normal"]["vanillaClass"] is False, metrics
    assert metrics["normal"]["codeText"] == "const x = 1;", metrics
    assert metrics["normal"]["headingColor"] != metrics["normal"]["expectedVanilla"]["preview"]["color"], metrics
    assert metrics["normal"]["codeSpanColor"] == "", metrics
    assert metrics["vanilla"]["vanillaClass"] is True, metrics
    assert metrics["vanilla"]["previewBg"] == metrics["vanilla"]["expectedVanilla"]["preview"]["background"], metrics
    assert metrics["vanilla"]["previewColor"] == metrics["vanilla"]["expectedVanilla"]["preview"]["color"], metrics
    assert metrics["vanilla"]["headingColor"] == metrics["vanilla"]["expectedVanilla"]["preview"]["color"], metrics
    assert metrics["vanilla"]["headingBg"] == "rgba(0, 0, 0, 0)", metrics
    assert metrics["vanilla"]["linkColor"] == metrics["vanilla"]["expectedVanilla"]["link"], metrics
    assert metrics["vanilla"]["codeSpanColor"] in (metrics["vanilla"]["expectedVanilla"]["preview"]["color"], ""), metrics
    assert metrics["vanilla"]["buttonTheme"] == "vanilla", metrics
    assert "Vanilla preview" in metrics["vanilla"]["buttonTitle"], metrics


def test_viewedit_vanilla_mode_updates_existing_prosemirror_surface(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const path = '/home/test/yolomux.dev/VIEWEDIT-VANILLA.md';
            const source = '# Heading\\n\\nRegular text';
            const item = fileEditorItemFor(path);
            setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
            setFileEditorViewMode(path, 'preview', item);
            addFileEditorTabItem(path, item);
            const panel = createFileEditorPanel(item);
            panel.classList.add('active-pane'); panel.style.width = '900px'; panel.style.height = '500px';
            panelNodes.set(item, panel); document.getElementById('grid').append(panel); renderFileEditorPanel(panel, item);
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.querySelector('h1'));
            setFileEditorPreviewDisplayMode('vanilla');
            await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.classList.contains('vanilla-preview-body'));
            const heading = panel._pmView.dom.querySelector('h1');
            done({classes: panel._pmView.dom.className, background: getComputedStyle(panel._pmView.dom).backgroundColor, color: getComputedStyle(panel._pmView.dom).color, headingColor: getComputedStyle(heading).color, errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')});
          } catch (error) { done({failure: String(error?.stack || error), errors: jsDebugFailureEvents('error'), rejections: jsDebugFailureEvents('rejection')}); }
        })();
        """
    )
    assert "failure" not in metrics, metrics
    assert "vanilla-preview-body" in metrics["classes"], metrics
    assert metrics["background"] == "rgb(255, 255, 255)", metrics
    assert metrics["color"] == "rgb(17, 24, 39)", metrics
    assert metrics["headingColor"] == metrics["color"], metrics
    assert metrics["errors"] == [] and metrics["rejections"] == [], metrics


def test_markdown_edit_mode_keeps_colored_syntax_in_codemirror(browser, tmp_path):
    css = app_css()
    bundle_uri = fixture_asset_url("static", "codemirror.js")
    strings = dict(app_english_strings())
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "strings": {"en": strings},
            "codeMirrorAssetUrl": bundle_uri,
        },
        separators=(",", ":"),
    )
    page = tmp_path / "markdown-edit-color.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><script src="{bundle_uri}"></script>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #ffffff; }}
        #mount {{ width: 920px; height: 520px; }}
        .file-editor-panel {{ width: 920px; height: 520px; }}
        .file-editor-codemirror-panel {{ height: 100%; }}
        </style></head>
        <body class="theme-dark theme-resolved-dark editor-theme-light">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__markdownColorReady = (async () => {{
              applyActiveColor('white');
              setFileEditorThemeMode('yomux-light');
              codeMirrorLanguageExtension = function() {{
                return [{{notARealCodeMirrorExtension: true}}];
              }};
              const path = '/home/test/repo/README.md';
              const content = '# YOmux\\n\\n**bold** and [link](README.md)\\n';
              const item = fileEditorItemFor(path);
              setFileState(path, {{
                kind: 'text',
                content,
                original: content,
                dirty: false,
                language: 'markdown',
                gitRoot: '/home/test/repo',
                gitTracked: true,
                gitHasHistory: true,
                gitHistory: [{{ref: 'HEAD'}}, {{ref: 'abc123def'}}],
              }});
              setFileEditorViewMode(path, 'edit', item);
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.classList.add('active-pane');
              document.getElementById('mount').append(panel);
              renderFileEditorPanel(panel, item);
              const {{frame, probePaint}} = window.__yomuxTestHelpers;
              for (let attempt = 0; attempt < 120; attempt += 1) {{
                if (panel.querySelector('.cm-content .md-heading')) break;
                await frame();
              }}
              const heading = panel.querySelector('.cm-content .md-heading');
              const visibleHeading = heading?.querySelector('span') || heading;
              const bold = panel.querySelector('.cm-content .md-bold');
              const link = panel.querySelector('.cm-content .md-link');
              const headingText = heading?.textContent || '';
              const headingColor = heading ? getComputedStyle(heading).color : '';
              const headingBg = heading ? getComputedStyle(heading).backgroundColor : '';
              const visibleHeadingColor = visibleHeading ? getComputedStyle(visibleHeading).color : '';
              const visibleHeadingBg = visibleHeading ? getComputedStyle(visibleHeading).backgroundColor : '';
              const expectedHeading = probePaint('color:var(--markdown-heading)', panel).color;
              setFileEditorThemeMode('yolomux-dark');
              for (let attempt = 0; attempt < 20; attempt += 1) await frame();
              const headingAfterTheme = panel.querySelector('.cm-content .md-heading');
              const boldAfterTheme = panel.querySelector('.cm-content .md-bold');
              const linkAfterTheme = panel.querySelector('.cm-content .md-link');
              return {{
                cmMode: panel._cmMode || '',
                plainFallback: panel._cmPlainFallback === true,
                headingText,
                headingColor,
                headingBg,
                visibleHeadingColor,
                visibleHeadingBg,
                afterHeadingText: headingAfterTheme?.textContent || '',
                afterHeadingColor: headingAfterTheme ? getComputedStyle(headingAfterTheme).color : '',
                afterHeadingBg: headingAfterTheme ? getComputedStyle(headingAfterTheme).backgroundColor : '',
                expectedHeading,
                hasBold: Boolean(bold),
                hasLink: Boolean(link),
                hasBoldAfterTheme: Boolean(boldAfterTheme),
                hasLinkAfterTheme: Boolean(linkAfterTheme),
              }};
            }})();
          </script>
        </body></html>""",
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        window.__markdownColorReady.then(done, error => done({error: String(error)}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["cmMode"] == "edit", metrics
    assert metrics["plainFallback"] is True, metrics
    assert metrics["headingText"].startswith("# YOmux"), metrics
    assert metrics["headingColor"] == metrics["expectedHeading"], metrics
    assert metrics["headingColor"] == "rgb(0, 0, 0)", metrics
    assert metrics["headingBg"] == "rgba(0, 0, 0, 0)", metrics
    assert metrics["visibleHeadingColor"] == metrics["expectedHeading"], metrics
    assert metrics["visibleHeadingBg"] == "rgba(0, 0, 0, 0)", metrics
    assert metrics["hasBold"] is True, metrics
    assert metrics["hasLink"] is True, metrics
    assert metrics["afterHeadingText"].startswith("# YOmux"), metrics
    assert metrics["afterHeadingColor"] == "rgb(232, 237, 242)", metrics
    assert metrics["afterHeadingBg"] == "rgba(0, 0, 0, 0)", metrics
    assert metrics["hasBoldAfterTheme"] is True, metrics
    assert metrics["hasLinkAfterTheme"] is True, metrics
    assert_only_expected_browser_warning(
        browser,
        message="CodeMirror language parser failed; retrying plain editable editor",
        correlation=(
            "Error: Unrecognized extension value in extension set ([object Object]). "
            "This sometimes happens because multiple instances of @codemirror/state are loaded, breaking instanceof checks."
        ),
    )


def test_editor_search_button_toggles_pressed_state_with_codemirror_panel(browser, tmp_path):
    css = app_css()
    bundle_uri = fixture_asset_url("static", "codemirror.js")
    strings = dict(app_english_strings())
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "strings": {"en": strings},
            "codeMirrorAssetUrl": bundle_uri,
        },
        separators=(",", ":"),
    )
    page = tmp_path / "editor-search-toggle.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><script src="{bundle_uri}"></script>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #11151d; }}
        #mount {{ width: 920px; height: 520px; }}
        .file-editor-panel {{ width: 920px; height: 520px; }}
        .file-editor-codemirror-panel {{ height: 100%; }}
        </style></head>
        <body class="theme-dark editor-theme-dark">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__searchToggleReady = (async () => {{
              const path = '/home/test/repo/app.py';
              const content = 'alpha\\nbeta\\nalpha\\n';
              const item = fileEditorItemFor(path);
              setFileState(path, {{
                kind: 'text',
                content,
                original: content,
                dirty: false,
                language: 'python',
                gitRoot: '/home/test/repo',
                gitTracked: true,
                gitHasHistory: true,
                gitHistory: [{{ref: 'HEAD'}}, {{ref: 'abc123def'}}],
              }});
              setFileEditorViewMode(path, 'edit', item);
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.classList.add('active-pane');
              document.getElementById('mount').append(panel);
              renderFileEditorPanel(panel, item);
              const {{frame}} = window.__yomuxTestHelpers;
              const waitFor = window.__yomuxTestWaitFor;
              await waitFor(() => panel._cmView && panel.querySelector('.file-editor-find-panel')?.hidden === false);
              const button = panel.querySelector('.file-editor-find-panel');
              const before = {{
                pressed: button.getAttribute('aria-pressed'),
                bg: getComputedStyle(button).backgroundColor,
                panelOpen: Boolean(panel.querySelector('.cm-search')),
              }};
              button.click();
              await waitFor(() => button.getAttribute('aria-pressed') === 'true' && panel.querySelector('.cm-search'));
              const opened = {{
                pressed: button.getAttribute('aria-pressed'),
                bg: getComputedStyle(button).backgroundColor,
                panelOpen: Boolean(panel.querySelector('.cm-search')),
              }};
              button.click();
              await waitFor(() => button.getAttribute('aria-pressed') === 'false' && !panel.querySelector('.cm-search'));
              const closed = {{
                pressed: button.getAttribute('aria-pressed'),
                bg: getComputedStyle(button).backgroundColor,
                panelOpen: Boolean(panel.querySelector('.cm-search')),
              }};
              return {{before, opened, closed}};
            }})();
          </script>
        </body></html>""",
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        window.__searchToggleReady.then(done, error => done({error: String(error)}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["before"]["pressed"] == "false", metrics
    assert metrics["before"]["panelOpen"] is False, metrics
    assert metrics["opened"]["pressed"] == "true", metrics
    assert metrics["opened"]["panelOpen"] is True, metrics
    assert metrics["opened"]["bg"] != metrics["before"]["bg"], metrics
    assert metrics["closed"]["pressed"] == "false", metrics
    assert metrics["closed"]["panelOpen"] is False, metrics
    assert metrics["closed"]["bg"] == metrics["before"]["bg"], metrics


def test_codemirror_find_scroll_advances_visible_result_without_snapping(browser, tmp_path):
    css = app_css()
    bundle_uri = fixture_asset_url("static", "codemirror.js")
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "settingsPayload": {
                "settings": {"appearance": {"editor_cursor_color": "yellow"}},
                "defaults": {},
                "mtime_ns": 1,
            },
            "strings": {"en": dict(app_english_strings())},
            "codeMirrorAssetUrl": bundle_uri,
        },
        separators=(",", ":"),
    )
    page = tmp_path / "codemirror-find-scroll.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><script src="{bundle_uri}"></script>
        <style>
        body {{ margin: 0; padding: 8px; display: block; min-height: 0; background: #11151d; }}
        #mount, .file-editor-panel {{ width: 920px; height: 520px; }}
        .file-editor-codemirror-panel {{ height: 100%; }}
        </style></head><body class="theme-dark editor-theme-dark">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script><div id="mount"></div>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__findScrollReady = (async () => {{
              // Match the app boot path: the configured preference, rather than a test CSS
              // override, re-themes the live CodeMirror search extension.
              applySettingsPayload(clientSettingsPayload, {{initial: true, force: true}});
              const path = '/home/test/repo/2026.md';
              const markedLines = new Set([30, 130, 230, 330]);
              const content = Array.from({{length: 420}}, (_value, index) => (
                markedLines.has(index + 1) ? `Legal result ${{index + 1}}` : `filler line ${{index + 1}}`
              )).join('\\n');
              const item = fileEditorItemFor(path);
              setFileState(path, {{kind: 'text', content, original: content, dirty: false, language: 'markdown'}});
              setFileEditorViewMode(path, 'edit', item);
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.classList.add('active-pane');
              document.getElementById('mount').append(panel);
              renderFileEditorPanel(panel, item);
              const {{frame}} = window.__yomuxTestHelpers;
              const waitFor = window.__yomuxTestWaitFor;
              const ready = await waitFor(() => panel._cmView?.scrollDOM?.scrollHeight > panel._cmView?.scrollDOM?.clientHeight * 3);
              if (!ready) return {{error: 'CodeMirror editor did not become scrollable'}};
              await openEditorFind(panel);
              const input = panel.querySelector('.cm-search input[name="search"]');
              input.value = 'Legal';
              input.dispatchEvent(new InputEvent('input', {{bubbles: true, inputType: 'insertText', data: 'Legal'}}));
              await new Promise(resolve => setTimeout(resolve, 100));
              panel.querySelector('.cm-search .cm-button[name="next"]')?.click();
              await new Promise(resolve => setTimeout(resolve, 50));
              const view = panel._cmView;
              const matches = codeMirrorSearchMatches(content, 'Legal');
              view.dispatch({{selection: {{anchor: matches[0].from, head: matches[0].to}}}});
              await new Promise(resolve => setTimeout(resolve, 50));
              const count = panel.querySelector('.cm-search-count');
              const found = count?.textContent === '1/4' && view.state.selection.main.from === matches[0].from;
              if (!found) return {{error: `Find did not select the first result (${{count?.textContent || ''}})`, searchHtml: panel.querySelector('.cm-search')?.innerHTML || '', inputName: input?.name || '', inputValue: input?.value || ''}};
              const scroller = view.scrollDOM;
              // CodeMirror's viewport can omit the text decoration in headless layout. Probe the
              // same selected-Find class inside this live view, where the actual theme extension
              // and configured preference have installed its scoped rule.
              const selectedMatch = document.createElement('span');
              selectedMatch.className = 'cm-searchMatch-selected';
              selectedMatch.textContent = 'Legal';
              view.contentDOM.append(selectedMatch);
              const firstBackground = getComputedStyle(selectedMatch).backgroundColor;
              selectedMatch.remove();
              const secondBlock = view.lineBlockAt(matches[1].from);
              scroller.scrollTop = Math.max(0, secondBlock.top - 20);
              scroller.dispatchEvent(new Event('scroll', {{bubbles: true}}));
              const manualTop = scroller.scrollTop;
              const advanced = await waitFor(() => (
                count?.textContent === '2/4' && view.state.selection.main.from === matches[1].from
              ));
              await frame(); await frame(); await frame();
              return {{
                advanced,
                beforeCount: '1/4',
                afterCount: count.textContent,
                manualTop,
                afterTop: scroller.scrollTop,
                selectedFrom: view.state.selection.main.from,
                    secondFrom: matches[1].from,
                    firstBackground,
                  }};
            }})();
          </script></body></html>""",
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        window.__findScrollReady.then(done, error => done({error: String(error)}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["advanced"] is True, metrics
    assert metrics["beforeCount"] == "1/4" and metrics["afterCount"] == "2/4", metrics
    assert metrics["selectedFrom"] == metrics["secondFrom"], metrics
    assert abs(metrics["afterTop"] - metrics["manualTop"]) < 32, metrics
    assert metrics["firstBackground"] == "rgb(255, 234, 0)", metrics


def test_long_markdown_editor_restores_scroll_after_codemirror_recreate(browser, tmp_path):
    css = app_css()
    bundle_uri = fixture_asset_url("static", "codemirror.js")
    strings = dict(app_english_strings())
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "strings": {"en": strings},
            "codeMirrorAssetUrl": bundle_uri,
        },
        separators=(",", ":"),
    )
    page = tmp_path / "long-markdown-editor-scroll.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><script src="{bundle_uri}"></script>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #11151d; }}
        #mount {{ width: 920px; height: 520px; }}
        .file-editor-panel {{ width: 920px; height: 520px; }}
        .file-editor-codemirror-panel {{ height: 100%; }}
        </style></head>
        <body class="theme-dark editor-theme-dark">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__longScrollReady = (async () => {{
              const path = '/home/test/repo/2026.md';
              const content = Array.from({{length: 1400}}, (_value, index) => `# Entry ${{index + 1}}\\n\\n- Work item ${{index + 1}} with enough text to produce normal Markdown editor rows.`).join('\\n');
              const item = fileEditorItemFor(path);
              setFileState(path, {{
                kind: 'text',
                content,
                original: content,
                dirty: false,
                language: 'markdown',
                gitRoot: '/home/test/repo',
                gitTracked: true,
                gitHasHistory: true,
                gitHistory: [{{ref: 'HEAD'}}],
              }});
              setFileEditorViewMode(path, 'edit', item);
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.classList.add('active-pane');
              document.getElementById('mount').append(panel);
              renderFileEditorPanel(panel, item);
              const {{frame}} = window.__yomuxTestHelpers;
              const waitFor = window.__yomuxTestWaitFor;
              const ready = await waitFor(() => {{
                const scroller = panel._cmView?.scrollDOM;
                return scroller && scroller.scrollHeight > scroller.clientHeight * 3;
              }});
              if (!ready) return {{error: 'CodeMirror long editor did not become scrollable'}};
              const firstScroller = panel._cmView.scrollDOM;
              firstScroller.scrollTop = Math.min(9000, firstScroller.scrollHeight - firstScroller.clientHeight - 10);
              await frame();
              await frame();
              // Long-document height estimates can still change after animation frames.
              // Sample only after CodeMirror has applied its viewport measurement.
              await new Promise(resolve => panel._cmView.requestMeasure({{
                read: view => view.lineBlockAtHeight(view.scrollDOM.scrollTop),
                write: () => resolve(),
              }}));
              const savedTop = firstScroller.scrollTop;
              captureFileEditorPanelViewState(item, panel);
              const savedSnapshot = Boolean(fileEditorViewState.get(item)?.scrollSnapshot);
              destroyCodeMirrorPanel(panel);
              renderFileEditorPanel(panel, item, {{updateActiveFile: false, captureViewState: false}});
              const recreated = await waitFor(() => panel._cmView?.scrollDOM && panel._cmView.scrollDOM !== firstScroller);
              if (!recreated) return {{error: 'CodeMirror editor was not recreated'}};
              restoreFileEditorPanelViewState(item, panel);
              let restored = false;
              let restoreError = '';
              try {{
                restored = await waitFor(() => Math.abs((panel._cmView?.scrollDOM?.scrollTop || 0) - savedTop) < 32);
              }} catch (error) {{ restoreError = String(error); }}
              const finalScroller = panel._cmView.scrollDOM;
              return {{
                ...(restoreError ? {{error: restoreError}} : {{}}),
                savedTop,
                restored,
                restoredTop: finalScroller.scrollTop,
                scrollHeight: finalScroller.scrollHeight,
                clientHeight: finalScroller.clientHeight,
                savedSnapshot,
                ...(!restored ? {{diagnostics: {{
                  savedStateTop: fileEditorViewState.get(item)?.scrollTop ?? null,
                  savedLine: fileEditorViewState.get(item)?.line ?? null,
                  generation: panel._cmGeneration ?? null,
                  viewConnected: Boolean(panel._cmView?.dom?.isConnected),
                  activeElement: document.activeElement?.className || document.activeElement?.tagName || null,
                  viewHasFocus: Boolean(panel._cmView?.hasFocus),
                }}}} : {{}}),
              }};
            }})();
          </script>
        </body></html>""",
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        window.__longScrollReady.then(done, error => done({error: String(error)}));
        """
    )
    diagnostic = json.dumps(metrics, sort_keys=True)
    assert "error" not in metrics, diagnostic
    assert metrics["savedSnapshot"] is True, diagnostic
    assert metrics["savedTop"] > metrics["clientHeight"], diagnostic
    assert metrics["restored"] is True, diagnostic
    assert abs(metrics["restoredTop"] - metrics["savedTop"]) < 32, diagnostic


def test_focused_editor_background_rerender_keeps_live_selection_and_scroll(browser, tmp_path):
    css = app_css()
    bundle_uri = fixture_asset_url("static", "codemirror.js")
    bootstrap = json.dumps(
        {
            "sessions": [],
            "availableAgents": [],
            "accessRole": "admin",
            "homePath": "/home/test",
            "repoRoot": str(REPO_ROOT),
            "maxSessionTabs": 99,
            "serverHostname": "test-host",
            "strings": {"en": dict(app_english_strings())},
            "codeMirrorAssetUrl": bundle_uri,
        },
        separators=(",", ":"),
    )
    page = tmp_path / "focused-editor-background-rerender.html"
    load_static_html_fixture(
        browser,
        page.parent,
        page.name,
        f"""<!doctype html><html><head><meta charset=utf-8><style>{css}</style><script src="{bundle_uri}"></script>
        <style>
        body {{ margin: 0; padding: 8px; display: block; height: auto; min-height: 0; background: #11151d; }}
        #mount {{ width: 920px; height: 520px; }}
        .file-editor-panel {{ width: 920px; height: 520px; }}
        .file-editor-codemirror-panel {{ height: 100%; }}
        </style></head>
        <body class="theme-dark editor-theme-dark">
          <script id="yomux-bootstrap" type="application/json">{bootstrap}</script>
          <div id="mount"></div>
          <script>{app_bundle_before_boot_script()}</script>
          <script>
            window.__focusedRerenderReady = (async () => {{
              const path = '/home/test/repo/meeting.md';
              const content = Array.from({{length: 500}}, (_value, index) => `line ${{index + 1}} with enough text to keep CodeMirror scrolling normally`).join('\\n');
              const item = fileEditorItemFor(path);
              setFileState(path, {{kind: 'text', content, original: content, dirty: false, language: 'markdown'}});
              setFileEditorViewMode(path, 'edit', item);
              addFileEditorTabItem(path, item);
              const panel = createFileEditorPanel(item);
              panel.classList.add('active-pane');
              document.getElementById('mount').append(panel);
              renderFileEditorPanel(panel, item);
              const {{frame}} = window.__yomuxTestHelpers;
              const waitFor = window.__yomuxTestWaitFor;
              const ready = await waitFor(() => panel._cmView?.scrollDOM?.scrollHeight > panel._cmView?.scrollDOM?.clientHeight * 3);
              if (!ready) return {{error: 'CodeMirror editor did not become scrollable'}};
              const view = panel._cmView;
              const scroller = view.scrollDOM;
              view.focus();
              view.dispatch({{selection: {{anchor: 12, head: 48}}}});
              scroller.scrollTop = Math.min(1600, scroller.scrollHeight - scroller.clientHeight - 10);
              await frame();
              captureFileEditorPanelViewState(item, panel);
              const stale = fileEditorViewState.get(item);
              view.dispatch({{selection: {{anchor: 180, head: 420}}}});
              scroller.scrollTop = Math.min(5200, scroller.scrollHeight - scroller.clientHeight - 10);
              await frame();
              const before = {{anchor: view.state.selection.main.anchor, head: view.state.selection.main.head, top: scroller.scrollTop}};
              fileEditorViewState.set(item, stale);
              renderFileEditorPanel(panel, item, {{updateActiveFile: false, captureViewState: false}});
              await frame();
              await frame();
              await frame();
              const afterFocused = {{anchor: view.state.selection.main.anchor, head: view.state.selection.main.head, top: scroller.scrollTop}};
              const focusedAfterFirstRender = view.hasFocus;
              const focusSink = document.createElement('input');
              document.body.append(focusSink);
              focusSink.focus();
              const unfocusedStale = fileEditorViewState.get(item);
              view.dispatch({{selection: {{anchor: 600, head: 840}}}});
              scroller.scrollTop = Math.min(7600, scroller.scrollHeight - scroller.clientHeight - 10);
              await frame();
              const passiveBefore = {{anchor: view.state.selection.main.anchor, head: view.state.selection.main.head, top: scroller.scrollTop}};
              fileEditorViewState.set(item, unfocusedStale);
              renderFileEditorPanel(panel, item, {{updateActiveFile: false, captureViewState: false}});
              await frame();
              await frame();
              await frame();
              return {{
                focused: focusedAfterFirstRender,
                sameView: panel._cmView === view,
                before,
                after: afterFocused,
                passiveFocused: view.hasFocus,
                passiveBefore,
                passiveAfter: {{anchor: view.state.selection.main.anchor, head: view.state.selection.main.head, top: scroller.scrollTop}},
                stale: {{anchor: stale.anchor, head: stale.head, top: stale.scrollTop}},
              }};
            }})();
          </script>
        </body></html>""",
    )
    metrics = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        window.__focusedRerenderReady.then(done, error => done({error: String(error)}));
        """
    )
    assert "error" not in metrics, metrics
    assert metrics["focused"] is True, metrics
    assert metrics["sameView"] is True, metrics
    assert metrics["before"]["anchor"] != metrics["stale"]["anchor"], metrics
    assert metrics["before"]["head"] != metrics["stale"]["head"], metrics
    assert metrics["before"]["top"] > metrics["stale"]["top"], metrics
    assert metrics["after"]["anchor"] == metrics["before"]["anchor"], metrics
    assert metrics["after"]["head"] == metrics["before"]["head"], metrics
    assert abs(metrics["after"]["top"] - metrics["before"]["top"]) < 32, metrics
    assert metrics["passiveFocused"] is False, metrics
    assert metrics["passiveBefore"]["anchor"] != metrics["stale"]["anchor"], metrics
    assert metrics["passiveBefore"]["head"] != metrics["stale"]["head"], metrics
    assert metrics["passiveBefore"]["top"] > metrics["stale"]["top"], metrics
    assert metrics["passiveAfter"]["anchor"] == metrics["passiveBefore"]["anchor"], metrics
    assert metrics["passiveAfter"]["head"] == metrics["passiveBefore"]["head"], metrics
    assert abs(metrics["passiveAfter"]["top"] - metrics["passiveBefore"]["top"]) < 32, metrics


def test_viewedit_raw_image_shapes_survive_native_edit_and_reopen(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    ready = browser.execute_async_script(r"""
      const done = arguments[arguments.length - 1];
      (async () => {
        const path = '/home/test/raw-image-round-trip.md';
        const canvas = document.createElement('canvas');
        canvas.width = 120; canvas.height = 720;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#14b8a6'; ctx.fillRect(0, 0, 120, 720);
        const src = URL.createObjectURL(await new Promise(resolve => canvas.toBlob(resolve, 'image/png')));
        const image = alt => `<img src="${src}" alt="${alt}" width="120">`;
        const source = ['# Title', '', `Before ${image('inline')} after.`, '', image('standalone'), '',
          '<details>', '<summary>Images\ncontinued</summary>', '', '<details>', '<summary>Inner</summary>', '', image('nested'), '', 'Inside.', '', '</details>', '', '</details>', '',
          '## **Bold** title', '', '## Bold title', '', '## `code`', '', '## [Link](https://example.com)', '',
          '<widget>Unsupported neighbor</widget>', ''].join('\n');
        const item = fileEditorItemFor(path);
        setFileState(path, {kind: 'text', content: source, original: source, dirty: false, language: 'markdown'});
        setFileEditorViewMode(path, 'split', item);
        addFileEditorTabItem(path, item);
        const mount = async () => {
          registerFileEditorLayoutItem(path, {item});
          const next = emptyLayoutSlots();
          next[layoutTreeKey] = leafNode('left');
          next.left = paneStateWithTabs([item], item);
          applyLayoutSlots(next, {focusSession: item, forceFull: true});
          await window.__yomuxTestWaitFor(() => panelNodes.get(item)?._pmView);
          return panelNodes.get(item);
        };
        const panel = await mount();
        window.__rawImageRoundTrip = {panel, path, item, source, mount};
        await window.__yomuxTestWaitFor(() => panel._pmView?.dom?.querySelectorAll('img.prosemirror-image').length === 3);
        await window.__yomuxTestWaitFor(() => [...panel._pmView.dom.querySelectorAll('img.prosemirror-image')].every(image => image.naturalWidth === 120 && image.naturalHeight === 720));
        const anchors = [...panel._pmView.dom.querySelectorAll('h2')].map(node => Number(node.dataset.sourceLine));
        done({anchors, geometry: [...panel._pmView.dom.getClientRects()].map(rect => ({width:rect.width,height:rect.height})), hidden: panel.hidden, expected: source.split('\n').flatMap((line, index) => line.startsWith('## ') ? [index + 1] : [])});
      })().catch(error => done({error: String(error), pmError: window.__rawImageRoundTrip?.panel?._pmError, dom: window.__rawImageRoundTrip?.panel?._pmView?.dom?.innerHTML.slice(0,2500)}));
    """)
    assert "error" not in ready, json.dumps(ready)
    assert ready["anchors"] == ready["expected"], ready
    heading = browser.execute_script("return window.__rawImageRoundTrip.panel._pmView.dom.querySelector('h1')")
    assert heading.is_displayed(), json.dumps(ready)
    heading.click()
    ActionChains(browser).send_keys(Keys.END).perform()
    for character in " amended":
        ActionChains(browser).send_keys(character).perform()
    reopened = browser.execute_async_script(r"""
      const done = arguments[arguments.length - 1];
      (async () => {
        const probe = window.__rawImageRoundTrip;
        const changed = probe.panel._pmDocumentChanged === true;
        const serialized = serializeProseMirrorSource(probe.panel);
        const before = probe.panel._pmView.state.doc;
        const reparsed = probe.panel._pmParser.parse(serialized, {});
        applyLayoutSlots(layoutFromSessionList(['1']), {focusSession: '1', forceFull: true});
        await window.__yomuxTestWaitFor(() => !paneItems(layoutSlots).includes(probe.item));
        removePanelForItem(probe.item);
        setFileState(probe.path, {kind: 'text', content: serialized, original: serialized, dirty: false, language: 'markdown'});
        probe.panel = await probe.mount();
        await window.__yomuxTestWaitFor(() => probe.panel._pmView?.dom?.querySelectorAll('img.prosemirror-image').length === 3);
        await window.__yomuxTestWaitFor(() => [...probe.panel._pmView.dom.querySelectorAll('img.prosemirror-image')].every(image => image.naturalWidth === 120));
        done({changed, equal: before.eq(reparsed), serialized,
          images: [...probe.panel._pmView.dom.querySelectorAll('img.prosemirror-image')].map(image => image.alt),
          nested: probe.panel._pmView.dom.querySelector('details img.prosemirror-image')?.alt,
          title: probe.panel._pmView.dom.querySelector('h1')?.textContent});
      })().catch(error => done({error: String(error)}));
    """)
    assert "error" not in reopened, reopened
    assert reopened["changed"] and reopened["equal"], reopened
    assert reopened["images"] == ["inline", "standalone", "nested"], reopened
    assert reopened["nested"] == "nested" and "amended" in reopened["title"], reopened
    assert '<widget>Unsupported neighbor</widget>' in reopened["serialized"], reopened
    assert '</details>\n\n## **Bold** title' in reopened["serialized"], reopened


def test_editor_search_and_detached_markdown_share_presentation(browser, tmp_path):
    markdown = '<h1>Title</h1><blockquote class="markdown-alert markdown-alert-warning"><p><strong>Warning</strong> <code>code</code></p></blockquote><table bgcolor="#fff"><tr><td><em>cell</em> <code>code</code></td></tr></table><pre><code class="hljs"><span class="hljs-keyword">return</span></code></pre>'
    search = '<div class="file-editor-preview-find-panel"><input value="term"><button>↓</button><span class="file-editor-preview-find-count">1/2</span></div><div class="file-editor-codemirror-panel"><div class="cm-search cm-panel"><input class="cm-textfield" name="search" value="term"><button class="cm-button" name="next">next</button><span class="cm-search-count">1/2</span></div></div>'
    load_live_runtime_boot_fixture(browser, tmp_path, "?sessions=1", sessions=["1"])
    browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      window.__yomuxTestWaitFor(() => typeof setFileEditorThemeMode === 'function' && document.getElementById('grid')).then(() => done(true), error => done({error: String(error)}));
    """)
    browser.execute_script("""
      const host = document.createElement('div');
      host.id = 'editor-presentation';
      host.style.cssText = 'position:fixed;inset:0;z-index:9999;overflow:auto;display:block;';
      host.innerHTML = arguments[0];
      host.querySelector('.file-editor-panel').style.cssText = 'position:relative;width:900px;height:150px;';
      document.body.append(host);
    """, f"<div class='file-editor-panel'>{search}</div><section class='file-editor-content'><article class='markdown-body'>{markdown}</article></section><main class='file-preview-popout-shell'><article class='markdown-body'>{markdown}</article></main>")
    metrics = browser.execute_script("""
      const props = ['color', 'backgroundColor', 'borderTopColor', 'borderTopWidth', 'borderRadius', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight'];
      const find = selector => document.querySelector(`#editor-presentation ${selector}`);
      const paint = (node, pseudo = null) => Object.fromEntries(props.map(key => [key, getComputedStyle(node, pseudo)[key]]));
      const results = [];
      const originalTheme = fileEditorThemeMode;
      const originalPreviewMode = fileEditorPreviewDisplayMode;
      const originalBodyClass = document.body.className;
      const originalRootStyle = document.documentElement.getAttribute('style');
      try {
      for (const appTheme of ['theme-dark', 'theme-light']) {
        for (const editorTheme of ['dark', 'yomux-light', 'nord', 'solarized-light']) {
          document.body.classList.remove('theme-dark', 'theme-light', 'theme-resolved-dark', 'theme-resolved-light');
          document.body.classList.add(appTheme);
          setFileEditorThemeMode(editorTheme);
          const input = find('.file-editor-preview-find-panel input');
          const cmInput = find('.cm-textfield');
          const inputPaint = paint(input);
          const cmInputPaint = paint(cmInput);
          input.focus(); const inputFocus = paint(input);
          cmInput.focus(); const cmInputFocus = paint(cmInput);
          cmInput.blur();
          const buttons = [find('.file-editor-preview-find-panel button'), find('.cm-button')];
          const buttonPaint = buttons.map(node => { const value = paint(node); delete value.fontSize; delete value.fontWeight; delete value.lineHeight; return value; });
          const glyphFonts = buttons.map((node, index) => { const style = getComputedStyle(node, index === 1 ? '::before' : null); return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight]; });
          const selectors = ['h1', 'blockquote', 'blockquote strong', 'blockquote code', 'td', 'td em', 'td code', 'pre', '.hljs-keyword'];
          const markdown = selectors.map(selector => ({selector, embedded: paint(find(`.file-editor-content ${selector}`)), detached: paint(find(`.file-preview-popout-shell ${selector}`))}));
          results.push({appTheme, editorTheme, inputPaint, cmInputPaint, inputFocus, cmInputFocus, buttonPaint, glyphFonts, markdown});
        }
      }
      return results;
      } finally {
        document.getElementById('editor-presentation').remove();
        setFileEditorThemeMode(originalTheme);
        setFileEditorPreviewDisplayMode(originalPreviewMode);
        document.body.className = originalBodyClass;
        if (originalRootStyle === null) document.documentElement.removeAttribute('style');
        else document.documentElement.setAttribute('style', originalRootStyle);
      }
    """)
    for result in metrics:
        assert result["inputPaint"] == result["cmInputPaint"], result
        assert result["inputFocus"] == result["cmInputFocus"], result
        assert result["buttonPaint"][0] == result["buttonPaint"][1], result
        assert result["glyphFonts"][0] == result["glyphFonts"][1], result
        for markdown_result in result["markdown"]:
            assert markdown_result["embedded"] == markdown_result["detached"], {"theme": result["editorTheme"], **markdown_result}


def test_editor_search_hover_and_focus_preserve_selected_and_disabled_states(browser, tmp_path):
    css = app_css()
    controls = '<input class="cm-textfield" name="search"><label id="search-case"><input type="checkbox" name="case"></label><label id="search-re"><input type="checkbox" name="re"></label><label id="search-word"><input type="checkbox" name="word"></label><button id="search-prev" class="cm-button" name="prev">prev</button><button id="search-next" class="cm-button" name="next">next</button><button id="search-close" class="cm-dialog-close">close</button>'
    load_static_html_fixture(browser, tmp_path, "editor-search-states.html", f'''<!doctype html><html><head><style>{css}</style><style>
      body {{ display:block; overflow:auto; }} .file-editor-panel {{ position:relative; display:block; width:1000px; height:500px; }}
      .file-editor-codemirror-panel {{ position:relative; inset:auto; }} .cm-search {{ margin:80px; }}
      #search-park {{ position:fixed; left:10px; top:10px; width:30px; height:30px; }}
      #search-active {{ background:var(--active-control-bg); color:var(--active-control-text); border:1px solid var(--active-control-border); }}
      #search-hover {{ background:var(--editor-toolbar-control-hover-bg); color:var(--editor-toolbar-control-hover-fg); border:1px solid var(--editor-toolbar-control-hover-border); }}
    </style></head><body><section class="file-editor-panel"><div class="file-editor-panel-body"><div class="file-editor-codemirror-panel"><div class="cm-search cm-panel">{controls}</div></div></div><span id="search-active"></span><span id="search-hover"></span></section><span id="search-park"></span></body></html>''')
    original_class = browser.execute_script("return document.body.className")

    def paint(target):
        return browser.execute_script("const s=getComputedStyle(arguments[0]); return {background:s.backgroundColor,color:s.color,border:s.borderTopColor,opacity:s.opacity};", target)

    def move_pointer(target):
        ActionChains(browser).move_to_element(target).perform()

    def semantic_paint(value):
        return {key: value[key] for key in ("background", "color", "border")}

    try:
        for theme in ("dark", "light"):
            browser.execute_script("document.body.className=arguments[0]", f"theme-{theme} editor-theme-{theme}")
            park = browser.find_element(By.ID, "search-park")
            active = semantic_paint(paint(browser.find_element(By.ID, "search-active")))
            hover = semantic_paint(paint(browser.find_element(By.ID, "search-hover")))
            for name in ("case", "re", "word"):
                target = browser.find_element(By.ID, f"search-{name}")
                for checked, disabled in ((False, False), (True, False), (False, True), (True, True)):
                    move_pointer(park)
                    browser.execute_script("const input=arguments[0].querySelector('input');input.checked=arguments[1];input.disabled=arguments[2];", target, checked, disabled)
                    normal = paint(target)
                    if checked:
                        assert semantic_paint(normal) == active, {"theme": theme, "name": name, "normal": normal}
                    move_pointer(target)
                    hovered = paint(target)
                    expected = semantic_paint(normal) if checked or disabled else hover
                    assert semantic_paint(hovered) == expected, {"theme": theme, "name": name, "checked": checked, "disabled": disabled, "normal": normal, "hovered": hovered, "expected": expected}
                    move_pointer(park)
                    focused = browser.execute_script("const input=arguments[0].querySelector('input');input.focus({focusVisible:true});return document.activeElement===input;", target)
                    assert focused is (not disabled), {"theme": theme, "name": name, "disabled": disabled}
                    assert semantic_paint(paint(target)) == semantic_paint(normal), {"theme": theme, "name": name, "checked": checked, "disabled": disabled}
                    browser.execute_script("document.activeElement?.blur()")
            for name in ("prev", "next", "close"):
                target = browser.find_element(By.ID, f"search-{name}")
                for disabled in (False, True):
                    move_pointer(park)
                    browser.execute_script("arguments[0].disabled=arguments[1]", target, disabled)
                    normal = paint(target)
                    move_pointer(target)
                    hovered = paint(target)
                    expected = semantic_paint(normal) if disabled else hover
                    assert semantic_paint(hovered) == expected, {"theme": theme, "name": name, "disabled": disabled, "hovered": hovered, "expected": expected}
                    move_pointer(park)
                    focused = browser.execute_script("arguments[0].focus({focusVisible:true});return document.activeElement===arguments[0];", target)
                    assert focused is (not disabled), {"theme": theme, "name": name, "disabled": disabled}
                    assert semantic_paint(paint(target)) == expected, {"theme": theme, "name": name, "disabled": disabled}
                    browser.execute_script("document.activeElement?.blur()")
    finally:
        browser.execute_script("document.body.className=arguments[0]", original_class)
