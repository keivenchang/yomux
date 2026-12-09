# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Native Chromium input for the source-preserving HTML editor."""

import json
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit

import pytest
import xml.etree.ElementTree as ET
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from tests.browser_helpers.browser_layout import WebDriverWait

from tests.browser_helpers.browser_console import acknowledge_and_consume_only_expected_js_debug_failures, read_browser_console_log
from tests.browser_helpers.browser_layout import browser, browser_auth_yaml, new_chrome_driver  # noqa: F401
from tests.browser_helpers.native_keyboard import native_editor_modifier, native_logical_key, native_logical_text
from tests.browser_helpers.native_pointer import _cdp_click_point, cdp_drag_hold, cdp_release, settle_native_frames
from tests.browser_helpers.editor_mount import _open_relocation_editor, mount_html_split, wait_for_html_preview
from tests.browser_helpers.saved_file import disk_bytes, disk_text
from tests.browser_helpers.image_cases import EDITOR_IMAGE_FORMATS, IMAGE_FORMATS, INLINE_SVG
from tests.browser_helpers.share_workspace import _share_json
from tests.browser_helpers.webdriver_lease import WebDriverLease
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401


pytestmark = pytest.mark.browser


def _long_html_fixture():
    return (Path(__file__).resolve().parent / 'fixtures' / 'moss_moon_field_guide.html').read_text(encoding='utf-8')


def _set_html_workspace_mode(driver, mode, item=None):
    desired = {'edit': (True, False), 'preview': (False, True), 'split': (True, True)}[mode]

    def state(browser):
        return browser.execute_script("""
          const item = arguments[0];
          const panels = item ? [panelNodes.get(item)] : [...panelNodes.values()];
          const panel = panels.find(candidate => candidate?.querySelector('[data-editor-mode="edit"]'));
          if (!panel) return null;
          return ['edit', 'preview'].map(surface =>
            panel.querySelector(`[data-editor-mode="${surface}"]`).getAttribute('aria-pressed') === 'true');
        """, item)

    for _ in range(2):
        current = WebDriverWait(driver, 10).until(lambda browser: state(browser))
        if tuple(current) == desired:
            return
        turn_on = next((surface for index, surface in enumerate(('edit', 'preview'))
                        if desired[index] and not current[index]), None)
        surface = turn_on or next(surface for index, surface in enumerate(('edit', 'preview'))
                                  if current[index] and not desired[index])
        button = driver.execute_script("""
          const [item, surface] = arguments;
          const panels = item ? [panelNodes.get(item)] : [...panelNodes.values()];
          const panel = panels.find(candidate => candidate?.querySelector('[data-editor-mode="edit"]'));
          return panel?.querySelector(`[data-editor-mode="${surface}"]`) || null;
        """, item, surface)
        assert button is not None, f'Missing {surface} toggle for layout item {item!r}'
        button.click()
    assert tuple(state(driver)) == desired, f'Could not set editor mode {mode!r}: {state(driver)!r}'


def _active_accent_color(browser, item):
    return browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const probe = document.createElement('span');
      probe.style.color = getComputedStyle(panel).getPropertyValue('--active-accent').trim();
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    """, item)


def _assert_preview_scripts_blocked(browser):
    severe = [entry for entry in read_browser_console_log(browser) if entry.get('level') == 'SEVERE']
    assert severe and all(
        entry.get('source') == 'security' and entry['message'] ==
        "about:srcdoc - Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed and the 'allow-scripts' permission is not set."
        for entry in severe
    ), severe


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
              handlerDocumentId: id(state.documentIds, frame._htmlPreviewDocument, 'nextDocumentId'),
              handlerLoaded: Boolean(frameDocument && frame._htmlPreviewDocument === frameDocument),
              documentGeneration, loadGeneration: state.loads.get(frame),
              sourceLength: frame._htmlPreviewSource?.length ?? null,
              sourceMatchesEditor: Boolean(targetPanel?._cmView &&
                targetPanel._cmView.state.doc.toString() === frame._htmlPreviewSource),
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
            handlerDocumentId: id(state.documentIds, targetFrame?._htmlPreviewDocument, 'nextDocumentId'),
            handlerLoaded: Boolean(document && targetFrame?._htmlPreviewDocument === document),
            loadGeneration: targetFrame ? (state.loads.get(targetFrame) || 0) : null,
            sourceLength: targetFrame?._htmlPreviewSource?.length ?? null,
            sourceMatchesEditor: Boolean(targetPanel?._cmView &&
              targetPanel._cmView.state.doc.toString() === targetFrame?._htmlPreviewSource),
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


def _frame_point(browser, item, selector, offset=None, edge=None, text_index=0, *, source_ready=True, inset=0.2):
    return browser.execute_script("""
      const [item, selector, offset, edge, textIndex, sourceReady, inset] = arguments;
      window.__captureHtmlFrameIdentityDiagnostic?.(item, 'before-hit-test');
      const panel = panelNodes.get(item);
      const frame = panel?.querySelector('.file-editor-html-preview');
      const doc = frame?._htmlPreviewDocument;
      const element = doc?.querySelector(selector);
      if ((sourceReady && !panel?._cmView) || !element || doc !== frame.contentDocument) return null;
      const bounds = element.getBoundingClientRect();
      let x = bounds.left + Math.min(5, bounds.width / 2);
      let y = bounds.top + bounds.height / 2;
      if (offset !== null) {
        const node = [...element.childNodes].map(node =>
          node.matches?.('[data-html-viewedit]') ? node.firstChild : node
        ).filter(node => node?.nodeType === Node.TEXT_NODE)[textIndex];
        if (!node || offset > node.length) return null;
        const range = doc.createRange();
        range.setStart(node, offset);
        range.collapse(true);
        const caret = range.getBoundingClientRect();
        x = caret.left + (offset === node.length ? -inset : inset);
        y = caret.top + caret.height / 2;
        const hit = doc.caretPositionFromPoint(x, y);
        if (!hit || !element.contains(hit.offsetNode)) return null;
      } else if (edge) {
        x = bounds.left + bounds.width * (edge === 'right' ? 0.98 : 0.5);
        y = bounds.top + bounds.height * (edge === 'above' ? 0.25 : edge === 'below' ? 0.75 : 0.5);
      }
      const outer = frame.getBoundingClientRect();
      if (document.elementFromPoint(outer.left + x, outer.top + y) !== frame) return null;
      if (!element.contains(doc.elementFromPoint(x, y))) return null;
      return {x: outer.left + x, y: outer.top + y};
    """, item, selector, offset, edge, text_index, source_ready, inset)


def _frame_point_diagnostics(browser, item, selector, offset=None, *, text_index=0, inset=0.2):
    return browser.execute_script("""
      const [item, selector, offset, textIndex, inset] = arguments;
      const panel = panelNodes.get(item), frame = panel?.querySelector('.file-editor-html-preview');
      const doc = frame?._htmlPreviewDocument, element = doc?.querySelector(selector);
      const describe = node => node ? `${node.tagName?.toLowerCase() || node.nodeName}${node.id ? `#${node.id}` : ''}${node.classList?.length ? `.${[...node.classList].join('.')}` : ''}` : null;
      const rect = value => value && ({x:value.x,y:value.y,top:value.top,right:value.right,bottom:value.bottom,left:value.left,width:value.width,height:value.height});
      const bounds = element?.getBoundingClientRect();
      const frameRect = frame?.getBoundingClientRect();
      const node = element && [...element.childNodes].map(child =>
        child.matches?.('[data-html-viewedit]') ? child.firstChild : child
      ).filter(child => child?.nodeType === Node.TEXT_NODE)[textIndex];
      let candidate = null, caret = null, caretHit = null, innerHit = null, outerHit = null;
      if (node && offset <= node.length) {
        const range = doc.createRange(); range.setStart(node, offset); range.collapse(true);
        caret = range.getBoundingClientRect();
        candidate = {x:caret.left + (offset === node.length ? -inset : inset), y:caret.top + caret.height / 2};
        const hit = doc.caretPositionFromPoint(candidate.x, candidate.y);
        caretHit = hit && {node:describe(hit.offsetNode), offset:hit.offset};
        innerHit = describe(doc.elementFromPoint(candidate.x, candidate.y));
        outerHit = describe(document.elementFromPoint(frameRect.left + candidate.x, frameRect.top + candidate.y));
      }
      return {
        mode: panel && fileEditorPanelMode(panel), sourceMatches: Boolean(panel?._cmView && frame?._htmlPreviewSource === panel._cmView.state.doc.toString()),
        frameCurrent: Boolean(frame && htmlEditorPreviewFrame(panel) === frame),
        documentMatches: Boolean(doc && doc === frame?.contentDocument),
        frame: rect(frameRect), target: rect(bounds), viewport: {width:frame?.clientWidth,height:frame?.clientHeight,scrollTop:doc?.scrollingElement?.scrollTop,scrollHeight:doc?.scrollingElement?.scrollHeight},
        text: element?.textContent, node: describe(node), nodeLength: node?.length, offset, caret: rect(caret), candidate,
        caretHit, targetContainsCaretHit: Boolean(caretHit && [...element.childNodes].some(child => child === doc.caretPositionFromPoint(candidate.x,candidate.y)?.offsetNode || child.contains?.(doc.caretPositionFromPoint(candidate.x,candidate.y)?.offsetNode))),
        innerHit, innerHitInsideTarget: Boolean(element && doc.elementFromPoint(candidate?.x ?? -1,candidate?.y ?? -1) && element.contains(doc.elementFromPoint(candidate.x,candidate.y))),
        outerHit, outerHitIsFrame: Boolean(frame && document.elementFromPoint(frameRect.left + (candidate?.x ?? -1),frameRect.top + (candidate?.y ?? -1)) === frame),
        screen: {width:innerWidth,height:innerHeight,scrollY:scrollY},
      };
    """, item, selector, offset, text_index, inset)


def _click_frame(browser, item, selector, offset=None, *, edge=None, text_index=0, source_ready=True, inset=0.2):
    try:
        point = WebDriverWait(browser, 7).until(
            lambda driver: _frame_point(driver, item, selector, offset, edge, text_index, source_ready=source_ready, inset=inset),
            f'No interactable preview point for {selector}',
        )
    except TimeoutException as error:
        point_diagnostics = _frame_point_diagnostics(browser, item, selector, offset, text_index=text_index, inset=inset)
        raise TimeoutException(f'{error.msg}; hit-test diagnostics: {point_diagnostics!r}') from error
    browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseMoved', **point, 'button': 'none'})
    _frame_identity_diagnostics(browser, item, 'after-pointer-move')
    settle_native_frames(browser)
    point = _frame_point(browser, item, selector, offset, edge, text_index, source_ready=source_ready, inset=inset)
    assert point, (selector, offset, edge,
                   browser.execute_script('return window.__htmlFrameDiagnosticState?.events?.slice(-12) || []'))
    _cdp_click_point(browser, point)
    _frame_identity_diagnostics(browser, item, 'after-click')
    return point


def _tap_frame(browser, item, selector, offset, *, source_ready=True):
    point = WebDriverWait(browser, 7).until(
        lambda driver: _frame_point(driver, item, selector, offset, source_ready=source_ready, inset=2),
        f'No interactable preview point for {selector}',
    )
    browser.execute_cdp_cmd('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [point]})
    browser.execute_cdp_cmd('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})


def _editor_state(browser, item, selector, click_point=None):
    return browser.execute_script("""
      const [item, selector, clickPoint] = arguments;
      const panel = panelNodes.get(item);
      const frame = panel?.querySelector('.file-editor-html-preview');
      const doc = frame?._htmlPreviewDocument;
      const node = doc?.querySelector(selector);
      const host = doc?.querySelector('[data-html-viewedit]');
      const input = panel?.querySelector('.html-viewedit-input');
      const selection = doc?.getSelection();
      const focus = selection?.focusNode;
      const frameRect = frame?.getBoundingClientRect();
      const clickCaret = clickPoint && doc && frameRect
        ? doc.caretPositionFromPoint(clickPoint.x - frameRect.left, clickPoint.y - frameRect.top) : null;
      const describe = value => value ? {node: value.nodeName, text: value.nodeType === Node.TEXT_NODE ? value.nodeValue.slice(0, 80) : null} : null;
      return {
        source: panel?._cmView?.state.doc.toString(),
        canonical: panel && fileEditorPanelState(panel).content,
        focus: Boolean(host) && (input ? document.activeElement === input :
          document.activeElement === frame && doc.activeElement === host),
        offset: focus && host?.contains(focus) ? selection.focusOffset : null,
        clickCaret: clickCaret && {node: describe(clickCaret.offsetNode), offset: clickCaret.offset},
        trace: panel?._htmlViewEditTrace?.slice(-8) || [],
        text: node?.textContent,
        breaks: node?.querySelectorAll('br').length,
        sandbox: frame?.getAttribute('sandbox'),
        frameIdentityDiagnostics: window.__htmlFrameDiagnosticState?.events?.slice(-12) || [],
      };
    """, item, selector, click_point)


def _preview_click_diagnostics(browser, item, point):
    return browser.execute_script("""
      const [item, x, y] = arguments;
      const panel = panelNodes.get(item), frame = panel?.querySelector('.file-editor-html-preview');
      const doc = frame?._htmlPreviewDocument, rect = frame?.getBoundingClientRect();
      if (!panel || !doc || !rect) return {frame: Boolean(frame), loaded: Boolean(doc)};
      const localX = x - rect.left, localY = y - rect.top;
      const hit = doc.elementFromPoint(localX, localY), caret = doc.caretPositionFromPoint(localX, localY);
      const describe = node => {
        const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        return node ? {nodeType: node.nodeType, nodeName: node.nodeName,
          text: node.nodeType === Node.TEXT_NODE ? node.nodeValue.slice(0, 80) : null,
          tag: element?.tagName || null, id: element?.id || '', classes: element ? [...element.classList] : []} : null;
      };
      const ancestry = [];
      for (let node = hit; node && ancestry.length < 8; node = node.parentElement) ancestry.push(describe(node));
      const selection = doc.getSelection(), view = panel._cmView, sourceSelection = view?.state.selection.main;
      return {point: {x, y, localX, localY}, hit: describe(hit), ancestry,
        caret: caret ? {node: describe(caret.offsetNode), offset: caret.offset} : null,
        viewedit: {hasFocus: doc.hasFocus(), active: describe(doc.activeElement), selection: selection ? {
          anchor: describe(selection.anchorNode), anchorOffset: selection.anchorOffset,
          focus: describe(selection.focusNode), focusOffset: selection.focusOffset, text: selection.toString(),
        } : null},
        source: {hasFocus: Boolean(view?.hasFocus), selection: sourceSelection ? {
          anchor: sourceSelection.anchor, head: sourceSelection.head, from: sourceSelection.from, to: sourceSelection.to,
        } : null},
        trace: panel._htmlViewEditTrace || []};
    """, item, point['x'], point['y'])


def _viewedit_diagnostics(driver, item):
    return driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), path = fileEditorPanelPath(panel);
      const state = fileEditorPanelState(panel), frames = [...panel.querySelectorAll('.file-editor-html-preview')];
      const frame = htmlEditorPreviewFrame(panel), first = frames[0];
      return {
        mode: fileEditorPanelMode(panel), writable: state.writable, shareActive: state._shareActive,
        connection: !!panel._shareConnection, cmPath: panel._cmPath, path, readOnly: panel._cmView?.state.readOnly,
        restriction: htmlViewEditRestriction(panel, path, state),
        sourceEditor: !!htmlViewEditSourceEditor(panel, path, state),
        frames: frames.length, current: !!frame, firstLoaded: !!first?._htmlPreviewDocument,
        firstDocMatches: first?._htmlPreviewDocument === first?.contentDocument,
        guide: !!frame?._htmlSplitViewGuide, installed: !!first?._htmlViewEditInputDocument || !!first?._disposeHtmlViewEdit,
        map: !!(frame && htmlSplitSourceMap(panel, frame)),
        snapshot: !!first?._htmlSourceSnapshot, snapshotCurrent: first?._htmlSourceSnapshot?.doc === panel._cmView?.state.doc,
        sourceMatches: first?._htmlPreviewSource === panel._cmView?.state.doc.toString(),
        staged: !!panel.querySelector('.html-preview-staged-frame'),
        status: panel.querySelector('[data-html-viewedit-status]')?.dataset.htmlVieweditStatus,
        restore: !!panel._htmlViewEditRestore, active: document.activeElement?.className,
      };
    """, item)


def _wait_source(browser, item, selector, expected, expected_text=None, *, expected_breaks=None, focused=False):
    state = None

    def read(driver):
        nonlocal state
        state = _editor_state(driver, item, selector)
        if (state['source'] != expected
                or (expected_text is not None and state['text'] != expected_text)
                or (expected_breaks is not None and state['breaks'] != expected_breaks)
                or (focused and not state['focus'])):
            return False
        return state

    try:
        return WebDriverWait(browser, 8).until(read)
    except TimeoutException as error:
        raise AssertionError(f'expected exact source {expected!r}, last state {state!r}') from error


def _wait_caret(wait, item, selector, offset, click_point=None):
    # A click inside an active run moves the frame selection before ViewEdit owns focus.
    # Keys must wait for both, or they reach the script-disabled frame and are dropped.
    state = None

    def read(driver):
        nonlocal state
        state = _editor_state(driver, item, selector, click_point)
        return state['focus'] and state['offset'] == offset

    try:
        wait.until(read)
    except TimeoutException as error:
        raise AssertionError(f'expected focused caret at {offset}, last state {state!r}') from error


def _send_frame_keys(browser, *keys):
    browser.switch_to.frame(browser.find_element(By.CSS_SELECTOR, '.file-editor-html-preview'))
    try:
        browser.switch_to.active_element.send_keys(*keys)
    finally:
        browser.switch_to.default_content()


def _enter_frame(browser, *, shift=False):
    _send_frame_keys(browser, *((Keys.SHIFT, Keys.ENTER) if shift else (Keys.ENTER,)))


def _wait_textedit_guide(browser, item, position):
    WebDriverWait(browser, 4).until(lambda driver: driver.execute_script("""
      const [item, position] = arguments;
      const panel = panelNodes.get(item), view = panel._cmView;
      const guides = [...view.scrollDOM.querySelectorAll('.split-codemirror-caret')];
      if (position === null) return guides.every(guide => !guide.getClientRects().length);
      const guide = guides[0], coords = view.coordsAtPos(position);
      const bounds = guide?.getBoundingClientRect(), viewport = view.scrollDOM.getBoundingClientRect();
      return guides.length === 1 && guide.getClientRects().length && coords && !view.hasFocus &&
        !view.contentDOM.contains(guide) && view.state.selection.main.head === position &&
        Math.abs(bounds.left - coords.left) < 3 && Math.abs(bounds.top - coords.top) < 3 &&
        bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    """, item, position), f'TextEdit caret guide did not reach {position!r}')


@pytest.mark.required_browser
@pytest.mark.parametrize('mode', ['split', 'preview'])
def test_html_example_can_be_edited_in_viewedit(browser, isolated_dev_server_factory, request, mode):
    source = (Path(__file__).resolve().parents[1] / 'examples' / '11-html.html').read_text(encoding='utf-8')
    server = isolated_dev_server_factory('html-example-viewedit')
    request.addfinalizer(lambda: browser.get('about:blank'))
    path = server.paths.home_dir / '11-html.html'
    path.write_bytes(source.encode())
    item = _open_relocation_editor(browser, server, path, view_mode=mode)
    wait = WebDriverWait(browser, 10)
    try:
        _click_frame(browser, item, '#page-title', 2)
        assert _editor_state(browser, item, '#page-title')['focus']
        native_logical_key(browser, 'x')
        expected = source.replace('>YOmux HTML Example</h1>', '>YOxmux HTML Example</h1>')
        _wait_source(browser, item, '#page-title', expected, 'YOxmux HTML Example', focused=True)
        wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.file-editor-save-panel:not([hidden]):enabled')).click()
        wait.until(lambda _: disk_bytes(path) == expected.encode())
    finally:
        _assert_preview_scripts_blocked(browser)


def test_html_example_places_caret_when_clicking_the_heading_box(browser, tmp_path):
    source = (Path(__file__).resolve().parents[1] / 'examples' / '11-html.html').read_text(encoding='utf-8')
    item = mount_html_split(browser, tmp_path, source)
    try:
        _click_frame(browser, item, '#page-title', edge='right')
        state = _editor_state(browser, item, '#page-title')
        assert state['focus'], state
    finally:
        _assert_preview_scripts_blocked(browser)


@pytest.mark.parametrize(('selector', 'text'), [('.hero', 'YOmux HTML Example'), ('.card', '&gt;_')])
def test_html_example_places_caret_when_clicking_block_padding(browser, tmp_path, selector, text):
    source = (Path(__file__).resolve().parents[1] / 'examples' / '11-html.html').read_text(encoding='utf-8')
    item = mount_html_split(browser, tmp_path, source)
    try:
        _click_frame(browser, item, '#page-title', 2)
        wait = WebDriverWait(browser, 5)
        point = wait.until(lambda driver: driver.execute_script("""
          const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0])), doc = frame?.contentDocument;
          const block = doc?.querySelector(arguments[1]);
          if (!block) return null;
          block.scrollIntoView({block: 'nearest'});
          const inner = block.getBoundingClientRect(), outer = frame.getBoundingClientRect();
          const x = inner.left + 11, y = inner.top + 12;
          return doc.elementFromPoint(x, y) === block && {x: outer.left + x, y: outer.top + y};
        """, item, selector))
        _cdp_click_point(browser, point)
        offset = browser.execute_script("""
          return htmlSplitPreviewFrame(panelNodes.get(arguments[0]))._htmlSplitViewGuide()?.head ?? -1;
        """, item)
        start = source.index(text, source.index('<body>'))
        assert start <= offset <= start + len(text), (selector, start, offset)
        native_logical_key(browser, 'x')
        _wait_source(browser, item, selector, source[:offset] + 'x' + source[offset:], focused=True)
    finally:
        _assert_preview_scripts_blocked(browser)


@pytest.mark.required_browser
@pytest.mark.parametrize(('mode', 'sandbox_events', 'width'), [
    ('split', False, 1000),
    ('preview', True, 412),
    ('split', True, 412),
])
def test_touch_html_example_places_caret_in_rendered_text_without_the_keyboard_popup(
    browser, tmp_path, isolated_dev_server_factory, mode, sandbox_events, width,
):
    source = (Path(__file__).resolve().parents[1] / 'examples' / '11-html.html').read_text(encoding='utf-8')
    browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {
        'width': width, 'height': 800, 'deviceScaleFactor': 1, 'mobile': sandbox_events,
    })
    browser.execute_cdp_cmd('Emulation.setTouchEmulationEnabled', {'enabled': True, 'maxTouchPoints': 1})
    try:
        if sandbox_events:
            server = isolated_dev_server_factory('html-example-touch')
            path = server.paths.home_dir / '11-html.html'
            path.write_bytes(source.encode())
            item = _open_relocation_editor(browser, server, path, view_mode=mode)
        else:
            item = mount_html_split(browser, tmp_path, source, sandbox_events=False, mode=mode)
        wait = WebDriverWait(browser, 5)
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), pane = fileEditorPanelPreviewPane(panel);
          const bar = pane.querySelector('.file-editor-html-extra-info');
          return fileEditorPanelMode(panel) === arguments[1] && bar?.querySelector('[data-html-viewedit-status="ready"]') &&
            bar.querySelector('[data-html-preview-auth]') && pane.querySelector('[data-html-viewedit-info]');
        """, item, mode))
        assert not browser.find_element(By.CSS_SELECTOR, '.file-editor-html-status-popover').is_displayed()
        for selector, text in [
            ('#page-title', 'YOmux HTML Example'),
            ('.hero p', 'Open this file'),
            ('#page-title', 'YOmux HTML Example'),
        ]:
            _tap_frame(browser, item, selector, 2)
            wait.until(lambda driver: driver.execute_script("""
              const frame = panelNodes.get(arguments[0]).querySelector('iframe'), doc = frame.contentDocument;
              const element = doc.querySelector(arguments[1]), selection = doc.getSelection();
              return (arguments[2] || element.getAttribute('tabindex') === '-1') && element.contains(selection.focusNode) &&
                !doc.querySelector('.topbar a').hasAttribute('tabindex') && (frame._htmlSplitViewGuide()?.head ?? -1) === arguments[3];
            """, item, selector, sandbox_events, source.index(text, source.index('<body>')) + 2), text)
        offset = browser.execute_script("""
          return panelNodes.get(arguments[0]).querySelector('iframe')._htmlSplitViewGuide()?.head ?? -1;
        """, item)
        native_logical_key(browser, 'x')
        expected = source[:offset] + 'x' + source[offset:]
        _wait_source(browser, item, '#page-title', expected, 'YOxmux HTML Example', focused=True)
        wait.until(lambda driver: _editor_state(driver, item, '#page-title')['canonical'] == expected)
    finally:
        try:
            _assert_preview_scripts_blocked(browser)
            browser.get('about:blank')
        finally:
            browser.execute_cdp_cmd('Emulation.setTouchEmulationEnabled', {'enabled': False})
            browser.execute_cdp_cmd('Emulation.clearDeviceMetricsOverride', {})


@pytest.mark.required_browser
@pytest.mark.parametrize(('mode', 'sandbox_events'), [('preview', True), ('split', True), ('preview', False)])
def test_html_viewedit_shows_the_page_while_editing_loads(browser, tmp_path, mode, sandbox_events, request):
    source = (Path(__file__).resolve().parents[1] / 'examples' / '11-html.html').read_text(encoding='utf-8')
    def hold_source_editor(driver):
        driver.execute_script("""
          const original = loadCodeMirrorApi;
          const held = new Promise(resolve => {
            window.__releaseHtmlSourceEditor = () => {
              loadCodeMirrorApi = original;
              resolve(original());
            };
          });
          loadCodeMirrorApi = () => held;
        """)

    wait = WebDriverWait(browser, 8)
    request.addfinalizer(lambda: browser.execute_cdp_cmd(
        'Emulation.setTouchEmulationEnabled', {'enabled': False},
    ))
    try:
        browser.execute_cdp_cmd('Emulation.setTouchEmulationEnabled', {'enabled': True, 'maxTouchPoints': 1})
        item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events,
                                before_mount=hold_source_editor, mode=mode)
        request.addfinalizer(lambda: _assert_preview_scripts_blocked(browser))
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), pane = fileEditorPanelPreviewPane(panel);
          return !panel._cmView && pane.querySelector('[data-html-viewedit-status]')?.dataset.htmlVieweditStatus === 'loading' &&
            !!pane.querySelector('iframe')?._htmlSplitViewGuide;
        """, item), 'The rendered page and preparing status must both be visible while the editor loads')
        if mode == 'split':
            browser.execute_script('requestFileEditorPanelFocus(arguments[0], {explicit: true})', item)
        if sandbox_events:
            _tap_frame(browser, item, '#page-title', 2, source_ready=False)
        else:
            _click_frame(browser, item, '#page-title', 2, source_ready=False)
        assert not _editor_state(browser, item, '#page-title')['focus']
        assert browser.execute_script("""
          window.__tappedHtmlFrame = panelNodes.get(arguments[0]).querySelector('iframe');
          return document.activeElement === window.__tappedHtmlFrame;
        """, item)
    finally:
        browser.execute_script("window.__releaseHtmlSourceEditor?.(); delete window.__releaseHtmlSourceEditor")
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    expected = source.replace('>YOmux HTML Example</h1>', '>YOxmux HTML Example</h1>')
    try:
        wait.until(lambda driver: _editor_state(driver, item, '#page-title')['focus'])
    except TimeoutException as error:
        focus = browser.execute_script("""
          const active = document.activeElement, frame = panelNodes.get(arguments[0]).querySelector('iframe');
          return {active: active?.className, frameFocus: frame.contentDocument.hasFocus(),
            caret: frame._htmlSplitViewGuide()?.head ?? -1, offset: frame.contentDocument.getSelection()?.focusOffset,
            sameFrame: frame === window.__tappedHtmlFrame, frames: panelNodes.get(arguments[0]).querySelectorAll('iframe').length,
            problems: htmlViewEditProblemLines(panelNodes.get(arguments[0])),
            logged: jsDebugEvents.filter(event => event.category === 'viewedit').map(event => event.message)};
        """, item)
        raise AssertionError(f'The first tap did not survive readiness in {mode}: {focus}') from error
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#page-title', expected, 'YOxmux HTML Example', focused=True)


