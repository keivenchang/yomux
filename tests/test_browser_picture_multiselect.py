# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Several pictures can be selected in ViewEdit and acted on together, as in Finder and document editors.

Every case runs in Markdown and HTML, each in ViewEdit-only and Split. Gestures are real Chromium
pointer and key input sent through CDP against a live isolated server. Each case asserts, straight
after the action and again once it settles: the document (and TextEdit in Split), the pictures
ViewEdit shows, which pictures are selected, the file on disk after a save, and that one Undo puts
everything back.
"""

import base64
import os
from contextlib import contextmanager

import pytest
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.support.ui import WebDriverWait

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.browser_helpers.image_cases import GIF, JPEG, PNG, WEBP
from tests.browser_helpers.native_keyboard import native_editor_modifier, native_logical_key
from tests.browser_helpers.native_pointer import CdpDragSpy, cdp_drag_hold, cdp_release, settle_native_frames
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401


pytestmark = pytest.mark.browser


def _bytes(uri):
    return base64.b64decode(uri.split(',', 1)[1])


# Four pictures of four formats, named p1..p4 after the files that hold them.
PICTURES = (('p1', 'png', _bytes(PNG)), ('p2', 'gif', _bytes(GIF)), ('p3', 'jpg', _bytes(JPEG)), ('p4', 'webp', _bytes(WEBP)))
NAMES = tuple(f'{alt}.{extension}' for alt, extension, _ in PICTURES)
CELLS = [pytest.param(fmt, mode, id=f'{fmt}-{mode}') for fmt in ('md', 'html') for mode in ('preview', 'split')]
MODIFIER_BITS = {'': 0, 'alt': 1, 'ctrl': 2, 'meta': 4, 'shift': 8}


def _reference(fmt, index, folder):
    """The reference an insertion writes for a picture file: Markdown alike, HTML with src before alt."""
    alt = PICTURES[index][0]
    src = f'{folder}{NAMES[index]}'
    return f'![{alt}]({src})' if fmt == 'md' else f'<img src="{src}" alt="{alt}">'


def _markup(fmt, index, folder='pics/'):
    alt, extension, _ = PICTURES[index]
    src = f'{folder}{alt}.{extension}'
    return f'![{alt}]({src})' if fmt == 'md' else f'<img alt="{alt}" src="{src}">'


def _document(fmt, slots, inserted=''):
    """The test document with *slots* (one string per picture position) and *inserted* after "Target"."""
    first = f'Before {slots[0]} one {slots[1]} two {slots[2]} three {slots[3]} after.'
    if fmt == 'md':
        return f'{first}\n\nTarget{inserted} text here.'
    return f'<p id=first>{first}</p><p id=second>Target{inserted} text here.</p>'


def _original(fmt):
    return _document(fmt, [_markup(fmt, index) for index in range(4)])


def _without(fmt, removed, replacement=''):
    """The original document with the pictures at *removed* gone; *replacement* takes the first one's place."""
    slots = [_markup(fmt, index) for index in range(4)]
    for position, index in enumerate(sorted(removed)):
        slots[index] = replacement if position == 0 else ''
    return _document(fmt, slots)


