# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""A Markdown ViewEdit change that cannot be written into the shared Markdown is undone everywhere.

ViewEdit maps each change into TextEdit's Markdown. When that mapping fails, ViewEdit, ProseMirror's
state, TextEdit and the file on disk must all still hold the document as it was before the change.
No real edit fails to map today, so the tests make the Markdown parser reject the one candidate
document the change would produce, then drive the change with real pointer input.
"""

import base64

import pytest
from tests.browser_helpers.browser_layout import WebDriverWait

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401
from tests.browser_helpers.native_pointer import cdp_drag_hold, cdp_release
from tests.browser_helpers.image_cases import PNG

pytestmark = pytest.mark.browser

SNAPSHOT = """
const panel = panelNodes.get(arguments[0]), view = panel._pmView, state = fileEditorPanelState(panel);
return {
  viewText: view.dom.innerText,
  checkboxes: [...view.dom.querySelectorAll('input[type=checkbox]')].map(box => box.checked),
  pictures: [...view.dom.querySelectorAll('img.prosemirror-image')].map(image => image.parentElement.textContent.slice(0, 24)),
  proseMirrorDoc: JSON.stringify(view.state.doc.toJSON()),
  textEdit: panel._cmView.state.doc.toString(),
  content: state.content,
  dirty: state.dirty,
};
"""

# Every candidate document the change would produce is rejected by the parser; the unchanged document is not.
# Anything may rewrite the status line later (a file-watch refresh does), so record what it showed.
WATCH_STATUS = """
const panel = panelNodes.get(arguments[0]), line = panel.querySelector('.file-editor-status-panel');
window.__statusLog = [];
new MutationObserver(() => window.__statusLog.push({
  message: line.querySelector('.file-editor-status-message').textContent, level: line.dataset.level || ''}))
  .observe(line, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-level']});
"""

REJECT_CANDIDATES = """
const [item, pattern] = arguments;
const panel = panelNodes.get(item), parser = panel._pmParser, parse = parser.parse;
parser.parse = function(source, environment) {
  if (new RegExp(pattern).test(source)) throw new Error('candidate rejected by the test');
  return parse.call(this, source, environment);
};
// The mapping path is the one a shared ViewEdit session uses for every change.
// The host's Share poll would see no real session for this file and end the stand-in one, sending the
// change down the unshared path; a poll whose request number is below the rendered one stops early.
window.__savedShareManagerRendered = shareManagerRendered;
shareManagerRendered = Number.MAX_SAFE_INTEGER;
fileEditorPanelState(panel)._shareActive = true;
panel._shareConnection = {pending: () => 0, refreshPresence() {}, stop() {}, flush: async () => []};
refreshSharedProseMirrorAccess(panel);
"""


def _reject_candidates(browser, request, item, pattern):
    browser.execute_script(WATCH_STATUS, item)
    browser.execute_script(REJECT_CANDIDATES, item, pattern)
    # The stand-in share connection must not outlive the test, or leaving the page would try to use it.
    request.addfinalizer(lambda: browser.execute_script("""
      const panel = panelNodes.get(arguments[0]);
      if (!panel) return;
      fileEditorPanelState(panel)._shareActive = false;
      panel._shareConnection = null;
      shareManagerRendered = window.__savedShareManagerRendered ?? 0;""", item))


def _open(browser, server, request, tmp_path, name, source):
    workspace = tmp_path / 'ws'
    workspace.mkdir(exist_ok=True)
    document = workspace / name
    document.write_text(source, encoding='utf-8')
    request.addfinalizer(lambda: browser.get('about:blank'))
    browser.get(server.base_url)
    WebDriverWait(browser, 20).until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileInEditor === 'function' && Boolean(document.querySelector('#grid'))"))
    item = browser.execute_async_script("""
      const [path, done] = arguments;
      (async () => {
        setTabberMode('advanced');
        const item = await openFileInEditor(path, {name: basenameOf(path)}, {viewMode: 'split', userInitiated: true});
        const slots = emptyLayoutSlots();
        slots[layoutTreeKey] = leafNode('left');
        slots.left = paneStateWithTabs([item], item);
        applyLayoutSlots(slots, {focusSession: item, prune: false});
        return item;
      })().then(done, error => done({error: String(error?.stack || error)}));
    """, str(document))
    assert isinstance(item, str), item
    WebDriverWait(browser, 15).until(lambda driver: driver.execute_script(
        'const panel = panelNodes.get(arguments[0]); return Boolean(panel?._pmView && panel?._cmView)', item))
    return item, document


def _assert_undone(browser, item, document, source, before):
    """ViewEdit, ProseMirror, TextEdit and the file all hold the unchanged document, and the user was told."""
    # The rejected change is handled when the status line first turns to a warning.
    WebDriverWait(browser, 8).until(
        lambda driver: any(entry['level'] == 'warn' for entry in driver.execute_script('return window.__statusLog')))
    after = browser.execute_script(SNAPSHOT, item)
    for field in ('viewText', 'checkboxes', 'pictures', 'proseMirrorDoc'):
        assert after[field] == before[field], f'ViewEdit {field} changed: {before[field]!r} -> {after[field]!r}'
    assert after['textEdit'] == source and after['content'] == source, after
    assert after['dirty'] is False, after
    assert document.read_text(encoding='utf-8') == source
    # The user was told, in the translated message rather than the key.
    undone = browser.execute_script("return t('editor.changeUndone')")
    assert undone != 'editor.changeUndone'
    assert {'message': undone, 'level': 'warn'} in browser.execute_script('return window.__statusLog')


def test_task_checkbox_change_that_cannot_be_mapped_is_undone_in_viewedit_and_textedit(
        browser, isolated_dev_server_factory, tmp_path, request):
    # The checkbox flips its own DOM and ProseMirror ignores that mutation, so only an explicit repaint restores it.
    source = '- [ ] one\n- [ ] two\n'
    server = isolated_dev_server_factory('failed-mapping-checkbox')
    item, document = _open(browser, server, request, tmp_path, 'tasks.md', source)
    before = browser.execute_script(SNAPSHOT, item)
    assert before['checkboxes'] == [False, False], before
    _reject_candidates(browser, request, item, r'\[x\]')
    browser.execute_script("panelNodes.get(arguments[0])._pmView.dom.querySelector('input[type=checkbox]').click()", item)
    _assert_undone(browser, item, document, source, before)


def test_picture_move_that_cannot_be_mapped_leaves_the_picture_where_it_was(
        browser, isolated_dev_server_factory, tmp_path, request):
    server = isolated_dev_server_factory('failed-mapping-move')
    picture = tmp_path / 'ws' / 'pics' / 'diagram.png'
    picture.parent.mkdir(parents=True)
    picture.write_bytes(base64.b64decode(PNG.split(',', 1)[1]))
    source = 'Before ![diagram](pics/diagram.png) after.\n\nTarget text here.'
    item, document = _open(browser, server, request, tmp_path, 'move.md', source)
    points = WebDriverWait(browser, 15).until(lambda driver: driver.execute_script("""
      const view = panelNodes.get(arguments[0])._pmView, image = view.dom.querySelector('img.prosemirror-image');
      const target = [...view.dom.querySelectorAll('p')].find(node => node.textContent.startsWith('Target')).firstChild;
      if (!(image?.naturalWidth > 0)) return false;
      const range = document.createRange();
      range.setStart(target, 6);
      range.collapse(true);
      const from = image.getBoundingClientRect(), to = range.getBoundingClientRect();
      return {start: {x: from.left + from.width / 2, y: from.top + from.height / 2}, end: {x: to.left, y: (to.top + to.bottom) / 2}};
    """, item))
    before = browser.execute_script(SNAPSHOT, item)
    assert len(before['pictures']) == 1, before
    # A move out of the first paragraph leaves "Before  after." behind; the unchanged document never has two spaces.
    _reject_candidates(browser, request, item, r'Before  after\.')
    cdp_drag_hold(browser, points['start'], points['end'], steps=12)
    cdp_release(browser, points['end'])
    _assert_undone(browser, item, document, source, before)
    assert picture.read_bytes() == base64.b64decode(PNG.split(',', 1)[1])