def _forget_preloaded_codemirror(driver):
    # The page preloads the editor while idle. Wait for that, then return to the state of a page
    # whose preload failed, so the editor's own download is the one the test breaks.
    error = driver.execute_async_script("""
      const done = arguments[arguments.length - 1];
      window.__yomuxTestWaitFor(() => editorBundlePreloadPromise !== null, {timeoutMs: 15000})
        .then(() => editorBundlePreloadPromise)
        .then(() => {
          delete window.YOmuxCodeMirror;
          codeMirrorApiPromise = null;
          codeMirrorBundlePromise = null;
          done();
        }, error => done(String(error)));
    """)
    assert error is None, error


def test_html_preview_keeps_its_page_when_the_same_text_arrives_with_crlf_endings(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<h1 id=heading>abcd</h1>\n<p>two</p>\n')
    WebDriverWait(browser, 10).until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    result = browser.execute_script("""
      const pane = fileEditorPanelPreviewPane(panelNodes.get(arguments[0]));
      const frame = pane.querySelector('.file-editor-html-preview');
      const rendered = renderHtmlPreviewStrategy({container: pane, path: frame._htmlViewEditPath,
        text: frame._htmlPreviewSource.replace(/\\n/g, '\\r\\n'), context: frame._htmlViewEditContext, signature: 'crlf'});
      return {rendered, same: pane.querySelector('.file-editor-html-preview') === frame, staged: Boolean(pane._htmlStagedFrame)};
    """, item)
    # A saved file with \r\n endings is the same page; it must not reload on every render.
    assert result == {'rendered': False, 'same': True, 'staged': False}, result


def test_html_viewedit_recovers_from_a_failed_editor_load_without_reload(browser, tmp_path):
    original = '<h1 id=heading>abcd</h1>'

    def fail_first_bundle_then_retry_quickly(driver):
        _forget_preloaded_codemirror(driver)
        driver.execute_script("""
          htmlViewEditLoadRetryDelaysMs.splice(0, htmlViewEditLoadRetryDelaysMs.length, 200);
          const append = document.head.appendChild;
          document.head.appendChild = function(node) {
            // Fail the first download, as a server too busy to deliver the bundle in time would.
            if (node.tagName === 'SCRIPT' && new URL(node.dataset.bundleUrl || node.src, location.href).pathname.endsWith('/codemirror.js')) {
              document.head.appendChild = append;
              queueMicrotask(() => node.onerror());
              return node;
            }
            return append.call(this, node);
          };
        """)

    item = mount_html_split(browser, tmp_path, original, before_mount=fail_first_bundle_then_retry_quickly)
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="unavailable"]'))
    # No click on Retry and no reload: the automatic retry restores editing.
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    _click_frame(browser, item, '#heading', 2)
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#heading', original.replace('abcd', 'abxcd'), 'abxcd', focused=True)


def _viewedit_state_chip(driver):
    return driver.execute_script("""
      const chip = document.querySelector('[data-html-viewedit-state]');
      return chip && {state: chip.dataset.htmlVieweditState, text: chip.textContent, visible: chip.checkVisibility()};
    """)


def test_html_viewedit_keeps_preview_on_bundle_failure_and_can_retry(browser, tmp_path):
    original = '<h1 id=heading>abcd</h1>'
    def fail_first_bundle(driver):
        _forget_preloaded_codemirror(driver)
        driver.execute_script("""
          const append = document.head.appendChild;
          document.head.appendChild = function(node) {
            if (node.tagName === 'SCRIPT' && new URL(node.dataset.bundleUrl || node.src, location.href).pathname.endsWith('/codemirror.js')) {
              document.head.appendChild = append;
              queueMicrotask(() => node.onerror());
              return node;
            }
            return append.call(this, node);
          };
        """)

    def fail_first_bundle_without_automatic_retry(driver):
        # This test owns the manual Retry button, so automatic retries stay off.
        driver.execute_script('htmlViewEditLoadRetryDelaysMs.length = 0')
        fail_first_bundle(driver)

    item = mount_html_split(browser, tmp_path, original, before_mount=fail_first_bundle_without_automatic_retry)
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="unavailable"]'))
    assert _viewedit_state_chip(browser) == {'state': 'unavailable', 'text': 'Read-only', 'visible': True}
    wait.until(lambda driver: _editor_state(driver, item, '#heading')['text'] == 'abcd')
    _click_frame(browser, item, '#heading', 2, source_ready=False)
    assert not _editor_state(browser, item, '#heading')['focus']
    trigger = browser.execute_script("""
      const pane = fileEditorPanelPreviewPane(panelNodes.get(arguments[0]));
      const button = pane.querySelector('[data-html-viewedit-info]'), box = button.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      const hit = document.elementFromPoint(x,y);
      return {x,y,hit:hit === button, target:hit?.className, box:box.toJSON(), viewport:[innerWidth,innerHeight],
        pane:pane.getBoundingClientRect().toJSON(), preview:pane.querySelector('iframe').getBoundingClientRect().toJSON()};
    """, item)
    assert trigger['hit'], str(trigger)
    _cdp_click_point(browser, {axis: trigger[axis] for axis in ('x', 'y')})
    geometry = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), pane = fileEditorPanelPreviewPane(panel);
      const retry = pane.querySelector('[data-html-viewedit-retry]');
      const box = retry.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
      const hit = document.elementFromPoint(x,y);
      return {x,y,ok:hit===retry, box: box.toJSON(), hit:hit?.className, viewport:[innerWidth,innerHeight],
        panel:panel.getBoundingClientRect().toJSON(), pane:pane.getBoundingClientRect().toJSON(), html:retry.outerHTML};
    """, item)
    assert geometry['ok'], geometry
    _cdp_click_point(browser, {axis: geometry[axis] for axis in ('x', 'y')})
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    assert not browser.find_element(By.CSS_SELECTOR, '[data-html-viewedit-retry]').is_displayed()
    assert _viewedit_state_chip(browser) == {'state': 'ready', 'text': 'Editable', 'visible': True}
    _click_frame(browser, item, '#heading', 2)
    native_logical_key(browser, 'x')
    edited = original.replace('abcd', 'abxcd')
    _wait_source(browser, item, '#heading', edited, 'abxcd', focused=True)
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), state = fileEditorPanelState(panel);
      state.writable = false;
      refreshFileEditorWriteAccess(panel, state);
    """, item)
    assert browser.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="readonly"]')
    assert _viewedit_state_chip(browser) == {'state': 'readonly', 'text': 'Read-only', 'visible': True}
    native_logical_key(browser, 'y')
    _wait_source(browser, item, '#heading', edited, 'abxcd')


def test_html_viewedit_status_hover_and_dismiss_preserve_preview_size(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<h1 id="heading">Editable</h1><script>window.example = 1</script>')
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    trigger = browser.find_element(By.CSS_SELECTOR, '[data-html-viewedit-info]')
    popover = browser.find_element(By.CSS_SELECTOR, '.file-editor-html-status-popover')
    geometry = """
      const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
      const {top, height} = frame.getBoundingClientRect();
      return {top, height};
    """
    before = browser.execute_script(geometry, item)
    assert not popover.is_displayed()
    x, y = browser.execute_script("""
      const rect = arguments[0].getBoundingClientRect();
      return [rect.left + rect.width / 2, rect.top + rect.height / 2];
    """, trigger)
    browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': x, 'y': y, 'button': 'none'})
    wait.until(lambda _driver: popover.is_displayed())
    assert 'ViewEdit (Ready to edit). JavaScript is disabled in this sandboxed preview. Open with JavaScript' in popover.text
    assert browser.execute_script(geometry, item) == before
    browser.find_element(By.CSS_SELECTOR, '[data-html-viewedit-info-close]').click()
    assert not popover.is_displayed()
    assert trigger.get_attribute('aria-expanded') == 'false'
    assert browser.execute_script(geometry, item) == before
    _click_frame(browser, item, '#heading', 2)
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#heading', '<h1 id="heading">Edxitable</h1><script>window.example = 1</script>', 'Edxitable', focused=True)
    _assert_preview_scripts_blocked(browser)


def test_html_viewedit_says_read_only_while_its_page_loads_and_editable_after(browser, tmp_path):
    original = '<h1 id="heading">abcd</h1>'
    item = mount_html_split(browser, tmp_path, original)
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    assert _viewedit_state_chip(browser) == {'state': 'ready', 'text': 'Editable', 'visible': True}
    # A new page render and its readout run in one task, so the frame cannot finish loading in between.
    loading = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), pane = fileEditorPanelPreviewPane(panel);
      renderHtmlPreviewInto(pane, fileEditorPanelPath(panel), panel._cmView.state.doc.toString());
      const chip = pane.querySelector('[data-html-viewedit-state]');
      return {state: chip.dataset.htmlVieweditState, text: chip.textContent, visible: chip.checkVisibility(),
        sentence: pane.querySelector('[data-html-viewedit-status]').textContent,
        frameLoaded: Boolean(pane.querySelector('.file-editor-html-preview')?._htmlPreviewDocument)};
    """, item)
    assert loading == {'state': 'loading', 'text': 'Loading page · read-only', 'visible': True,
                       'sentence': 'ViewEdit · Loading the page. Read-only until it finishes…', 'frameLoaded': False}
    # The direct render above is not how the app redraws, so typing is covered by the retry tests instead.
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    assert _viewedit_state_chip(browser) == {'state': 'ready', 'text': 'Editable', 'visible': True}


def test_html_viewedit_editable_chip_scrolls_away_with_the_page(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<h1 id="heading">abcd</h1>' + '<p>line</p>' * 200)
    wait = WebDriverWait(browser, 10)
    wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
    placement = """
      const pane = fileEditorPanelPreviewPane(panelNodes.get(arguments[0]));
      const frame = pane.querySelector('.file-editor-html-preview'), chip = pane.querySelector('[data-html-viewedit-state]');
      if (arguments[1] !== null) frame._htmlPreviewDocument.scrollingElement.scrollTop = arguments[1];
      // The pane clips its children, so a chip above the pane's top edge is out of sight.
      const box = chip.getBoundingClientRect(), paneBox = pane.getBoundingClientRect();
      return {top: Math.round(box.top - paneBox.top), bottom: Math.round(box.bottom - paneBox.top),
        shown: box.bottom > paneBox.top && getComputedStyle(pane).overflowY !== 'visible',
        scrollTop: frame._htmlPreviewDocument.scrollingElement.scrollTop};
    """
    start = browser.execute_script(placement, item, None)
    assert start['shown'] and start['top'] >= 0 and start['scrollTop'] == 0, start
    browser.execute_script(placement, item, 300)
    scrolled = wait.until(lambda driver: (lambda state: state if state['bottom'] <= 0 else None)(driver.execute_script(placement, item, None)))
    assert scrolled['shown'] is False and scrolled['scrollTop'] == 300, scrolled
    browser.execute_script(placement, item, 0)
    back = wait.until(lambda driver: (lambda state: state if state['top'] == start['top'] else None)(driver.execute_script(placement, item, None)))
    assert back == start, back


def test_html_viewedit_is_editable_while_a_page_image_is_still_downloading(browser, tmp_path):
    original = '<h1 id="heading">abcd</h1><img id="held" src="held-picture.png" alt="">'

    def hold_the_picture(driver):
        # A paused request stands in for a large picture on a slow link: the page text is parsed, but
        # the frame's load event cannot fire until the picture arrives.
        driver.execute_cdp_cmd('Fetch.enable', {'patterns': [{'urlPattern': '*held-picture.png*', 'requestStage': 'Request'}]})

    try:
        item = mount_html_split(browser, tmp_path, original, before_mount=hold_the_picture)
        wait = WebDriverWait(browser, 10)
        wait.until(lambda driver: driver.find_elements(By.CSS_SELECTOR, '[data-html-viewedit-status="ready"]'))
        held = browser.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          const frame = fileEditorPanelPreviewPane(panel).querySelector('.file-editor-html-preview');
          const doc = frame._htmlPreviewDocument, picture = doc?.querySelector('#held');
          return {readyState: doc?.readyState, pictureComplete: picture?.complete,
            imagesLoaded: panel._htmlViewEditTrace.some(entry => entry.includes(' page images loaded '))};
        """, item)
        assert held == {'readyState': 'interactive', 'pictureComplete': False, 'imagesLoaded': False}, held
        assert _viewedit_state_chip(browser) == {'state': 'ready', 'text': 'Editable', 'visible': True}
        _click_frame(browser, item, '#heading', 2)
        native_logical_key(browser, 'x')
        _wait_source(browser, item, '#heading', original.replace('abcd', 'abxcd'), 'abxcd', focused=True)
    finally:
        # Disabling interception lets the held request finish.
        browser.execute_cdp_cmd('Fetch.disable', {})
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const frame = fileEditorPanelPreviewPane(panel).querySelector('.file-editor-html-preview');
      return frame._htmlPreviewDocument.readyState === 'complete' && frame._htmlPreviewDocument.querySelector('#held').naturalWidth > 0
        && panel._htmlViewEditTrace.some(entry => entry.includes(' page images loaded '));
    """, item))
    _wait_source(browser, item, '#heading', original.replace('abcd', 'abxcd'), 'abxcd', focused=True)


def test_html_viewedit_uses_parent_input_when_the_sandbox_blocks_events(browser, tmp_path):
    original = '<h1 id=heading>abcd</h1><p id=other>Second line</p><!-- keep -->'
    item = mount_html_split(browser, tmp_path, original)
    wait = WebDriverWait(browser, 6)
    wait.until(lambda driver: _editor_state(driver, item, '#heading')['text'] == 'abcd')
    browser.execute_script("""
      window.__htmlEventProbe = htmlPreviewReceivesEvents;
      htmlPreviewReceivesEvents = () => false;
      // Safari can leave an edited page unpainted. Record which code asked for a repaint.
      window.__htmlRepaint = repaintWebKitHtmlPreview;
      window.__htmlEditRepaints = 0;
      repaintWebKitHtmlPreview = frame => {
        if (/ at apply /.test(new Error().stack)) window.__htmlEditRepaints++;
        return window.__htmlRepaint(frame);
      };
    """)
    try:
        _set_html_workspace_mode(browser, 'preview', item)
        _click_frame(browser, item, '#heading', 2)
        wait.until(lambda driver: _editor_state(driver, item, '#heading')['focus'])
        wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.html-viewedit-caret').is_displayed())
        assert browser.execute_script("""
          const caret = document.querySelector('.html-viewedit-caret');
          const animation = caret.getAnimations()[0];
          if (!animation) return false;
          animation.pause();
          try {
            animation.currentTime = 0;
            const shown = getComputedStyle(caret).visibility === 'visible';
            animation.currentTime = animation.effect.getTiming().duration * 0.75;
            return shown && getComputedStyle(caret).visibility === 'hidden';
          } finally {
            animation.play();
          }
        """), 'The primary fallback caret should blink'
        native_logical_key(browser, 'ArrowLeft', ['shift'])
        native_logical_key(browser, 'x')
        edited = original.replace('abcd', 'axcd')
        state = _wait_source(browser, item, '#heading', edited, 'axcd', focused=True)
        assert state['sandbox'] == 'allow-same-origin'
        # The in-place edit repaints the frame, and the one-pixel resize is undone.
        wait.until(lambda driver: driver.execute_script(
            "return window.__htmlEditRepaints > 0 && !document.querySelector('.file-editor-html-preview').style.width"))
        _click_frame(browser, item, '#other', 2)
        wait.until(lambda driver: _editor_state(driver, item, '#other')['offset'] == 2)
        native_logical_key(browser, 'Backspace')
        edited = edited.replace('Second', 'Scond')
        _wait_source(browser, item, '#other', edited, 'Scond line', focused=True)
        browser.switch_to.active_element.send_keys(Keys.ESCAPE)
        wait.until(lambda driver: not _editor_state(driver, item, '#other')['focus'])
        assert not browser.find_element(By.CSS_SELECTOR, '.html-viewedit-caret').is_displayed()
        start = _frame_point(browser, item, '#other', 1)
        end = _frame_point(browser, item, '#other', 4)
        cdp_drag_hold(browser, start, end)
        try:
            assert not _editor_state(browser, item, '#other')['focus'], 'A held drag must retain native selection'
        finally:
            cdp_release(browser, end)
        wait.until(lambda driver: driver.execute_script("return document.getSelection().toString() === 'con'"))
        native_logical_key(browser, 'z')
        _wait_source(browser, item, '#other', edited.replace('Scond', 'Szd'), 'Szd line', focused=True)
    finally:
        browser.execute_script("""
          htmlPreviewReceivesEvents = window.__htmlEventProbe; delete window.__htmlEventProbe;
          repaintWebKitHtmlPreview = window.__htmlRepaint; delete window.__htmlRepaint;
        """)


@pytest.mark.required_browser
@pytest.mark.parametrize(('sandbox_events', 'entity'), [(True, '&amp;'), (False, '&amp')])
def test_html_viewedit_and_textedit_mirror_selections(browser, tmp_path, sandbox_events, entity):
    source = f'<p id="sample">alpha {entity} <em style="display:contents">beta</em> gamma</p>'
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    wait = WebDriverWait(browser, 5)
    _click_frame(browser, item, '#sample', 1)
    _wait_textedit_guide(browser, item, source.index('alpha') + 1)
    for _ in range(6):
        native_logical_key(browser, 'ArrowRight', ['shift'], commands=['moveRightAndModifySelection'])
    wait.until(lambda driver: driver.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      const paint = view.scrollDOM.querySelector('.split-editor-selection')?.getBoundingClientRect();
      const first = view.coordsAtPos(arguments[1]), last = view.coordsAtPos(arguments[2]);
      return !view.hasFocus && paint && Math.abs(paint.left - first.left) < 2 &&
        Math.abs(paint.right - last.left) < 2;
    """, item, source.index('alpha') + 1, source.index(entity) + len(entity)), 'ViewEdit selection did not mark its exact HTML source')
    browser.execute_script("""
      panelNodes.get(arguments[0]).querySelector('[data-editor-mode="preview"]').focus();
    """, item)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      return view.state.selection.main.empty && !view.scrollDOM.querySelector('.split-editor-selection');
    """, item), 'Leaving ViewEdit must clear its mirrored selection')

    browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      view.focus();
      view.dispatch({selection: {anchor: arguments[1]}});
    """, item, source.index('beta') + 1)
    native_logical_key(browser, 'ArrowRight', ['shift'], commands=['moveRightAndModifySelection'])
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      const doc = frame.contentDocument, node = doc.querySelector('em').firstChild, range = doc.createRange();
      range.setStart(node, 1);
      range.setEnd(node, 2);
      const expected = range.getBoundingClientRect(), origin = frame.getBoundingClientRect();
      const rectangles = panel.querySelectorAll('.html-split-selection-layer .split-editor-selection');
      const paint = rectangles[0]?.getBoundingClientRect();
      return panel._cmView.hasFocus && rectangles.length === 1 && paint?.width > 0 &&
        Math.abs(paint.left - origin.left - expected.left) < 2 && Math.abs(paint.width - expected.width) < 2;
    """, item), 'TextEdit selection did not highlight the same character in ViewEdit')
    native_logical_key(browser, 'ArrowRight', commands=['moveRight'])
    wait.until(lambda driver: driver.execute_script("""
      return !panelNodes.get(arguments[0]).querySelector('.split-editor-selection');
    """, item))
    assert _editor_state(browser, item, '#sample')['source'] == source


@pytest.mark.required_browser
def test_html_viewedit_and_textedit_mirror_across_inline_markup(browser, tmp_path):
    source = '<p id="sample">alpha <em>beta</em> <a href="#sample">gamma</a></p>'
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 5)
    begin = wait.until(lambda driver: _frame_point(driver, item, '#sample', 2, inset=1.7))
    end = wait.until(lambda driver: _frame_point(driver, item, '#sample a', 2, inset=1.7))
    cdp_drag_hold(browser, begin, end)
    cdp_release(browser, end)
    selected = browser.execute_script("""
      return htmlSplitPreviewFrame(panelNodes.get(arguments[0])).contentDocument.getSelection().toString();
    """, item)
    assert selected == 'pha beta ga'
    first, last = source.index('alpha') + 2, source.index('gamma') + 2
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      const frame = htmlSplitPreviewFrame(panel), range = frame.contentDocument.getSelection();
      const boxes = [...view.scrollDOM.querySelectorAll('.split-editor-selection')].map(node => node.getBoundingClientRect());
      const start = view.coordsAtPos(arguments[1]), end = view.coordsAtPos(arguments[2]);
      return document.activeElement === frame && range.toString() === 'pha beta ga' &&
        boxes.some(box => Math.abs(box.left - start.left) < 2 && box.top <= start.top + 2 && box.bottom > start.top) &&
        boxes.some(box => Math.abs(box.right - end.left) < 2 && box.top <= end.top + 2 && box.bottom > end.top);
    """, item, first, last))
    browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      view.focus();
      view.dispatch({selection: {anchor: arguments[2], head: arguments[1]}});
    """, item, first, last)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      const rects = [...panel.querySelectorAll('.html-split-selection-layer .split-editor-selection')];
      const text = frame.contentDocument.querySelector('a').firstChild;
      const range = frame.contentDocument.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 2);
      const native = range.getBoundingClientRect(), viewport = frame.getBoundingClientRect();
      return panel._cmView.hasFocus && rects.some(rect => {
        const box = rect.getBoundingClientRect();
        return Math.abs(box.left - viewport.left - native.left) < 2 && Math.abs(box.width - native.width) < 2;
      });
    """, item))


@pytest.mark.required_browser
def test_html_viewedit_script_disabled_child_drop_maps_source_and_renders_uploaded_image(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('html-parent-frame-image-drop')
    request.addfinalizer(lambda: browser.get('about:blank'))
    target = tmp_path / 'note.html'
    image_bytes = bytes.fromhex(
        '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
        '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')
    existing_image_path = target.parent / 'note' / 'existing.png'
    existing_image_path.parent.mkdir()
    existing_image_path.write_bytes(image_bytes)
    original = (
        '<!doctype html><picture id="existing"><source srcset="note/existing.png, note/existing.png">'
        '<img src="note/existing.png" alt="existing"></picture>\n'
        '<video id="poster" poster="note/existing.png"></video>\n'
        '<p id="target">beforeafter</p>\n'
    )
    target.write_text(original, encoding='utf-8')
    browser.get(server.base_url)
    wait = WebDriverWait(browser, 20)
    wait.until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileInEditor === 'function'"))
    browser.execute_script('htmlPreviewReceivesEvents = () => false')
    opened = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      openFileInEditor(arguments[0], {name: 'note.html'}, {viewMode: 'split', userInitiated: true})
        .then(() => done(true), error => done(String(error)));
    """, str(target))
    assert opened is True, opened
    item = browser.execute_script('return fileEditorItemFor(arguments[0])', str(target))
    assert item
    wait_for_html_preview(browser, item, '#target', timeout=15)
    existing_image_url = browser.execute_script('return rawFileUrl(arguments[0])', str(existing_image_path))
    wait.until(lambda driver: driver.execute_script("""
      const doc = htmlEditorPreviewFrame(panelNodes.get(arguments[0]))?.contentDocument;
      const image = doc?.querySelector('#existing img');
      const source = doc?.querySelector('#existing source');
      const video = doc?.querySelector('#poster');
      return image?.complete && image.naturalWidth > 0 && image.getAttribute('src') === arguments[1] &&
        source?.getAttribute('srcset') === `${arguments[1]}, ${arguments[1]}` && video?.getAttribute('poster') === arguments[1];
    """, item, existing_image_url))
    fallback = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlEditorPreviewFrame(panel);
      return {receivesEvents: htmlPreviewReceivesEvents(frame.contentDocument)};
    """, item)
    assert fallback == {'receivesEvents': False}, fallback

    result = browser.execute_script("""
      const [item, path] = arguments;
      const panel = panelNodes.get(item), frame = htmlEditorPreviewFrame(panel), doc = frame.contentDocument;
      const text = doc.querySelector('#target').firstChild;
      const sourcePoint = path.indexOf('after');
      const range = doc.createRange();
      range.setStart(text, 6);
      range.collapse(true);
      const caret = range.getBoundingClientRect();
      const x = caret.left + 0.5, y = (caret.top + caret.bottom) / 2;
      const mapped = frame._htmlViewEditDropSourcePosition(x, y);
      const dropTarget = doc.elementFromPoint(x, y);
      if (!dropTarget) return {error: 'no child-document drop target at the mapped caret', x, y};
      const transfer = new DataTransfer();
      const png = Uint8Array.from(atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      ), byte => byte.charCodeAt(0));
      transfer.items.add(new File([png], 'matcha.png', {type: 'image/png'}));
      const init = {bubbles: true, cancelable: true, dataTransfer: transfer, clientX: x, clientY: y};
      const dragover = new DragEvent('dragover', init);
      dropTarget.dispatchEvent(dragover);
      const highlighted = panel.classList.contains('file-drag-over');
      const drop = new DragEvent('drop', init);
      dropTarget.dispatchEvent(drop);
      return {sourcePoint, mapped: mapped && {from: mapped.from, to: mapped.to},
        dragoverPrevented: dragover.defaultPrevented, dropPrevented: drop.defaultPrevented,
        eventTarget: dropTarget.tagName, highlighted, x, y};
    """, item, original)
    assert 'error' not in result, result
    assert result['mapped'] == {'from': result['sourcePoint'], 'to': result['sourcePoint']}, result
    assert result['dragoverPrevented'] and result['dropPrevented'] and result['highlighted'], result

    image_path = target.parent / 'note' / 'matcha.png'
    image_url = browser.execute_script('return rawFileUrl(arguments[0])', str(image_path))
    expected = original.replace('beforeafter', 'before<img src="note/matcha.png" alt="matcha">after')
    wait.until(lambda driver: driver.execute_script("""
      return fileEditorPanelState(panelNodes.get(arguments[0])).content === arguments[1];
    """, item, expected))
    wait.until(lambda _driver: image_path.is_file())
    assert image_path.read_bytes() == image_bytes
    decoded = wait.until(lambda driver: driver.execute_script("""
      const frame = htmlEditorPreviewFrame(panelNodes.get(arguments[0]));
      const image = frame?.contentDocument?.querySelector('#target img');
      return image?.complete && image.naturalWidth > 0 && image.getAttribute('src') === arguments[1]
        && image.getAttribute('alt') === 'matcha'
        ? {naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, src: image.getAttribute('src')} : false;
    """, item, image_url))
    assert decoded['naturalWidth'] > 0 and decoded['naturalHeight'] > 0, decoded
    wait.until(lambda _driver: disk_text(target) == expected)

    point = _click_frame(browser, item, '#target', 2)
    _wait_caret(WebDriverWait(browser, 5), item, '#target', 2, point)
    native_logical_key(browser, 'x')
    edited = expected.replace('before', 'bexfore', 1)
    wait.until(lambda driver: driver.execute_script("""
      return fileEditorPanelState(panelNodes.get(arguments[0])).content === arguments[1];
    """, item, edited))
    wait.until(lambda _driver: disk_text(target) == edited)
    assert browser.execute_script('return jsDebugFailureEvents("error")') == []
    assert browser.execute_script('return jsDebugFailureEvents("rejection")') == []