PAGE_HELPERS = r"""
window.__pms = {
  describe(node) {
    if (!node) return '<none>';
    const name = node.tagName ? node.tagName.toLowerCase() : node.nodeName;
    return `${name}${node.id ? '#' + node.id : ''}${node.classList?.length ? '.' + [...node.classList].join('.') : ''}`;
  },
  frame(item) {
    const frame = panelNodes.get(item)?.querySelector('.file-editor-html-preview');
    return frame && frame._htmlPreviewDocument && frame._htmlPreviewDocument === frame.contentDocument ? frame : null;
  },
  nodes(item, fmt) {
    const panel = panelNodes.get(item);
    return fmt === 'md'
      ? [...(panel?._pmView?.dom.querySelectorAll('img.prosemirror-image') || [])]
      : [...(this.frame(item)?._htmlPreviewDocument?.querySelectorAll('body img') || [])];
  },
  ready(item, fmt, mode) {
    const panel = panelNodes.get(item);
    if (!panel) return {why: 'no panel'};
    if (fileEditorPanelMode(panel) !== mode) return {why: 'mode', actual: fileEditorPanelMode(panel)};
    if (mode === 'split' && !panel._cmView) return {why: 'no TextEdit in Split'};
    if (fmt === 'md' && !panel._pmView) return {why: 'no ViewEdit'};
    if (fmt === 'html') {
      const frame = this.frame(item);
      if (!frame || !frame._disposeHtmlViewEditDrop || !frame._htmlViewEditHistory) return {why: 'HTML ViewEdit not installed'};
    }
    return {ok: true};
  },
  // Every picture the editor shows with the page point of its centre; ok once all of them rendered and can be hit.
  pictures(item, fmt, expected) {
    const nodes = this.nodes(item, fmt);
    if (nodes.length !== expected) return {why: 'picture count', count: nodes.length};
    const frame = fmt === 'html' ? this.frame(item) : null, outer = frame?.getBoundingClientRect();
    const points = [];
    for (const node of nodes) {
      if (!(node.naturalWidth > 0)) return {why: 'picture not decoded', alt: node.getAttribute('alt')};
      const rect = node.getBoundingClientRect();
      const x = (outer ? outer.left : 0) + rect.left + rect.width / 2, y = (outer ? outer.top : 0) + rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (frame ? hit !== frame : hit !== node) return {why: 'picture occluded', alt: node.getAttribute('alt'), hit: this.describe(hit)};
      points.push({alt: node.getAttribute('alt'), x, y});
    }
    return {ok: true, points};
  },
  selection(item, fmt) {
    return this.nodes(item, fmt).map(node => ({
      alt: node.getAttribute('alt'), selected: node.hasAttribute('data-picture-selected'),
      outline: node.ownerDocument.defaultView.getComputedStyle(node).outlineStyle,
      width: node.getAttribute('width'),
    }));
  },
  pmSelected(item) {
    const panel = panelNodes.get(item);
    return panel?._pmView ? prosemirrorSelectedPictures(panel).length : null;
  },
  textSelection(item, fmt) {
    const panel = panelNodes.get(item);
    if (fmt === 'md') {
      const selection = panel._pmView.state.selection;
      return {from: selection.from, to: selection.to, node: Boolean(selection.node)};
    }
    // The preview's own text selection: TextEdit only follows the caret end of it.
    const selected = this.frame(item)._htmlPreviewDocument.getSelection();
    return {from: 0, to: selected.toString().length, node: false};
  },
  content(item) {
    const panel = panelNodes.get(item), state = panel && fileEditorPanelState(panel);
    return {content: state?.content ?? null, text: panel?._cmView ? panel._cmView.state.doc.toString() : null};
  },
  // The landing point just after "Target" in the second paragraph.
  textPoint(item, fmt, offset) {
    const panel = panelNodes.get(item);
    const firstText = element => element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    if (fmt === 'md') {
      const paragraph = [...(panel?._pmView?.dom.querySelectorAll('p') || [])].find(node => node.textContent.startsWith('Target'));
      const text = paragraph && firstText(paragraph);
      if (!text) return {why: 'no target paragraph'};
      const range = document.createRange();
      range.setStart(text, offset); range.collapse(true);
      const rect = range.getBoundingClientRect(), x = rect.left, y = (rect.top + rect.bottom) / 2;
      return paragraph.contains(document.elementFromPoint(x, y)) ? {ok: true, x, y} : {why: 'target occluded'};
    }
    const frame = this.frame(item), doc = frame?._htmlPreviewDocument;
    const paragraph = doc?.querySelector('#second'), text = paragraph && firstText(paragraph);
    if (!text) return {why: 'no target paragraph'};
    const range = doc.createRange();
    range.setStart(text, offset); range.collapse(true);
    const rect = range.getBoundingClientRect(), outer = frame.getBoundingClientRect();
    const x = rect.left + 0.2, y = (rect.top + rect.bottom) / 2;
    if (document.elementFromPoint(outer.left + x, outer.top + y) !== frame) return {why: 'frame occluded'};
    return {ok: true, x: outer.left + x, y: outer.top + y};
  },
  // A landing point in TextEdit: *delta* characters after the first *needle* in its source text.
  textEditorPoint(item, needle, delta) {
    const view = panelNodes.get(item)?._cmView;
    if (!view) return {why: 'no TextEdit'};
    const index = view.state.doc.toString().indexOf(needle);
    if (index < 0) return {why: 'no needle in TextEdit'};
    const rect = view.coordsAtPos(index + delta);
    if (!rect) return {why: 'target not on screen'};
    const x = rect.left, y = (rect.top + rect.bottom) / 2;
    return view.dom.contains(document.elementFromPoint(x, y)) ? {ok: true, x, y} : {why: 'TextEdit occluded'};
  },
  focusTextEdit(item) {
    const view = panelNodes.get(item)?._cmView;
    if (!view) return {why: 'no TextEdit'};
    view.focus();
    return view.hasFocus ? {ok: true} : {why: 'TextEdit not focused'};
  },
  visibleRow(path) {
    return [...document.querySelectorAll('.file-tree-row[data-path]')]
      .find(node => node.dataset.path === path && node.getBoundingClientRect().width > 0) || null;
  },
  row(path) {
    const row = this.visibleRow(path);
    if (!row) return {why: 'no Finder row'};
    const rect = row.getBoundingClientRect(), x = rect.left + Math.min(60, rect.width / 2), y = rect.top + rect.height / 2;
    return row.contains(document.elementFromPoint(x, y)) ? {ok: true, x, y} : {why: 'Finder row occluded'};
  },
  held() {
    const caret = document.querySelector('.file-editor-drop-caret');
    return {active: Boolean(fileEditorImageMoveState.active), caretShown: Boolean(caret && !caret.hidden),
      caretLeft: caret ? parseFloat(caret.style.left) : null};
  },
  recordDownloads() {
    window.__pmsDownloads = [];
    if (window.__pmsDownloadsHooked) return;
    window.__pmsDownloadsHooked = true;
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      if (this.hasAttribute('download')) window.__pmsDownloads.push(this.download);
      else click.call(this);
    };
  },
  recordStatus() {
    window.__pmsStatus = [];
    if (window.__pmsStatusHooked) return;
    window.__pmsStatusHooked = true;
    const original = window.statusErr;
    window.statusErr = html => { window.__pmsStatus.push(String(html)); return original(html); };
  },
  answerSaveAs() {
    window.__pmsPrompts = [];
    if (window.__pmsObserver) return;
    window.__pmsObserver = new MutationObserver(() => {
      const dialog = document.querySelector('.finder-save-as-dialog:not([data-test-answered])');
      if (!dialog) return;
      dialog.dataset.testAnswered = 'true';
      window.__pmsPrompts.push(dialog.querySelector('[data-dialog-field="name"]').value);
      dialog.querySelector('[data-dialog-action="save"]').click();
    });
    window.__pmsObserver.observe(document.body, {childList: true, subtree: true});
  },
  // A synthetic clipboard event on the editor, carrying (and filling) one shared DataTransfer.
  clipboard(item, fmt, type, payload) {
    const panel = panelNodes.get(item);
    const target = fmt === 'md' ? panel._pmView.dom : this.frame(item)._htmlPreviewDocument.body;
    const view = target.ownerDocument.defaultView;
    window.__pmsClipboard ||= new view.DataTransfer();
    if (payload) for (const [key, value] of Object.entries(payload)) window.__pmsClipboard.setData(key, value);
    const event = new view.ClipboardEvent(type, {clipboardData: window.__pmsClipboard, bubbles: true, cancelable: true});
    target.dispatchEvent(event);
    const data = {};
    for (const key of window.__pmsClipboard.types) data[key] = window.__pmsClipboard.getData(key);
    return {prevented: event.defaultPrevented, data};
  },
};
return true;
"""