@pytest.mark.required_browser
@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_textedit_caret_and_selection_reveal_viewedit_at_matching_height(browser, tmp_path, sandbox_events):
    title = 'Odd Orbit Field Notes'
    source = (
        '<html><body><div style="height: 65vh"></div>\n'
        + '<!-- Source-only line -->\n' * 100
        + f'<h1 id="brand">{title}</h1>\n<div style="height: 150vh"></div>\n'
        + '<!-- More source-only lines -->\n' * 100
        + '</body></html>'
    )
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    start = source.index(title)
    wait = WebDriverWait(browser, 6)
    wait.until(lambda driver: _frame_point(driver, item, '#brand', 0))
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), view = panel._cmView;
      setFileEditorScrollSyncGuardForSource('preview', panel);
      view.scrollDOM.scrollTop = view.lineBlockAt(arguments[1]).top - view.scrollDOM.clientHeight * .45;
    """, item, start)
    settle_native_frames(browser)
    point = browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      const rect = view.coordsAtPos(arguments[1], 1);
      return {x: rect.left + .5, y: (rect.top + rect.bottom) / 2};
    """, item, start)
    click_evidence = browser.execute_script("""
      const [item, x, y] = arguments;
      const panel = panelNodes.get(item), hit = document.elementFromPoint(x, y);
      const source = panel.querySelector('.cm-content');
      const describe = node => node ? {tag: node.tagName, classes: [...node.classList]} : null;
      return {point: {x, y}, hit: describe(hit), insideSource: Boolean(source && hit && (source === hit || source.contains(hit)))};
    """, item, point['x'], point['y'])
    assert click_evidence['insideSource'], click_evidence
    _cdp_click_point(browser, point)

    def assert_aligned(position, selector, empty, click_diagnostic=None):
        def geometry(driver):
            return driver.execute_script("""
              const [item, position, selector, empty] = arguments;
              const panel = panelNodes.get(item), view = panel._cmView, selection = view.state.selection.main;
              const marker = panel.querySelector(selector);
              if (!view.hasFocus || selection.head !== position || selection.empty !== empty ||
                  !marker?.getClientRects().length) return null;
              const text = view.coordsAtPos(position, empty ? 1 : -1);
              return {source: text.top, preview: marker.getBoundingClientRect().top};
            """, item, position, selector, empty)

        message = f'initial source click target: {click_diagnostic}' if click_diagnostic is not None else ''
        result = wait.until(geometry, message)
        details = {'alignment': result, 'sourceClick': click_diagnostic} if click_diagnostic is not None else result
        assert abs(result['preview'] - result['source']) < 20, details

    assert_aligned(start, '.html-split-caret', True, click_evidence)
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      setFileEditorScrollSyncGuardForSource('editor', panel);
      frame.contentDocument.scrollingElement.scrollTop = 0;
      rememberFileEditorReflectedScroll(panel, 'preview', 'editor', Number(panel._splitScrollGeneration || 0));
    """, item)
    settle_native_frames(browser)
    for _ in 'Odd Orbit':
        native_logical_key(browser, 'ArrowRight', ['shift'], commands=['moveRightAndModifySelection'])
    assert_aligned(start + len('Odd Orbit'), '.html-split-selection-layer .split-editor-selection', False)


@pytest.mark.required_browser
@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_caret_reveals_source_at_matching_height(browser, tmp_path, sandbox_events):
    title = 'Odd Orbit Field Notes'
    source = (
        '<html><head><style>header { margin-top: 8vh; font-size: 24px }</style>\n'
        + '<!-- Source-only line -->\n' * 100
        + f'</head><body><header><span id="brand">{title}</span></header>\n'
        + '<!-- More source-only lines -->\n' * 100
        + '</body></html>'
    )
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    start = source.index(title)
    _click_frame(browser, item, '#brand', 0)

    def assert_aligned(position):
        _wait_textedit_guide(browser, item, position)
        geometry = browser.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          const frame = htmlSplitPreviewFrame(panel);
          const selection = frame.contentDocument.getSelection();
          const caret = selection.getRangeAt(0).getBoundingClientRect();
          const guide = panel._cmView.scrollDOM.querySelector('.split-codemirror-caret').getBoundingClientRect();
          return {preview: frame.getBoundingClientRect().top + caret.top, source: guide.top,
            collapsed: selection.isCollapsed, scroll: panel._cmView.scrollDOM.scrollTop};
        """, item)
        assert geometry['collapsed'] and abs(geometry['source'] - geometry['preview']) < 20, geometry

    assert_aligned(start)
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#brand', source[:start] + 'x' + source[start:], 'x' + title, focused=True)
    assert_aligned(start + 1)


@pytest.mark.required_browser
def test_html_viewedit_selection_reveals_source_at_matching_height(browser, tmp_path):
    source = (
        '<html><head><style>h1 { margin-top: 40vh; font-size: 32px }</style></head><body>\n'
        + '<!-- Source-only line -->\n' * 100
        + '<h1 id="sample">The Moss Moon Field Guide</h1>\n'
        + '<!-- More source-only lines -->\n' * 100
        + '</body></html>'
    )
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 5)
    _click_frame(browser, item, '#sample', 0)
    _wait_textedit_guide(browser, item, source.index('The Moss Moon'))
    for _ in 'The Moss Moon':
        native_logical_key(browser, 'ArrowRight', ['shift'], commands=['moveRightAndModifySelection'])
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const frame = htmlSplitPreviewFrame(panel), doc = frame.contentDocument;
      const selection = doc.getSelection();
      return selection.toString() === 'The Moss Moon' && !!panel._cmView.scrollDOM.querySelector('.split-editor-selection');
    """, item))
    position = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const frame = htmlSplitPreviewFrame(panel), doc = frame.contentDocument;
      const selected = doc.getSelection().getRangeAt(0).getBoundingClientRect();
      const view = panel._cmView, box = view.scrollDOM.getBoundingClientRect();
      const source = view.scrollDOM.querySelector('.split-editor-selection').getBoundingClientRect();
      return {preview: frame.getBoundingClientRect().top + selected.top, source: source.top,
        editorTop: box.top, editorHeight: box.height, focus: document.activeElement === frame};
    """, item)
    assert position['focus']
    assert position['editorTop'] + position['editorHeight'] * .25 < position['preview'] < position['editorTop'] + position['editorHeight'] * .75
    assert abs(position['source'] - position['preview']) < 20, position


@pytest.mark.required_browser
def test_html_viewedit_caret_does_not_reflow_textedit_wrap(browser, tmp_path):
    sample = (Path(__file__).resolve().parents[1] / 'examples' / '11-html.html').read_text(encoding='utf-8')
    heading = next(line for line in sample.splitlines() if '<h2 id="workspace-title">' in line)
    item = mount_html_split(browser, tmp_path, heading)
    selector = '#workspace-title'
    WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, selector, 8))
    browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      const width = (arguments[1] + 5) * view.defaultCharacterWidth;
      Object.assign(view.contentDOM.style, {width: width + 'px', flex: '0 0 auto'});
    """, item, heading.index('workspace</h2>'))
    settle_native_frames(browser)

    def source_rows():
        return browser.execute_script("""
          const view = panelNodes.get(arguments[0])._cmView;
          const start = view.coordsForChar(0).top;
          return Array.from({length: view.state.doc.length}, (_, index) =>
            Math.round(view.coordsForChar(index).top - start));
        """, item)

    rows = source_rows()
    assert len(set(rows)) > 1, 'The exact source line must wrap in the fixture'
    _click_frame(browser, item, selector, 8)
    first = heading.index('In the workspace') + 8
    observed = []
    for position in range(first, first + 4):
        _wait_textedit_guide(browser, item, position)
        observed.append(source_rows())
        if position < first + 3:
            _send_frame_keys(browser, Keys.ARROW_RIGHT)
    assert observed == [rows] * 4, 'Moving the ViewEdit caret changed the TextEdit wrap boundary'


def test_html_viewedit_textedit_guide_tracks_native_focus_navigation_and_rebuild(browser, tmp_path):
    source = ('<h1 id=start>abcd</h1><!-- unchanged --><p id=empty style=min-height:2em></p>'
              '<table><tr><td id=cell>a&amp;bcd</td></tr></table>'
              '<button id=control>Control</button><p id=end>uvwxyz</p>')
    item = mount_html_split(browser, tmp_path, source)
    start = source.index('abcd')
    _click_frame(browser, item, '#start', 2)
    _wait_textedit_guide(browser, item, start + 2)
    _send_frame_keys(browser, Keys.ARROW_RIGHT)
    _wait_textedit_guide(browser, item, start + 3)
    _send_frame_keys(browser, Keys.SHIFT, Keys.ARROW_LEFT)
    WebDriverWait(browser, 4).until(lambda driver: driver.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      const mark = view.scrollDOM.querySelector('.split-editor-selection')?.getBoundingClientRect();
      return mark && Math.abs(mark.left - view.coordsAtPos(arguments[1]).left) < 2 &&
        Math.abs(mark.right - view.coordsAtPos(arguments[1] + 1).left) < 2;
    """, item, start + 2))
    native_logical_key(browser, 'x')
    source = source.replace('abcd', 'abxd')
    _wait_source(browser, item, '#start', source, 'abxd', focused=True)
    _wait_textedit_guide(browser, item, start + 3)
    _enter_frame(browser)
    source = source.replace('abxd', 'abx<br>d')
    _wait_source(browser, item, '#start', source, 'abxd', focused=True)
    _wait_textedit_guide(browser, item, start + len('abx<br>'))

    _click_frame(browser, item, '#empty')
    _wait_textedit_guide(browser, item, source.index('</p>'))
    _click_frame(browser, item, '#cell', 2)
    _wait_textedit_guide(browser, item, source.index('a&amp;bcd') + len('a&amp;'))
    _click_frame(browser, item, '#control')
    _wait_textedit_guide(browser, item, None)
    _click_frame(browser, item, '#end', 1)
    end = source.index('uvwxyz')
    _wait_textedit_guide(browser, item, end + 1)
    _send_frame_keys(browser, Keys.ESCAPE)
    _wait_textedit_guide(browser, item, None)
    # Reactivation at the same source offset must also repaint the guide.
    _click_frame(browser, item, '#end', 1)
    _wait_textedit_guide(browser, item, end + 1)
    browser.find_element(By.CSS_SELECTOR, '.cm-content').click()
    _wait_textedit_guide(browser, item, None)
    assert _editor_state(browser, item, '#end')['source'] == source


def test_html_viewedit_textedit_guide_reveals_source_below_hidden_markup(browser, tmp_path):
    source = '<p id=first>Alpha</p>\n<!--\n' + 'Hidden source line\n' * 140 + '-->\n<p id=last>Omega</p>'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#last', 2)
    _wait_textedit_guide(browser, item, source.index('Omega') + 2)
    _click_frame(browser, item, '#first', 2)
    _wait_textedit_guide(browser, item, source.index('Alpha') + 2)
    assert _editor_state(browser, item, '#first')['source'] == source


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_clicking_images_shows_their_exact_source_selection(browser, tmp_path, sandbox_events):
    png = ('<img alt="Pixel" width=40 height=30 src="data:image/png;base64,'
           'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=">')
    vector = '<img alt="Vector" width=40 height=30 src="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\'/%3E">'
    picture = ('<picture><source media="(min-width: 400px)" '
               'srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">'
               + png + '</picture>')
    svg = '<svg width="60" height="36"><rect width="60" height="36" fill="green"/></svg>'
    graphics = '\n'.join(f'<div>{markup}</div>' for markup in (png, png, vector, picture, svg))
    source = '<!--\n' + 'Hidden source line\n' * 90 + '-->\n<button id=before-graphics>Button</button>' + graphics
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    WebDriverWait(browser, 6).until(lambda driver: driver.execute_script("""
      const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
      const images = [...frame?.contentDocument.images || []];
      return images.length === 4 && images.every(image => image.complete && image.naturalWidth > 0);
    """, item))
    _click_frame(browser, item, '#before-graphics')
    for selector, markup, offset in [
        ('div:nth-of-type(2) > img', png, source.index(png) + len(png)),
        ('img[alt=Vector]', vector, 0),
        ('picture img', picture, 0),
        ('svg rect', svg, 0),
    ]:
        _click_frame(browser, item, selector)
        start = source.index(markup, offset)
        WebDriverWait(browser, 4).until(lambda driver: driver.execute_script("""
          const [item, start, markup, source] = arguments;
          const panel = panelNodes.get(item), cm = panel._cmView;
          const doc = cm.state.doc, selection = cm.state.selection.main;
          const viewport = cm.scrollDOM.getBoundingClientRect();
          const mark = [...cm.dom.querySelectorAll('.cm-selectionBackground')].find(node => {
            const bounds = node.getBoundingClientRect();
            return bounds.width > 0 && bounds.top < viewport.bottom && bounds.bottom > viewport.top &&
              getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)';
          });
          return !!mark && !cm.hasFocus && selection.from === start &&
            doc.sliceString(selection.from, selection.to) === markup && doc.toString() === source;
        """, item, start, markup, source), f'No visible matching source highlight for {selector}')


def test_html_viewedit_maps_repeated_text_after_comment_to_its_own_source(browser, tmp_path):
    source = '<p id=sample>&copy foo<!-- keep -->copy foo</p>'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#sample', 2, text_index=1)
    assert _editor_state(browser, item, '#sample')['focus']
    native_logical_key(browser, 'x')
    expected = '<p id=sample>&copy foo<!-- keep -->coxpy foo</p>'
    _wait_source(browser, item, '#sample', expected, '© foocoxpy foo', focused=True)
    _wait_textedit_guide(browser, item, expected.index('coxpy') + 3)


@pytest.mark.parametrize('start,end,expected', [(0, 3, 'x'), (3, 0, 'x'), (1, 2, 'axa')])
def test_html_viewedit_typing_replaces_native_heading_selection(browser, tmp_path, start, end, expected):
    template = '<h1 id=heading title="keep">{}</h1><!-- untouched --><p>Next</p>'
    item = mount_html_split(browser, tmp_path, template.format('aaa'))
    wait = WebDriverWait(browser, 5)
    first, last = [wait.until(lambda driver: _frame_point(driver, item, '#heading', offset))
                   for offset in (start, end)]
    cdp_drag_hold(browser, first, last, steps=4)
    cdp_release(browser, last)
    wait.until(lambda driver: driver.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      return frame.contentDocument.getSelection().toString() === arguments[1];
    """, item, 'a' * abs(end - start)))
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#heading', template.format(expected), expected)


def test_html_viewedit_select_all_replaces_active_heading_text(browser, tmp_path):
    template = '<h1 id=heading>{}</h1><p>Keep this paragraph</p>'
    item = mount_html_split(browser, tmp_path, template.format('aaa'))
    _click_frame(browser, item, '#heading', 1)
    native_logical_key(browser, 'a', [native_editor_modifier(browser)])
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#heading', template.format('x'), 'x')


def test_html_footer_refresh_keeps_the_visible_page_until_replacement_loads(browser, tmp_path):
    source = ('<!doctype html><style>main {height:1800px} footer {height:100px}</style>'
              '<main>Top of the page</main><footer><strong>Odd Orbit</strong></footer>')
    item = mount_html_split(browser, tmp_path, source)
    frame_element = wait_for_html_preview(browser, item, 'footer strong')
    _frame_identity_diagnostics(browser, item, 'mounted', enable=True)
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.execute_script("""
      const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
      return frame?.contentDocument.querySelector('footer strong')?.textContent === 'Odd Orbit';
    """, item))
    browser.execute_script("""
      const [item, expectedFrame] = arguments;
      const panel = panelNodes.get(item), view = panel._cmView;
      const frame = htmlEditorPreviewFrame(panel);
      if (!view || frame !== expectedFrame) throw new Error('HTML preview/editor changed after readiness');
      const root = frame.contentDocument.scrollingElement;
      root.scrollTop = root.scrollHeight;
      window.__visibleFooterFrame = frame;
      const add = HTMLIFrameElement.prototype.addEventListener;
      HTMLIFrameElement.prototype.addEventListener = function(type, listener, options) {
        if (type !== 'load' || !this.classList.contains('file-editor-html-preview')) {
          return add.call(this, type, listener, options);
        }
        // Hold every load listener, not only the last one: the diagnostics helper also listens for
        // loads on new frames, and keeping one slot could drop the product's own handler.
        return add.call(this, type, event => {
          const held = window.__heldFooterLoads = window.__heldFooterLoads || [];
          held.push(() => listener.call(this, event));
          window.__publishFooterFrame = () => held.splice(0).forEach(release => release());
        }, options);
      };
      window.__restoreFooterEvents = () => { HTMLIFrameElement.prototype.addEventListener = add; };
      const from = view.state.doc.toString().indexOf('Odd Orbit');
      view.dispatch({changes: {from, to: from + 'Odd'.length, insert: 'New'}});
    """, item, frame_element)
    _frame_identity_diagnostics(browser, item, 'after-source-edit')
    try:
        try:
            wait.until(lambda driver: driver.execute_script('return !!window.__publishFooterFrame'))
        except TimeoutException as error:
            raise TimeoutException(f'{error.msg}; frame identity diagnostics: '
                                   f'{_frame_identity_diagnostics(browser, item, "replacement-load-held-timeout")!r}') from error
        before_release = _frame_identity_diagnostics(browser, item, 'before-replacement-load')
        assert browser.execute_script("""
          const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
          const footer = frame?.contentDocument.querySelector('footer strong');
          return frame === window.__visibleFooterFrame && footer?.textContent === 'Odd Orbit' &&
            footer.getBoundingClientRect().top < frame.clientHeight && footer.getBoundingClientRect().bottom > 0;
        """, item), before_release
    finally:
        browser.execute_script('window.__restoreFooterEvents(); window.__publishFooterFrame?.()')
        _frame_identity_diagnostics(browser, item, 'after-replacement-load')
    try:
        wait.until(lambda driver: driver.execute_script("""
          const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
          const footer = frame?.contentDocument.querySelector('footer strong');
          return frame !== window.__visibleFooterFrame && footer?.textContent === 'New Orbit' &&
            footer.getBoundingClientRect().top < frame.clientHeight && footer.getBoundingClientRect().bottom > 0;
        """, item))
    except TimeoutException as error:
        raise TimeoutException(f'{error.msg}; frame identity diagnostics: '
                               f'{_frame_identity_diagnostics(browser, item, "replacement-visible-timeout")!r}') from error
    _click_frame(browser, item, 'footer strong', 4)
    wait.until(lambda driver: _editor_state(driver, item, 'footer strong')['offset'] == 4)
    native_logical_key(browser, 'X')
    _wait_source(browser, item, 'footer strong', source.replace('Odd Orbit', 'New XOrbit'), 'New XOrbit', focused=True)


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_edits_the_visible_page_while_its_replacement_loads(browser, tmp_path, sandbox_events):
    source = '<!doctype html><p id=intro>Top of the page</p><footer><strong>Odd Orbit</strong></footer>'
    def hold_initial_caret_paint(driver):
        driver.execute_script("""
          const schedule = scheduleSplitEditorCaret;
          scheduleSplitEditorCaret = (...args) => {
            window.__publishIntroCaretPaint = () => schedule(...args);
          };
          window.__restoreIntroCaretPaint = () => {
            scheduleSplitEditorCaret = schedule;
            window.__publishIntroCaretPaint?.();
          };
        """)

    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events,
                            before_mount=hold_initial_caret_paint)
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel?._cmView && !!htmlSplitPreviewFrame(panel)?.contentDocument.querySelector('#intro');
    """, item))
    browser.execute_script("""
      const item = arguments[0];
      const panel = panelNodes.get(item), view = panel._cmView;
      window.__visibleIntroFrame = htmlSplitPreviewFrame(panel);
      window.__introFrameLoadCallbacks = [];
      const add = HTMLIFrameElement.prototype.addEventListener;
      HTMLIFrameElement.prototype.addEventListener = function(type, listener, options) {
        if (type !== 'load' || !this.classList.contains('file-editor-html-preview')) {
          return add.call(this, type, listener, options);
        }
        const frame = this;
        return add.call(this, type, event => {
          window.__introFrameLoadCallbacks.push({frame, publish: () => listener.call(frame, event)});
          window.__publishIntroFrame = () => {
            const staged = fileEditorPanelPreviewPane(panel)?._htmlStagedFrame;
            const callback = window.__introFrameLoadCallbacks.findLast(entry => entry.frame === staged);
            if (!callback) return false;
            callback.publish();
            return true;
          };
        }, options);
      };
      window.__restoreIntroEvents = () => { HTMLIFrameElement.prototype.addEventListener = add; };
      // A TextEdit change elsewhere leaves the visible page one revision behind.
      // The first edit can precede the initial caret paint that lazily links the page.
      if (!window.__publishIntroCaretPaint) throw new Error('initial caret paint was not held');
      const from = view.state.doc.toString().indexOf('Odd Orbit');
      view.dispatch({changes: {from, to: from + 'Odd'.length, insert: 'New'}});
      window.__restoreIntroCaretPaint();
    """, item)
    edited = source.replace('Odd Orbit', 'New Orbit').replace('Top of', 'TopX of')
    try:
        wait.until(lambda driver: driver.execute_script('return !!window.__publishIntroFrame'))
        _click_frame(browser, item, '#intro', 3)
        wait.until(lambda driver: _editor_state(driver, item, '#intro')['offset'] == 3)
        native_logical_key(browser, 'X')
        _wait_source(browser, item, '#intro', edited, 'TopX of the page', focused=True)
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          const staged = fileEditorPanelPreviewPane(panel)?._htmlStagedFrame;
          const currentSource = panel._cmView?.state.doc.toString();
          return currentSource && staged?._htmlPreviewSource === currentSource &&
            window.__introFrameLoadCallbacks.some(entry => entry.frame === staged);
        """, item), 'the replacement frame for the final editor source must be held')
        assert browser.execute_script("""
          return htmlSplitPreviewFrame(panelNodes.get(arguments[0])) === window.__visibleIntroFrame;
        """, item)
    finally:
        browser.execute_script('window.__restoreIntroCaretPaint(); window.__restoreIntroEvents(); window.__publishIntroFrame?.()')
    wait.until(lambda driver: driver.execute_script("""
      const doc = htmlSplitPreviewFrame(panelNodes.get(arguments[0]))?.contentDocument;
      return doc?.querySelector('footer strong')?.textContent === 'New Orbit' &&
        doc.querySelector('#intro').textContent === 'TopX of the page';
    """, item))
    assert _editor_state(browser, item, '#intro')['source'] == edited


@pytest.mark.required_browser
@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_relocates_caret_and_selects_partial_words_across_wrapped_lines(browser, tmp_path, sandbox_events):
    text = ('A pocket-sized report from a tiny green moon where the mushrooms glow, '
            'the rivers hum, and one very small frog runs the weather station.')
    source = '<p id="report" style="margin-top:110px;width:285px;font:17px/1.65 sans-serif">' + text + '</p>'
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    wait = WebDriverWait(browser, 5)
    start, middle, end = (text.index(word) + 2 for word in ('report', 'tiny', 'rivers'))
    for offset in (start, middle, start):
        _click_frame(browser, item, '#report', offset)
        wait.until(lambda driver: _editor_state(driver, item, '#report')['offset'] == offset)
    if not sandbox_events:
        assert browser.execute_async_script("""
          const [item, done] = arguments;
          const panel = panelNodes.get(item), frame = htmlSplitPreviewFrame(panel);
          const input = panel.querySelector('.html-viewedit-input'), host = frame._htmlViewEditHost;
          input.blur();
          // WebKit runs microtasks after focusout and before it finishes focusing the iframe.
          queueMicrotask(() => {
            const kept = host?.isConnected && frame._htmlViewEditHost === host;
            if (kept) input.focus();
            done(kept);
          });
        """, item)
    for anchor, head in ((start, end), (end, start)):
        if anchor == end:
            # Collapse the previous range before starting the reverse gesture.
            native_logical_key(browser, 'ArrowLeft', commands=['moveLeft'])
        _click_frame(browser, item, '#report', anchor, inset=1.5)
        try:
            wait.until(lambda driver: _editor_state(driver, item, '#report')['offset'] == anchor)
        except TimeoutException as error:
            raise AssertionError(f'Click before drag {anchor} to {head}: {_editor_state(browser, item, "#report")}') from error
        first, last = (wait.until(lambda driver: _frame_point(driver, item, '#report', offset, inset=1.5))
                       for offset in (anchor, head))
        assert abs(first['y'] - last['y']) > 17
        cdp_drag_hold(browser, first, last, steps=12)
        cdp_release(browser, last)
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          const frame = htmlSplitPreviewFrame(panel), input = panel.querySelector('.html-viewedit-input');
          const selection = frame.contentDocument.getSelection();
          const hasFocus = input ? document.activeElement === input : document.activeElement === frame;
          return hasFocus && selection.anchorOffset === arguments[1] && selection.focusOffset === arguments[2] &&
            selection.toString() === arguments[3];
        """, item, anchor, head, text[start:end]), f'Drag {anchor} to {head} did not activate the selection')
    assert _editor_state(browser, item, '#report')['source'] == source
    native_logical_key(browser, 'X')
    replacement = text[:start] + 'X' + text[end:]
    _wait_source(browser, item, '#report', source.replace(text, replacement), replacement, focused=True)