def _probe(browser, name, *args, timeout=15):
    last = None

    def ready(driver):
        nonlocal last
        last = driver.execute_script(f'return window.__pms.{name}(...arguments)', *args)
        return last if last and last.get('ok') else False

    try:
        return WebDriverWait(browser, timeout).until(ready)
    except TimeoutException as error:
        raise AssertionError(f'{name}{args!r} never became ready; last observation: {last!r}') from error


def _press_key(browser, key):
    """A trusted key press for the keys the shared logical-key helper does not cover."""
    codes = {'Escape': 27}
    event = {'key': key, 'code': key, 'windowsVirtualKeyCode': codes[key]}
    browser.execute_cdp_cmd('Input.dispatchKeyEvent', {'type': 'keyDown', **event})
    browser.execute_cdp_cmd('Input.dispatchKeyEvent', {'type': 'keyUp', **event})


def _open_workspace(browser, server, request, documents, finder_root=None):
    """Open *documents* ([(path, mode)]) side by side, with Finder at *finder_root* when given."""
    request.addfinalizer(lambda: _leave_page(browser))
    browser.get(server.base_url)
    WebDriverWait(browser, 20).until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function' && "
        "typeof openFileInEditor === 'function' && typeof applyLayoutSlots === 'function' && Boolean(document.querySelector('#grid'))"))
    browser.execute_script(PAGE_HELPERS)
    items = browser.execute_async_script("""
      const [documents, finderRoot, done] = arguments;
      (async () => {
        setTabberMode('advanced');
        const items = [];
        for (const [path, mode] of documents) {
          items.push(await openFileInEditor(path, {name: basenameOf(path)}, {viewMode: mode, userInitiated: true}));
        }
        const [left, right] = finderRoot ? ['__finder__', items[0]] : items;
        const slots = emptyLayoutSlots();
        slots[layoutTreeKey] = splitNode('row', leafNode('left'), leafNode('right'), finderRoot ? 35 : 50);
        slots.left = paneStateWithTabs([left], left);
        slots.right = paneStateWithTabs([right], right);
        applyLayoutSlots(slots, {focusSession: items[0], prune: false});
        if (finderRoot) {
          setFileExplorerRootMode('fixed', {sync: false});
          await openFileExplorerAt(finderRoot, {manualSelection: true, user: true});
        }
        return items;
      })().then(done, error => done({error: String(error?.stack || error)}));
    """, [[str(path), mode] for path, mode in documents], str(finder_root) if finder_root else None)
    assert isinstance(items, list) and all(isinstance(item, str) for item in items), items
    if finder_root:
        WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
            'return currentFileExplorerRoot() === arguments[0]', str(finder_root)))
    return items


def _leave_page(browser):
    try:
        browser.execute_script("""
          if (window.__yomuxDirtyFileNavigationGuard) {
            window.removeEventListener('beforeunload', window.__yomuxDirtyFileNavigationGuard);
          }
        """)
    finally:
        browser.get('about:blank')