@pytest.mark.parametrize('whitespace', ['normal', 'pre-wrap'])
def test_html_viewedit_preserves_authored_whitespace_layout(browser, tmp_path, whitespace):
    text = '111\n  222\n  333'
    template = '<!doctype html><div id=example style="white-space:{}">{{}}</div>'.format(whitespace)
    item = mount_html_split(browser, tmp_path, template.format(text))

    def rows(driver):
        return driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
          const doc = frame?._htmlPreviewDocument, element = doc?.getElementById('example');
          if (!element) return null;
          const node = (element.querySelector('[data-html-viewedit]') || element).firstChild;
          const range = doc.createRange();
          return ['111', '22x', '333'].map((word, index) => {
            const offset = node.data.indexOf(index === 1 && !node.data.includes(word) ? '222' : word);
            range.setStart(node, offset);
            range.collapse(true);
            return Math.round(range.getBoundingClientRect().top);
          });
        """, item)

    initial = WebDriverWait(browser, 5).until(rows)
    assert len(set(initial)) == (1 if whitespace == 'normal' else 3)
    _click_frame(browser, item, '#example', text.index('222') + 2)
    assert rows(browser) == initial
    native_logical_key(browser, 'x')
    updated = text.replace('222', '22x2')
    _wait_source(browser, item, '#example', template.format(updated), updated, focused=True)
    assert rows(browser) == initial


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_left_right_crosses_inline_markup(browser, tmp_path, sandbox_events):
    source = '<p id=example>one <b>two</b><!-- keep --> three</p>'
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    _click_frame(browser, item, '#example', 2)
    _wait_textedit_guide(browser, item, source.index('one') + 2)
    native_logical_key(browser, 'ArrowRight')
    native_logical_key(browser, 'ArrowRight')
    _wait_textedit_guide(browser, item, source.index('<b>'))
    native_logical_key(browser, 'ArrowRight')
    _wait_textedit_guide(browser, item, source.index('two'))
    native_logical_key(browser, 'x')
    edited = source.replace('two', 'xtwo')
    _wait_source(browser, item, '#example', edited, 'one xtwo three', focused=True)
    native_logical_key(browser, 'ArrowLeft')
    native_logical_key(browser, 'ArrowLeft')
    _wait_textedit_guide(browser, item, edited.index('<b>'))
    native_logical_key(browser, 'y')
    _wait_source(browser, item, '#example', edited.replace(' <b>', ' y<b>'), 'one yxtwo three', focused=True)


def test_html_viewedit_up_down_moves_between_rendered_text_runs(browser, tmp_path):
    source = (
        '<style>body{font:16px monospace}table{border-spacing:0}td{padding:0}</style>'
        '<p id=first>abcdef<br>gh</p><hr><!-- hidden -->'
        '<p style="visibility:hidden">Unreachable</p><p id=last>mnopqr</p>'
        '<table><tr><td>stuvwx</td></tr><tr><td>yzabcd</td></tr></table>'
    )
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#first', 4)
    down = [('gh', 2), ('mnopqr', 4), ('stuvwx', 4), ('yzabcd', 4)]
    moves = [(Keys.ARROW_DOWN, row) for row in down] + [(Keys.ARROW_UP, row) for row in reversed([('abcdef', 4), *down[:-1]])]
    for key, (text, offset) in moves:
        _send_frame_keys(browser, key)
        WebDriverWait(browser, 4).until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
          const selection = frame.contentDocument.getSelection();
          return selection.focusNode?.data === arguments[1] && selection.focusOffset === arguments[2] &&
            frame.contentDocument.activeElement.hasAttribute('data-html-viewedit') &&
            panel._cmView.state.doc.toString() === arguments[3];
        """, item, text, offset, source), f'Caret did not move to {text} at offset {offset}')
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#first', source.replace('abcdef', 'abcdxef'), 'abcdxefgh')


def test_html_viewedit_up_down_moves_across_wrapped_lines(browser, tmp_path):
    source = '<p id=wrap style="font:16px monospace;width:4ch;word-break:break-all">abcdefghijkl</p>'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#wrap', 2)
    for key, offset in [(Keys.ARROW_DOWN, 6), (Keys.ARROW_DOWN, 10), (Keys.ARROW_UP, 6), (Keys.ARROW_UP, 2)]:
        _send_frame_keys(browser, key)
        WebDriverWait(browser, 4).until(
            lambda driver: (state := _editor_state(driver, item, '#wrap'))['offset'] == offset
            and state['focus'] and state['source'] == source,
            f'Caret did not move to wrapped offset {offset}',
        )


def test_html_viewedit_up_down_reveals_offscreen_rendered_lines(browser, tmp_path):
    source = '<p id=top>abcdef</p><p id=bottom style="margin-top:150vh">abcdef</p>'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#top', 2)
    for key, target in [(Keys.ARROW_DOWN, '#bottom'), (Keys.ARROW_UP, '#top')]:
        _send_frame_keys(browser, key)
        WebDriverWait(browser, 4).until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
          const doc = frame.contentDocument, node = doc.querySelector(arguments[1]);
          const selection = doc.getSelection(), rect = node.getBoundingClientRect();
          return node.contains(selection.focusNode) && selection.focusOffset === 2 &&
            rect.top < frame.clientHeight && rect.bottom > 0;
        """, item, target))


def test_html_viewedit_native_text_at_start_middle_and_end(browser, tmp_path):
    template = "<!DOCTYPE html>\n<HTML LANG=en><body><!-- keep -->\n<p id=example title='untouched'>%s</p>\n</body></HTML>\n"
    original = template % 'abcd'
    item = mount_html_split(browser, tmp_path, original)
    _click_frame(browser, item, '#example', 2)
    initial = WebDriverWait(browser, 5).until(
        lambda driver: state if (state := _editor_state(driver, item, '#example'))['focus'] else False
    )
    assert initial['offset'] == 2, initial
    cases = [
        ('x', 'abxcd'),
        ('Backspace', 'abcd'),
        ('Delete', 'abd'),
        ('Home', 'abd'),
        ('Backspace', 'abd'),
        ('y', 'yabd'),
        ('End', 'yabd'),
        ('Delete', 'yabd'),
        ('z', 'yabdz'),
    ]
    for key, expected in cases:
        native_logical_key(browser, key)
        state = _wait_source(browser, item, '#example', template % expected, expected)
        assert state['focus'] and state['sandbox'] == 'allow-same-origin', (key, state)


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_touch_html_editor_keyboard_targets_the_focused_surface(browser, tmp_path, sandbox_events):
    source = '<p id=example>abcd</p>'
    browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {
        'width': 1000, 'height': 740, 'deviceScaleFactor': 1, 'mobile': False,
    })
    browser.execute_cdp_cmd('Emulation.setTouchEmulationEnabled', {'enabled': True, 'maxTouchPoints': 1})
    try:
        item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
        _click_frame(browser, item, '#example', 2)
        _wait_textedit_guide(browser, item, source.index('abcd') + 2)
        wait = WebDriverWait(browser, 4)
        launcher = '.file-editor-panel .mobile-terminal-key-launcher'
        def tap(selector):
            snapshot = None
            def point_for(driver):
                nonlocal snapshot
                snapshot = driver.execute_script("""
                  const panel = panelNodes.get(arguments[0]), button = panel.querySelector(arguments[1]);
                  const box = button?.getBoundingClientRect();
                  if (!box?.width || button.hidden) return {button: button?.outerHTML};
                  const x = box.left + box.width / 2, y = box.top + box.height / 2;
                  const hit = document.elementFromPoint(x, y);
                  return {x, y, hit: hit?.className, ok: hit === button, viewport: [innerWidth, innerHeight]};
                """, item, selector)
                return snapshot.get('ok') and {axis: snapshot[axis] for axis in ('x', 'y')}
            try:
                point = wait.until(point_for)
            except TimeoutException as error:
                raise AssertionError(f'No touch target for {selector}: {snapshot}') from error
            browser.execute_cdp_cmd('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [point]})
            browser.execute_cdp_cmd('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        tap(launcher)
        bar = browser.find_element(By.CSS_SELECTOR, '.file-editor-panel .mobile-terminal-keybar')
        assert bar.is_displayed()
        for action in ('shift', 'arrow-left', 'backspace', 'enter'):
            tap(f'.file-editor-panel [data-terminal-mobile-key="{action}"]')
        edited = source.replace('abcd', 'a<br>cd')
        _wait_source(browser, item, '#example', edited, 'acd', expected_breaks=1, focused=True)
        tap('.file-editor-panel [data-terminal-mobile-close]')
        assert browser.find_element(By.CSS_SELECTOR, launcher).is_displayed()
        _set_html_workspace_mode(browser, 'preview', item)
        wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = panel.querySelector('.file-editor-html-preview');
          return fileEditorPanelMode(panel) === 'preview' && Boolean(frame?._focusHtmlViewEditMobile);
        """, item))
        assert not _editor_state(browser, item, '#example')['focus']
        tap(launcher)
        _wait_source(browser, item, '#example', edited, 'acd', focused=True)
        tap('.file-editor-panel [data-terminal-mobile-close]')
        _set_html_workspace_mode(browser, 'edit', item)
        browser.execute_script("""
          const view = panelNodes.get(arguments[0])._cmView;
          view.focus();
          view.dispatch({selection: {anchor: view.state.doc.toString().indexOf('cd') + 1}});
        """, item)
        tap(launcher)
        tap('.file-editor-panel [data-terminal-mobile-key="backspace"]')
        assert browser.execute_script("return panelNodes.get(arguments[0])._cmView.state.doc.toString()", item) == edited.replace('cd', 'd')
        assert browser.execute_script("""
          const panel = panelNodes.get(arguments[0]), state = fileEditorPanelState(panel);
          state.writable = false;
          refreshFileEditorWriteAccess(panel, state);
          return !panel.querySelector('.html-editor-mobile-keyboard');
        """, item)
    finally:
        browser.execute_cdp_cmd('Emulation.setTouchEmulationEnabled', {'enabled': False})
        browser.execute_cdp_cmd('Emulation.clearDeviceMetricsOverride', {})


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
@pytest.mark.parametrize(('offset', 'key', 'command'), [
    (7, 'Backspace', 'deleteWordBackward'),
    (4, 'Delete', 'deleteWordForward'),
])
def test_html_viewedit_deletes_a_word(browser, tmp_path, sandbox_events, offset, key, command):
    original = '<p id=example>one two</p><!-- preserve -->'
    item = mount_html_split(browser, tmp_path, original, sandbox_events=sandbox_events)
    wait = WebDriverWait(browser, 5)
    modifier = 'alt' if native_editor_modifier(browser) == 'meta' else 'ctrl'
    _click_frame(browser, item, '#example', offset)
    wait.until(lambda driver: (state := _editor_state(driver, item, '#example'))['focus'] and
               state['offset'] == offset)
    native_logical_key(browser, key, [modifier], commands=[command])
    _wait_source(browser, item, '#example', original.replace('one two', 'one '), 'one ', focused=True)


@pytest.mark.parametrize(
    ('tag', 'shift', 'expected'),
    [
        ('p', False, 'ab<br>cd'),
        ('p', True, 'ab<br>cd'),
        ('pre', False, 'ab\ncd'),
        ('td', False, 'ab<br>cd'),
    ],
)
def test_html_viewedit_native_break_preserves_element_and_siblings(browser, tmp_path, tag, shift, expected):
    fragment = f'<{tag} id=example>{{}}</{tag}>'
    if tag == 'td':
        fragment = '<table class=authored><tr>' + fragment + '<td>unchanged</td></tr></table>'
    template = '<!doctype html><p>Before</p><!-- keep -->' + fragment + '<p>After</p>'
    item = mount_html_split(browser, tmp_path, template.format('abcd'))
    _click_frame(browser, item, '#example', 2)
    assert _editor_state(browser, item, '#example')['focus']
    _enter_frame(browser, shift=shift)
    _wait_source(
        browser, item, '#example', template.format(expected), 'ab\ncd' if tag == 'pre' else 'abcd',
        expected_breaks=0 if tag == 'pre' else 1, focused=True,
    )
    native_logical_key(browser, 'x')
    _wait_source(
        browser, item, '#example', template.format(expected[:-2] + 'xcd'), 'ab\nxcd' if tag == 'pre' else 'abxcd',
    )


@pytest.mark.parametrize(('key', 'offset', 'text_index'), [
    ('Backspace', 0, 1), ('Delete', len('runs the weather'), 0),
])
def test_html_viewedit_deletes_one_br_at_a_text_boundary(browser, tmp_path, key, offset, text_index):
    source = '<p id=example>runs the weather<br><br><br>station.</p>'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#example', offset, text_index=text_index)
    assert _editor_state(browser, item, '#example')['focus']
    native_logical_key(browser, key)
    expected = '<p id=example>runs the weather<br><br>station.</p>'
    _wait_source(browser, item, '#example', expected, 'runs the weatherstation.', expected_breaks=2)


def test_html_viewedit_image_click_selects_visible_image_object(browser, tmp_path):
    image = ('<img alt="Pixel" width=40 height=30 src="data:image/png;base64,'
             'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=">')
    source = f'<p id=example>before{image}after</p>'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#example img')
    active_accent = _active_accent_color(browser, item)
    selection = browser.execute_script("""
      const frame = panelNodes.get(arguments[0])?.querySelector('.file-editor-html-preview');
      const image = frame?._htmlPreviewDocument?.querySelector('#example img');
      const style = image && getComputedStyle(image);
      return image && {outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth,
        outlineColor: style.outlineColor, source: panelNodes.get(arguments[0])._cmView.state.doc.toString()};
    """, item)
    assert selection == {
        'outlineStyle': 'solid', 'outlineWidth': '2px',
        'outlineColor': active_accent, 'source': source,
    }, selection


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
@pytest.mark.parametrize('delete_key', ['Backspace', 'Delete'])
@pytest.mark.parametrize(('format_name', 'data_uri'), (*EDITOR_IMAGE_FORMATS, ('inline-svg', None)),
                         ids=[name for name, _ in (*EDITOR_IMAGE_FORMATS, ('inline-svg', None))])
def test_html_viewedit_image_delete_and_type_replace_with_one_step_undo(
    browser, tmp_path, sandbox_events, delete_key, format_name, data_uri,
):
    markup = INLINE_SVG if format_name == 'inline-svg' else f'<img alt="Pixel" width=40 height=30 src="{data_uri}">'
    selector = '#example svg' if format_name == 'inline-svg' else '#example img'
    source = f'<p id=example>before{markup}after</p>'
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    active_accent = _active_accent_color(browser, item)
    wait_for_html_preview(browser, item, selector)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const image = panelNodes.get(arguments[0])?.querySelector('.file-editor-html-preview')?._htmlPreviewDocument?.querySelector(arguments[1]);
      return image && (image.tagName === 'IMG' ? image.naturalWidth > 0 : image.getBoundingClientRect().width > 0);
    """, item, selector))
    _click_frame(browser, item, selector)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const [item, selector, markup, activeAccent] = arguments;
      const panel = panelNodes.get(item), frame = panel?.querySelector('.file-editor-html-preview');
      const image = frame?._htmlPreviewDocument?.querySelector(selector), selection = panel?._cmView?.state.selection.main;
      return image && getComputedStyle(image).outlineColor === activeAccent &&
        panel._cmView.state.doc.sliceString(selection.from, selection.to) === markup;
    """, item, selector, markup, active_accent))
    native_logical_key(browser, delete_key)
    deleted = '<p id=example>beforeafter</p>'
    _wait_source(browser, item, '#example', deleted, 'beforeafter', expected_breaks=0)
    native_logical_key(browser, 'z', [native_editor_modifier(browser)])
    _wait_source(browser, item, '#example', source, 'beforeafter', expected_breaks=0)
    wait_for_html_preview(browser, item, selector)
    _click_frame(browser, item, selector)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const image = panelNodes.get(arguments[0])?.querySelector('.file-editor-html-preview')?._htmlPreviewDocument?.querySelector(arguments[1]);
      return image && getComputedStyle(image).outlineColor === arguments[2];
    """, item, selector, active_accent))
    selected = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = panel?.querySelector('.file-editor-html-preview');
      const image = frame?._htmlPreviewDocument?.querySelector(arguments[1]);
      return {outline: image && getComputedStyle(image).outlineColor,
        active: document.activeElement?.className || document.activeElement?.tagName,
        inputFocused: document.activeElement === panel?.querySelector('.html-viewedit-input'),
        sourceSelection: panel?._cmView?.state.selection.main.toJSON(),
        trace: panel?._htmlViewEditTrace?.slice(-4)};
    """, item, selector)
    assert selected['outline'] == active_accent, '\n'.join(selected['trace'])
    native_logical_key(browser, 'x')
    replaced = source.replace(markup, 'x')
    _wait_source(browser, item, '#example', replaced, 'beforexafter', expected_breaks=0)


@pytest.mark.parametrize(('format_name', 'data_uri'), (*EDITOR_IMAGE_FORMATS, ('inline-svg', None)),
                         ids=[name for name, _ in (*EDITOR_IMAGE_FORMATS, ('inline-svg', None))])
def test_html_viewedit_image_arrow_moves_caret_and_click_clears_selection(browser, tmp_path, format_name, data_uri):
    markup = INLINE_SVG if format_name == 'inline-svg' else f'<img alt="Pixel" width=40 height=30 src="{data_uri}">'
    selector = '#example svg' if format_name == 'inline-svg' else '#example img'
    source = f'<p id=example>before{markup}after</p>'
    item = mount_html_split(browser, tmp_path, source)
    active_accent = _active_accent_color(browser, item)
    wait_for_html_preview(browser, item, selector)
    _click_frame(browser, item, selector)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const image = panelNodes.get(arguments[0])?.querySelector('.file-editor-html-preview')?._htmlPreviewDocument?.querySelector(arguments[1]);
      return getComputedStyle(image).outlineColor === arguments[2];
    """, item, selector, active_accent))
    native_logical_key(browser, 'ArrowRight')
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const [item, selector, offset] = arguments;
      const panel = panelNodes.get(item), frame = panel?.querySelector('.file-editor-html-preview');
      const image = frame?._htmlPreviewDocument?.querySelector(selector);
      return frame._htmlViewEditHost && getComputedStyle(image).outlineStyle === 'none' &&
        panel._cmView.state.selection.main.head === offset;
    """, item, selector, source.index('after')))
    _click_frame(browser, item, '#example', 1)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const image = panelNodes.get(arguments[0])?.querySelector('.file-editor-html-preview')?._htmlPreviewDocument?.querySelector(arguments[1]);
      return getComputedStyle(image).outlineStyle === 'none';
    """, item, selector))


def test_html_viewedit_parent_input_finishes_pointer_released_outside_frame(browser, tmp_path):
    markup = f'<img alt="Pixel" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    item = mount_html_split(browser, tmp_path, f'<p id=example>before{markup}after</p>', sandbox_events=False)
    point = WebDriverWait(browser, 5).until(
        lambda driver: _frame_point(driver, item, '#example img')
    )
    outside = browser.execute_script('return {x:innerWidth-4,y:innerHeight-4}')
    cdp_drag_hold(browser, point, outside, steps=1)
    cdp_release(browser, outside)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const trace = panelNodes.get(arguments[0])?._htmlViewEditTrace || [];
      return trace.some(entry => entry.includes('parent-input pointerup') && entry.includes('"outsideFrame":true'));
    """, item))
    _click_frame(browser, item, '#example img')
    active_accent = _active_accent_color(browser, item)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const [item, markup, activeAccent] = arguments;
      const panel = panelNodes.get(item), frame = panel?.querySelector('.file-editor-html-preview');
      const image = frame?._htmlPreviewDocument?.querySelector('#example img'), selection = panel?._cmView?.state.selection.main;
      return image && getComputedStyle(image).outlineColor === activeAccent &&
        panel._cmView.state.doc.sliceString(selection.from, selection.to) === arguments[1];
    """, item, markup, active_accent))


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_drag_moves_image_tag_within_paragraph(browser, tmp_path, sandbox_events):
    markup = f'<img alt="Pixel" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    source = f'<p id=example>before{markup}after</p>'
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    wait_for_html_preview(browser, item, '#example img')
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example img'))
    end = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example', 5, text_index=1))
    cdp_drag_hold(browser, start, end, steps=8)
    held = browser.execute_script("""
      const caret=document.querySelector('.file-editor-drop-caret');
      const frame=panelNodes.get(arguments[0])?.querySelector('.file-editor-html-preview');
      return {active:Boolean(fileEditorImageMoveState.active),hidden:caret?.hidden,left:caret?.style.left,top:caret?.style.top,
        selectionSuppressed:document.documentElement.classList.contains('file-editor-image-dragging'),
        frameSelectionSuppressed:frame?.contentDocument?.documentElement.classList.contains('file-editor-image-dragging')};
    """, item)
    assert held['active'] and held['hidden'] is False, held
    assert held['selectionSuppressed'] and held['frameSelectionSuppressed'], held
    assert float(held['left'].removesuffix('px')) == pytest.approx(end['x'], abs=2), held
    cdp_release(browser, end)
    expected = f'<p id=example>beforeafter{markup}</p>'
    _wait_source(browser, item, '#example', expected, 'beforeafter', expected_breaks=0)


def test_html_viewedit_drag_moves_image_backwards_within_paragraph(browser, tmp_path):
    markup = f'<img alt="Pixel" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    source = f'<p id=example>before after {markup}</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#example img')
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example img'))
    end = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example', 0, text_index=0))
    cdp_drag_hold(browser, start, end, steps=8)
    cdp_release(browser, end)
    moved = f'<p id=example>{markup}before after </p>'
    _wait_source(browser, item, '#example', moved, 'before after ', expected_breaks=0)


def test_html_viewedit_drag_moves_inline_svg_element(browser, tmp_path):
    markup = '<svg width="40" height="30" viewBox="0 0 40 30"><circle cx="15" cy="15" r="10" fill="red"></circle></svg>'
    source = f'<p id=example>before{markup}after</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#example svg')
    _click_frame(browser, item, '#example', 3)
    _wait_caret(WebDriverWait(browser, 5), item, '#example', 3)
    active_host = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = panel?.querySelector('.file-editor-html-preview');
      const host = frame?._htmlViewEditHost;
      return Boolean(host?.isConnected);
    """, item)
    assert active_host, 'expected the focused text ViewEdit host to remain connected before dragging the SVG'
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = panel?.querySelector('.file-editor-html-preview');
      const prepare = frame._htmlViewEditPrepareDrop;
      panel._dropPreparation = null;
      frame._htmlViewEditPrepareDrop = sourceDoc => {
        const host = frame._htmlViewEditHost;
        const sourceBefore = panel._cmView.state.doc.toString();
        prepare(sourceDoc);
        panel._dropPreparation = {
          hostAbsentAtPreparation: !host?.isConnected,
          sourceWasCurrent: sourceDoc === panel._cmView.state.doc,
          sourceBefore,
          sourceAfter: panel._cmView.state.doc.toString(),
        };
      };
    """, item)
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example svg', edge='below'))
    end = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example', 5, text_index=1))
    cdp_drag_hold(browser, start, end, steps=8)
    held = browser.execute_script("return {hidden:document.querySelector('.file-editor-drop-caret')?.hidden}")
    assert held['hidden'] is False, held
    cdp_release(browser, end)
    prepared = browser.execute_script("""
      return panelNodes.get(arguments[0])?._dropPreparation;
    """, item)
    assert prepared == {
        'hostAbsentAtPreparation': True,
        'sourceWasCurrent': True,
        'sourceBefore': source,
        'sourceAfter': source,
    }, f'pointer drop preparation must observe the current source before moving SVG: {prepared}'
    moved = f'<p id=example>beforeafter{markup}</p>'
    _wait_source(browser, item, '#example', moved, 'beforeafter', expected_breaks=0)


def test_html_viewedit_block_svg_drag_does_not_select_text(browser, tmp_path):
    art = '<svg class=art width="58" height="58" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="red"></circle></svg>'
    source = (f'<div><article id=first>{art}<h3>Lantern mushroom</h3><p>Gives excellent light.</p></article>'
              '<article id=second><h3>Pocket comet</h3><p id=target>Fits in a teacup.</p></article></div>')
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#first svg')
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#first svg', edge='center'))
    end = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#target', 8))
    cdp_drag_hold(browser, start, end, steps=16)
    # A native drag answers the move that enters a new element with dragenter only; an operating-system
    # drag keeps sending updates while the hand rests, so dwell to get the dragover that places the caret.
    for dy in (1, 0):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': 'mouseMoved', 'x': end['x'], 'y': end['y'] + dy, 'button': 'left', 'buttons': 1})
    held_state = """
      const frame=panelNodes.get(arguments[0])?.querySelector('.file-editor-html-preview');
      const caret=document.querySelector('.file-editor-drop-caret');
      return {selection:String(frame?._htmlPreviewDocument?.getSelection()),hidden:caret?.hidden,left:caret?.style.left};
    """
    # The drop caret follows the pointer one animation frame after the dragover that moved it.
    held = {}

    def caret_at_pointer(driver):
        held.update(driver.execute_script(held_state, item))
        return held['hidden'] is False and abs(float(held['left'].removesuffix('px')) - end['x']) <= 2

    try:
        WebDriverWait(browser, 3).until(caret_at_pointer)
    except TimeoutException:
        raise AssertionError(f'drop caret never marked the landing point {end!r}; last state {held!r}') from None
    assert held['selection'] == '', held
    cdp_release(browser, end)
    moved = source.replace(art, '', 1).replace('Fits in ', f'Fits in {art}', 1)
    _wait_source(browser, item, '#target', moved, 'Fits in a teacup.', expected_breaks=0)


def test_html_viewedit_drag_moves_image_across_blocks_and_undoes_once(browser, tmp_path):
    markup = f'<img alt="Pixel" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    source = f'<p id=first>before{markup}after</p><p id=second>Target</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#second')
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#first img'))
    end = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#second', 6))
    cdp_drag_hold(browser, start, end, steps=8)
    held = browser.execute_script("""
      const caret=document.querySelector('.file-editor-drop-caret');
      return {hidden:caret?.hidden,left:caret?.style.left};
    """)
    assert held['hidden'] is False and float(held['left'].removesuffix('px')) == pytest.approx(end['x'], abs=2), held
    cdp_release(browser, end)
    moved = f'<p id=first>beforeafter</p><p id=second>Target{markup}</p>'
    _wait_source(browser, item, '#second', moved, 'Target', expected_breaks=0)
    assert browser.execute_script("return !document.documentElement.classList.contains('file-editor-image-dragging')")
    focus = WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const panel=panelNodes.get(arguments[0]),frame=panel?.querySelector('.file-editor-html-preview');
      const doc=frame?._htmlPreviewDocument,host=frame?._htmlViewEditHost,selection=doc?.getSelection();
      const state={focused:Boolean(doc?.hasFocus() && host?.isConnected),collapsed:selection?.isCollapsed===true,
        caretHost:selection?.anchorNode===host?.firstChild,caretOffset:selection?.anchorOffset,
        hostLength:host?.textContent?.length,sourceMatches:frame?._htmlPreviewSource===arguments[1]};
      return state.focused && state.collapsed && state.caretHost && state.caretOffset===state.hostLength && state.sourceMatches
        ? state : false;
    """, item, moved))
    native_logical_text(browser, 'x')
    typed = moved.rsplit('</p>', 1)[0] + 'x</p>'
    _wait_source(browser, item, '#second', typed, 'Targetx', expected_breaks=0)
    undo = browser.find_element(By.CSS_SELECTOR, '.file-editor-toolbar [data-editor-undo]')
    assert not undo.get_attribute('disabled'), 'Undo must be enabled after typing at the post-drop caret'
    undo.click()
    _wait_source(browser, item, '#second', moved, 'Target', expected_breaks=0)
    undo.click()
    _wait_source(browser, item, '#first', source, 'beforeafter', expected_breaks=0)


def test_html_viewedit_alt_drag_copies_image(browser, tmp_path):
    markup = f'<img alt="Pixel" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    source = f'<p id=example>before{markup}after</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#example img')
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example img'))
    end = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example', 5, text_index=1))
    cdp_drag_hold(browser, start, end, steps=8, modifiers=1)
    copy_caret = browser.execute_script("return {hidden:document.querySelector('.file-editor-drop-caret')?.hidden}")
    assert copy_caret['hidden'] is False, copy_caret
    cdp_release(browser, end, modifiers=1)
    copied = f'<p id=example>before{markup}after{markup}</p>'
    _wait_source(browser, item, '#example', copied, 'beforeafter', expected_breaks=0)


def test_html_viewedit_escape_cancels_image_drag(browser, tmp_path):
    markup = f'<img alt="Pixel" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    source = f'<p id=example>before{markup}after</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#example img')
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example img'))
    end = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example', 5, text_index=1))
    cdp_drag_hold(browser, start, end, steps=8)
    browser.execute_script("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))")
    assert browser.execute_script("return document.querySelector('.file-editor-drop-caret')?.hidden === true")
    cdp_release(browser, end)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script(
        "return document.querySelector('.file-editor-drop-caret')?.hidden === true"))
    _wait_source(browser, item, '#example', source, 'beforeafter', expected_breaks=0)


@pytest.mark.parametrize('destination', ['self', 'outside'])
def test_html_viewedit_image_drag_to_self_or_outside_is_noop(browser, tmp_path, destination):
    markup = f'<img alt="Pixel" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    source = f'<p id=example>before{markup}after</p>'
    item = mount_html_split(browser, tmp_path, source)
    page_url = browser.current_url
    wait_for_html_preview(browser, item, '#example img')
    start = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#example img'))
    end = start if destination == 'self' else browser.execute_script('return {x:innerWidth-4,y:innerHeight-4}')
    cdp_drag_hold(browser, start, end, steps=8)
    cdp_release(browser, end)
    _wait_source(browser, item, '#example', source, 'beforeafter', expected_breaks=0)
    assert browser.current_url == page_url


def test_html_viewedit_arrow_from_only_image_clears_selection_and_moves_to_source(browser, tmp_path):
    image = ('<img alt="Pixel" width=40 height=30 src="data:image/png;base64,'
             'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=">')
    source = f'<p id=example>{image}</p>'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#example img')
    native_logical_key(browser, 'ArrowRight')
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = panel?.querySelector('.file-editor-html-preview');
      const image = frame?._htmlPreviewDocument?.querySelector('#example img');
      return getComputedStyle(image).outlineStyle === 'none' &&
        panel._cmView.state.selection.main.head === arguments[1];
    """, item, source.index(image)))


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
@pytest.mark.parametrize('offset', [0, 2, 4])
def test_html_viewedit_keeps_input_focused_through_consecutive_line_breaks(browser, tmp_path, sandbox_events, offset):
    source = '<h1 id=example>abcd</h1><!-- keep --><p id=other>Next</p>'
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    _click_frame(browser, item, '#example', offset)
    WebDriverWait(browser, 5).until(lambda driver: (state := _editor_state(driver, item, '#example'))['focus'] and
                                  state['offset'] == offset)
    frame = browser.find_element(By.CSS_SELECTOR, '.file-editor-html-preview')
    for key in ('Enter', 'Enter', 'x', 'y', 'z'):
        native_logical_key(browser, key)
    text = 'abcd'
    edited = text[:offset] + '<br><br>xyz' + text[offset:]
    expected = source.replace(text, edited)
    _wait_source(browser, item, '#example', expected, edited.replace('<br>', ''), expected_breaks=2, focused=True)
    assert browser.find_element(By.CSS_SELECTOR, '.file-editor-html-preview') == frame
    _click_frame(browser, item, '#other', 1)
    _wait_textedit_guide(browser, item, expected.index('Next') + 1)
    _wait_source(browser, item, '#example', expected, edited.replace('<br>', ''), expected_breaks=2)


def test_html_viewedit_uses_source_history_and_never_executes_preview_script(browser, tmp_path):
    template = (
        '<!doctype html><p id=example>{text}</p><hr class=preserved><p>After</p>'
        '<script>document.body.setAttribute("data-executed", "yes")</script>'
    )
    original = template.format(text='Entity &copy;')
    item = mount_html_split(browser, tmp_path, original)
    try:
        _click_frame(browser, item, '#example', 7)
        assert _editor_state(browser, item, '#example')['focus']
        assert browser.execute_script("""
          const view = panelNodes.get(arguments[0])._cmView;
          return view.state.selection.main.head === view.state.doc.toString().indexOf('&copy;');
        """, item)
        native_logical_key(browser, 'x')
        edited = template.format(text='Entity x&copy;')
        _wait_source(browser, item, '#example', edited, 'Entity x©')
        modifier = native_editor_modifier(browser)
        native_logical_key(browser, 'z', [modifier])
        _wait_source(browser, item, '#example', original, 'Entity ©', focused=True)
        native_logical_key(browser, 'z', [modifier, 'shift'])
        state = _wait_source(browser, item, '#example', edited, 'Entity x©')
        assert state['sandbox'] == 'allow-same-origin'
        assert browser.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          return !panel.querySelector('.file-editor-html-preview').contentDocument.body.hasAttribute('data-executed');
        """, item)
    finally:
        _assert_preview_scripts_blocked(browser)


@pytest.mark.parametrize('mode', ['preview', 'split'])
def test_html_viewedit_toolbar_undo_keeps_live_editor_and_focus(browser, tmp_path, mode):
    original = '<!doctype html><p id=example>Before</p><p>After</p>'
    item = mount_html_split(browser, tmp_path, original, mode=mode)
    _click_frame(browser, item, '#example', 6)
    assert _editor_state(browser, item, '#example')['focus']
    native_logical_key(browser, 'x')
    edited = original.replace('Before', 'Beforex')
    _wait_source(browser, item, '#example', edited, 'Beforex', focused=True)

    browser.find_element(By.CSS_SELECTOR, '.file-editor-toolbar [data-editor-undo]').click()
    state = _wait_source(browser, item, '#example', original, 'Before', focused=True)
    state = WebDriverWait(browser, 5).until(lambda driver: (
        lambda current: current if current['source'] == current['canonical'] == original and current['focus'] else False
    )(_editor_state(driver, item, '#example')))
    assert state['source'] == state['canonical'] == original, state
    assert browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      const host = frame.contentDocument.querySelector('[data-html-viewedit]');
      return Boolean(frame._htmlPreviewDocument && frame.contentDocument === frame._htmlPreviewDocument &&
        frame.contentDocument.querySelector('#example').textContent === 'Before' &&
        frame.contentDocument.activeElement === host);
    """, item)


def test_html_viewedit_undo_toolbar_is_ready_before_preview_focus(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<!doctype html><p id=example>Before</p>', mode='preview')
    frame = wait_for_html_preview(browser, item, '#example')
    toolbar_state = WebDriverWait(browser, 8).until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const toolbar = panel.querySelector('.file-editor-toolbar');
      const undo = toolbar?.querySelector('[data-editor-undo]');
      if (!toolbar || toolbar.hidden || !undo || undo.hidden || !undo.disabled) return false;
      const frame = htmlEditorPreviewFrame(panel);
      return frame === arguments[1] ? {
        top: frame.getBoundingClientRect().top,
        toolbarHeight: toolbar.getBoundingClientRect().height,
      } : false;
    """, item, frame))

    _click_frame(browser, item, '#example', 3)
    state = _editor_state(browser, item, '#example')
    assert state['focus'], state
    after_top = browser.execute_script(
        'return htmlEditorPreviewFrame(panelNodes.get(arguments[0])).getBoundingClientRect().top', item)
    assert abs(after_top - toolbar_state['top']) < 1, (toolbar_state, after_top)


def test_html_preview_undo_applies_textedit_history_before_viewedit_focus(browser, tmp_path):
    original = '<!doctype html><p id=example>Before</p>'
    item = mount_html_split(browser, tmp_path, original, mode='edit')
    wait = WebDriverWait(browser, 8)
    wait.until(lambda driver: driver.execute_script(
        'const panel = panelNodes.get(arguments[0]); return panel._cmView && fileEditorPanelMode(panel) === "edit"', item))
    edited = original.replace('Before', 'Befxore')
    edit_state = browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView;
      const from = view.state.doc.toString().indexOf('Before') + 3;
      view.focus();
      view.dispatch({changes: {from, insert: 'x'}});
      return {source: view.state.doc.toString(), undoDepth: window.YOmuxCodeMirror.undoDepth(view.state)};
    """, item)
    assert edit_state == {'source': edited, 'undoDepth': 1}, edit_state

    _set_html_workspace_mode(browser, 'preview', item)
    wait_for_html_preview(browser, item, '#example')
    undo = wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.file-editor-toolbar [data-editor-undo]'))
    assert undo.is_displayed() and undo.is_enabled()
    undo.click()
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = htmlEditorPreviewFrame(panel);
      return panel._cmView.state.doc.toString() === arguments[1] &&
        frame?._htmlPreviewSource === arguments[1] &&
        frame.contentDocument.querySelector('#example')?.textContent === 'Before';
    """, item, original))


def test_html_viewedit_native_ime_commits_once(browser, tmp_path):
    original = '<!doctype html><p id=example>abcd</p><!-- keep -->'
    item = mount_html_split(browser, tmp_path, original)
    _click_frame(browser, item, '#example', 2)
    assert _editor_state(browser, item, '#example')['focus']
    for provisional in ('n', 'ni', '你'):
        browser.execute_cdp_cmd('Input.imeSetComposition', {
            'text': provisional, 'selectionStart': len(provisional), 'selectionEnd': len(provisional),
        })
        state = _editor_state(browser, item, '#example')
        assert state['source'] == state['canonical'] == original, state
    browser.execute_cdp_cmd('Input.insertText', {'text': '你'})
    _wait_source(browser, item, '#example', original.replace('abcd', 'ab你cd'), 'ab你cd')
    native_logical_key(browser, 'z', [native_editor_modifier(browser)])
    _wait_source(browser, item, '#example', original, 'abcd')


@pytest.mark.parametrize('while_active', [False, True])
def test_html_viewedit_blocks_writes_when_editor_is_read_only(browser, tmp_path, while_active):
    original = '<!doctype html><p id=example>abcd</p>'
    item = mount_html_split(browser, tmp_path, original)
    if while_active:
        _click_frame(browser, item, '#example', 2)
        assert _editor_state(browser, item, '#example')['focus']
    browser.execute_script('fileEditorPanelState(panelNodes.get(arguments[0])).writable = false', item)
    if not while_active:
        _click_frame(browser, item, '#example', 2)
    native_logical_key(browser, 'x')
    state = _editor_state(browser, item, '#example')
    assert state['source'] == state['canonical'] == original and not state['focus'], state


def test_html_viewedit_adds_text_above_and_below_rule_and_inside_empty_block(browser, tmp_path):
    rule = "<hr id=rule style='min-height:12px'>"
    empty = '<p id=empty style=min-height:2em>{}</p>'
    original = '<!doctype html><!-- keep -->' + rule + empty.format('')
    item = mount_html_split(browser, tmp_path, original)
    _click_frame(browser, item, '#rule', edge='above')
    native_logical_key(browser, 'a')
    expected = original.replace(rule, '<p>a</p>' + rule)
    _wait_source(browser, item, 'p:first-of-type', expected, 'a')
    _click_frame(browser, item, '#rule', edge='below')
    native_logical_key(browser, 'b')
    expected = expected.replace(rule, rule + '<p>b</p>')
    _wait_source(browser, item, 'p:nth-of-type(2)', expected, 'b')
    _click_frame(browser, item, '#empty')
    native_logical_key(browser, 'c')
    expected = expected.replace(empty.format(''), empty.format('c'))
    _wait_source(browser, item, '#empty', expected, 'c')


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
@pytest.mark.parametrize('placeholder', ['', '<br>'])
def test_html_viewedit_empty_paragraph_shows_a_caret_and_keeps_its_markup(browser, tmp_path, sandbox_events, placeholder):
    original = f'<p id=empty style="min-height:2em">{placeholder}</p><p id=other>Next</p>'
    item = mount_html_split(browser, tmp_path, original, sandbox_events=sandbox_events)
    _click_frame(browser, item, '#empty')
    wait = WebDriverWait(browser, 5)
    wait.until(lambda driver: _editor_state(driver, item, '#empty')['focus'])
    if not sandbox_events:
        assert browser.execute_script("""
          const caret = document.querySelector('.html-viewedit-caret');
          return !caret.hidden && caret.getBoundingClientRect().height > 0;
        """)
    native_logical_key(browser, 'x')
    expected = original.replace(f'>{placeholder}</p>', f'>x{placeholder}</p>')
    _wait_source(browser, item, '#empty', expected, 'x', focused=True)
    _click_frame(browser, item, '#other', 2)
    _wait_textedit_guide(browser, item, expected.index('Next') + 2)
    _wait_source(browser, item, '#empty', expected, 'x')


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_view_only_edits_prose_and_leaves_authored_controls_alone(browser, tmp_path, sandbox_events):
    original = '<!doctype html><p id=example>abcd</p><button id=control>Keep button</button>'
    item = mount_html_split(browser, tmp_path, original, sandbox_events=sandbox_events)
    _set_html_workspace_mode(browser, 'preview', item)
    _click_frame(browser, item, '#control', 3)
    native_logical_key(browser, 'x')
    state = _editor_state(browser, item, '#control')
    assert state['source'] == original and state['text'] == 'Keep button' and not state['focus'], state
    _click_frame(browser, item, '#example', 2)
    WebDriverWait(browser, 5).until(lambda driver: _editor_state(driver, item, '#example')['focus'])
    _wait_textedit_guide(browser, item, None)
    native_logical_key(browser, 'x')
    expected = original.replace('abcd', 'abxcd')
    _wait_source(browser, item, '#example', expected, 'abxcd', focused=True)
    _click_frame(browser, item, '#control', 3)
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = panel.querySelector('.file-editor-html-preview');
      const fallbackCaret = panel.querySelector('.html-viewedit-caret');
      return document.activeElement === frame && frame.contentDocument.activeElement.id === 'control' &&
        (!fallbackCaret || fallbackCaret.hidden);
    """, item))
    _click_frame(browser, item, '#example', 2)
    WebDriverWait(browser, 5).until(lambda driver: _editor_state(driver, item, '#example')['offset'] == 2)
    assert browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return panel._cmView.contentDOM.getClientRects().length === 0;
    """, item)


@pytest.mark.parametrize('initial,next_mode', [('preview', 'split'), ('split', 'preview')])
def test_html_viewedit_mode_switch_keeps_pending_draft_editable(browser, tmp_path, initial, next_mode):
    source = '<h1 id=heading>YOmux HTML Example</h1><p>Open this file</p>'
    item = mount_html_split(browser, tmp_path, source)
    wait = WebDriverWait(browser, 6)
    _set_html_workspace_mode(browser, initial, item)
    browser.execute_script("""
      const owner = panelNodes.get(arguments[0]);
      window.__htmlOriginalScheduleSource = scheduleCodeMirrorSource;
      scheduleCodeMirrorSource = (panel, path) => {
        window.__htmlOriginalScheduleSource(panel, path);
        if (panel === owner) clearTimeout(panel._cmSerializeTimer);
      };
    """, item)
    try:
        _click_frame(browser, item, '#heading', 2)
        native_logical_key(browser, 'x')
        draft = source.replace('YOmux', 'YOxmux')
        assert _wait_source(browser, item, '#heading', draft, 'YOxmux HTML Example')['canonical'] == source
        _set_html_workspace_mode(browser, next_mode, item)
        _click_frame(browser, item, 'p', 3)
        assert _editor_state(browser, item, 'p')['focus'], 'The next ViewEdit must accept the click before serialization'
        native_logical_key(browser, 'x')
        expected = draft.replace('Open this file', 'Opexn this file')
        assert _wait_source(browser, item, 'p', expected, 'Opexn this file', focused=True)['canonical'] == source
    finally:
        browser.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          scheduleCodeMirrorSource = window.__htmlOriginalScheduleSource;
          delete window.__htmlOriginalScheduleSource;
          flushCodeMirrorSource(panel, panel._cmPath);
        """, item)
    assert _editor_state(browser, item, 'p')['canonical'] == expected


def test_editor_surface_toggles_preserve_saved_modes_and_fit_the_toolbar(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<h1>Surface toggles</h1><p>Text</p>')
    state = browser.execute_script("""
      const item = arguments[0], panel = panelNodes.get(item), path = fileItemPath(item);
      const modes = ['edit', 'split', 'preview'];
      const result = modes.map(mode => {
        applyLayoutUrlEditorModeEntry({path, item, mode});
        renderFileEditorPanel(panel, item);
        return {
          mode: editorViewModeFor(path, item),
          text: panel.querySelector('[data-editor-mode="edit"]').getAttribute('aria-pressed'),
          view: panel.querySelector('[data-editor-mode="preview"]').getAttribute('aria-pressed'),
        };
      });
      return result;
    """, item)
    assert state == [
        {'mode': 'edit', 'text': 'true', 'view': 'false'},
        {'mode': 'split', 'text': 'true', 'view': 'true'},
        {'mode': 'preview', 'text': 'false', 'view': 'true'},
    ], state
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), path = fileItemPath(arguments[0]);
      applyLayoutUrlEditorModeEntry({path, item: arguments[0], mode: 'split'});
      renderFileEditorPanel(panel, arguments[0]);
    """, item)

    view_toggle = lambda: browser.find_element(By.CSS_SELECTOR, f'[data-layout-item="{item}"] [data-editor-mode="preview"]')
    text_toggle = lambda: browser.find_element(By.CSS_SELECTOR, f'[data-layout-item="{item}"] [data-editor-mode="edit"]')
    view_toggle().click()  # both on -> TextEdit only
    assert browser.execute_script("return editorViewModeFor(fileItemPath(arguments[0]), arguments[0])", item) == 'edit'
    view_toggle().click()  # TextEdit only -> both on
    assert browser.execute_script("return editorViewModeFor(fileItemPath(arguments[0]), arguments[0])", item) == 'split'
    text_toggle().click()  # both on -> ViewEdit only
    assert browser.execute_script("return editorViewModeFor(fileItemPath(arguments[0]), arguments[0])", item) == 'preview'
    text_toggle().click()  # ViewEdit only -> both on
    assert browser.execute_script("return editorViewModeFor(fileItemPath(arguments[0]), arguments[0])", item) == 'split'
    view_toggle().click()  # both on -> TextEdit only
    assert browser.execute_script("return editorViewModeFor(fileItemPath(arguments[0]), arguments[0])", item) == 'edit'
    text_toggle().click()  # refusing to turn off the last surface leaves state and pressed state alone
    assert browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return {
        mode: editorViewModeFor(fileItemPath(arguments[0]), arguments[0]),
        text: panel.querySelector('[data-editor-mode="edit"]').getAttribute('aria-pressed'),
        view: panel.querySelector('[data-editor-mode="preview"]').getAttribute('aria-pressed'),
      };
    """, item) == {'mode': 'edit', 'text': 'true', 'view': 'false'}
    view_toggle().click()
    text_toggle().click()
    view_toggle().click()  # refusing to turn off the last surface also preserves ViewEdit-only mode
    assert browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return {
        mode: editorViewModeFor(fileItemPath(arguments[0]), arguments[0]),
        text: panel.querySelector('[data-editor-mode="edit"]').getAttribute('aria-pressed'),
        view: panel.querySelector('[data-editor-mode="preview"]').getAttribute('aria-pressed'),
      };
    """, item) == {'mode': 'preview', 'text': 'false', 'view': 'true'}

    divider = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), path = fileItemPath(arguments[0]);
      applyLayoutUrlEditorModeEntry({path, item:arguments[0], mode:'split'});
      renderFileEditorPanel(panel, arguments[0]);
      const buttons = [...panel.querySelectorAll('.file-editor-mode-surface-toggles button')];
      const originalTheme = globalThemeMode, result = {};
      for (const theme of ['dark', 'light']) {
        globalThemeMode = theme; applyGlobalThemeMode({updateEditor:true});
        applyActiveColor('yellow');
        const style = getComputedStyle(buttons[0]);
        result[theme] = {textPressed:buttons[0].getAttribute('aria-pressed')==='true', viewPressed:buttons[1].getAttribute('aria-pressed')==='true',
          width:style.borderInlineEndWidth, color:style.borderInlineEndColor, background:style.backgroundColor};
      }
      globalThemeMode = originalTheme; applyGlobalThemeMode({updateEditor:true});
      return result;
    """, item)
    for theme in ('dark', 'light'):
        assert divider[theme]['textPressed'] and divider[theme]['viewPressed'], divider
        assert divider[theme]['width'] == '1px' and divider[theme]['color'] != 'rgba(0, 0, 0, 0)', divider
        assert divider[theme]['color'] != divider[theme]['background'], divider

    fit = browser.execute_script("""
      const toolbar = panelNodes.get(arguments[0]).querySelector('.file-editor-toolbar');
      toolbar.style.width = '180px';
      toolbar.style.flex = '0 0 180px';
      updateFileEditorToolbarModeLabels(panelNodes.get(arguments[0]), toolbar);
      const wrappedNarrow = toolbar.classList.contains('file-editor-toolbar-wrap-controls');
      toolbar.style.width = '720px';
      toolbar.style.flex = '0 0 720px';
      updateFileEditorToolbarModeLabels(panelNodes.get(arguments[0]), toolbar);
      const wide = getComputedStyle(toolbar.querySelector('.file-editor-mode-label')).display;
      const unwrappedWide = !toolbar.classList.contains('file-editor-toolbar-wrap-controls');
      toolbar.style.width = '180px';
      toolbar.style.flex = '0 0 180px';
      updateFileEditorToolbarModeLabels(panelNodes.get(arguments[0]), toolbar);
      const wrappedAgain = toolbar.classList.contains('file-editor-toolbar-wrap-controls');
      const controls = [...toolbar.querySelectorAll('button,select')].filter(node => node.getClientRects().length);
      const boxes = controls.map(node => node.getBoundingClientRect());
      const overlaps = boxes.some((box, index) => boxes.slice(index + 1).some(other =>
        Math.min(box.right, other.right) - Math.max(box.left, other.left) > 1
        && Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) > 1,
      ));
      return {
        wrappedNarrow,
        wide,
        unwrappedWide,
        wrappedAgain,
        overlaps,
        overflow: toolbar.scrollWidth > toolbar.clientWidth + 1,
        splitButton: Boolean(toolbar.querySelector('[data-editor-mode="split"]')),
      };
    """, item)
    fit520 = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), toolbar = panel.querySelector('.file-editor-toolbar');
      toolbar.style.width = '520px';
      toolbar.style.flex = '0 0 520px';
      for (const node of toolbar.querySelectorAll('.file-editor-toolbar-zone [hidden]')) node.hidden = false;
      const from = toolbar.querySelector('[data-diff-ref-from]');
      const to = toolbar.querySelector('[data-diff-ref-to]');
      from.value = '2eb21b3339/HEAD';
      to.value = 'current';
      const refs = toolbar.querySelector('.file-editor-diff-ref-panel');
      refs.hidden = false;
      updateFileEditorToolbarModeLabels(panel, toolbar);
      const left = toolbar.querySelector('.file-editor-toolbar-left').getBoundingClientRect();
      const center = toolbar.querySelector('.file-editor-toolbar-center').getBoundingClientRect();
      const reset = toolbar.querySelector('[data-diff-ref-reset]').getBoundingClientRect();
      const hit = document.elementFromPoint(reset.left + reset.width / 2, reset.top + reset.height / 2);
      const controls = [...toolbar.querySelectorAll('.file-editor-toolbar-zone button')].filter(node => node.getClientRects().length);
      const boxes = controls.map(node => node.getBoundingClientRect());
      const overlaps = boxes.some((box, index) => boxes.slice(index + 1).some(other =>
        Math.min(box.right, other.right) - Math.max(box.left, other.left) > 1
        && Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) > 1,
      ));
      return {
        wrapped: toolbar.classList.contains('file-editor-toolbar-wrap-controls'),
        resetRight: reset.right,
        resetLeft: reset.left,
        leftRight: left.right,
        centerLeft: center.left,
        overlaps,
        hitReset: Boolean(hit?.closest?.('[data-diff-ref-reset]')),
        scrollWidth: toolbar.scrollWidth,
        clientWidth: toolbar.clientWidth,
      };
    """, item)
    assert fit['wrappedNarrow'] and fit['wrappedAgain'], fit
    assert fit['wide'] != 'none' and fit['unwrappedWide'], fit
    assert fit['overlaps'] is False and fit['overflow'] is False, fit
    assert fit['splitButton'] is False, fit
    assert fit520['wrapped'], fit520
    assert fit520['resetRight'] <= fit520['leftRight'] + 1, fit520
    assert fit520['overlaps'] is False, fit520
    assert fit520['hitReset'], fit520