class Workspace:
    """One document with the four picture files beside it, open in the chosen format and mode."""

    def __init__(self, browser, server, request, tmp_path, fmt, mode, *, extra_documents=(), finder=False, writable=True):
        self.browser, self.fmt, self.mode = browser, fmt, mode
        self.root = tmp_path / 'ws'
        (self.root / 'pics').mkdir(parents=True)
        (self.root / 'out').mkdir()
        for alt, extension, data in PICTURES:
            (self.root / 'pics' / f'{alt}.{extension}').write_bytes(data)
        self.path = self.root / f'doc.{fmt}'
        self.original = _original(fmt)
        self.path.write_text(self.original, encoding='utf-8')
        if not writable:
            self.path.chmod(0o444)
        self.extra = []
        for relative, text in extra_documents:
            path = self.root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding='utf-8')
            self.extra.append(path)
        documents = [(self.path, mode), *[(path, mode) for path in self.extra]]
        items = _open_workspace(browser, server, request, documents, finder_root=self.root if finder else None)
        self.item, self.extra_items = items[0], items[1:]
        self.modifier = native_editor_modifier(browser)
        self.ready(self.item, fmt, 4)

    def ready(self, item, fmt, pictures):
        _probe(self.browser, 'ready', item, fmt, self.mode)
        if pictures:
            _probe(self.browser, 'pictures', item, fmt, pictures)

    def points(self):
        return {point['alt']: point for point in _probe(self.browser, 'pictures', self.item, self.fmt, 4)['points']}

    def press(self, alt_index, modifiers=()):
        """Click the picture at *alt_index* with a modifier chord such as ('shift',) or ('ctrl',)."""
        point = self.points()[PICTURES[alt_index][0]]
        bits = sum(MODIFIER_BITS['ctrl' if name == 'app' and self.modifier == 'ctrl' else 'meta' if name == 'app' else name]
                   for name in modifiers)
        self.browser.execute_cdp_cmd('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': point['x'], 'y': point['y'], 'button': 'none', 'modifiers': bits})
        settle_native_frames(self.browser)
        for kind, buttons in (('mousePressed', 1), ('mouseReleased', 0)):
            self.browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
                'type': kind, 'x': point['x'], 'y': point['y'], 'button': 'left', 'buttons': buttons, 'clickCount': 1, 'modifiers': bits})
        settle_native_frames(self.browser)

    def press_text(self, offset=6, modifiers=()):
        point = _probe(self.browser, 'textPoint', self.item, self.fmt, offset)
        bits = sum(MODIFIER_BITS[name] for name in modifiers)
        for kind, buttons in (('mousePressed', 1), ('mouseReleased', 0)):
            self.browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
                'type': kind, 'x': point['x'], 'y': point['y'], 'button': 'left', 'buttons': buttons, 'clickCount': 1, 'modifiers': bits})
        settle_native_frames(self.browser)

    def select(self, indexes):
        """Select the pictures at *indexes*: click the first, then add each other with the app modifier."""
        self.press(indexes[0])
        for index in indexes[1:]:
            self.press(index, ('app',))
        self.wait_selected([PICTURES[index][0] for index in indexes])

    def selection(self):
        return self.browser.execute_script('return window.__pms.selection(arguments[0], arguments[1])', self.item, self.fmt)

    def wait_selected(self, alts):
        last = None

        def matches(driver):
            nonlocal last
            last = self.selection()
            return [entry['alt'] for entry in last if entry['selected']] == alts and all(
                (entry['outline'] == 'solid') == entry['selected'] for entry in last)

        try:
            WebDriverWait(self.browser, 8).until(matches)
        except TimeoutException as error:
            raise AssertionError(f'expected selected pictures {alts!r}; the editor shows {last!r}') from error
        if self.fmt == 'md':
            assert self.browser.execute_script('return window.__pms.pmSelected(arguments[0])', self.item) == len(alts)

    def document(self, item=None):
        return self.browser.execute_script('return window.__pms.content(arguments[0])', item or self.item)

    def wait_document(self, expected, item=None, *, pictures=None):
        """Wait until the editor's document (and TextEdit, when Split shows it) is exactly *expected*."""
        item = item or self.item
        last = None

        def matches(driver):
            nonlocal last
            last = driver.execute_script('return window.__pms.content(arguments[0])', item)
            return last['content'] == expected and last['text'] in (None, expected)

        try:
            WebDriverWait(self.browser, 10).until(matches)
        except TimeoutException as error:
            raise AssertionError(f'expected document {expected!r}; last editor state {last!r}') from error
        if pictures is not None:
            _probe(self.browser, 'pictures', item, self.fmt if item == self.item else self.extra_fmt(item), pictures)

    def extra_fmt(self, item):
        return self.extra[self.extra_items.index(item)].suffix[1:]

    def save(self, item=None):
        result = self.browser.execute_async_script("""
          const [item, done] = [arguments[0], arguments[arguments.length - 1]];
          const panel = panelNodes.get(item), path = fileEditorPanelPath(panel);
          (async () => {
            if (panel._pmView) flushProseMirrorSource(panel, path);
            await saveFileEditor(path, panel);
            return true;
          })().then(done, error => done({error: String(error?.stack || error)}));
        """, item or self.item)
        assert result is True, result

    def assert_disk(self, expected, item=None, path=None):
        self.save(item)
        assert (path or self.path).read_bytes() == expected.encode()

    def undo(self):
        if self.fmt == 'md':
            self.browser.execute_script('panelNodes.get(arguments[0])._pmView.focus()', self.item)
            native_logical_key(self.browser, 'z', [self.modifier])
        else:
            self.browser.execute_script(
                "panelNodes.get(arguments[0]).querySelector('.file-editor-toolbar [data-editor-undo]').click()", self.item)

    def wait_saved(self, expected, path=None):
        """Wait for autosave alone to write *expected*; nothing here saves explicitly."""
        path = path or self.path
        last = None

        def saved(_driver):
            nonlocal last
            last = path.read_text(encoding='utf-8')
            return last == expected

        try:
            WebDriverWait(self.browser, 15).until(saved)
        except TimeoutException as error:
            raise AssertionError(f'{path.name} on disk should be {expected!r}; autosave left {last!r}') from error

    def wait_order(self, alts, item=None):
        """ViewEdit shows exactly these pictures, in this order."""
        item = item or self.item
        fmt = self.fmt if item == self.item else self.extra_fmt(item)
        last = None

        def matches(driver):
            nonlocal last
            last = driver.execute_script('return window.__pms.selection(arguments[0], arguments[1])', item, fmt)
            return [entry['alt'] for entry in last] == alts

        try:
            WebDriverWait(self.browser, 8).until(matches)
        except TimeoutException as error:
            raise AssertionError(f'expected picture order {alts!r}; ViewEdit shows {last!r}') from error

    def undo_in_textedit(self):
        """One Ctrl/Cmd+Z in TextEdit must bring back TextEdit, ViewEdit and the saved file together."""
        _probe(self.browser, 'focusTextEdit', self.item)
        native_logical_key(self.browser, 'z', [self.modifier])
        self.wait_document(self.original, pictures=4)
        self.wait_order(['p1', 'p2', 'p3', 'p4'])
        self.wait_saved(self.original)

    def assert_undo_restores(self, pictures=4):
        """One Undo brings back the document, every picture and the file on disk."""
        self.undo()
        self.wait_document(self.original, pictures=pictures)
        self.assert_disk(self.original)

    def settled(self, expected, selected, pictures):
        """The state straight after an action and again once saved: document, pictures, selection, file."""
        self.wait_document(expected, pictures=pictures)
        self.wait_selected(selected)
        self.assert_disk(expected)
        self.wait_document(expected, pictures=pictures)
        self.wait_selected(selected)


@contextmanager
def native_drag(browser, start, end, *, steps, modifiers=0):
    """Hold a real pointer drag from *start* to *end*; a failed assertion still releases the button."""
    released = []

    def release(point=end):
        released.append(point)
        cdp_release(browser, point, modifiers=modifiers)

    cdp_drag_hold(browser, start, end, steps=steps, modifiers=modifiers)
    # Blink answers the move that enters a new element with dragenter only; dragover comes with the next update.
    for dy in (1, 0):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': 'mouseMoved', 'x': end['x'], 'y': end['y'] + dy, 'button': 'left', 'buttons': 1, 'modifiers': modifiers})
    try:
        yield release
    finally:
        if not released:
            cdp_release(browser, end, modifiers=modifiers)


def _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, label, **options):
    server = isolated_dev_server_factory(f'multiselect-{label}-{fmt}-{mode}')
    return Workspace(browser, server, request, tmp_path, fmt, mode, **options)


# ---------------------------------------------------------------------------------------------------
# Selection gestures. Pictures are indexed 0..3 (p1..p4); 'app' is Cmd on macOS and Ctrl elsewhere.
# ---------------------------------------------------------------------------------------------------

GESTURES = [
    pytest.param([('click', 0, ())], ['p1'], id='click-selects-one'),
    pytest.param([('click', 0, ()), ('click', 2, ())], ['p3'], id='click-another-replaces'),
    pytest.param([('click', 0, ()), ('click', 2, ('shift',))], ['p1', 'p2', 'p3'], id='shift-click-extends-a-range'),
    pytest.param([('click', 3, ()), ('click', 1, ('shift',))], ['p2', 'p3', 'p4'], id='shift-click-range-backwards'),
    pytest.param([('click', 0, ()), ('click', 2, ('app',))], ['p1', 'p3'], id='app-click-adds'),
    pytest.param([('click', 0, ()), ('click', 2, ('app',)), ('click', 2, ('app',))], ['p1'], id='app-click-removes'),
    pytest.param([('click', 0, ()), ('click', 3, ('app',)), ('click', 2, ('shift', 'app'))], ['p1', 'p3', 'p4'], id='shift-app-click-adds-a-range'),
    pytest.param([('click', 0, ()), ('click', 2, ('shift',)), ('click', 3, ())], ['p4'], id='plain-click-after-a-range-selects-one'),
    pytest.param([('click', 0, ()), ('click', 2, ('shift',)), ('key', 'Escape')], [], id='escape-clears'),
    pytest.param([('click', 0, ()), ('click', 2, ('app',)), ('text',)], [], id='click-on-text-clears'),
    pytest.param([('click', 0, ()), ('click', 2, ('app',)), ('key', 'ArrowLeft')], [], id='arrow-key-clears'),
]


@pytest.mark.parametrize(('steps', 'expected'), GESTURES)
@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_selection_gestures(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, steps, expected):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, 'select')
    for step in steps:
        if step[0] == 'click':
            work.press(step[1], step[2])
        elif step[0] == 'text':
            work.press_text()
        elif step[1] == 'Escape':
            _press_key(browser, 'Escape')
        else:
            native_logical_key(browser, step[1])
    work.wait_selected(expected)
    # Selecting changes nothing in the document or the file.
    work.wait_document(work.original, pictures=4)
    assert work.path.read_bytes() == work.original.encode()


@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_shift_click_on_text_still_extends_the_text_range(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, 'shift-text')
    work.press_text(2)
    work.press_text(8, ('shift',))
    work.wait_selected([])
    selection = WebDriverWait(browser, 8).until(lambda driver: (
        state := driver.execute_script('return window.__pms.textSelection(arguments[0], arguments[1])', work.item, fmt))
        and state['to'] > state['from'] and state)
    assert selection['node'] is False
    work.wait_document(work.original, pictures=4)


# ---------------------------------------------------------------------------------------------------
# Delete, Backspace and typing.
# ---------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('key', ['Delete', 'Backspace'])
@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_delete_removes_every_selected_picture_in_one_undo_step(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, key):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, 'delete')
    work.select([0, 2])
    native_logical_key(browser, key)
    work.settled(_without(fmt, [0, 2]), [], 2)
    work.assert_undo_restores()


@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_typing_replaces_every_selected_picture_with_the_text(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, 'typing')
    work.select([0, 2])
    native_logical_key(browser, 'x')
    work.settled(_without(fmt, [0, 2], 'x'), [], 2)
    work.assert_undo_restores()


# ---------------------------------------------------------------------------------------------------
# Drag within one document, into another tab and onto Finder.
# ---------------------------------------------------------------------------------------------------

DRAGS = [
    pytest.param('move', (0, 2), 2, 0, id='move-both'),
    pytest.param('copy', (0, 2), 2, 1, id='alt-copy-both'),
    pytest.param('unselected', (0, 1), 3, 0, id='grabbing-an-unselected-picture-drags-only-it'),
]


@pytest.mark.parametrize(('operation', 'selected', 'grab', 'alt'), DRAGS)
@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_drag_within_the_document_moves_or_copies_every_selected_picture(
        browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, operation, selected, grab, alt):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, 'drag')
    work.select(list(selected))
    start = work.points()[PICTURES[grab][0]]
    end = _probe(browser, 'textPoint', work.item, fmt, 6)
    moved = [grab] if operation == 'unselected' else list(selected)
    copy = operation == 'copy'
    slots = [_markup(fmt, index) for index in range(4)]
    if not copy:
        for index in moved:
            slots[index] = ''
    expected = _document(fmt, slots, ''.join(_markup(fmt, index) for index in moved))
    with native_drag(browser, start, end, steps=14, modifiers=MODIFIER_BITS['alt'] if copy else 0) as release:
        held = WebDriverWait(browser, 5).until(lambda driver: (
            state := driver.execute_script('return window.__pms.held()')) and state['active'] and state['caretShown'] and state)
        assert held['active']
        release()
    work.wait_document(expected, pictures=4 + len(moved) if copy else 4)
    work.assert_disk(expected)
    # The grabbed picture's group is gone once the drag ends.
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return !fileEditorImageMoveState.active'))
    work.assert_undo_restores()