def test_toolbar_hides_labels_before_truncating_file_path(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<!doctype html><p>Toolbar path priority</p>')
    fit = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), toolbar = panel.querySelector('.file-editor-toolbar');
      const path = toolbar.querySelector('.file-editor-path'), theme = toolbar.querySelector('.file-editor-theme-panel');
      const longPath = '/home/keivenc/dev/yomux/yo7111/toolbar-priority-file.html';
      path.textContent = longPath;
      theme.hidden = false;
      theme.classList.add('theme-with-label');
      theme.dataset.editorThemeShort = 'Dark';
      let fullPathWithLabels = false, labeledFit = null, unlabeledFit = null, pathTruncated = null;
      for (let width = 1100; width >= 180; width -= 4) {
        toolbar.style.width = `${width}px`;
        toolbar.style.flex = `0 0 ${width}px`;
        updateFileEditorToolbarModeLabels(panel, toolbar);
        const labelsVisible = [...toolbar.querySelectorAll('.file-editor-mode-label')]
          .some(label => getComputedStyle(label).display !== 'none');
        const themeLabelVisible = getComputedStyle(theme, '::after').content !== 'none';
        const pathVisible = path.scrollWidth <= path.clientWidth + 1;
        const sample = {width, labelsVisible, themeLabelVisible, pathVisible,
          pathScrollWidth:path.scrollWidth, pathClientWidth:path.clientWidth};
        if (labelsVisible && pathVisible) fullPathWithLabels = true;
        if (!labelsVisible && !themeLabelVisible && pathVisible && !unlabeledFit) unlabeledFit = sample;
        if (!labelsVisible && !pathVisible && !pathTruncated) pathTruncated = sample;
      }
      return {fullPathWithLabels, unlabeledFit, pathTruncated, longPath:path.textContent};
    """, item)
    assert fit['fullPathWithLabels'], fit
    assert fit['unlabeledFit'] and fit['unlabeledFit']['pathVisible'], fit
    assert not fit['unlabeledFit']['labelsVisible'] and not fit['unlabeledFit']['themeLabelVisible'], fit
    assert fit['pathTruncated'] and not fit['pathTruncated']['labelsVisible'], fit
    assert fit['pathTruncated']['pathScrollWidth'] > fit['pathTruncated']['pathClientWidth'], fit


def test_html_viewedit_rebases_native_input_after_source_revision_changes(browser, tmp_path):
    original = '<!doctype html><p id=example>abcd</p><p id=other>Prior revision</p>'
    item = mount_html_split(browser, tmp_path, original)
    _click_frame(browser, item, '#example', 2)
    assert _editor_state(browser, item, '#example')['focus']
    _wait_textedit_guide(browser, item, original.index('abcd') + 2)
    expected = original.replace('Prior revision', 'New revision')
    try:
        browser.execute_script("""
          const panel = panelNodes.get(arguments[0]), view = panel._cmView;
          window.__htmlVieweditRender = renderFileEditorPreviewSurface;
          renderFileEditorPreviewSurface = (...args) => args[0] === panel ? false : window.__htmlVieweditRender(...args);
          const from = view.state.doc.toString().indexOf('Prior revision');
          view.dispatch({changes: {from, to: from + 'Prior revision'.length, insert: 'New revision'}});
        """, item)
        state = _editor_state(browser, item, '#example')
        assert state['source'] == expected and state['focus'], state
        # The live text run follows the outside edit, so typing lands at the same caret.
        _wait_textedit_guide(browser, item, original.index('abcd') + 2)
        native_logical_key(browser, 'x')
        expected = expected.replace('abcd', 'abxcd')
        _wait_source(browser, item, '#example', expected, 'abxcd', focused=True)
    finally:
        browser.execute_script("""
          if (!window.__htmlVieweditRender) return;
          const panel = panelNodes.get(arguments[0]);
          renderFileEditorPreviewSurface = window.__htmlVieweditRender;
          delete window.__htmlVieweditRender;
          renderFileEditorPreviewSurface(panel, fileEditorPanelPreviewPane(panel), panel._cmPath,
            panel._cmView.state.doc.toString(), {force: true, context: 'split', state: fileEditorPanelState(panel)});
        """, item)
    _wait_source(browser, item, '#other', expected, 'New revision')


def test_html_viewedit_paste_save_and_reopen_exactdisk_bytes(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('html-viewedit-reopen')
    request.addfinalizer(lambda: browser.get('about:blank'))
    path = server.paths.home_dir / 'viewedit.html'
    original = b"<!DOCTYPE html>\n<HTML lang=en><body><!-- kept -->\n<p id=example class='s'>abcd</p>\n<hr>\n</body></HTML>\n"
    path.write_bytes(original)
    item = _open_relocation_editor(browser, server, path)
    wait = WebDriverWait(browser, 10)
    _set_html_workspace_mode(browser, 'preview', item)
    clipboard_origin = urlsplit(browser.current_url)
    origin = f'{clipboard_origin.scheme}://{clipboard_origin.netloc}'
    browser.execute_cdp_cmd('Browser.grantPermissions', {
        'origin': origin, 'permissions': ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    })
    previous = browser.execute_async_script('navigator.clipboard.readText().then(arguments[0])')
    try:
        browser.execute_async_script("navigator.clipboard.writeText('<b>&').then(arguments[0])")
        _click_frame(browser, item, '#example', 2)
        native_logical_key(browser, 'v', [native_editor_modifier(browser)], commands=['paste'])
        expected = original.replace(b'abcd', b'ab&lt;b&gt;&amp;cd')
        _wait_source(browser, item, '#example', expected.decode(), 'ab<b>&cd')
        assert path.read_bytes() == original
        wait.until(lambda driver: driver.find_element(By.CSS_SELECTOR, '.file-editor-save-panel:not([hidden]):enabled')).click()
        wait.until(lambda _: disk_bytes(path) == expected)
        reopened = _open_relocation_editor(browser, server, path)
        _set_html_workspace_mode(browser, 'preview', reopened)
        _wait_source(browser, reopened, '#example', expected.decode(), 'ab<b>&cd')
        assert path.read_bytes() == expected
    finally:
        browser.execute_async_script('navigator.clipboard.writeText(arguments[0]).then(arguments[1])', previous)
        browser.execute_cdp_cmd('Browser.resetPermissions', {})


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_writable_guest_html_viewedit_merges_while_source_sync_is_held(
    browser, isolated_dev_server_factory, tmp_path, sandbox_events,
):
    server = isolated_dev_server_factory('html-viewedit-share', tls=True, auth_bypass=False)
    server.paths.auth_config_path.write_text(browser_auth_yaml(), encoding='utf-8')
    path = server.paths.workspace_dir / 'joined.html'
    original = "<!DOCTYPE html><p>First line</p>\n<p id=example title='keep'>Middle &copy;</p><!-- keep -->\n"
    path.write_text(original, encoding='utf-8')
    browser.get(server.base_url + '/login')
    browser.find_element(By.NAME, 'username').send_keys('keivenc')
    browser.find_element(By.NAME, 'password').send_keys('random-password')
    browser.find_element(By.CSS_SELECTOR, 'form[action="/login"] button[type="submit"]').click()
    host_wait = WebDriverWait(browser, 15)
    host_wait.until(lambda driver: driver.execute_script(
        "return !!window.YOmuxShare && typeof openFileEditorPane === 'function'"
    ))
    host_item = browser.execute_async_script("""
      const [path, done] = arguments;
      (async () => {
        const item = await openFileInEditor(path, 'joined.html', {viewMode: 'edit', userInitiated: true});
        await openFileEditorPane(path, {item});
        return item;
      })().then(done, error => done({error: String(error)}));
    """, str(path))
    assert isinstance(host_item, str), host_item
    created = _share_json(browser, '/api/share', {
        'guest': 'HtmlWriter', 'minutes': 5, 'limit': 1,
        'resources': [{'kind': 'file', 'path': str(path), 'writable': True, 'saved_content': original}],
    })
    assert created['status'] == 201, created
    host_wait.until(lambda driver: driver.execute_script(
        'return !!panelNodes.get(arguments[0])?._shareConnection', host_item
    ))
    lease = WebDriverLease.acquire(lambda: new_chrome_driver(profile_dir=tmp_path / 'html-guest'))
    guest = lease.driver
    try:
        guest.get(created['body']['url'])
        guest_wait = WebDriverWait(guest, 15)
        if not sandbox_events:
            guest_wait.until(lambda driver: driver.execute_script("return typeof htmlPreviewReceivesEvents === 'function'"))
            guest.execute_script("htmlPreviewReceivesEvents = () => false")
        _set_html_workspace_mode(guest, 'split')
        _set_html_workspace_mode(browser, 'split', host_item)
        guest_item = guest_wait.until(lambda driver: driver.execute_script("""
          return [...panelNodes].find(([, panel]) => panel._shareConnection && panel._cmView &&
            panel.querySelector('.file-editor-html-preview')?._htmlPreviewDocument)?.[0] || null;
        """))
        _click_frame(guest, guest_item, '#example', len('Middle'))
        guest_wait.until(lambda driver: _editor_state(driver, guest_item, '#example')['focus'])
        _wait_textedit_guide(guest, guest_item, original.index('Middle') + len('Middle'))
        host_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), view = panel._cmView;
          const frame = htmlSplitPreviewFrame(panel);
          const preview = panel.querySelector('.html-split-caret[data-share-caret-name="HtmlWriter"][data-share-caret-primary]');
          const source = panel.querySelector('.share-remote-caret[data-share-caret-name="HtmlWriter"][data-share-caret-follower]');
          const labels = [...document.querySelectorAll('.share-caret-label:not([hidden])')]
            .filter(label => label.textContent === 'HtmlWriter');
          if (!preview || preview.hidden || !source || labels.length !== 2) return false;
          const range = frame.contentDocument.createRange();
          range.setStart(frame.contentDocument.querySelector('#example').firstChild, 6);
          range.collapse(true);
          const target = range.getBoundingClientRect(), pane = frame.getBoundingClientRect();
          const marker = preview.getBoundingClientRect();
          return view.posAtDOM(source) === view.state.doc.toString().indexOf('Middle') + 6 &&
            Math.abs(marker.left - (pane.left + target.left)) < 2 &&
            Math.abs(marker.top - (pane.top + target.top)) < 2 &&
            labels.some(label => {
              const box = label.getBoundingClientRect();
              return box.left >= pane.left && box.left < pane.right && box.bottom <= marker.bottom;
            }) &&
            getComputedStyle(preview, '::before').animationName === 'none' &&
            getComputedStyle(source, '::before').animationName === 'none' &&
            getComputedStyle(source, '::before').opacity === '0.5' &&
            labels.every(label => getComputedStyle(label).backgroundColor === getComputedStyle(preview).color);
        """, host_item))
        browser.execute_script("""
          const view = panelNodes.get(arguments[0])._cmView;
          const start = view.state.doc.toString().indexOf('Middle');
          view.focus();
          view.dispatch({selection: {anchor: start, head: start + 3}});
        """, host_item)
        host_wait.until(lambda driver: driver.execute_script("""
          return !!panelNodes.get(arguments[0]).querySelector('.html-split-selection-layer .split-editor-selection');
        """, host_item))
        guest_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          return !!panel.querySelector('.html-split-selection-layer .share-remote-selection') &&
            !!panel.querySelector('.cm-content .share-remote-selection') &&
            !!panel.querySelector('.html-split-caret[data-share-caret-name="keivenc"][data-share-caret-follower]');
        """, guest_item))
        _click_frame(guest, guest_item, '#example', 0)
        guest_wait.until(lambda driver: _editor_state(driver, guest_item, '#example')['offset'] == 0)
        first, last = (_frame_point(guest, guest_item, '#example', offset, inset=1.5) for offset in (0, 3))
        cdp_drag_hold(guest, first, last, steps=8)
        cdp_release(guest, last)
        guest_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
          return frame.contentDocument.getSelection().toString() === 'Mid' &&
            !!panel._cmView.scrollDOM.querySelector('.split-editor-selection');
        """, guest_item))
        host_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          const marks = [...panel.querySelectorAll('.cm-content .share-remote-selection')];
          return marks.map(mark => mark.textContent).join('') === 'Mid' &&
            !!panel.querySelector('.html-split-selection-layer .share-remote-selection');
        """, host_item))
        _click_frame(guest, guest_item, '#example', len('Middle'))
        _wait_caret(guest_wait, guest_item, '#example', len('Middle'))
        hold_html_sync = """
          const originalFetch = window.fetch;
          window.fetch = (input, options) => {
            const target = new URL(String(input), location.href);
            if (!target.pathname.startsWith(shareWorkspace.base) || options?.method !== 'POST' ||
                !options.body || !JSON.parse(options.body).updates?.length) return originalFetch(input, options);
            return new Promise(resolve => {
              window.__releaseHtmlSync = () => {
                window.fetch = originalFetch;
                resolve(originalFetch(input, options));
              };
            });
          };
        """
        guest.execute_script(hold_html_sync)
        try:
            native_logical_key(guest, 'G')
            local = original.replace('Middle', 'MiddleG')
            _wait_source(guest, guest_item, '#example', local, 'MiddleG ©', focused=True)
            guest_wait.until(lambda driver: driver.execute_script("""
              const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
              const marker = panel.querySelector('.html-split-caret[data-share-caret-name="keivenc"]');
              if (!frame?._htmlViewEditHost || !marker || marker.hidden) return false;
              const range = frame.contentDocument.createRange();
              range.setStart(frame._htmlViewEditHost.firstChild, 3);
              range.collapse(true);
              return Math.abs(marker.getBoundingClientRect().left -
                (frame.getBoundingClientRect().left + range.getBoundingClientRect().left)) < 2;
            """, guest_item))
            assert path.read_bytes() == original.encode()
            guest_wait.until(lambda driver: driver.execute_script('return !!window.__releaseHtmlSync'))
            browser.execute_script("""
              const view = panelNodes.get(arguments[0])._cmView;
              view.focus();
              view.dispatch({selection: {anchor: view.state.doc.toString().indexOf('Middle')}});
            """, host_item)
            native_logical_key(browser, 'H')
            host_wait.until(lambda _: disk_bytes(path) == original.replace('Middle', 'HMiddle').encode())
        finally:
            guest.execute_script('window.__releaseHtmlSync?.()')
        merged = original.replace('Middle', 'HMiddleG')
        guest_wait.until(lambda _: disk_bytes(path) == merged.encode())
        _wait_source(guest, guest_item, '#example', merged, 'HMiddleG ©')
        host_wait.until(lambda driver: driver.execute_script(
            'return panelNodes.get(arguments[0])._cmView.state.doc.toString() === arguments[1]', host_item, merged
        ))
        _click_frame(guest, guest_item, '#example', 2)
        _wait_caret(guest_wait, guest_item, '#example', 2)
        remote_comment = '<!-- owner revision -->'
        updated_source = merged.replace('HMiddleG', remote_comment + 'HMiddleG')
        guest.execute_script("""
          const panel = panelNodes.get(arguments[0]), render = renderFileEditorPreviewSurface;
          const current = htmlSplitPreviewFrame(panel);
          renderFileEditorPreviewSurface = (owner, ...args) => owner === panel ? false : render(owner, ...args);
          window.__releaseSharedHtmlPreview = () => {
            renderFileEditorPreviewSurface = render;
            render(panel, current.parentElement, fileEditorPanelPath(panel), panel._cmView.state.doc.toString(),
              {force: true, context: fileEditorPanelMode(panel), state: fileEditorPanelState(panel)});
          };
        """, guest_item)
        try:
            browser.execute_script("""
              const [item, comment] = arguments, view = panelNodes.get(item)._cmView;
              view.dispatch({changes: {from: view.state.doc.toString().indexOf('HMiddleG'), insert: comment}});
            """, host_item, remote_comment)
            guest_wait.until(lambda driver: driver.execute_script("""
              return panelNodes.get(arguments[0])._cmView.state.doc.toString() === arguments[1];
            """, guest_item, updated_source))
            native_logical_key(guest, 'Y')
            updated_source = updated_source.replace('HMiddleG', 'HMYiddleG')
            _wait_source(guest, guest_item, '#example', updated_source, 'HMYiddleG ©', focused=True)
            native_logical_key(guest, 'ArrowLeft', ['shift'], commands=['moveLeftAndModifySelection'])
            host_wait.until(lambda driver: driver.execute_script("""
              return panelNodes.get(arguments[0])._cmView.state.doc.toString() === arguments[1];
            """, host_item, updated_source))
            browser.execute_script("""
              const view = panelNodes.get(arguments[0])._cmView;
              view.dispatch({changes: {from: view.state.doc.toString().indexOf('HMYiddleG') + 2, insert: '&amp;'}});
            """, host_item)
            updated_source = updated_source.replace('HMYiddleG', 'HM&amp;YiddleG')
            _wait_source(guest, guest_item, '#example', updated_source, 'HM&YiddleG ©', focused=True)
        finally:
            guest.execute_script('window.__releaseSharedHtmlPreview()')
        _wait_source(guest, guest_item, '#example', updated_source, 'HM&YiddleG ©', focused=True)
        assert guest.execute_script("""
          const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
          return frame.contentDocument.getSelection().toString();
        """, guest_item) == 'Y'
        native_logical_key(guest, 'ArrowRight', commands=['moveRight'])
        native_logical_key(guest, 'Z')
        updated_source = updated_source.replace('YiddleG', 'YZiddleG')
        guest_wait.until(lambda _: disk_bytes(path) == updated_source.encode())
        _set_html_workspace_mode(guest, 'edit', guest_item)
        guest.execute_script(hold_html_sync)
        try:
            guest.execute_script("""
              const view = panelNodes.get(arguments[0])._cmView;
              view.focus();
              view.dispatch({selection: {anchor: view.state.doc.toString().indexOf('YZiddleG')}});
            """, guest_item)
            native_logical_key(guest, 'T')
            draft = updated_source.replace('YZiddleG', 'TYZiddleG')
            _set_html_workspace_mode(guest, 'split', guest_item)
            snapshot = guest.execute_script("""
              const panel = panelNodes.get(arguments[0]);
              return panel.querySelector('.file-editor-html-preview')?._htmlPreviewSource;
            """, guest_item)
            assert snapshot == draft
            guest_wait.until(lambda driver: driver.execute_script('return !!window.__releaseHtmlSync'))
            for mode in ('preview', 'edit', 'split', 'edit', 'preview'):
                _set_html_workspace_mode(guest, mode, guest_item)
                if mode == 'edit':
                    continue
                _wait_source(guest, guest_item, '#example', draft, 'HM&TYZiddleG ©')
                _click_frame(guest, guest_item, '#example', 4)
                _wait_caret(guest_wait, guest_item, '#example', 4)
            native_logical_key(guest, 'Q')
            draft = draft.replace('TYZiddleG', 'TQYZiddleG')
            _wait_source(guest, guest_item, '#example', draft, 'HM&TQYZiddleG ©', focused=True)
        finally:
            guest.execute_script('window.__releaseHtmlSync?.()')
        guest_wait.until(lambda _: disk_bytes(path) == draft.encode())
        for mode in ('preview', 'edit', 'split', 'edit', 'preview', 'split'):
            _set_html_workspace_mode(browser, mode, host_item)
            host_wait.until(lambda driver: driver.execute_script("""
              return fileEditorPanelMode(panelNodes.get(arguments[0])) === arguments[1];
            """, host_item, mode), f'The owner could not switch the shared HTML to {mode}')
            if mode != 'edit':
                _click_frame(browser, host_item, '#example', 2)
                host_wait.until(lambda driver: _editor_state(driver, host_item, '#example')['offset'] == 2)
        grant = created['body']['share']
        updated = _share_json(browser, '/api/share?id=' + grant['id'], {'revision': grant['revision'],
            'resources': [{'id': grant['resources'][0]['id'], 'writable': False}]}, method='PATCH')
        assert updated['status'] == 200, updated
        guest_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          return panel?._cmView?.state.readOnly && !panel._shareConnection;
        """, guest_item))
        _set_html_workspace_mode(guest, 'preview', guest_item)
        host_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          return !panel?._shareConnection && panel.querySelector('[data-html-viewedit-status="ready"]');
        """, host_item))
        _click_frame(browser, host_item, '#example', 2)
        guest_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          const marker = panel?.querySelector('.html-split-caret[data-share-caret-name="keivenc"][data-share-caret-primary]');
          return marker && !marker.hidden && [...document.querySelectorAll('.share-caret-label:not([hidden])')]
            .some(label => label.textContent === 'keivenc');
        """, guest_item))
    finally:
        try:
            guest.get('about:blank')
        finally:
            result = lease.retire()
            browser.get('about:blank')
            assert result.proven_gone, result


@pytest.mark.parametrize('mode', ['split', 'preview'])
def test_guest_html_viewedit_accepts_clicks_after_read_only_grant_becomes_writable(
    browser, isolated_dev_server_factory, tmp_path, mode,
):
    server = isolated_dev_server_factory('html-viewedit-upgrade', tls=True, auth_bypass=False)
    server.paths.auth_config_path.write_text(browser_auth_yaml(), encoding='utf-8')
    path = server.paths.workspace_dir / 'upgrade.html'
    original = '<!DOCTYPE html><p id=example>Middle line</p>\n'
    path.write_text(original, encoding='utf-8')
    browser.get(server.base_url + '/login')
    browser.find_element(By.NAME, 'username').send_keys('keivenc')
    browser.find_element(By.NAME, 'password').send_keys('random-password')
    browser.find_element(By.CSS_SELECTOR, 'form[action="/login"] button[type="submit"]').click()
    host_wait = WebDriverWait(browser, 15)
    host_wait.until(lambda driver: driver.execute_script(
        "return !!window.YOmuxShare && typeof openFileEditorPane === 'function'"
    ))
    host_item = browser.execute_async_script("""
      const [path, done] = arguments;
      (async () => {
        const item = await openFileInEditor(path, 'upgrade.html', {viewMode: 'edit', userInitiated: true});
        await openFileEditorPane(path, {item});
        return item;
      })().then(done, error => done({error: String(error)}));
    """, str(path))
    assert isinstance(host_item, str), host_item
    created = _share_json(browser, '/api/share', {
        'guest': 'HtmlWriter', 'minutes': 5, 'limit': 1,
        'resources': [{'kind': 'file', 'path': str(path), 'writable': False}],
    })
    assert created['status'] == 201, created
    lease = WebDriverLease.acquire(lambda: new_chrome_driver(profile_dir=tmp_path / 'html-guest'))
    guest = lease.driver
    try:
        guest.get(created['body']['url'])
        guest_wait = WebDriverWait(guest, 15)
        _set_html_workspace_mode(guest, mode)
        guest_item = guest_wait.until(lambda driver: driver.execute_script("""
          return [...panelNodes].find(([, panel]) => panel._cmView &&
            panel.querySelector('.file-editor-html-preview')?._htmlPreviewDocument)?.[0] || null;
        """))
        grant = created['body']['share']
        updated = _share_json(browser, '/api/share?id=' + grant['id'], {'revision': grant['revision'],
            'resources': [{'id': grant['resources'][0]['id'], 'writable': True, 'saved_content': original}]},
            method='PATCH')
        assert updated['status'] == 200, updated
        guest_wait.until(lambda driver: driver.execute_script("""
          const panel = panelNodes.get(arguments[0]);
          return !!panel?._shareConnection && !panel._cmView.state.readOnly;
        """, guest_item))
        _click_frame(guest, guest_item, '#example', 3)
        try:
            WebDriverWait(guest, 5).until(lambda driver: _editor_state(driver, guest_item, '#example')['offset'] == 3)
        except TimeoutException as error:
            diagnostics = _viewedit_diagnostics(guest, guest_item)
            raise AssertionError(f'Click ignored after read-only became writable: {diagnostics}') from error
        native_logical_key(guest, 'X')
        _wait_source(guest, guest_item, '#example', original.replace('Middle', 'MidXdle'), 'MidXdle line', focused=True)
    finally:
        try:
            guest.get('about:blank')
        finally:
            result = lease.retire()
            browser.get('about:blank')
            assert result.proven_gone, result


def _alternate_textedit_and_viewedit(driver, item, source, text, rounds):
    """Type through TextEdit, ViewEdit, and Split in turn, checking each click lands."""
    def wait_mode(mode):
        WebDriverWait(driver, 10).until(lambda browser: browser.execute_script("""
          const panel = panelNodes.get(arguments[0]), mode = arguments[1];
          return panel && fileEditorPanelMode(panel) === mode &&
            (mode === 'edit' ? !fileEditorPanelPreviewPane(panel) : Boolean(fileEditorPanelPreviewPane(panel)));
        """, item, mode))

    def textedit_type(char, mode):
        nonlocal source, text
        _set_html_workspace_mode(driver, mode, item)
        wait_mode(mode)
        driver.execute_script("""
          const [item, needle] = arguments, view = panelNodes.get(item)._cmView;
          view.focus();
          view.dispatch({selection: {anchor: view.state.doc.toString().indexOf(needle) + needle.length}});
        """, item, text)
        native_logical_key(driver, char)
        source, text = source.replace(text, text + char), text + char
        _wait_source(driver, item, '#example', source)

    def viewedit_type(char, mode, offset, step):
        nonlocal source, text
        _set_html_workspace_mode(driver, mode, item)
        wait_mode(mode)
        wait_for_html_preview(driver, item, '#example')
        point = _click_frame(driver, item, '#example', offset)
        try:
            _wait_caret(WebDriverWait(driver, 5), item, '#example', offset, point)
        except AssertionError as error:
            raise AssertionError(f'{step}: ViewEdit ignored click at {point}; {error}') from error
        native_logical_key(driver, char)
        updated = text[:offset] + char + text[offset:]
        source, text = source.replace(text, updated), updated
        _wait_source(driver, item, '#example', source, text, focused=True)

    for index in range(rounds):
        textedit_type('a', 'edit')
        viewedit_type('b', 'preview', 1 + index % 3, f'round {index} ViewEdit')
        viewedit_type('c', 'split', 2 + index % 3, f'round {index} Split')
        textedit_type('d', 'split')
    return source


def test_html_viewedit_keeps_accepting_clicks_across_repeated_mode_switches(browser, tmp_path):
    source = '<!DOCTYPE html><p>First line</p>\n<p id=example>Middle line</p>\n'
    item = mount_html_split(browser, tmp_path, source)
    _alternate_textedit_and_viewedit(browser, item, source, 'Middle line', 12)


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_shared_html_viewedit_keeps_accepting_clicks_across_repeated_mode_switches(
    browser, isolated_dev_server_factory, tmp_path, sandbox_events,
):
    server = isolated_dev_server_factory('html-viewedit-switches', tls=True, auth_bypass=False)
    server.paths.auth_config_path.write_text(browser_auth_yaml(), encoding='utf-8')
    path = server.paths.workspace_dir / 'switches.html'
    original = '<!DOCTYPE html><p>First line</p>\n<p id=example>Middle line</p>\n'
    path.write_text(original, encoding='utf-8')
    browser.get(server.base_url + '/login')
    browser.find_element(By.NAME, 'username').send_keys('keivenc')
    browser.find_element(By.NAME, 'password').send_keys('random-password')
    browser.find_element(By.CSS_SELECTOR, 'form[action="/login"] button[type="submit"]').click()
    WebDriverWait(browser, 15).until(lambda driver: driver.execute_script(
        "return !!window.YOmuxShare && typeof openFileEditorPane === 'function'"
    ))
    host_item = browser.execute_async_script("""
      const [path, done] = arguments;
      (async () => {
        const item = await openFileInEditor(path, 'switches.html', {viewMode: 'edit', userInitiated: true});
        await openFileEditorPane(path, {item});
        return item;
      })().then(done, error => done({error: String(error)}));
    """, str(path))
    assert isinstance(host_item, str), host_item
    created = _share_json(browser, '/api/share', {
        'guest': 'HtmlWriter', 'minutes': 5, 'limit': 1,
        'resources': [{'kind': 'file', 'path': str(path), 'writable': True, 'saved_content': original}],
    })
    assert created['status'] == 201, created
    lease = WebDriverLease.acquire(lambda: new_chrome_driver(profile_dir=tmp_path / 'html-guest'))
    guest = lease.driver
    try:
        guest.get(created['body']['url'])
        guest_wait = WebDriverWait(guest, 15)
        if not sandbox_events:
            guest_wait.until(lambda driver: driver.execute_script("return typeof htmlPreviewReceivesEvents === 'function'"))
            guest.execute_script("htmlPreviewReceivesEvents = () => false")
        _set_html_workspace_mode(guest, 'split')
        guest_item = guest_wait.until(lambda driver: driver.execute_script("""
          return [...panelNodes].find(([, panel]) => panel._shareConnection && panel._cmView &&
            panel.querySelector('.file-editor-html-preview')?._htmlPreviewDocument)?.[0] || null;
        """))
        wait_for_html_preview(guest, guest_item, '#example')
        _frame_identity_diagnostics(guest, guest_item, 'before-shared-mode-switches', enable=True)
        source = _alternate_textedit_and_viewedit(guest, guest_item, original, 'Middle line', 8)
        WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
            'return panelNodes.get(arguments[0])._cmView.state.doc.toString() === arguments[1]', host_item, source))
        text = source.split('<p id=example>')[1].split('</p>')[0]
        _frame_identity_diagnostics(browser, host_item, 'before-host-mode-switches', enable=True)
        source = _alternate_textedit_and_viewedit(browser, host_item, source, text, 8)
        guest_wait.until(lambda _: disk_bytes(path) == source.encode())
    finally:
        try:
            guest.get('about:blank')
        finally:
            result = lease.retire()
            browser.get('about:blank')
            assert result.proven_gone, result


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_html_viewedit_accepts_clicks_after_textedit_edits_the_footer(browser, tmp_path, sandbox_events):
    browser.set_window_size(1000, 850)
    viewport = browser.execute_script("return {width: innerWidth, height: innerHeight}")
    assert viewport["height"] >= 650, viewport
    source = _long_html_fixture()
    item = mount_html_split(browser, tmp_path, source, sandbox_events=sandbox_events)
    wait = WebDriverWait(browser, 8)
    selector = '.footer strong'
    # The source editor mounts separately from the preview frame and can finish after it.
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel?._cmView && !!htmlSplitPreviewFrame(panel)?.contentDocument.querySelector(arguments[1]);
    """, item, selector))
    browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView, at = view.state.doc.toString().indexOf('Oddd Orbit') + 2;
      view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
      view.focus();
      view.dispatch({selection: {anchor: at}});
    """, item)
    native_logical_key(browser, 'q')
    edited = source.replace('Oddd Orbit', 'Odqdd Orbit')
    wait.until(lambda driver: driver.execute_script("""
      const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0]));
      return frame?.contentDocument.querySelector(arguments[1])?.textContent.startsWith('Odqdd');
    """, item, selector))
    assert _editor_state(browser, item, selector)['source'] == edited
    _frame_identity_diagnostics(browser, item, 'footer-target-measurement', enable=True)
    for mode, target, offset in (('split', selector, 3), ('split', '.footer span + span', 4),
                                 ('preview', selector, 5), ('preview', '.footer span + span', 2)):
        if browser.execute_script('return fileEditorPanelMode(panelNodes.get(arguments[0]))', item) != mode:
            # The fixture page is taller than this window, and caret reveal can scroll it.
            browser.execute_script('document.scrollingElement.scrollTop = 0')
            _set_html_workspace_mode(browser, mode, item)
        browser.execute_script("""
          const frame = htmlSplitPreviewFrame(panelNodes.get(arguments[0])) ||
            panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
          const doc = frame?.contentDocument, element = doc?.querySelector(arguments[1]);
          if (element) {
            doc.scrollingElement.scrollTop += element.getBoundingClientRect().top - frame.clientHeight / 2;
            frame.scrollIntoView({block: 'center', inline: 'nearest'});
          }
        """, item, target)
        _click_frame(browser, item, target, offset)
        try:
            wait.until(lambda driver: _editor_state(driver, item, target)['offset'] == offset)
        except TimeoutException as error:
            raise AssertionError(f'{mode} {target}: ViewEdit ignored the click: {_viewedit_diagnostics(browser, item)}') from error