@pytest.mark.parametrize('target_fmt', ['md', 'html'])
@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_drag_into_another_tab_copies_every_selected_picture(
        browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, target_fmt):
    target_text = 'Target text here.' if target_fmt == 'md' else '<p id=second>Target text here.</p>'
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, f'cross-{target_fmt}',
                      extra_documents=[(f'dst/target.{target_fmt}', target_text)])
    [target_item] = work.extra_items
    work.ready(target_item, target_fmt, 0)
    work.select([0, 2])
    start = work.points()[PICTURES[2][0]]
    end = _probe(browser, 'textPoint', target_item, target_fmt, 6)
    with native_drag(browser, start, end, steps=16) as release:
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return window.__pms.held().active'))
        release()
    references = ''.join(_reference(target_fmt, index, '../pics/') for index in (0, 2))
    expected = f'Target{references} text here.' if target_fmt == 'md' else f'<p id=second>Target{references} text here.</p>'
    work.wait_document(expected, target_item, pictures=2)
    # The source tab keeps its pictures and its selection; the files are only linked.
    work.wait_document(work.original, pictures=4)
    work.wait_selected(['p1', 'p3'])
    work.assert_disk(expected, target_item, work.extra[0])
    assert work.path.read_bytes() == work.original.encode()
    for alt, extension, data in PICTURES:
        assert (work.root / 'pics' / f'{alt}.{extension}').read_bytes() == data


FINDER_TARGETS = [pytest.param('folder', 'out', id='folder-row'), pytest.param('image-row', 'row.png', id='image-file-row')]


@pytest.mark.parametrize(('target', 'row_name'), FINDER_TARGETS)
@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_drag_onto_finder_saves_every_selected_picture(
        browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, target, row_name):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, f'finder-{target}', finder=True)
    # A name already taken in the destination opens Save As for that picture only.
    destination = work.root / 'out' if target == 'folder' else work.root
    (work.root / 'row.png').write_bytes(PICTURES[0][2])
    taken = destination / 'p3.jpg'
    taken.write_bytes(b'existing')
    work.select([0, 2])
    start = work.points()[PICTURES[2][0]]
    row = _probe(browser, 'row', str(work.root / row_name))
    browser.execute_script('window.__pms.answerSaveAs()')
    with native_drag(browser, start, row, steps=16) as release:
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return window.__pms.held().active'))
        release()
    saved_first, saved_third = destination / 'p1.png', destination / 'p3-2.jpg'
    try:
        WebDriverWait(browser, 15).until(lambda _driver: saved_first.is_file() and saved_third.is_file())
    except TimeoutException as error:
        raise AssertionError(f'saved files {sorted(path.name for path in destination.iterdir())!r}; '
                             f'Save As prompts {browser.execute_script("return window.__pmsPrompts")!r}') from error
    assert saved_first.read_bytes() == PICTURES[0][2]
    assert saved_third.read_bytes() == PICTURES[2][2]
    assert taken.read_bytes() == b'existing'
    assert browser.execute_script('return window.__pmsPrompts') == ['p3-2.jpg']
    # Saving a copy leaves the document, its pictures and the selection alone.
    work.wait_document(work.original, pictures=4)
    work.wait_selected(['p1', 'p3'])
    assert work.path.read_bytes() == work.original.encode()


@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_drag_out_to_the_system_carries_only_the_grabbed_picture(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode):
    """Chromium's DownloadURL drag data holds one file, so the OS receives the grabbed picture alone."""
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, 'os-drag')
    work.select([0, 2])
    start = work.points()[PICTURES[2][0]]
    end = {'x': start['x'], 'y': start['y'] + 60}
    spy = CdpDragSpy(browser)
    try:
        data = spy.drag(start, end, steps=12)
    finally:
        spy.close()
    assert data, 'the browser reported no native drag for the picture'
    downloads = [entry for entry in data['items'] if entry['mimeType'].lower() == 'downloadurl']
    assert len(downloads) == 1
    mime, name, _url = downloads[0]['data'].split(':', 2)
    assert (mime, name) == ('image/jpeg', 'p3.jpg')
    # The other selected picture stays selected and in place.
    work.wait_selected(['p1', 'p3'])
    work.wait_document(work.original, pictures=4)


# ---------------------------------------------------------------------------------------------------
# Copy, Cut and Paste.
# ---------------------------------------------------------------------------------------------------

def _copied_pictures(browser, work):
    """What Copy leaves on the clipboard: the picture descriptions and the plain-text source."""
    result = browser.execute_script('return window.__pms.clipboard(arguments[0], arguments[1], "copy")', work.item, work.fmt)
    assert result['prevented'] is True
    return result['data']