def test_html_textedit_typing_through_autosave_keeps_the_caret(browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('html-autosave-bottom', tls=True, auth_bypass=False)
    request.addfinalizer(lambda: browser.get('about:blank'))
    server.paths.auth_config_path.write_text(browser_auth_yaml(), encoding='utf-8')
    path = server.paths.workspace_dir / 'test.html'
    source = _long_html_fixture()
    path.write_text(source, encoding='utf-8')
    browser.get(server.base_url + '/login')
    browser.find_element(By.NAME, 'username').send_keys('keivenc')
    browser.find_element(By.NAME, 'password').send_keys('random-password')
    browser.find_element(By.CSS_SELECTOR, 'form[action="/login"] button[type="submit"]').click()
    wait = WebDriverWait(browser, 15)
    wait.until(lambda driver: driver.execute_script("return typeof openFileEditorPane === 'function'"))
    item = browser.execute_async_script("""
      const [path, done] = arguments;
      (async () => {
        const item = await openFileInEditor(path, 'test.html', {viewMode: 'split', userInitiated: true});
        await openFileEditorPane(path, {item});
        return item;
      })().then(done, error => done({error: String(error)}));
    """, str(path))
    assert isinstance(item, str), item
    wait.until(lambda driver: driver.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      return !!panel?._cmView && !!htmlSplitPreviewFrame(panel)?._htmlPreviewDocument?.querySelector('.footer strong');
    """, item))
    browser.execute_script("""
      fileEditorAutosaveDelaySeconds = 0.5;
      const view = panelNodes.get(arguments[0])._cmView, at = view.state.doc.toString().indexOf('Oddd Orbit') + 4;
      view.focus();
      view.dispatch({selection: {anchor: at}, scrollIntoView: true});
      window.__caretLog = [];
      const panel = panelNodes.get(arguments[0]);
      const sample = () => {
        const v = panel._cmView;
        window.__caretLog.push([v.state.selection.main.head, Math.round(v.scrollDOM.scrollTop), v.state.doc.length]);
        window.__caretTimer = requestAnimationFrame(sample);
      };
      sample();
    """, item)
    expected, start = source, source.index('Oddd Orbit') + 4
    for index, char in enumerate('qwertyuiop'):
        native_logical_key(browser, char)
        at = start + index
        expected = expected[:at] + char + expected[at:]
        wait.until(lambda _: disk_text(path) == expected)
    log = browser.execute_script('cancelAnimationFrame(window.__caretTimer); return window.__caretLog')
    lowest = min(head for head, _, _ in log)
    top = min(scroll for _, scroll, _ in log[5:])
    assert lowest > len(source) // 2 and top > 0, f'caret or scroll jumped: lowest head {lowest}, scroll {top}'


def test_html_viewedit_recovers_after_textedit_replaces_the_whole_text(browser, tmp_path):
    source = '<!DOCTYPE html><p id=example>Middle line</p>\n'
    item = mount_html_split(browser, tmp_path, source)
    _click_frame(browser, item, '#example', 2)
    WebDriverWait(browser, 5).until(lambda driver: _editor_state(driver, item, '#example')['offset'] == 2)
    browser.execute_script("""
      const view = panelNodes.get(arguments[0])._cmView, text = view.state.doc.toString();
      // A whole-document replacement with identical text, as a reload from the saved copy does.
      view.dispatch({changes: {from: 0, to: text.length, insert: text}});
    """, item)
    _click_frame(browser, item, '#example', 4)
    try:
        WebDriverWait(browser, 5).until(lambda driver: _editor_state(driver, item, '#example')['offset'] == 4)
    except TimeoutException as error:
        raise AssertionError(f'ViewEdit ignored the click: {_viewedit_diagnostics(browser, item)}') from error
    native_logical_key(browser, 'X')
    _wait_source(browser, item, '#example', source.replace('Middle', 'MiddXle'), 'MiddXle line', focused=True)


def test_html_preview_reuses_source_map_and_measures_anchor_geometry(browser, tmp_path):
    source = '<!DOCTYPE html>\n' + '\n'.join(f'<p id="row{index}">Line {index}</p>' for index in range(200))
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#row0')
    metrics = browser.execute_script(r"""
      const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
      const pane = fileEditorPanelPreviewPane(panel), view = panel._cmView;
      const proto = frame.contentWindow.Element.prototype;
      const parse = DOMParser.prototype.parseFromString, box = proto.getBoundingClientRect, rects = proto.getClientRects;
      let parses = 0, boxes = 0, visibility = 0;
      DOMParser.prototype.parseFromString = function(...args) { parses++; return parse.apply(this, args); };
      proto.getBoundingClientRect = function(...args) { boxes++; return box.apply(this, args); };
      proto.getClientRects = function(...args) { visibility++; return rects.apply(this, args); };
      try {
        frame._htmlSplitMap = null;
        const start = performance.now(), initial = htmlSplitSourceMap(panel, frame, htmlSourceMapInputBudgetMs);
        const coldMs = performance.now() - start, coldParses = parses;
        let retained = true;
        const warmStart = performance.now();
        for (let i = 0; i < 20; i++) {
          view.dispatch({selection: {anchor: i}});
          retained &&= htmlSplitSourceMap(panel, frame) === initial;
        }
        const warmMs = performance.now() - warmStart;
        view.dispatch({changes: {from: 0, insert: '<!-- preceding edit -->\n'}});
        retained &&= htmlSplitSourceMap(panel, frame) === initial;
        const warmParses = parses - coldParses;
        const geometryStart = performance.now(), scroller = previewEmbeddedScrollElement(frame);
        let anchors;
        for (let i = 0; i < 20; i++) anchors = previewScrollAnchors(pane, scroller);
        return {retained, coldParses, warmParses, coldMs, warmMs, boxes, visibility,
          geometryMs: performance.now() - geometryStart, records: initial.records.length,
          anchorCount: anchors.length, lines: anchors.map(anchor => anchor.line)};
      } finally {
        DOMParser.prototype.parseFromString = parse;
        proto.getBoundingClientRect = box;
        proto.getClientRects = rects;
      }
    """, item)
    assert metrics['retained'] and metrics['coldParses'] == 1 and metrics['warmParses'] == 0, metrics
    assert metrics['anchorCount'] >= 200, metrics
    assert metrics['lines'] == sorted(set(metrics['lines'])), metrics
    assert metrics['boxes'] > 0 and metrics['visibility'] > 0, metrics
    print('HTML source map and anchor measurements:', metrics)


def test_html_viewedit_flags_problems_for_copying(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<!DOCTYPE html><p id=example>Middle line</p>\n')
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      return panelNodes.get(arguments[0]).querySelector('[data-html-viewedit-status]')?.dataset.htmlVieweditStatus === 'ready';
    """, item))
    flagged = """
      const panel = panelNodes.get(arguments[0]);
      const trigger = panel.querySelector('[data-html-viewedit-info]');
      const list = panel.querySelector('[data-html-viewedit-problems]');
      return {red: trigger.hasAttribute('data-html-viewedit-problem'), hidden: list.hidden,
        text: list.querySelector('pre').textContent, copy: !!list.querySelector('button'),
        log: debugLogsTextForClipboard()};
    """
    clean = browser.execute_script(flagged, item)
    assert not clean['red'] and clean['hidden'], clean
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const frame = htmlSplitPreviewFrame(panel);
      // Break the link the way an unobserved document swap would.
      frame._htmlSourceSnapshot = null;
      panel._cmView.setState(panel._cmApi.EditorState.create({doc: panel._cmView.state.doc.toString() + ' ',
        extensions: []}));
      htmlSplitSourceMap(panel, frame);
    """, item)
    state = browser.execute_script(flagged, item)
    assert state['red'] and not state['hidden'] and state['copy'], state
    assert 'lost the link between the page and the source' in state['text'], state
    browser.execute_script("jsDebugLogsState.levels.add('warning')")
    assert 'lost the link between the page and the source' in browser.execute_script(flagged, item)['log']


def test_clean_editor_in_a_background_window_reloads_a_disk_change(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('editor-deferred-reload', tls=True, auth_bypass=False)
    request.addfinalizer(lambda: browser.get('about:blank'))
    server.paths.auth_config_path.write_text(browser_auth_yaml(), encoding='utf-8')
    path = server.paths.workspace_dir / 'shared.html'
    path.write_text('<p id=example>first</p>\n', encoding='utf-8')
    browser.get(server.base_url + '/login')
    browser.find_element(By.NAME, 'username').send_keys('keivenc')
    browser.find_element(By.NAME, 'password').send_keys('random-password')
    browser.find_element(By.CSS_SELECTOR, 'form[action="/login"] button[type="submit"]').click()
    wait = WebDriverWait(browser, 15)
    wait.until(lambda driver: driver.execute_script("return typeof openFileEditorPane === 'function'"))
    item = browser.execute_async_script("""
      const [path, done] = arguments;
      (async () => {
        const item = await openFileInEditor(path, 'shared.html', {viewMode: 'edit', userInitiated: true});
        await openFileEditorPane(path, {item});
        return item;
      })().then(done, error => done({error: String(error)}));
    """, str(path))
    assert isinstance(item, str), item
    wait.until(lambda driver: driver.execute_script('return !!panelNodes.get(arguments[0])?._cmView', item))
    # File change events only arrive for files the page has registered with the server.
    browser.execute_script('syncServerWatchRoots({immediate: true})')
    wait.until(lambda driver: driver.execute_script(
        'return clientEventTransportState.connected && serverWatchRootsState.registered'))
    # The editor keeps focus inside a browser window that is in the background, as when another
    # browser window is in front. A background window is not being edited, so the change loads.
    browser.execute_script('panelNodes.get(arguments[0])._cmView.focus(); document.hasFocus = () => false;', item)
    path.write_text('<p id=example>second</p>\n', encoding='utf-8')
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
        'return panelNodes.get(arguments[0])._cmView.state.doc.toString()', item) == '<p id=example>second</p>\n')


def _open_owner_editor(driver, server, path, *, sandbox_events=True):
    driver.get(server.base_url + '/login')
    driver.find_element(By.NAME, 'username').send_keys('keivenc')
    driver.find_element(By.NAME, 'password').send_keys('random-password')
    driver.find_element(By.CSS_SELECTOR, 'form[action="/login"] button[type="submit"]').click()
    WebDriverWait(driver, 15).until(lambda d: d.execute_script("return typeof openFileEditorPane === 'function'"))
    item = driver.execute_async_script("""
      const [path, name, sandboxEvents, done] = arguments;
      // WebKit does not pass iframe events through. The parent input bridge handles that path.
      if (!sandboxEvents) htmlPreviewReceivesEvents = () => false;
      (async () => {
        const item = await openFileInEditor(path, name, {viewMode: 'split', userInitiated: true});
        await openFileEditorPane(path, {item});
        return item;
      })().then(done, error => done({error: String(error)}));
    """, str(path), path.name, sandbox_events)
    assert isinstance(item, str), item
    return item


def _wait_live_sync(driver, item):
    WebDriverWait(driver, 15).until(lambda d: d.execute_script(
        'return !!panelNodes.get(arguments[0])?._shareConnection', item), 'owner tabs did not join live sync')


def test_owner_tabs_in_two_browsers_edit_the_same_file_live(browser, isolated_dev_server_factory, tmp_path):
    server = isolated_dev_server_factory('owner-live-sync', tls=True, auth_bypass=False)
    server.paths.auth_config_path.write_text(browser_auth_yaml(), encoding='utf-8')
    path = server.paths.workspace_dir / 'live.html'
    path.write_text('<p id=example>Middle line</p>\n', encoding='utf-8')

    def text(driver, item):
        return driver.execute_script('return panelNodes.get(arguments[0])._cmView.state.doc.toString()', item)

    def type_at(driver, item, needle, char):
        driver.execute_script("""
          const view = panelNodes.get(arguments[0])._cmView;
          view.focus();
          view.dispatch({selection: {anchor: view.state.doc.toString().indexOf(arguments[1]) + arguments[1].length}});
        """, item, needle)
        native_logical_key(driver, char)

    lease = WebDriverLease.acquire(lambda: new_chrome_driver(profile_dir=tmp_path / 'second-owner-browser'))
    other = lease.driver
    try:
        first = _open_owner_editor(browser, server, path)
        second = _open_owner_editor(other, server, path)
        for driver, item in ((browser, first), (other, second)):
            _wait_live_sync(driver, item)
        type_at(browser, first, 'Middle', 'X')
        WebDriverWait(other, 10).until(lambda d: text(d, second) == '<p id=example>MiddleX line</p>\n')
        type_at(other, second, 'line', 'Y')
        WebDriverWait(browser, 10).until(lambda d: text(d, first) == '<p id=example>MiddleX lineY</p>\n')
        WebDriverWait(browser, 10).until(lambda _: disk_text(path) == '<p id=example>MiddleX lineY</p>\n')
        # The edit also reaches the other browser's rendered page.
        _wait_source(other, second, '#example', '<p id=example>MiddleX lineY</p>\n', 'MiddleX lineY')
        # Like a share, each browser shows the other browser's caret, even for the same user.
        for driver, item in ((browser, first), (other, second)):
            WebDriverWait(driver, 10).until(lambda d: d.execute_script("""
              return [...panelNodes.get(arguments[0]).querySelectorAll('[data-share-caret-name]')]
                .some(caret => caret.dataset.shareCaretName === 'keivenc');
            """, item), 'the other browser caret is not shown')
        # ViewEdit stays editable in both live-synced tabs. Each tab waits for the other's edit first.
        for driver, item, offset, char, before, expected in (
            (other, second, 2, 'Z', 'MiddleX lineY', 'MiZddleX lineY'),
            (browser, first, 4, 'W', 'MiZddleX lineY', 'MiZdWdleX lineY')):
            _wait_source(driver, item, '#example', f'<p id=example>{before}</p>\n', before)
            _click_frame(driver, item, '#example', offset)
            try:
                _wait_caret(WebDriverWait(driver, 5), item, '#example', offset)
            except TimeoutException as error:
                raise AssertionError(f'ViewEdit ignored the click: {_viewedit_diagnostics(driver, item)}') from error
            native_logical_key(driver, char)
            _wait_source(driver, item, '#example', f'<p id=example>{expected}</p>\n', expected, focused=True)
    finally:
        try:
            other.get('about:blank')
        finally:
            result = lease.retire()
            browser.get('about:blank')
            assert result.proven_gone, result


@pytest.mark.parametrize('sandbox_events', [True, False], ids=['iframe-events', 'parent-input'])
def test_owner_viewedit_survives_other_browser_textedit_at_the_bottom(browser, isolated_dev_server_factory, tmp_path, sandbox_events):
    # Reported: A has a ViewEdit caret at the top. B edits the footer in TextEdit. A then ignored
    # clicks and drew B's caret at the top-left, although B stayed at the bottom.
    server = isolated_dev_server_factory('owner-live-sync-bottom', tls=True, auth_bypass=False)
    server.paths.auth_config_path.write_text(browser_auth_yaml(), encoding='utf-8')
    path = server.paths.workspace_dir / 'test.html'
    source = _long_html_fixture()
    path.write_text(source, encoding='utf-8')
    lease = WebDriverLease.acquire(lambda: new_chrome_driver(profile_dir=tmp_path / 'second-owner-browser'))
    other = lease.driver
    try:
        first = _open_owner_editor(browser, server, path, sandbox_events=sandbox_events)
        second = _open_owner_editor(other, server, path)
        for driver, item in ((browser, first), (other, second)):
            _wait_live_sync(driver, item)
        _click_frame(browser, first, '#page-title', 4)
        _wait_caret(WebDriverWait(browser, 5), first, '#page-title', 4)
        # B has not placed a caret, so its offset 0 is before <body> and has no place on A's page.
        assert not browser.execute_script("""
          return [...panelNodes.get(arguments[0]).querySelectorAll('.html-split-caret[data-share-caret-name]')]
            .some(marker => !marker.hidden);
        """, first), 'a caret outside <body> was drawn on the page'
        other.execute_script("""
          const view = panelNodes.get(arguments[0])._cmView, at = view.state.doc.toString().indexOf('Oddd Orbit') + 2;
          view.focus();
          view.dispatch({selection: {anchor: at}, scrollIntoView: true});
        """, second)
        native_logical_key(other, 'q')
        edited = source.replace('Oddd Orbit', 'Odqdd Orbit')
        WebDriverWait(browser, 10).until(lambda d: _editor_state(d, first, '.footer strong')['source'] == edited,
                                         'the footer edit did not reach the first browser')
        WebDriverWait(browser, 10).until(lambda d: _editor_state(d, first, '.footer strong')['text'].startswith('Odqdd'))
        # B's caret is in the footer. A shows it there, or hides it while the footer is out of view.
        caret = WebDriverWait(browser, 10).until(lambda d: d.execute_script("""
          const panel = panelNodes.get(arguments[0]), frame = htmlSplitPreviewFrame(panel);
          const marker = [...panel.querySelectorAll('.html-split-caret[data-share-caret-name]')].find(node => !node.hidden);
          const footer = frame.contentDocument.querySelector('.footer strong').getBoundingClientRect();
          const outer = frame.getBoundingClientRect(), pane = frame.parentElement.getBoundingClientRect();
          const visible = footer.bottom > 0 && footer.top < frame.clientHeight;
          if (!marker) return visible ? null : {hidden: true};
          const box = marker.getBoundingClientRect();
          return {hidden: false, top: box.top - outer.top, footerTop: footer.top, footerBottom: footer.bottom, visible};
        """, first), 'the other browser caret is missing')
        assert caret['hidden'] or caret['footerTop'] - 2 <= caret['top'] <= caret['footerBottom'], caret
        # A keeps editing in ViewEdit: its caret survives, and a new click still lands.
        native_logical_key(browser, 'x')
        typed = edited.replace('page-title">The Moss', 'page-title">The xMoss')
        _wait_source(browser, first, '#page-title', typed, 'The xMoss Moon Field Guide', focused=True)
        _click_frame(browser, first, '#page-title', 9)
        try:
            _wait_caret(WebDriverWait(browser, 5), first, '#page-title', 9)
        except TimeoutException as error:
            raise AssertionError(f'ViewEdit ignored the click: {_viewedit_diagnostics(browser, first)}') from error
        native_logical_key(browser, 'y')
        _wait_source(browser, first, '#page-title', typed.replace('page-title">The xMoss', 'page-title">The xMossy'), 'The xMossy Moon Field Guide', focused=True)
    finally:
        try:
            other.get('about:blank')
        finally:
            result = lease.retire()
            browser.get('about:blank')
            assert result.proven_gone, result


def test_html_viewedit_copy_details_records_clicks_and_map_health(browser, tmp_path):
    original = '<h1 id=heading>abcd</h1>'
    item = mount_html_split(browser, tmp_path, original)
    _click_frame(browser, item, '#heading', 2)
    _wait_caret(WebDriverWait(browser, 5), item, '#heading', 2)
    # Read while editing: opening the popover moves focus out of the page.
    details = browser.execute_script('return htmlViewEditDiagnostics(panelNodes.get(arguments[0]))', item)
    facts = json.loads(details.split('\n', 1)[1].split('\nProblems:', 1)[0])
    assert facts['map']['records'] > 0 and facts['page']['sameText'] and facts['editing']['hostConnected'], facts
    history = details.split('\nHistory:\n', 1)[1]
    assert 'page loaded' in history and 'click on text' in history and 'editing started' in history, history
    trigger = browser.find_element(By.CSS_SELECTOR, '[data-html-viewedit-info]')
    _cdp_click_point(browser, browser.execute_script("""
      const box = arguments[0].getBoundingClientRect(); return {x: box.left + box.width / 2, y: box.top + box.height / 2};
    """, trigger))
    assert browser.find_element(By.CSS_SELECTOR, '[data-html-viewedit-details]').is_displayed()


def test_html_viewedit_maps_a_page_that_an_extension_changed(browser, tmp_path):
    # Extensions can add, remove, or wrap elements on a same-origin page. Only the touched elements
    # may stop mapping; the rest of the page stays editable.
    original = ('<!doctype html><html><head><title>t</title></head><body><h1 id=heading>abcd</h1>'
                '<p id=gone>zz</p><p id=marked>one two</p><p id=after>efgh</p></body></html>')

    def change_like_an_extension(driver):
        driver.execute_script("""
          const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
          Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', {configurable: true, get: descriptor.get, set(value) {
            descriptor.set.call(this, String(value).replace('<head>', '<head><style data-extension></style>')
              .replace(/<p id=(?:"gone"|'gone'|gone)>zz<\\/p>/, '').replace('one two', 'one <mark>two</mark>')
              .replace('</body>', '<div data-extension>widget</div></body>'));
          }});
        """)

    item = mount_html_split(browser, tmp_path, original, before_mount=change_like_an_extension)
    for selector, offset, char, edited in (('#after', 2, 'x', 'efxgh'), ('#heading', 1, 'y', 'aybcd')):
        _click_frame(browser, item, selector, offset)
        try:
            _wait_caret(WebDriverWait(browser, 5), item, selector, offset)
        except (TimeoutException, AssertionError) as error:
            raise AssertionError(browser.execute_script('return htmlViewEditDiagnostics(panelNodes.get(arguments[0]))', item)) from error
        native_logical_key(browser, char)
        original = original.replace(edited.replace(char, '', 1), edited)
        _wait_source(browser, item, selector, original, edited, focused=True)
    details = browser.execute_script('return htmlViewEditDiagnostics(panelNodes.get(arguments[0]))', item)
    facts = json.loads(details.split('\n', 1)[1].split('\nProblems:', 1)[0])
    # Added: the style, the mark, the widget, and #marked whose own text the mark split. Missing: #gone, #marked.
    assert facts['map']['foreign'] == 4 and facts['map']['missing'] == 2, facts['map']
    assert 'page differs from the source' in details.split('\nHistory:\n', 1)[1], details


def test_html_split_picture_click_levels_its_source_line_with_the_picture(browser, tmp_path):
    markup = f'<img id=far alt="Far picture" width=40 height=30 src="{IMAGE_FORMATS[0][1]}" />'
    filler = ''.join(f'<p>Paragraph {index} keeps the picture far down the document.</p>\n' for index in range(80))
    source = f'{filler}<p id=holder>{markup}</p>\n{filler}'
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, '#far')
    # Scroll the rendered side with real wheel input: a script scroll is not user-owned, so the
    # split's pending source-to-preview reflection may legitimately replace it.
    wheel = browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      const frameRect = frame.getBoundingClientRect(), rect = frame._htmlPreviewDocument.querySelector('#far').getBoundingClientRect();
      return {x: frameRect.left + frameRect.width / 2, y: frameRect.top + frameRect.height / 2,
        deltaY: Math.round(rect.top - frameRect.height / 2)};
    """, item)
    browser.execute_cdp_cmd("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": wheel["x"], "y": wheel["y"], "deltaX": 0, "deltaY": wheel["deltaY"]})
    point = WebDriverWait(browser, 5).until(lambda driver: _frame_point(driver, item, '#far'))
    _cdp_click_point(browser, point)
    read = """
      const [item, needle] = arguments;
      const panel = panelNodes.get(item), view = panel?._cmView;
      const frame = panel?.querySelector('.file-editor-html-preview');
      const image = frame?._htmlPreviewDocument?.querySelector('#far');
      const index = view?.state.doc.toString().indexOf(needle);
      if (!view || !image || index < 0) return null;
      return {top: view.documentTop + view.lineBlockAt(index).top, lineHeight: view.defaultLineHeight,
        imageTop: frame.getBoundingClientRect().top + image.getBoundingClientRect().top,
        selection: [view.state.selection.main.from, view.state.selection.main.to], index};
    """

    def aligned(driver):
        state = driver.execute_script(read, item, markup)
        if not state or state['selection'][0] != state['index']:
            return False
        return state if abs(state['top'] - state['imageTop']) <= state['lineHeight'] else False

    try:
        WebDriverWait(browser, 5).until(aligned)
    except TimeoutException as error:
        raise AssertionError(browser.execute_script(read, item, markup)) from error


def test_html_viewedit_inline_svg_context_menu_downloads_its_markup(browser, tmp_path):
    art = '<svg class="card-art" width="58" height="58" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="red"></circle></svg>'
    item = mount_html_split(browser, tmp_path, f'<p id=intro>Intro</p>{art}')
    wait_for_html_preview(browser, item, 'svg.card-art')
    state = browser.execute_async_script("""
      const [item, done] = arguments;
      const frame = panelNodes.get(item).querySelector('.file-editor-html-preview');
      const svg = frame._htmlPreviewDocument.querySelector('svg.card-art'), rect = svg.getBoundingClientRect();
      const clicks = [], blobs = [];
      const realClick = HTMLAnchorElement.prototype.click, realCreate = URL.createObjectURL;
      HTMLAnchorElement.prototype.click = function () { clicks.push({href: this.href, download: this.download}); };
      URL.createObjectURL = blob => { blobs.push(blob); return realCreate.call(URL, blob); };
      svg.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + 2, clientY: rect.top + 2}));
      const menu = document.querySelector('.markdown-preview-context-menu');
      const label = menu?.querySelector('.context-menu-image-source')?.textContent || '';
      const items = [...(menu?.querySelectorAll('[role=menuitem]') || [])];
      items[0]?.click();
      HTMLAnchorElement.prototype.click = realClick;
      URL.createObjectURL = realCreate;
      (blobs[0] ? blobs[0].text() : Promise.resolve(''))
        .then(text => done({label, firstIsDownload: items[0]?.getAttribute('aria-label') === t('common.download'),
          download: clicks[0]?.download || '', text}), error => done({error: String(error)}));
    """, item)
    assert state.get('label') == 'card-art.svg' and state['firstIsDownload'] and state['download'] == 'card-art.svg', state
    root = ET.fromstring(state['text'])
    assert root.tag == '{http://www.w3.org/2000/svg}svg' and root.get('class') == 'card-art', root.attrib


def test_html_viewedit_svg_image_context_menu_embeds_the_file_markup(browser, tmp_path):
    item = mount_html_split(browser, tmp_path, '<p id=intro>Intro</p><img id=pic alt="Pixel" src="x.svg">')
    wait_for_html_preview(browser, item, '#pic')
    WebDriverWait(browser, 6).until(lambda driver: driver.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      return frame._htmlPreviewDocument.querySelector('#pic')?.naturalWidth > 0;
    """, item))
    labels = browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      const image = frame._htmlPreviewDocument.querySelector('#pic'), rect = image.getBoundingClientRect();
      image.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + 2, clientY: rect.top + 2}));
      const items = [...document.querySelectorAll('.markdown-preview-context-menu [role=menuitem]')];
      const embed = items.find(node => node.getAttribute('aria-label') === t('contextmenu.embedSvg'));
      embed?.click();
      return items.map(node => node === embed);
    """, item)
    assert labels.count(True) == 1, labels
    source = WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const value = panelNodes.get(arguments[0])._cmView.state.doc.toString();
      return value.includes('<img') ? false : value;
    """, item))
    prefix, embedded = source.split('</p>', 1)
    assert prefix == '<p id=intro>Intro', source
    assert ET.fromstring(embedded).tag.rsplit('}', 1)[-1] == 'svg', embedded


def _open_html_picture_size_dialog(browser, item, selector):
    """Right-click the rendered picture and choose Resize; return the dialog's fields once Width has focus."""
    labels = browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      const graphic = frame._htmlPreviewDocument.querySelector(arguments[1]), rect = graphic.getBoundingClientRect();
      graphic.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + 2, clientY: rect.top + 2}));
      const items = [...document.querySelectorAll('.markdown-preview-context-menu [role=menuitem]')];
      const resize = items.find(node => node.getAttribute('aria-label') === t('contextmenu.resizeImage'));
      resize?.click();
      return items.map(node => node === resize);
    """, item, selector)
    assert labels.count(True) == 1, labels
    return WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const dialog = document.querySelector('.picture-size-dialog');
      const field = name => dialog?.querySelector(`[data-dialog-field="${name}"]`);
      return dialog && document.activeElement === field('width') && {
        width: field('width').value, height: field('height').value,
        keepRatio: dialog.querySelector('[data-dialog-field="keepRatio"]').checked,
      };
    """))


def _picture_size_fields(browser):
    return browser.execute_script("""
      const dialog = document.querySelector('.picture-size-dialog');
      return dialog && {width: dialog.querySelector('[data-dialog-field="width"]').value,
        height: dialog.querySelector('[data-dialog-field="height"]').value};
    """)


def _wait_html_picture(browser, item, selector, source=None):
    """Wait until TextEdit holds *source* (when given) and the preview draws the picture; return its drawn size."""
    return WebDriverWait(browser, 6).until(lambda driver: driver.execute_script("""
      const [item, selector, source] = arguments, panel = panelNodes.get(item);
      if (source !== null && panel?._cmView?.state.doc.toString() !== source) return false;
      const frame = panel?.querySelector('.file-editor-html-preview');
      const graphic = frame?._htmlPreviewDocument?.querySelector(selector);
      if (!graphic || frame._htmlPreviewSource !== panel._cmView.state.doc.toString()) return false;
      if (graphic.tagName === 'IMG' && !(graphic.naturalWidth > 0)) return false;
      const rect = graphic.getBoundingClientRect();
      return rect.width > 0 && [Math.round(rect.width), Math.round(rect.height)];
    """, item, selector, source))


@pytest.mark.parametrize(('format_name', 'data_uri'), (*EDITOR_IMAGE_FORMATS, ('inline-svg', None)),
                         ids=[name for name, _ in (*EDITOR_IMAGE_FORMATS, ('inline-svg', None))])
def test_html_viewedit_picture_context_menu_resizes_with_aspect_ratio(browser, tmp_path, format_name, data_uri):
    inline = format_name == 'inline-svg'
    markup = INLINE_SVG.replace('<svg ', '<svg id="pic" ', 1) if inline else f'<img id="pic" alt="Pixel" src="{data_uri}">'
    item = mount_html_split(browser, tmp_path, f'<p id=intro>Intro</p>{markup}')
    wait_for_html_preview(browser, item, '#pic')
    assert _wait_html_picture(browser, item, '#pic') == [24, 16]
    assert _open_html_picture_size_dialog(browser, item, '#pic') == {'width': '24', 'height': '16', 'keepRatio': True}
    # An inline drawing without a viewBox has no size to go back to, so only a file picture offers Original size.
    assert browser.execute_script(
        "return Boolean(document.querySelector('.picture-size-dialog [data-dialog-action=\"original\"]'))") is not inline
    native_logical_text(browser, '48')
    assert _picture_size_fields(browser) == {'width': '48', 'height': '32'}
    native_logical_key(browser, 'Enter')
    # Only the size attributes change: an inline <svg> stays inline with the same children, and an <img>
    # keeps its src, with the new attributes after the existing ones.
    # The size is also written as the element's own style so page CSS cannot override it.
    style = 'style="width: 48px; height: 32px; max-width: none; max-height: none"'
    # A drawing without a viewBox gets one from its current size so the drawing itself scales.
    resized = (markup.replace(' width="24" height="16">', f' width="48" height="32" viewBox="0 0 24 16" {style}>', 1) if inline
               else markup.replace('>', f' width="48" height="32" {style}>', 1))
    assert _wait_html_picture(browser, item, '#pic', f'<p id=intro>Intro</p>{resized}') == [48, 32]
    if inline:
        before, after = ET.fromstring(markup), ET.fromstring(resized)
        assert [ET.tostring(child) for child in after] == [ET.tostring(child) for child in before]
        assert {**before.attrib, 'width': '48', 'height': '32', 'viewBox': '0 0 24 16',
                'style': 'width: 48px; height: 32px; max-width: none; max-height: none'} == after.attrib, after.attrib
    # Original size puts back the exact markup remembered at the first resize, viewBox and style removed.
    _open_html_picture_size_dialog(browser, item, '#pic')
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"original\"]').click()")
    assert _wait_html_picture(browser, item, '#pic', f'<p id=intro>Intro</p>{markup}') == [24, 16]


def test_html_viewedit_picture_size_unlinks_height_and_returns_to_original(browser, tmp_path):
    uri = IMAGE_FORMATS[0][1]
    item = mount_html_split(browser, tmp_path, f'<p id=intro>Intro</p><img id="pic" width=40 alt="Pixel" src="{uri}">')
    wait_for_html_preview(browser, item, '#pic')
    assert _wait_html_picture(browser, item, '#pic') == [40, 27]
    # A written width with no height prefills the height from the picture's shape.
    assert _open_html_picture_size_dialog(browser, item, '#pic') == {'width': '40', 'height': '27', 'keepRatio': True}
    browser.execute_script("""
      const dialog = document.querySelector('.picture-size-dialog');
      dialog.querySelector('[data-dialog-field="keepRatio"]').click();
      const height = dialog.querySelector('[data-dialog-field="height"]');
      height.focus();
      height.select();
    """)
    native_logical_text(browser, '50')
    assert _picture_size_fields(browser) == {'width': '40', 'height': '50'}
    native_logical_key(browser, 'Enter')
    sized = (f'<p id=intro>Intro</p><img id="pic" width="40" alt="Pixel" src="{uri}" height="50" '
             'style="width: 40px; height: 50px; max-width: none; max-height: none">')
    assert _wait_html_picture(browser, item, '#pic', sized) == [40, 50]
    _open_html_picture_size_dialog(browser, item, '#pic')
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"original\"]').click()")
    # Original size restores the exact markup from before the first resize, its written width included.
    original = f'<p id=intro>Intro</p><img id="pic" width=40 alt="Pixel" src="{uri}">'
    assert _wait_html_picture(browser, item, '#pic', original) == [40, 27]


@pytest.mark.parametrize('inline', [False, True], ids=['img', 'inline-svg'])
def test_html_viewedit_picture_resize_wins_over_page_css(browser, tmp_path, inline):
    # The page's own CSS sizes the picture (as test.html does for .hero-art); a chosen size must still show.
    picture = (INLINE_SVG.replace('<svg ', '<svg id="pic" viewBox="0 0 24 16" ', 1) if inline
               else f'<img id="pic" alt="Pixel" src="{IMAGE_FORMATS[0][1]}">')
    item = mount_html_split(browser, tmp_path, f'<style>#pic {{ width: 100%; max-height: 40px; }}</style><p id=intro>Intro</p>{picture}')
    wait_for_html_preview(browser, item, '#pic')
    _wait_html_picture(browser, item, '#pic')
    _open_html_picture_size_dialog(browser, item, '#pic')
    browser.execute_script("""
      const dialog = document.querySelector('.picture-size-dialog');
      dialog.querySelector('[data-dialog-field="keepRatio"]').click();
      for (const [name, value] of [['width', '120'], ['height', '80']]) {
        const field = dialog.querySelector(`[data-dialog-field="${name}"]`);
        field.value = value;
        field.dispatchEvent(new Event('input', {bubbles: true}));
      }
      dialog.querySelector('[data-dialog-action="apply"]').click();
    """)
    WebDriverWait(browser, 6).until(lambda driver: _wait_html_picture(driver, item, '#pic') == [120, 80])


@pytest.mark.parametrize('selector', ['#pic', '#drawing'])
def test_html_viewedit_read_only_picture_menu_has_no_resize(browser, tmp_path, selector):
    source = f'<p id=intro>Intro</p><img id="pic" alt="Pixel" src="x.svg">{INLINE_SVG.replace("<svg ", "<svg id=drawing ", 1)}'
    item = mount_html_split(browser, tmp_path, source)
    wait_for_html_preview(browser, item, selector)
    _wait_html_picture(browser, item, selector)
    labels = browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), frame = panel.querySelector('.file-editor-html-preview');
      fileEditorPanelState(panel).readOnly = true;
      const graphic = frame._htmlPreviewDocument.querySelector(arguments[1]), rect = graphic.getBoundingClientRect();
      graphic.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.left + 2, clientY: rect.top + 2}));
      const items = [...document.querySelectorAll('.markdown-preview-context-menu [role=menuitem]')];
      return items.map(node => [t('contextmenu.resizeImage'), t('common.download')].indexOf(node.getAttribute('aria-label')));
    """, item, selector)
    # Download stays available; Resize needs a writable document.
    assert labels.count(1) == 1 and labels.count(0) == 0, labels


def _html_tag_attributes(source, tag):
    """The attributes of the first *tag* in *source*, parsed (not text-matched)."""
    found = []

    class Collector(HTMLParser):
        def handle_starttag(self, name, attrs):
            if name == tag and not found:
                found.append(dict(attrs))

    Collector().feed(source)
    return found[0]


def _style_declarations(style):
    return dict(part.strip().split(': ', 1) for part in style.split(';') if part.strip())


def _enter_picture_size(browser, name, text, unit=None):
    """Type *text* into a picture size field like the user would; *unit* picks the px / % selector."""
    browser.execute_script("""
      const [name, text, unit] = arguments, dialog = document.querySelector('.picture-size-dialog');
      const field = dialog.querySelector(`[data-dialog-field="${name}"]`);
      if (unit) {
        const select = dialog.querySelector(`[data-dialog-field="${name}Unit"]`);
        select.value = unit;
        select.dispatchEvent(new Event('change', {bubbles: true}));
      }
      field.value = text;
      field.dispatchEvent(new Event('input', {bubbles: true}));
    """, name, text, unit)


def _picture_size_state(browser):
    return browser.execute_script("""
      const dialog = document.querySelector('.picture-size-dialog');
      const value = name => dialog.querySelector(`[data-dialog-field="${name}"]`).value;
      return {width: value('width'), widthUnit: value('widthUnit'), height: value('height'), heightUnit: value('heightUnit'),
        auto: t('contextmenu.imageSizeAuto')};
    """)


@pytest.mark.parametrize('how', ['selector', 'typed'])
@pytest.mark.parametrize('inline', [False, True], ids=['img', 'inline-svg'])
def test_html_viewedit_picture_resize_accepts_percent_width(browser, tmp_path, inline, how):
    picture = (INLINE_SVG.replace('<svg ', '<svg id="pic" ', 1) if inline
               else f'<img id="pic" alt="Pixel" src="{IMAGE_FORMATS[0][1]}">')
    markup = f'<div id=box style="width: 200px">{picture}</div>'
    item = mount_html_split(browser, tmp_path, markup)
    wait_for_html_preview(browser, item, '#pic')
    _wait_html_picture(browser, item, '#pic')
    _open_html_picture_size_dialog(browser, item, '#pic')
    if how == 'selector':
        _enter_picture_size(browser, 'width', '50', unit='%')
    else:
        _enter_picture_size(browser, 'width', '50%')
    # A percentage cannot become pixels, so Keep aspect ratio leaves the height to the picture's shape.
    state = _picture_size_state(browser)
    assert state == {'width': '50', 'widthUnit': '%', 'height': state['auto'], 'heightUnit': 'px', 'auto': state['auto']}, state
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"apply\"]').click()")
    source = WebDriverWait(browser, 6).until(lambda driver: driver.execute_script("""
      const value = panelNodes.get(arguments[0])._cmView.state.doc.toString();
      return value.includes('width="50%"') ? value : false;
    """, item))
    attributes = _html_tag_attributes(source, 'svg' if inline else 'img')
    assert attributes['width'] == '50%' and 'height' not in attributes, attributes
    assert _style_declarations(attributes['style']) == {
        'width': '50%', 'height': 'auto', 'max-width': 'none', 'max-height': 'none'}, attributes['style']
    # Half of the 200px container, whatever the picture's own size.
    drawn = _wait_html_picture(browser, item, '#pic', source)
    assert drawn[0] == 100, drawn
    # Original size restores the exact remembered source.
    _open_html_picture_size_dialog(browser, item, '#pic')
    assert _picture_size_state(browser)['widthUnit'] == '%'
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"original\"]').click()")
    _wait_html_picture(browser, item, '#pic', markup)


def test_html_viewedit_picture_resize_typed_pixel_unit_and_percent_height(browser, tmp_path):
    uri = IMAGE_FORMATS[0][1]
    item = mount_html_split(browser, tmp_path, f'<div id=box style="width: 200px"><img id="pic" alt="Pixel" src="{uri}"></div>')
    wait_for_html_preview(browser, item, '#pic')
    _wait_html_picture(browser, item, '#pic')
    _open_html_picture_size_dialog(browser, item, '#pic')
    # `48px` is pixels: the height follows in pixels exactly as with a bare number.
    _enter_picture_size(browser, 'width', '48px')
    assert _picture_size_state(browser) | {'auto': ''} == {
        'width': '48', 'widthUnit': 'px', 'height': '32', 'heightUnit': 'px', 'auto': ''}
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"apply\"]').click()")
    sized = f'<div id=box style="width: 200px"><img id="pic" alt="Pixel" src="{uri}" width="48" height="32" ' \
            'style="width: 48px; height: 32px; max-width: none; max-height: none"></div>'
    assert _wait_html_picture(browser, item, '#pic', sized) == [48, 32]
    # With Keep aspect ratio cleared, a pixel width and a percent height are written independently.
    _open_html_picture_size_dialog(browser, item, '#pic')
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-field=\"keepRatio\"]').click()")
    _enter_picture_size(browser, 'height', '25%')
    assert _picture_size_state(browser) | {'auto': ''} == {
        'width': '48', 'widthUnit': 'px', 'height': '25', 'heightUnit': '%', 'auto': ''}
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"apply\"]').click()")
    source = WebDriverWait(browser, 6).until(lambda driver: driver.execute_script("""
      const value = panelNodes.get(arguments[0])._cmView.state.doc.toString();
      return value.includes('height="25%"') ? value : false;
    """, item))
    attributes = _html_tag_attributes(source, 'img')
    assert (attributes['width'], attributes['height']) == ('48', '25%'), attributes
    assert _style_declarations(attributes['style'])['height'] == '25%', attributes['style']


def _html_picture_percent_state(browser, item):
    """The picture's drawn size beside the width of the container it sits in (the preview body)."""
    return browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      const frame = panel.querySelector('.file-editor-html-preview');
      const doc = frame._htmlPreviewDocument, graphic = doc.querySelector('#pic');
      const rect = graphic.getBoundingClientRect();
      const body = doc.body, cs = getComputedStyle(body);
      const container = body.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      return {width: rect.width, height: rect.height, container, source: panel._cmView.state.doc.toString()};
    """, item)


@pytest.mark.parametrize('how', ['attributes', 'style'])
@pytest.mark.parametrize('inline', [False, True], ids=['img', 'inline-svg'])
def test_html_viewedit_picture_percent_width_follows_pane_and_keeps_shape(browser, tmp_path, inline, how):
    uri = IMAGE_FORMATS[0][1]
    tag = '<svg id="pic" ' if inline else f'<img id="pic" alt="Pixel" src="{uri}" '
    sized = 'width="240" height="160"' if how == 'attributes' else 'style="width: 240px; height: 160px"'
    body = INLINE_SVG.split('>', 1)[1] if inline else ''
    svg_head = '<svg id="pic" xmlns="http://www.w3.org/2000/svg" '
    markup = f'{svg_head if inline else tag}{sized}>{body}' if inline else f'{tag}{sized}>'
    item = mount_html_split(browser, tmp_path, markup)
    wait_for_html_preview(browser, item, '#pic')
    _wait_html_picture(browser, item, '#pic')
    _open_html_picture_size_dialog(browser, item, '#pic')
    _enter_picture_size(browser, 'width', '50', unit='%')
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"apply\"]').click()")
    source = WebDriverWait(browser, 6).until(lambda driver: driver.execute_script("""
      const value = panelNodes.get(arguments[0])._cmView.state.doc.toString();
      return value.includes('50%') ? value : false;
    """, item))
    attributes = _html_tag_attributes(source, 'svg' if inline else 'img')
    assert attributes.get('width') == '50%' and 'height' not in attributes, attributes
    declared = _style_declarations(attributes['style'])
    assert declared['width'] == '50%' and declared['height'] == 'auto', attributes['style']
    if inline:
        assert attributes['viewbox'] == '0 0 240 160', attributes
    _wait_html_picture(browser, item, '#pic', source)

    def at_half(driver):
        state = _html_picture_percent_state(driver, item)
        return state if abs(state['width'] - state['container'] / 2) <= 1 else False
    state = WebDriverWait(browser, 6).until(at_half)
    assert abs(state['height'] - state['width'] * 160 / 240) <= 1, state
    # The share follows the pane: a different pane width gives a proportionally different picture.
    narrow = state['container']
    browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      frame.parentElement.style.width = `${Math.round(frame.getBoundingClientRect().width * 0.6)}px`;
    """, item)

    def followed(driver):
        now = _html_picture_percent_state(driver, item)
        return now if now['container'] < narrow - 20 and abs(now['width'] - now['container'] / 2) <= 1 else False
    after = WebDriverWait(browser, 6).until(followed)
    assert abs(after['height'] - after['width'] * 160 / 240) <= 1, after


@pytest.mark.parametrize('wrapper', [
    '<a href="https://example.com/">{}</a>',
    '<picture>{}</picture>',
    '<div style="display: flex">{}</div>',
    '<table style="width: 100%; border-spacing: 0"><tr><td style="padding: 0">{}</td></tr></table>',
    '<figure style="margin: 0">{}</figure>',
], ids=['link', 'picture', 'flex', 'table', 'figure'])
def test_html_viewedit_picture_percent_width_follows_pane_inside_wrappers(browser, tmp_path, wrapper):
    uri = IMAGE_FORMATS[0][1]
    item = mount_html_split(browser, tmp_path, wrapper.format(f'<img id="pic" alt="Pixel" src="{uri}" width="240" height="160">'))
    wait_for_html_preview(browser, item, '#pic')
    _wait_html_picture(browser, item, '#pic')
    _open_html_picture_size_dialog(browser, item, '#pic')
    _enter_picture_size(browser, 'width', '50', unit='%')
    browser.execute_script("document.querySelector('.picture-size-dialog [data-dialog-action=\"apply\"]').click()")
    WebDriverWait(browser, 6).until(lambda driver: driver.execute_script(
        "return panelNodes.get(arguments[0])._cmView.state.doc.toString().includes('50%')", item))

    def drawn(driver):
        state = _html_picture_percent_state(driver, item)
        return state if abs(state['width'] - state['container'] / 2) <= 1 else False
    state = WebDriverWait(browser, 6).until(drawn)
    assert abs(state['height'] - state['width'] * 160 / 240) <= 1, state
    browser.execute_script("""
      const frame = panelNodes.get(arguments[0]).querySelector('.file-editor-html-preview');
      frame.parentElement.style.width = `${Math.round(frame.getBoundingClientRect().width * 0.6)}px`;
    """, item)
    WebDriverWait(browser, 6).until(lambda driver: (now := _html_picture_percent_state(driver, item))['container'] < state['container'] - 20
                                    and abs(now['width'] - now['container'] / 2) <= 1)


def test_html_viewedit_picture_switching_px_to_percent_keeps_the_drawn_share(browser, tmp_path):
    uri = IMAGE_FORMATS[0][1]
    item = mount_html_split(browser, tmp_path, f'<div id=box style="width: 400px"><img id="pic" alt="Pixel" src="{uri}" width="200" height="100"></div>')
    wait_for_html_preview(browser, item, '#pic')
    _wait_html_picture(browser, item, '#pic')
    _open_html_picture_size_dialog(browser, item, '#pic')
    # Only the selector moves; the number stays. The dialog must show what that means for the picture.
    browser.execute_script("""
      const select = document.querySelector('.picture-size-dialog [data-dialog-field="widthUnit"]');
      select.value = '%';
      select.dispatchEvent(new Event('change', {bubbles: true}));
    """)
    state = _picture_size_state(browser)
    assert (state['width'], state['widthUnit'], state['height']) == ('50', '%', state['auto']), state
    # Back to pixels gives the drawn size again.
    browser.execute_script("""
      const select = document.querySelector('.picture-size-dialog [data-dialog-field="widthUnit"]');
      select.value = 'px';
      select.dispatchEvent(new Event('change', {bubbles: true}));
    """)
    assert _picture_size_state(browser)['width'] == '200'


_OPEN_FILE_RECOVERY_STATE = """
  const panel = panelNodes.get(arguments[0]), state = fileEditorPanelState(panel);
  return {status: panel.querySelector('.file-editor-status-message')?.textContent || '',
    externalError: Boolean(state?.externalError),
    viewEdit: fileEditorPanelPreviewPane(panel)?.querySelector('[data-html-viewedit-status]')?.dataset.htmlVieweditStatus || null};
"""


def _block_browser_requests(browser, patterns):
    # A failed DNS lookup or a dropped VPN: the browser still reports itself online, and each
    # matching request fails before it reaches the server.
    browser.execute_cdp_cmd('Network.enable', {})
    browser.execute_cdp_cmd('Network.setBlockedURLs', {'urls': list(patterns)})


def test_html_file_check_that_failed_on_the_network_recovers_without_reload(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('html-file-check-network')
    request.addfinalizer(lambda: browser.get('about:blank'))
    request.addfinalizer(lambda: _block_browser_requests(browser, []))
    original = '<h1 id=heading>abcd</h1>'
    path = server.paths.home_dir / 'outage.html'
    path.write_text(original, encoding='utf-8')
    item = _open_relocation_editor(browser, server, path, view_mode='split')
    wait = WebDriverWait(browser, 30)
    wait.until(lambda driver: driver.execute_script(_OPEN_FILE_RECOVERY_STATE, item)['viewEdit'] == 'ready')

    # One gate run saw the request fail but never saw the warning, and 32 reruns never repeated it.
    # Record each status check and status-line change, so a repeat shows whether the check was
    # dropped as superseded or the warning was shown and then cleared by another refresh.
    browser.execute_script("""
      const panel = panelNodes.get(arguments[0]), trail = window.__fileCheckTrail = [];
      const uncached = fetchFileEntryStatusUncached;
      fetchFileEntryStatusUncached = async normalized => {
        const result = await uncached(normalized);
        trail.push({check: {superseded: !!result.superseded, network: !!result.network, entry: !!result.entry}});
        return result;
      };
      const status = panel.querySelector('.file-editor-status-message');
      new MutationObserver(() => trail.push({status: status.textContent}))
        .observe(status, {subtree: true, childList: true, characterData: true});
    """, item)

    # A change event or a reconnect asks for the file's status while the request cannot get through.
    _block_browser_requests(browser, ['*/api/fs/info*'])
    browser.execute_script('void refreshOpenFilesIfChanged({paths: [arguments[0]], fresh: true})', str(path))
    try:
        wait.until(lambda driver: driver.execute_script(_OPEN_FILE_RECOVERY_STATE, item)['status']
                   == 'unable to load disk version: failed to load file')
    except TimeoutException:
        raise AssertionError(f"no warning; trail {browser.execute_script('return window.__fileCheckTrail')}; "
                             f'now {browser.execute_script(_OPEN_FILE_RECOVERY_STATE, item)}') from None

    # The file never changes, so no change event follows. The server's next ping must clear the warning.
    _block_browser_requests(browser, [])
    wait.until(lambda driver: driver.execute_script(_OPEN_FILE_RECOVERY_STATE, item) == {
        'status': f'{len(original)} characters', 'externalError': False, 'viewEdit': 'ready'})
    _click_frame(browser, item, '#heading', 2)
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#heading', original.replace('abcd', 'abxcd'), 'abxcd', focused=True)

    failures = browser.execute_script('return jsDebugEvents.filter(event => event.type === "api" && event.deliveryOutcome === "failed")')
    assert failures and all(urlsplit(event['url']).path == '/api/fs/info' and event['error'] == 'Failed to fetch'
                            for event in failures), failures
    acknowledge_and_consume_only_expected_js_debug_failures(browser, failures)


def test_html_viewedit_that_gave_up_loading_its_editor_retries_once_the_server_answers(
        browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('html-viewedit-gave-up')
    request.addfinalizer(lambda: browser.get('about:blank'))
    original = '<h1 id=heading>abcd</h1>'
    path = server.paths.home_dir / 'gave-up.html'
    path.write_text(original, encoding='utf-8')
    item = _open_relocation_editor(browser, server, path, view_mode='split')
    wait = WebDriverWait(browser, 30)
    wait.until(lambda driver: driver.execute_script(_OPEN_FILE_RECOVERY_STATE, item)['viewEdit'] == 'ready')

    # The editor's setup fails and its quick retries are already spent, as during a long outage.
    browser.execute_script("""
      htmlViewEditLoadRetryDelaysMs.length = 0;
      const load = loadCodeMirrorApi;
      loadCodeMirrorApi = () => {
        loadCodeMirrorApi = load;
        return Promise.reject(new Error('editor bundle request failed'));
      };
      const panel = panelNodes.get(arguments[0]);
      destroyCodeMirrorPanel(panel);
      retryHtmlViewEditLoad(panel, fileEditorPanelPreviewPane(panel));
    """, item)
    wait.until(lambda driver: driver.execute_script(_OPEN_FILE_RECOVERY_STATE, item)['viewEdit'] == 'unavailable')
    # The status line is replaced by the next render, so the reason must survive elsewhere:
    # in the ViewEdit details copy and in the server log that YO!Stats > Logs reads.
    details = browser.execute_script('return htmlViewEditDiagnostics(panelNodes.get(arguments[0]))', item)
    assert '"message": "editor bundle request failed"' in details and 'editor setup failed' in details, details

    def editor_reports(_):
        _status, _headers, body = server.request('/api/logs')
        return [entry for entry in json.loads(body)['logs'] if entry.get('source') == 'browser']
    reports = wait.until(editor_reports)
    assert [(entry['level'], entry['category']) for entry in reports] == [('error', 'editor')], reports
    assert reports[0]['message'].startswith(f'editor bundle request failed\nTextEdit could not start for {path};'), reports

    # No Retry click and no reload: the server's next ping proves it answers, and editing returns.
    wait.until(lambda driver: driver.execute_script(_OPEN_FILE_RECOVERY_STATE, item)['viewEdit'] == 'ready')
    _click_frame(browser, item, '#heading', 2)
    native_logical_key(browser, 'x')
    _wait_source(browser, item, '#heading', original.replace('abcd', 'abxcd'), 'abxcd', focused=True)