@pytest.mark.parametrize('operation', ['copy', 'cut', 'copy-then-paste'])
@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_copy_cut_and_paste_take_every_selected_picture_in_order(
        browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, operation):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, 'clipboard')
    work.select([0, 2])
    if operation == 'cut':
        result = browser.execute_script('return window.__pms.clipboard(arguments[0], arguments[1], "cut")', work.item, fmt)
    else:
        result = {'data': _copied_pictures(browser, work)}
    data = result['data']
    pictures = browser.execute_script('return JSON.parse(arguments[0])', data['application/x-yomux-editor-pictures'])
    assert [entry['kind'] for entry in pictures] == ['file', 'file']
    assert [entry['path'].rsplit('/', 1)[1] for entry in pictures] == ['p1.png', 'p3.jpg']
    assert data['text/plain'] == _markup(fmt, 0) + _markup(fmt, 2)
    if operation == 'copy':
        work.wait_selected(['p1', 'p3'])
        work.wait_document(work.original, pictures=4)
        assert work.path.read_bytes() == work.original.encode()
    elif operation == 'cut':
        work.settled(_without(fmt, [0, 2]), [], 2)
        work.assert_undo_restores()
    else:
        work.press_text()
        browser.execute_script('window.__pms.clipboard(arguments[0], arguments[1], "paste")', work.item, fmt)
        slots = [_markup(fmt, index) for index in range(4)]
        expected = _document(fmt, slots, _reference(fmt, 0, 'pics/') + _reference(fmt, 2, 'pics/'))
        work.wait_document(expected, pictures=6)
        work.assert_disk(expected)
        work.assert_undo_restores(pictures=4)


# ---------------------------------------------------------------------------------------------------
# The right-click menu.
# ---------------------------------------------------------------------------------------------------

def _context_menu(browser, work, grab):
    point = work.points()[PICTURES[grab][0]]
    for kind, buttons in (('mousePressed', 2), ('mouseReleased', 0)):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': kind, 'x': point['x'], 'y': point['y'], 'button': 'right', 'buttons': buttons, 'clickCount': 1})
    return WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const menu = document.querySelector('.picture-selection-context-menu');
      return menu && {labels: [...menu.querySelectorAll('button')].map(button => button.textContent.trim()),
        header: menu.querySelector('.context-menu-image-source')?.textContent || ''};
    """))


def _choose(browser, label):
    assert browser.execute_script("""
      const button = [...document.querySelectorAll('.picture-selection-context-menu button')]
        .find(node => node.textContent.trim() === arguments[0]);
      if (!button) return false;
      button.click();
      return true;
    """, label)


def _resize_all(browser, width, unit):
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return Boolean(document.querySelector('.picture-size-dialog'))"))
    browser.execute_script("""
      const [width, unit] = arguments, dialog = document.querySelector('.picture-size-dialog');
      const field = name => dialog.querySelector(`[data-dialog-field="${name}"]`);
      field('width').value = width;
      field('height').value = width;
      if (field('widthUnit')) { field('widthUnit').value = unit; field('heightUnit').value = unit; }
      dialog.querySelector('[data-dialog-action="apply"]').click();
    """, width, unit)


# Markdown pictures resize in pixels only, so the percentage case exists for HTML alone.
MENU_CASES = [pytest.param(fmt, mode, action, id=f'{fmt}-{mode}-{action}')
              for fmt, mode in (('md', 'preview'), ('md', 'split'), ('html', 'preview'), ('html', 'split'))
              for action in ('download-all', 'delete-all', 'resize-all-px', 'resize-all-percent')
              if not (fmt == 'md' and action == 'resize-all-percent')]


@pytest.mark.parametrize(('fmt', 'mode', 'action'), MENU_CASES)
def test_context_menu_acts_on_every_selected_picture(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, action):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, f'menu-{action}')
    browser.execute_script('window.__pms.recordDownloads()')
    work.select([0, 2])
    menu = _context_menu(browser, work, 2)
    # Only entries that apply to all of the pictures: Download all, Resize all and Delete all.
    assert len(menu['labels']) == 3
    if action == 'download-all':
        _choose(browser, menu['labels'][0])
        WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return window.__pmsDownloads.length') == 2)
        assert browser.execute_script('return window.__pmsDownloads') == ['p1.png', 'p3.jpg']
        work.wait_selected(['p1', 'p3'])
        work.wait_document(work.original, pictures=4)
        return
    if action == 'delete-all':
        _choose(browser, menu['labels'][2])
        work.settled(_without(fmt, [0, 2]), [], 2)
        work.assert_undo_restores()
        return
    _choose(browser, menu['labels'][1])
    _resize_all(browser, '50' if action == 'resize-all-percent' else '40', '%' if action == 'resize-all-percent' else 'px')
    expected_width = '50%' if action == 'resize-all-percent' else '40'
    WebDriverWait(browser, 10).until(lambda driver: [
        entry['width'] for entry in work.selection() if entry['alt'] in ('p1', 'p3')] == [expected_width, expected_width])
    # The other pictures keep their size, and one Undo restores both.
    assert [entry['width'] for entry in work.selection() if entry['alt'] in ('p2', 'p4')] == [None, None]
    work.save()
    work.assert_undo_restores()


# ---------------------------------------------------------------------------------------------------
# Read-only files select pictures but refuse every change.
# ---------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('action', ['delete', 'cut', 'menu'])
@pytest.mark.parametrize(('fmt', 'mode'), CELLS)
def test_read_only_files_select_but_refuse_changes(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, action):
    if os.geteuid() == 0:
        pytest.skip('root ignores file permissions')
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, mode, f'readonly-{action}', writable=False)
    browser.execute_script('window.__pms.recordStatus()')
    work.select([0, 2])
    if action == 'delete':
        native_logical_key(browser, 'Delete')
    elif action == 'cut':
        browser.execute_script('window.__pms.clipboard(arguments[0], arguments[1], "cut")', work.item, fmt)
    else:
        menu = _context_menu(browser, work, 2)
        # Nothing in the menu would change the file.
        assert len(menu['labels']) == 1
        return
    expected_message = browser.execute_script("return esc(t('common.readOnly'))")
    WebDriverWait(browser, 5).until(lambda driver: expected_message in driver.execute_script('return window.__pmsStatus'))
    work.wait_selected(['p1', 'p3'])
    work.wait_document(work.original, pictures=4)
    assert work.path.read_bytes() == work.original.encode()


# ---------------------------------------------------------------------------------------------------
# Split: a change TextEdit cannot take is undone as a whole.
# ---------------------------------------------------------------------------------------------------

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
fileEditorPanelState(panel)._shareActive = true;
panel._shareConnection = {pending: () => 0, refreshPresence() {}, stop() {}, flush: async () => []};
refreshSharedProseMirrorAccess(panel);
"""


@pytest.mark.parametrize('operation', ['delete', 'move'])
def test_markdown_split_undoes_a_picture_change_textedit_cannot_take(
        browser, isolated_dev_server_factory, tmp_path, request, operation):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, 'md', 'split', f'unmapped-{operation}')
    browser.execute_script(WATCH_STATUS, work.item)
    work.select([0, 2])
    # Every candidate document without the first picture's reference is rejected by the parser.
    browser.execute_script(REJECT_CANDIDATES, work.item, r'^Before  one')
    if operation == 'delete':
        native_logical_key(browser, 'Delete')
    else:
        start = work.points()['p3']
        end = _probe(browser, 'textPoint', work.item, 'md', 6)
        with native_drag(browser, start, end, steps=14) as release:
            WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return window.__pms.held().active'))
            release()
    undone = browser.execute_script("return t('editor.changeUndone')")
    WebDriverWait(browser, 10).until(lambda driver: undone in [
        entry['message'] for entry in driver.execute_script('return window.__statusLog')])
    # ViewEdit, ProseMirror's state, TextEdit and the file all still hold the document as it was.
    work.wait_document(work.original, pictures=4)
    assert work.path.read_bytes() == work.original.encode()


# ---------------------------------------------------------------------------------------------------
# Drag the selected pictures from ViewEdit into TextEdit (Split): their source text moves or copies there.
# ---------------------------------------------------------------------------------------------------

def _drag_group_into_textedit(browser, work, grab, selected, target_item, needle, delta, *, alt=False):
    work.select(list(selected))
    start = work.points()[PICTURES[grab][0]]
    end = _probe(browser, 'textEditorPoint', target_item, needle, delta)
    with native_drag(browser, start, end, steps=14, modifiers=MODIFIER_BITS['alt'] if alt else 0) as release:
        held = WebDriverWait(browser, 5).until(lambda driver: (
            state := driver.execute_script('return window.__pms.held()')) and state['active'] and state['caretShown'] and state)
        assert held['active']
        release()
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return !fileEditorImageMoveState.active'))


@pytest.mark.parametrize('operation', ['move', 'alt-copy'])
@pytest.mark.parametrize('fmt', ['md', 'html'])
def test_drag_into_textedit_of_the_same_file_moves_or_copies_every_selected_picture(
        browser, isolated_dev_server_factory, tmp_path, request, fmt, operation):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, 'split', 'textedit-same')
    copy = operation == 'alt-copy'
    moved = (0, 2)
    _drag_group_into_textedit(browser, work, 2, moved, work.item, 'Target', 6, alt=copy)
    slots = [_markup(fmt, index) for index in range(4)]
    if not copy:
        for index in moved:
            slots[index] = ''
    expected = _document(fmt, slots, ''.join(_markup(fmt, index) for index in moved))
    work.wait_document(expected, pictures=6 if copy else 4)
    work.wait_order(['p1', 'p2', 'p3', 'p4', 'p1', 'p3'] if copy else ['p2', 'p4', 'p1', 'p3'])
    work.wait_saved(expected)
    work.undo_in_textedit()


@pytest.mark.parametrize('fmt', ['md', 'html'])
def test_drag_into_textedit_inside_a_selected_picture_changes_nothing(
        browser, isolated_dev_server_factory, tmp_path, request, fmt):
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, 'split', 'textedit-inside')
    # The first "p3" is the third picture's alt text: a point inside that picture's own source range.
    _drag_group_into_textedit(browser, work, 0, (0, 2), work.item, 'p3', 1)
    work.wait_document(work.original, pictures=4)
    work.wait_order(['p1', 'p2', 'p3', 'p4'])
    assert work.path.read_text(encoding='utf-8') == work.original


@pytest.mark.parametrize('target_fmt', ['md', 'html'])
@pytest.mark.parametrize('fmt', ['md', 'html'])
def test_drag_into_textedit_of_another_file_copies_every_selected_picture(
        browser, isolated_dev_server_factory, tmp_path, request, fmt, target_fmt):
    target_text = 'Target text here.' if target_fmt == 'md' else '<p id=second>Target text here.</p>'
    work = _workspace(browser, isolated_dev_server_factory, tmp_path, request, fmt, 'split', f'textedit-cross-{target_fmt}',
                      extra_documents=[(f'dst/target.{target_fmt}', target_text)])
    [target_item] = work.extra_items
    work.ready(target_item, target_fmt, 0)
    _drag_group_into_textedit(browser, work, 2, (0, 2), target_item, 'Target', 6)
    # TextEdit's Markdown puts each carried picture on its own line, as for a single picture's cross-file drop.
    references = ('\n' if target_fmt == 'md' else '').join(_reference(target_fmt, index, '../pics/') for index in (0, 2))
    expected = f'Target{references} text here.' if target_fmt == 'md' else f'<p id=second>Target{references} text here.</p>'
    work.wait_document(expected, target_item, pictures=2)
    work.wait_order(['p1', 'p3'], target_item)
    work.wait_document(work.original, pictures=4)
    work.wait_saved(expected, work.extra[0])
    assert work.path.read_text(encoding='utf-8') == work.original
