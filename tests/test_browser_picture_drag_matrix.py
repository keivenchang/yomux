# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Every picture kind must behave the same on every drag path.

The matrix crosses the document format and editor mode (Markdown and HTML, each in ViewEdit-only
and Split), the picture kind (a file of each image type, an embedded data URI, a web URL, and an
inline HTML <svg> drawing) and the drag path (move or Alt-copy inside one tab, one tab into
another, a Finder image row into a tab, and a tab picture onto a Finder folder). Every gesture is
real Chromium pointer input sent through CDP against a live isolated server, so the browser decides
whether a native HTML drag starts, exactly as it does for a user.
"""

import base64
import json
import re
import threading
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

import pytest
from selenium.common.exceptions import TimeoutException
from tests.browser_helpers.browser_layout import WebDriverWait, reset_reused_browser_after_test, start_with_empty_session_storage

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.browser_helpers.saved_file import disk_bytes, wait_saved_text
from tests.browser_helpers.image_cases import GIF, JPEG, PNG, SVG, WEBP
from tests.browser_helpers.native_keyboard import native_editor_modifier, native_logical_key
from tests.browser_helpers.native_pointer import CdpDragSpy, cdp_drag_hold, cdp_release
from tests.isolated_dev_server import isolated_dev_server, isolated_dev_server_factory  # noqa: F401


pytestmark = pytest.mark.browser

SVG_NS = 'http://www.w3.org/2000/svg'


def _data_uri_bytes(uri):
    return base64.b64decode(uri.split(',', 1)[1])


FILE_BYTES = {
    'png': _data_uri_bytes(PNG),
    'gif': _data_uri_bytes(GIF),
    'jpg': _data_uri_bytes(JPEG),
    'webp': _data_uri_bytes(WEBP),
    'svg': _data_uri_bytes(SVG),
}
WEB_PNG = FILE_BYTES['png']
INLINE_SVG = ('<svg class="diagram" width="24" height="16" viewBox="0 0 24 16">'
              '<rect width="24" height="16" fill="#a8e312"></rect>'
              '<path d="M5 3h14v10H5z" fill="#234567"></path></svg>')
# YOmux carries an inline drawing as standalone SVG: the same markup with the SVG namespace.
INLINE_SVG_STANDALONE = INLINE_SVG.replace('<svg', f'<svg xmlns="{SVG_NS}"', 1)

MARKDOWN_KINDS = ('file-png', 'file-gif', 'file-jpg', 'file-webp', 'file-svg', 'data-png', 'data-svg', 'url-png')
HTML_KINDS = MARKDOWN_KINDS + ('inline-svg',)
MODES = (('md', 'preview'), ('md', 'split'), ('html', 'preview'), ('html', 'split'))
# GIF, JPEG and WebP files take the same drag and insert code as PNG; only the browser's decoder and
# the saved file's extension differ. The Save-a-copy route checks both, so it keeps every file
# format, and the other routes keep PNG plus SVG, which renders and serializes differently.
ROUTE_FILE_KINDS = ('file-png', 'file-svg')


def _route_kinds(fmt, *, all_file_formats=False):
    kinds = MARKDOWN_KINDS if fmt == 'md' else HTML_KINDS
    if all_file_formats:
        return kinds
    return tuple(kind for kind in kinds if not kind.startswith('file-') or kind in ROUTE_FILE_KINDS)


def _cells(*extra, all_file_formats=False):
    cells = []
    for fmt, mode in MODES:
        for kind in _route_kinds(fmt, all_file_formats=all_file_formats):
            if extra:
                for value in extra[0]:
                    cells.append(pytest.param(fmt, mode, kind, value, id=f'{fmt}-{mode}-{kind}-{value}'))
            else:
                cells.append(pytest.param(fmt, mode, kind, id=f'{fmt}-{mode}-{kind}'))
    return cells


class _WebPicture(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802 - http.server hook name
        if self.path not in ('/web/diagram.png', '/web/picture-4711'):
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'image/png')
        self.send_header('Content-Length', str(len(WEB_PNG)))
        # A web picture is saved into Finder by fetching it; a public image host that allows it says so.
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(WEB_PNG)

    def log_message(self, *_args):
        return


@pytest.fixture(scope='module')
def web_picture_url():
    server = ThreadingHTTPServer(('127.0.0.1', 0), _WebPicture)
    worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    worker.start()
    try:
        yield f'http://127.0.0.1:{server.server_address[1]}/web/diagram.png'
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=5)


class Picture:
    """One picture as a source document spells it, and what every path must produce from it."""

    def __init__(self, kind, pictures_dir, web_url, folder='pics/', named=True):
        self.kind = kind
        # An unnamed picture has no name of its own (no alt text, no class, no file name in its URL).
        self.named = named
        self.alt = 'diagram' if named else ''
        family, _, extension = kind.partition('-')
        self.family = family
        if family == 'file':
            self.path = pictures_dir / f'diagram.{extension}'
            self.bytes = FILE_BYTES[extension]
            self.src = f'{folder}diagram.{extension}'
            self.save_extension = extension
        elif family == 'data':
            self.path = None
            self.src = PNG if extension == 'png' else SVG
            self.bytes = _data_uri_bytes(self.src)
            self.save_extension = extension
        elif family == 'url':
            self.path = None
            self.src = web_url if named else web_url.replace('diagram.png', 'picture-4711')
            self.bytes = WEB_PNG
            self.save_extension = 'png'
        else:
            self.path = None
            self.src = None
            self.svg = INLINE_SVG if named else INLINE_SVG.replace(' class="diagram"', '')
            self.bytes = (self.svg.replace('<svg', f'<svg xmlns="{SVG_NS}"', 1) + '\n').encode()
            self.save_extension = 'svg'

    def write(self):
        if self.path:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_bytes(self.bytes)

    def markup(self, fmt):
        if self.family == 'inline':
            return self.svg
        return f'![{self.alt}]({self.src})' if fmt == 'md' else f'<img alt="{self.alt}" src="{self.src}">'

    def carried_reference(self, fmt, relative_dir):
        """The reference another tab receives: a file is linked, anything else is embedded/referenced as is."""
        if self.family == 'file':
            src = f'{relative_dir}{self.src}'
        elif self.family == 'inline':
            if fmt == 'html':
                return self.bytes.decode().strip()
            src = 'data:image/svg+xml;base64,' + base64.b64encode(self.bytes.strip()).decode()
        else:
            src = self.src
        return f'![diagram]({src})' if fmt == 'md' else f'<img src="{src}" alt="diagram">'


def _source_document(fmt, markup):
    if fmt == 'md':
        return f'Before {markup} after.\n\nTarget text here.'
    return f'<p id=first>Before {markup} after.</p><p id=second>Target text here.</p>'


def _moved_document(fmt, markup, copy):
    kept = f' {markup} ' if copy else '  '
    if fmt == 'md':
        return f'Before{kept}after.\n\nTarget{markup} text here.'
    return f'<p id=first>Before{kept}after.</p><p id=second>Target{markup} text here.</p>'


def _target_document(fmt, inserted=''):
    return f'Target{inserted} text here.' if fmt == 'md' else f'<p id=second>Target{inserted} text here.</p>'


PAGE_HELPERS = r"""
window.__pdm = {
  geometry(x, y) {
    const topbar = document.querySelector('header.topbar')?.getBoundingClientRect();
    const grid = document.getElementById('grid')?.getBoundingClientRect();
    return {x: Math.round(x), y: Math.round(y), viewport: [innerWidth, innerHeight], scrollY: document.scrollingElement?.scrollTop,
      topbar: topbar && [topbar.top, topbar.bottom, topbar.height], grid: grid && [grid.left, grid.top, grid.width, grid.height]};
  },
  describe(node) {
    if (!node) return '<none>';
    const name = node.tagName ? node.tagName.toLowerCase() : node.nodeName;
    return `${name}${node.id ? '#' + node.id : ''}${node.classList?.length ? '.' + [...node.classList].join('.') : ''}`;
  },
  frame(item) {
    const frame = panelNodes.get(item)?.querySelector('.file-editor-html-preview');
    return frame && frame._htmlPreviewDocument && frame._htmlPreviewDocument === frame.contentDocument ? frame : null;
  },
  ready(item, fmt, mode) {
    const panel = panelNodes.get(item);
    if (!panel) return {why: 'no panel'};
    const actual = fileEditorPanelMode(panel);
    if (actual !== mode) return {why: 'mode', actual};
    if (mode === 'split' && !panel._cmView) return {why: 'no TextEdit in Split'};
    if (fmt === 'md') return panel._pmView ? {ok: true} : {why: 'no ViewEdit'};
    const frame = this.frame(item);
    return frame && frame._disposeHtmlViewEditDrop ? {ok: true} : {why: 'HTML ViewEdit not installed'};
  },
  picture(item, fmt) {
    const panel = panelNodes.get(item);
    if (fmt === 'md') {
      const image = panel?._pmView?.dom.querySelector('img.prosemirror-image');
      if (!image) return {why: 'no picture'};
      if (!(image.naturalWidth > 0)) return {why: 'picture not decoded', src: image.currentSrc};
      const rect = image.getBoundingClientRect(), x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return hit === image ? {ok: true, x, y} : {why: 'picture occluded', hit: this.describe(hit)};
    }
    const frame = this.frame(item), doc = frame?._htmlPreviewDocument;
    const picture = doc?.querySelector('#first img, #first svg');
    if (!picture) return {why: 'no picture'};
    if (picture.tagName.toLowerCase() === 'img' && !(picture.naturalWidth > 0)) return {why: 'picture not decoded', src: picture.currentSrc};
    const rect = picture.getBoundingClientRect(), outer = frame.getBoundingClientRect();
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    const pageHit = document.elementFromPoint(outer.left + cx, outer.top + cy);
    if (pageHit !== frame) return {why: 'frame occluded', hit: this.describe(pageHit)};
    const hit = doc.elementFromPoint(cx, cy);
    return picture.contains(hit) ? {ok: true, x: outer.left + cx, y: outer.top + cy} : {why: 'picture occluded', hit: this.describe(hit)};
  },
  // The landing point: just after "Target" in the "Target text here." paragraph.
  textPoint(item, fmt, offset) {
    const panel = panelNodes.get(item);
    const firstText = element => {
      const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      return walker.nextNode();
    };
    if (fmt === 'md') {
      const paragraph = [...(panel?._pmView?.dom.querySelectorAll('p') || [])].find(node => node.textContent.startsWith('Target'));
      const text = paragraph && firstText(paragraph);
      if (!text) return {why: 'no target paragraph'};
      const range = document.createRange();
      range.setStart(text, offset); range.collapse(true);
      const rect = range.getBoundingClientRect(), x = rect.left, y = (rect.top + rect.bottom) / 2;
      const hit = document.elementFromPoint(x, y);
      return paragraph.contains(hit) ? {ok: true, x, y} : {why: 'target occluded', hit: this.describe(hit), ...this.geometry(x, y)};
    }
    const frame = this.frame(item), doc = frame?._htmlPreviewDocument;
    const paragraph = doc?.querySelector('#second'), text = paragraph && firstText(paragraph);
    if (!text) return {why: 'no target paragraph'};
    const range = doc.createRange();
    range.setStart(text, offset); range.collapse(true);
    const rect = range.getBoundingClientRect(), outer = frame.getBoundingClientRect();
    const x = rect.left + 0.2, y = (rect.top + rect.bottom) / 2;
    const pageHit = document.elementFromPoint(outer.left + x, outer.top + y);
    if (pageHit !== frame) return {why: 'frame occluded', hit: this.describe(pageHit), ...this.geometry(outer.left + x, outer.top + y)};
    const caret = doc.caretPositionFromPoint(x, y);
    return caret && paragraph.contains(caret.offsetNode) ? {ok: true, x: outer.left + x, y: outer.top + y}
      : {why: 'target caret outside paragraph', hit: this.describe(caret?.offsetNode?.parentElement)};
  },
  // The landing point inside TextEdit: just after the first "Target" in the source text.
  textEditorPoint(item, offset) {
    const view = panelNodes.get(item)?._cmView;
    if (!view) return {why: 'no TextEdit'};
    const index = view.state.doc.toString().indexOf('Target');
    if (index < 0) return {why: 'no Target text in TextEdit'};
    const rect = view.coordsAtPos(index + offset);
    if (!rect) return {why: 'target not on screen'};
    const x = rect.left, y = (rect.top + rect.bottom) / 2;
    const hit = document.elementFromPoint(x, y);
    return view.dom.contains(hit) ? {ok: true, x, y} : {why: 'TextEdit occluded', hit: this.describe(hit), ...this.geometry(x, y)};
  },
  // Which block each rendered picture sits in: the paragraph's first word (Markdown) or id (HTML).
  pictureHosts(item, fmt) {
    const panel = panelNodes.get(item);
    if (fmt === 'md') {
      return [...(panel?._pmView?.dom.querySelectorAll('img.prosemirror-image') || [])]
        .map(node => node.closest('p')?.textContent.split(' ')[0] || '');
    }
    return [...(this.frame(item)?._htmlPreviewDocument?.querySelectorAll('body img, body svg') || [])]
      .filter(node => !node.parentElement?.closest('svg')).map(node => node.closest('p')?.id || '');
  },
  focusTextEdit(item) {
    const view = panelNodes.get(item)?._cmView;
    if (!view) return {why: 'no TextEdit'};
    view.focus();
    return view.hasFocus ? {ok: true} : {why: 'TextEdit not focused'};
  },
  // Finder can render more than one tree; only the one on screen takes a drop.
  visibleRow(path) {
    return [...document.querySelectorAll('.file-tree-row[data-path]')]
      .find(node => node.dataset.path === path && node.getBoundingClientRect().width > 0) || null;
  },
  row(path) {
    const row = this.visibleRow(path);
    if (!row) {
      const finder = panelNodes.get('__finder__'), rect = finder?.getBoundingClientRect();
      return {why: 'no Finder row', finder: rect && [rect.left, rect.top, rect.width, rect.height],
        root: typeof currentFileExplorerRoot === 'function' ? currentFileExplorerRoot() : null,
        rows: [...document.querySelectorAll('.file-tree-row[data-path]')].map(node => node.dataset.path.split('/').slice(-2).join('/'))};
    }
    const rect = row.getBoundingClientRect(), x = rect.left + Math.min(60, rect.width / 2), y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return row.contains(hit) ? {ok: true, x, y} : {why: 'Finder row occluded', hit: this.describe(hit), ...this.geometry(x, y)};
  },
  // Every picture the editor shows, and whether each one actually rendered.
  pictures(item, fmt) {
    const panel = panelNodes.get(item);
    const nodes = fmt === 'md'
      ? [...(panel?._pmView?.dom.querySelectorAll('img.prosemirror-image') || [])]
      : [...(this.frame(item)?._htmlPreviewDocument?.querySelectorAll('body img, body svg') || [])].filter(node => !node.parentElement?.closest('svg'));
    return nodes.map(node => node.tagName.toLowerCase() === 'img'
      ? {tag: 'img', rendered: node.naturalWidth > 0, src: (node.dataset.originalSrc || node.getAttribute('src') || '').slice(0, 80)}
      : {tag: 'svg', rendered: node.getBoundingClientRect().width > 0});
  },
  content(item) {
    const panel = panelNodes.get(item), state = panel && fileEditorPanelState(panel);
    return {content: state?.content ?? null, text: panel?._cmView ? panel._cmView.state.doc.toString() : null};
  },
  recordDrag() {
    window.__pdmDrag = [];
    if (window.__pdmDragInstalled) return;
    window.__pdmDragInstalled = true;
    for (const type of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']) {
      window.addEventListener(type, event => {
        const last = window.__pdmDrag[window.__pdmDrag.length - 1];
        const entry = `${type}:${window.__pdm.describe(event.target)}`;
        if (last !== entry) window.__pdmDrag.push(entry);
      }, true);
    }
  },
  // A native drag image is chosen in the realm that starts the drag: the page, or the HTML ViewEdit frame.
  recordDragImages(item) {
    window.__pdmDragImages = [];
    const frame = this.frame(item);
    for (const realm of [window, frame?.contentWindow]) {
      const prototype = realm?.DataTransfer.prototype;
      if (!prototype || prototype.__pdmDragImageHooked) continue;
      const original = prototype.setDragImage;
      prototype.__pdmDragImageHooked = true;
      prototype.setDragImage = function(element, x, y) {
        const rect = element.getBoundingClientRect(), style = element.ownerDocument.defaultView.getComputedStyle(element);
        let painted = null;
        // An inline <svg> thumbnail is a live scaled copy of the drawing: painted when its shapes have a size.
        if (element.localName === 'svg') painted = [...element.querySelectorAll('rect,path,circle,ellipse,polygon,line,polyline')]
          .some(shape => shape.getBoundingClientRect().width > 0);
        else try {
          painted = element.getContext('2d').getImageData(0, 0, element.width, element.height).data.some((value, index) => index % 4 === 3 && value > 0);
        } catch (error) {
          // A cross-origin web picture taints the canvas; its pixels cannot be read back.
        }
        window.__pdmDragImages.push({width: rect.width, height: rect.height, opacity: Number(style.opacity), connected: element.isConnected,
          visible: style.display !== 'none' && style.visibility !== 'hidden', painted, x, y});
        return original.call(this, element, x, y);
      };
    }
  },
  dragThumbnails(item) {
    const frame = this.frame(item);
    return document.querySelectorAll('[data-yomux-drag-thumbnail]').length + (frame?.contentDocument.querySelectorAll('[data-yomux-drag-thumbnail]').length || 0);
  },
  held() {
    const caret = document.querySelector('.file-editor-drop-caret');
    const grid = document.getElementById('grid');
    const splitPreview = document.querySelectorAll('.dv-drop-target-dropzone').length +
      (grid ? [grid, ...grid.querySelectorAll('*')].filter(node => DROP_PREVIEW_CLASSES.some(name => node.classList?.contains(name))).length : 0);
    return {drag: (window.__pdmDrag || []).slice(-8), active: Boolean(fileEditorImageMoveState.active), caretShown: Boolean(caret && !caret.hidden),
      caretLeft: caret ? parseFloat(caret.style.left) : null, splitPreview};
  },
  recordDropEffects() {
    window.__pdmDropEffects = [];
    if (window.__pdmDropEffectsInstalled) return;
    window.__pdmDropEffectsInstalled = true;
    const descriptor = Object.getOwnPropertyDescriptor(DataTransfer.prototype, 'dropEffect');
    // A native drag reports what the last dragover handler chose; record each choice as it is made.
    Object.defineProperty(DataTransfer.prototype, 'dropEffect', {
      configurable: true, enumerable: descriptor.enumerable, get: descriptor.get,
      set(value) {
        window.__pdmDropEffects.push({type: window.event?.type || '', value: String(value),
          target: window.__pdm.describe(window.event?.target)});
        descriptor.set.call(this, value);
      },
    });
  },
  // A Download click only sets an anchor's download name; record it instead of saving a file.
  recordDownloads() {
    window.__pdmDownloads = [];
    if (window.__pdmDownloadsHooked) return;
    window.__pdmDownloadsHooked = true;
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      if (this.hasAttribute('download')) window.__pdmDownloads.push(this.download);
      else click.call(this);
    };
  },
  answerSaveAs() {
    window.__saveAsPrompts = [];
    if (window.__pdmSaveAsObserver) return;
    // Answer YOmux's own Save As dialog the way a user would: read the suggestion and click Save.
    window.__pdmSaveAsObserver = new MutationObserver(() => {
      const dialog = document.querySelector('.finder-save-as-dialog:not([data-test-answered])');
      if (!dialog) return;
      dialog.dataset.testAnswered = 'true';
      window.__saveAsPrompts.push(dialog.querySelector('[data-dialog-field="name"]').value);
      dialog.querySelector('[data-dialog-action="save"]').click();
    });
    window.__pdmSaveAsObserver.observe(document.body, {childList: true, subtree: true});
  },
  countRequests() {
    window.__pdmRequests = [];
    if (window.__pdmFetchWrapped) return;
    window.__pdmFetchWrapped = true;
    const original = window.fetch;
    window.fetch = (input, options = {}) => {
      window.__pdmRequests.push(new URL(String(input?.url || input), location.href).pathname);
      return original(input, options);
    };
  },
};
return true;
"""


def _probe(browser, name, *args, timeout=15):
    last = None

    def ready(driver):
        nonlocal last
        last = driver.execute_script(f'return window.__pdm.{name}(...arguments)', *args)
        return last if last and last.get('ok') else False

    try:
        return WebDriverWait(browser, timeout).until(ready)
    except TimeoutException as error:
        raise AssertionError(f'{name}{args!r} never became ready; last observation: {last!r}') from error


def _wait_document(browser, item, expected):
    """Wait until the editor's document (and TextEdit, when Split shows it) holds exactly *expected*."""
    last = None

    def matches(driver):
        nonlocal last
        last = driver.execute_script('return window.__pdm.content(arguments[0])', item)
        return last['content'] == expected and last['text'] in (None, expected)

    try:
        WebDriverWait(browser, 8).until(matches)
    except TimeoutException as error:
        raise AssertionError(f'expected document {expected!r}; last editor state {last!r}') from error


def _wait_rendered_pictures(browser, item, fmt, count):
    """Wait until the editor shows exactly *count* pictures and every one of them rendered."""
    last = None

    def rendered(driver):
        nonlocal last
        last = driver.execute_script('return window.__pdm.pictures(arguments[0], arguments[1])', item, fmt)
        return len(last) == count and all(picture['rendered'] for picture in last)

    try:
        WebDriverWait(browser, 8).until(rendered)
    except TimeoutException as error:
        raise AssertionError(f'expected {count} rendered picture(s); the editor shows {last!r}') from error


def _document(browser, item):
    return browser.execute_script('return window.__pdm.content(arguments[0])', item)


def _leave_page(browser):
    try:
        browser.execute_script("""
          if (window.__yomuxDirtyFileNavigationGuard) {
            window.removeEventListener('beforeunload', window.__yomuxDirtyFileNavigationGuard);
          }
        """)
    finally:
        browser.get('about:blank')


def _open_workspace(browser, server, request, documents, finder_root=None, finder_mode='fixed'):
    """Open *documents* ([(path, mode)]) side by side, with Finder at *finder_root* when given.

    *finder_mode* is Finder's root mode: 'fixed' keeps the chosen folder, 'sync' (the default for a
    new user) follows the focused tab.
    """
    request.addfinalizer(lambda: _leave_page(browser))
    start_with_empty_session_storage(browser)
    browser.get(server.base_url)
    WebDriverWait(browser, 20).until(lambda driver: driver.execute_script(
        "return initialAppShellPainted && typeof openFileExplorerAt === 'function' && "
        "typeof openFileInEditor === 'function' && typeof applyLayoutSlots === 'function' && Boolean(document.querySelector('#grid'))"))
    browser.execute_script(PAGE_HELPERS)
    items = browser.execute_async_script("""
      const [documents, finderRoot, finderMode, done] = arguments;
      (async () => {
        // Normal Tabber mode keeps one main pane; side-by-side panes need the advanced layout.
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
        // Opening a file makes Finder reveal it from its own root; choose the root afterwards.
        if (finderRoot) {
          setFileExplorerRootMode(finderMode, {sync: false});
          await openFileExplorerAt(finderRoot, {manualSelection: true, user: true});
        }
        return items;
      })().then(done, error => done({error: String(error?.stack || error)}));
    """, [[str(path), mode] for path, mode in documents], str(finder_root) if finder_root else None, finder_mode)
    assert isinstance(items, list) and all(isinstance(item, str) for item in items), items
    if finder_root:
        WebDriverWait(browser, 10).until(lambda driver: driver.execute_script(
            'return currentFileExplorerRoot() === arguments[0]', str(finder_root)))
    return items


def _ready_editor(browser, item, fmt, mode, *, picture):
    _probe(browser, 'ready', item, fmt, mode)
    if picture:
        _probe(browser, 'picture', item, fmt)


def _held_at_landing_point(browser, end):
    """The held drag's state once the drop caret marks *end*; the last state on a bounded timeout."""
    last = None

    def landed(driver):
        nonlocal last
        last = driver.execute_script('return window.__pdm.held()')
        return last if last['caretShown'] and abs(last['caretLeft'] - end['x']) <= 3 else False

    try:
        return WebDriverWait(browser, 3).until(landed)
    except TimeoutException:
        raise AssertionError(f'drop caret never marked the landing point {end!r}; last held state {last!r}') from None


def _hover_over_folder(browser, folder, item, point):
    """The Finder folder's drop state while a picture is held over it; the last state on a bounded timeout."""
    last = None

    def settled(driver):
        nonlocal last
        last = driver.execute_script("""
          const [path, item, x, y] = arguments;
          const row = window.__pdm.visibleRow(path), frame = window.__pdm.frame(item);
          const under = document.elementFromPoint(x, y), caret = document.querySelector('.file-editor-drop-caret');
          return {highlighted: Boolean(row?.classList.contains('finder-move-drop-target')),
            active: Boolean(fileEditorImageMoveState.active),
            dropEffects: window.__pdmDropEffects.filter(entry => entry.type === 'dragover').map(entry => entry.value),
            dropEffectTargets: window.__pdmDropEffects.slice(-4).map(entry => `${entry.type}:${entry.target}=${entry.value}`),
            marked: [...document.querySelectorAll('.finder-move-drop-target')].map(node => `${window.__pdm.describe(node)}[${node.dataset.path || ''}]`),
            pageCursor: under ? getComputedStyle(under).cursor : null, under: window.__pdm.describe(under),
            root: currentFileExplorerRoot(), drag: (window.__pdmDrag || []).slice(-4),
            caretShown: Boolean(caret && !caret.hidden)};
        """, str(folder), item, point['x'], point['y'])
        return last if last['highlighted'] and last['dropEffects'][-1:] == ['copy'] else False

    try:
        return WebDriverWait(browser, 3).until(settled)
    except TimeoutException:
        return last


@contextmanager
def _native_drag(browser, start, end, *, steps, modifiers=0):
    """Hold a real pointer drag from *start* to *end*; a failed assertion still releases the button."""
    released = []

    def release(point=end):
        released.append(point)
        cdp_release(browser, point, modifiers=modifiers)

    browser.execute_script('window.__pdm.recordDrag()')
    cdp_drag_hold(browser, start, end, steps=steps, modifiers=modifiers)
    # Blink answers the move that enters a new element with dragenter only; dragover there comes
    # with the next pointer update. An OS drag keeps sending updates while the hand rests, so dwell.
    for dy in (1, 0):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': 'mouseMoved', 'x': end['x'], 'y': end['y'] + dy, 'button': 'left', 'buttons': 1, 'modifiers': modifiers})
    try:
        yield release
    finally:
        if not released:
            cdp_release(browser, end, modifiers=modifiers)


@pytest.mark.parametrize(('fmt', 'mode', 'kind', 'operation'), _cells(('move', 'alt-copy')))
def test_picture_drag_inside_one_tab(browser, picture_server, tmp_path, request, web_picture_url,
                                     fmt, mode, kind, operation):
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    picture = Picture(kind, workspace / 'pics', web_picture_url)
    picture.write()
    document = workspace / f'doc.{fmt}'
    source = _source_document(fmt, picture.markup(fmt))
    document.write_text(source, encoding='utf-8')
    [item] = _open_workspace(browser, picture_server, request, [(document, mode)])
    _ready_editor(browser, item, fmt, mode, picture=True)
    start = _probe(browser, 'picture', item, fmt)
    end = _probe(browser, 'textPoint', item, fmt, 6)
    copy = operation == 'alt-copy'
    browser.execute_script('window.__pdm.recordDragImages(arguments[0])', item)
    with _native_drag(browser, start, end, steps=12, modifiers=1 if copy else 0) as release:
        held = _held_at_landing_point(browser, end)
        assert held['active'], f'no picture drag started: {held!r}'
        images = browser.execute_script('return window.__pdmDragImages')
        # A visible thumbnail, not an invisible 1px image, is what lets the OS show its copy badge.
        [image] = images
        assert image['connected'] and image['visible'], image
        assert 0 < image['width'] <= 96 and 0 < image['height'] <= 96, image
        assert 0 < image['opacity'] < 1, image
        # A web picture comes from another origin, which hides its pixels; every other kind must show them.
        assert image['painted'] is (None if kind == 'url-png' else True), image
        release()
    _wait_document(browser, item, _moved_document(fmt, picture.markup(fmt), copy))
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return window.__pdm.dragThumbnails(arguments[0]) === 0', item))
    _wait_rendered_pictures(browser, item, fmt, 2 if copy else 1)
    if picture.path:
        assert picture.path.read_bytes() == picture.bytes


def _wait_hosts(browser, item, fmt, expected):
    """Wait until the pictures ViewEdit renders sit in exactly the *expected* blocks, in order, all rendered."""
    last = None

    def matches(driver):
        nonlocal last
        last = driver.execute_script('return window.__pdm.pictureHosts(arguments[0], arguments[1])', item, fmt)
        return last == expected

    try:
        WebDriverWait(browser, 8).until(matches)
    except TimeoutException as error:
        raise AssertionError(f'expected pictures in blocks {expected!r}; ViewEdit shows {last!r}') from error
    _wait_rendered_pictures(browser, item, fmt, len(expected))


def _wait_saved(browser, path, expected):
    """Wait for autosave to leave exactly *expected* on disk."""
    wait_saved_text(browser, path, expected)


def _undo_once(browser, item, fmt, path, original, hosts):
    """One Undo must bring back the document before the drop in TextEdit, ViewEdit and on disk."""
    _probe(browser, 'focusTextEdit', item)
    native_logical_key(browser, 'z', [native_editor_modifier(browser)])
    _wait_document(browser, item, original)
    _wait_hosts(browser, item, fmt, hosts)
    _wait_saved(browser, path, original)


def _hosts_of(fmt, markdown_host, html_host):
    return [markdown_host if fmt == 'md' else html_host]


def _same_file_hosts(fmt, copy):
    first, second = ('Before', 'Target') if fmt == 'md' else ('first', 'second')
    return [first, second] if copy else [second]


@pytest.mark.parametrize(('fmt', 'kind', 'operation'), [
    pytest.param(fmt, kind, operation, id=f'{fmt}-{kind}-{operation}')
    for fmt in ('md', 'html') for kind in _route_kinds(fmt)
    for operation in ('move', 'alt-copy')])
def test_picture_drag_from_viewedit_into_textedit_of_the_same_file(
        browser, picture_server, tmp_path, request, web_picture_url, fmt, kind, operation):
    """In Split the picture's source text moves (Alt: copies) to the TextEdit drop point, as one undo step."""
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    picture = Picture(kind, workspace / 'pics', web_picture_url)
    picture.write()
    document = workspace / f'doc.{fmt}'
    source = _source_document(fmt, picture.markup(fmt))
    document.write_text(source, encoding='utf-8')
    [item] = _open_workspace(browser, picture_server, request, [(document, 'split')])
    _ready_editor(browser, item, fmt, 'split', picture=True)
    start = _probe(browser, 'picture', item, fmt)
    end = _probe(browser, 'textEditorPoint', item, 6)
    copy = operation == 'alt-copy'
    with _native_drag(browser, start, end, steps=12, modifiers=1 if copy else 0) as release:
        held = _held_at_landing_point(browser, end)
        assert held['active'], f'no picture drag started: {held!r}'
        release()
    moved = _moved_document(fmt, picture.markup(fmt), copy)
    _wait_document(browser, item, moved)
    _wait_hosts(browser, item, fmt, _same_file_hosts(fmt, copy))
    _wait_saved(browser, document, moved)
    if picture.path:
        assert picture.path.read_bytes() == picture.bytes
    _undo_once(browser, item, fmt, document, source, _hosts_of(fmt, 'Before', 'first'))
    _wait_document(browser, item, source)


@pytest.mark.parametrize(('fmt', 'target_fmt', 'kind'), [
    pytest.param(fmt, target_fmt, kind, id=f'{fmt}-to-{target_fmt}-{kind}')
    for fmt, target_fmt in (('md', 'md'), ('md', 'html'), ('html', 'md'))
    for kind in _route_kinds(fmt)])
def test_picture_drag_from_viewedit_into_textedit_of_another_file(
        browser, picture_server, tmp_path, request, web_picture_url, fmt, target_fmt, kind):
    """Another file's TextEdit receives a copy in its own format; the source file is untouched."""
    workspace = tmp_path / 'ws'
    (workspace / 'src').mkdir(parents=True)
    picture = Picture(kind, workspace / 'src' / 'pics', web_picture_url)
    picture.write()
    source_path = workspace / 'src' / f'source.{fmt}'
    source = _source_document(fmt, picture.markup(fmt))
    source_path.write_text(source, encoding='utf-8')
    target_path = workspace / 'dst' / f'target.{target_fmt}'
    target_path.parent.mkdir()
    original = _target_document(target_fmt)
    target_path.write_text(original, encoding='utf-8')
    source_item, target_item = _open_workspace(browser, picture_server, request, [(source_path, 'split'), (target_path, 'split')])
    _ready_editor(browser, source_item, fmt, 'split', picture=True)
    _ready_editor(browser, target_item, target_fmt, 'split', picture=False)
    start = _probe(browser, 'picture', source_item, fmt)
    end = _probe(browser, 'textEditorPoint', target_item, 6)
    with _native_drag(browser, start, end, steps=16) as release:
        held = _held_at_landing_point(browser, end)
        assert held['active'], f'no picture drag started: {held!r}'
        release()
    expected = _target_document(target_fmt, picture.carried_reference(target_fmt, '../src/'))
    _wait_document(browser, target_item, expected)
    _wait_hosts(browser, target_item, target_fmt, _hosts_of(target_fmt, 'Target', 'second'))
    _wait_saved(browser, target_path, expected)
    _wait_hosts(browser, source_item, fmt, _hosts_of(fmt, 'Before', 'first'))
    assert _document(browser, source_item)['content'] == source, 'the source tab keeps its picture'
    assert source_path.read_text(encoding='utf-8') == source
    if picture.path:
        assert picture.path.read_bytes() == picture.bytes
    _undo_once(browser, target_item, target_fmt, target_path, original, [])


@pytest.mark.parametrize(('fmt', 'mode', 'kind', 'target_fmt'), _cells(('md', 'html')))
def test_picture_drag_into_another_tab(browser, picture_server, tmp_path, request, web_picture_url,
                                       fmt, mode, kind, target_fmt):
    workspace = tmp_path / 'ws'
    (workspace / 'src').mkdir(parents=True)
    picture = Picture(kind, workspace / 'src' / 'pics', web_picture_url)
    picture.write()
    source_path = workspace / 'src' / f'source.{fmt}'
    source = _source_document(fmt, picture.markup(fmt))
    source_path.write_text(source, encoding='utf-8')
    target_path = workspace / 'dst' / f'target.{target_fmt}'
    target_path.parent.mkdir(parents=True)
    target_path.write_text(_target_document(target_fmt), encoding='utf-8')
    source_item, target_item = _open_workspace(browser, picture_server, request, [(source_path, mode), (target_path, mode)])
    _ready_editor(browser, source_item, fmt, mode, picture=True)
    _ready_editor(browser, target_item, target_fmt, mode, picture=False)
    start = _probe(browser, 'picture', source_item, fmt)
    end = _probe(browser, 'textPoint', target_item, target_fmt, 6)
    with _native_drag(browser, start, end, steps=16) as release:
        held = _held_at_landing_point(browser, end)
        assert held['active'], f'no picture drag started: {held!r}'
        release()
    expected = _target_document(target_fmt, picture.carried_reference(target_fmt, '../src/'))
    _wait_document(browser, target_item, expected)
    _wait_rendered_pictures(browser, target_item, target_fmt, 1)
    _wait_rendered_pictures(browser, source_item, fmt, 1)
    assert _document(browser, source_item)['content'] == source, 'the source tab keeps its picture'
    assert source_path.read_bytes() == source.encode()
    if picture.path:
        assert picture.path.read_bytes() == picture.bytes


@pytest.mark.parametrize(('fmt', 'mode', 'extension'), [
    pytest.param(fmt, mode, extension, id=f'{fmt}-{mode}-file-{extension}')
    for fmt, mode in MODES for extension in ('png', 'svg')])
def test_finder_image_row_drag_into_tab(browser, picture_server, tmp_path, request, fmt, mode, extension):
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    # The image sits beside the document, in the Finder folder the document's tab also follows.
    picture = Picture(f'file-{extension}', workspace, None, folder='')
    picture.write()
    document = workspace / f'doc.{fmt}'
    document.write_text(_target_document(fmt), encoding='utf-8')
    before = sorted(path.relative_to(workspace) for path in workspace.rglob('*'))
    [item] = _open_workspace(browser, picture_server, request, [(document, mode)], finder_root=workspace)
    _ready_editor(browser, item, fmt, mode, picture=False)
    start = _probe(browser, 'row', str(picture.path))
    end = _probe(browser, 'textPoint', item, fmt, 6)
    browser.execute_script('window.__pdm.countRequests()')
    with _native_drag(browser, start, end, steps=16) as release:
        held = _held_at_landing_point(browser, end)
        assert held['splitPreview'] == 0, f'a picture headed into editor text shows no split preview: {held!r}'
        release()
    _wait_document(browser, item, _target_document(fmt, picture.carried_reference(fmt, '')))
    _wait_rendered_pictures(browser, item, fmt, 1)
    requests = browser.execute_script('return window.__pdmRequests')
    assert '/api/upload' not in requests, requests
    # Autosave writes through a temporary file; list the folder only after that save has landed.
    _wait_saved(browser, document, _target_document(fmt, picture.carried_reference(fmt, '')))
    # A reference, not a copy: no new file appears and the picture keeps its bytes.
    assert sorted(path.relative_to(workspace) for path in workspace.rglob('*')) == before
    assert picture.path.read_bytes() == picture.bytes


def _name_cells():
    """Every picture kind with a name of its own, and every kind that can lack one (a file always has one)."""
    return [pytest.param(fmt, mode, kind, named, id=f'{fmt}-{mode}-{kind}-{"named" if named else "unnamed"}')
            for fmt, mode in MODES for kind in (MARKDOWN_KINDS if fmt == 'md' else HTML_KINDS)
            for named in (True, False) if named or not kind.startswith('file-')]


def _download_url_item(data):
    [item] = [entry for entry in data['items'] if entry['mimeType'].lower() == 'downloadurl']
    mime, name, url = item['data'].split(':', 2)
    return mime, name, url


@pytest.mark.parametrize(('fmt', 'mode', 'kind', 'named'), _name_cells())
def test_picture_has_one_file_name_everywhere(browser, picture_server, tmp_path, request, web_picture_url,
                                              fmt, mode, kind, named):
    """Drag out to the OS file manager, Save As into Finder and right-click Download name the file alike.

    A picture with a name of its own keeps it; one without gets YOmux's dated pasted-image name,
    chosen once for the drag so the drag-out name and the Save As suggestion are the same string.
    The drag-out data is what Chromium hands the OS (captured through DevTools drag interception;
    the macOS Finder itself cannot be driven from here).
    """
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    picture = Picture(kind, workspace / 'pics', web_picture_url, named=named)
    picture.write()
    document = workspace / f'doc.{fmt}'
    document.write_text(_source_document(fmt, picture.markup(fmt)), encoding='utf-8')
    out = workspace / 'out'
    out.mkdir()
    [item] = _open_workspace(browser, picture_server, request, [(document, mode)], finder_root=workspace)
    _ready_editor(browser, item, fmt, mode, picture=True)
    start = _probe(browser, 'picture', item, fmt)
    row = _probe(browser, 'row', str(out))
    browser.execute_script('window.__pdm.answerSaveAs(); window.__pdm.recordDownloads()')
    spy = CdpDragSpy(browser)
    try:
        data = spy.drag(start, row, steps=16)
        assert data, 'the browser reported no native drag for the picture'
        mime, name, url = _download_url_item(data)
        # The same drag continues onto the Finder folder: YOmux's Save As dialog suggests its name.
        for kind_of_event in ('dragEnter', 'dragOver', 'drop'):
            spy.call('Input.dispatchDragEvent', type=kind_of_event, x=row['x'], y=row['y'], data=data)
    finally:
        spy.close()
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script('return window.__saveAsPrompts.length') == 1)
    [suggestion] = browser.execute_script('return window.__saveAsPrompts')
    extension = picture.save_extension
    if named:
        assert name == f'diagram.{extension}'
    else:
        assert re.fullmatch(rf'\d{{8}}-\d{{3}}\.{extension}', name), name
    assert suggestion == name, 'the Save As suggestion is the name the OS file manager would create'
    assert mime == {'png': 'image/png', 'gif': 'image/gif', 'jpg': 'image/jpeg', 'webp': 'image/webp', 'svg': 'image/svg+xml'}[extension]
    saved = out / name
    # A saved file exists, empty, before its bytes arrive, so wait for the bytes themselves.
    WebDriverWait(browser, 10).until(lambda _driver: disk_bytes(saved) == picture.bytes)
    # What the OS file manager would fetch is the picture itself.
    if picture.family in ('data', 'inline'):
        assert url.startswith('data:')
        assert _data_uri_bytes(url) == picture.bytes
    if picture.family == 'inline':
        assert ET.fromstring(_data_uri_bytes(url)).tag == f'{{{SVG_NS}}}svg'
    else:
        assert url.startswith(('data:', 'http://', 'https://', 'blob:')), url
    # Right-click Download: a named picture downloads under the same name; an unnamed one gets a dated name of its own.
    _right_click_download(browser, item, fmt)
    [download] = browser.execute_script('return window.__pdmDownloads')
    if named:
        assert download == name
    else:
        assert re.fullmatch(rf'\d{{8}}-\d{{3}}\.{extension}', download), download


def _right_click_download(browser, item, fmt):
    point = _probe(browser, 'picture', item, fmt)
    for kind_of_event, buttons in (('mousePressed', 2), ('mouseReleased', 0)):
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': kind_of_event, 'x': point['x'], 'y': point['y'], 'button': 'right', 'buttons': buttons, 'clickCount': 1})
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("""
      const button = [...document.querySelectorAll('.markdown-preview-context-menu button')]
        .find(node => node.textContent.trim() === t('common.download'));
      if (!button) return false;
      button.click();
      return true;
    """))
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script('return window.__pdmDownloads.length') == 1)


# A pinned Finder only skips following the focused tab (the root mode); the picture kind never
# reaches that code, so file-png covers pinned and every kind runs under following.
@pytest.mark.parametrize(('fmt', 'mode', 'kind', 'finder'), [
    cell for cell in _cells(('pinned', 'following'), all_file_formats=True)
    if cell.values[3] == 'following' or cell.values[2] == 'file-png'])
def test_picture_drag_onto_finder_folder_saves_a_copy(browser, picture_server, tmp_path, request, web_picture_url,
                                                     fmt, mode, kind, finder):
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    picture = Picture(kind, workspace / 'pics', web_picture_url)
    picture.write()
    document = workspace / f'doc.{fmt}'
    source = _source_document(fmt, picture.markup(fmt))
    document.write_text(source, encoding='utf-8')
    out = workspace / 'out'
    out.mkdir()
    taken = out / f'diagram.{picture.save_extension}'
    taken.write_bytes(b'existing')
    # A pinned Finder keeps its folder; a following Finder (the default) tracks the focused tab, and
    # the folder the user aimed at must stay where it was for the whole gesture either way.
    [item] = _open_workspace(browser, picture_server, request, [(document, mode)], finder_root=workspace,
                             finder_mode='fixed' if finder == 'pinned' else 'sync')
    _ready_editor(browser, item, fmt, mode, picture=True)
    start = _probe(browser, 'picture', item, fmt)
    end = _probe(browser, 'row', str(out))
    browser.execute_script('window.__pdm.answerSaveAs(); window.__pdm.recordDropEffects()')
    over = {'x': end['x'] + 1, 'y': end['y']}
    with _native_drag(browser, start, end, steps=16) as release:
        # One more move over the folder, so the dragover decisions read back are the ones made there.
        browser.execute_script('window.__pdmDropEffects = []')
        browser.execute_cdp_cmd('Input.dispatchMouseEvent', {
            'type': 'mouseMoved', 'x': over['x'], 'y': over['y'], 'button': 'left', 'buttons': 1})
        hover = _hover_over_folder(browser, out, item, over)
        assert hover['active'], f'no picture drag started: {hover!r}'
        assert hover['highlighted'], f'the folder row must show it takes the picture: {hover!r}'
        assert not hover['caretShown'], f'no editor drop caret over Finder: {hover!r}'
        assert hover['dropEffects'] and hover['dropEffects'][-1] == 'copy', f'copy cursor over the folder: {hover!r}'
        release(over)
    saved = out / f'diagram-2.{picture.save_extension}'
    try:
        WebDriverWait(browser, 10).until(lambda _driver: disk_bytes(saved) == picture.bytes)
    except TimeoutException as error:
        listing = {path.name: path.read_bytes()[:60] for path in out.iterdir()}
        prompts = browser.execute_script('return window.__saveAsPrompts')
        raise AssertionError(f'expected {saved.name} with the picture bytes; out/ holds {listing!r}; '
                             f'Save As prompts {prompts!r}') from error
    assert browser.execute_script('return window.__saveAsPrompts') == [saved.name]
    if picture.save_extension == 'svg':
        assert ET.fromstring(saved.read_bytes()).tag == f'{{{SVG_NS}}}svg'
    assert taken.read_bytes() == b'existing'
    assert _document(browser, item)['content'] == source, 'saving a copy leaves the document unchanged'
    assert document.read_bytes() == source.encode()


# ---------------------------------------------------------------------------------------------------
# These tests share one server per worker (the picture_server fixture), so a case must start from
# what a fresh server gives. The first case leaves as much behind as a picture test can: several open
# documents, a Finder rooted in another folder in its follow-the-focused-tab mode, Tabber in advanced
# mode, and a document the editor autosaved. The next case then loads the same shared server through the
# harness's own page and profile reset, and must observe exactly what the same steps observe on a server
# that never saw the first case.
# ---------------------------------------------------------------------------------------------------

OBSERVE = r"""
const done = arguments[arguments.length - 1];
(async () => {
  // The session token is this fixture's own. The repo info is a cache the page fills in when its git
  // lookup answers, and the tip index is written when the startup tip appears, so whether either exists yet
  // at the moment of observation is timing, not carried-over state (a reset leaves neither behind).
  const ignored = key => key === 'yomux.test.sessionToken' || /\.(fileExplorer\.repoInfo|startupHelper\.index)\.v1$/.test(key);
  const dump = storage => Object.fromEntries(Object.keys(storage).sort()
    .filter(key => !ignored(key)).map(key => [key, storage.getItem(key)]));
  const {mtime_ns: settingsMtime, ...settings} = await (await fetch('/api/settings')).json();
  // Which server process answered, and when its settings file was written, differ between any two servers.
  delete settings.index_settings_status.worker_incarnation;
  return {
    settingsMtime,
    tabberMode, finderRoot: currentFileExplorerRoot(), finderRootMode: fileExplorerRootModeValue(),
    items: activePaneItems(), localStorage: dump(localStorage), sessionStorage: dump(sessionStorage),
    // The page's address records its layout; its state= part also holds scroll and caret positions that settle on their own schedule.
    address: Object.fromEntries(['sessions', 'layout', 'tabs'].map(name => [name, new URLSearchParams(location.search).get(name)])), settings,
  };
})().then(done, error => done({error: String(error?.stack || error)}));
"""


def _observe(browser):
    state = browser.execute_async_script(OBSERVE)
    assert 'error' not in state, state
    return state


def _same_for_any_server(state, server, workspace):
    """The observation as text with what is unique to one server (its directories, port, ids) named."""
    text = unquote(json.dumps(state, sort_keys=True))
    for value, name in ((workspace, '<workspace>'), (server.paths.root, '<server>'), (server.port, '<port>')):
        text = text.replace(str(value), name)
    text = re.sub(r'yt-\d+-[0-9a-f]+-1', '<tmux session>', text)
    text = re.sub(r'client-[0-9a-z]+-[0-9a-f]+', '<client id>', text)
    text = re.sub(r'\b1[0-9]{9}\.[0-9]+', '<epoch seconds>', text)
    return json.loads(re.sub(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '<id>', text))


def _first_load(browser, request, server, workspace):
    """What a case sees when it opens one document on *server*, with the page then left as a test leaves it."""
    workspace.mkdir()
    document = workspace / 'doc.md'
    document.write_text('Target text here.\n', encoding='utf-8')
    _open_workspace(browser, server, request, [(document, 'split')])
    observed = _observe(browser)
    client, settings_mtime = observed['sessionStorage']['yomux.browserClient'], observed.pop('settingsMtime')
    _leave_page(browser)
    reset_reused_browser_after_test(request)
    return _same_for_any_server(observed, server, workspace), client, settings_mtime


def _leave_everything_open(browser, request, server, workspace, elsewhere):
    workspace.mkdir()
    elsewhere.mkdir()
    documents = [workspace / 'one.md', workspace / 'two.html', workspace / 'three.md']
    for document, text in zip(documents, ('First.\n', '<p>Second.</p>', 'Third.\n'), strict=True):
        document.write_text(text, encoding='utf-8')
    (elsewhere / 'other.txt').write_text('other\n', encoding='utf-8')
    items = _open_workspace(
        browser, server, request, [(document, 'split') for document in documents],
        finder_root=elsewhere)
    assert _observe(browser)['finderRoot'] == str(elsewhere)
    # Sync mode follows the focused tab, so this keeps the root set above only until the next focus change.
    browser.execute_script("setFileExplorerRootMode('sync', {sync: false})")
    _probe(browser, 'focusTextEdit', items[0])
    browser.execute_cdp_cmd('Input.insertText', {'text': 'Edited. '})
    _wait_saved(browser, documents[0], 'Edited. First.\n')
    left = _observe(browser)
    assert left['tabberMode'] == 'advanced' and left['finderRootMode'] == 'sync' and len(left['items']) >= 2, left
    client = left['sessionStorage']['yomux.browserClient']
    _leave_page(browser)
    reset_reused_browser_after_test(request)
    return client, left['settingsMtime']


def test_a_case_on_the_shared_picture_server_starts_like_one_on_a_fresh_server(
        browser, picture_server, isolated_dev_server, tmp_path, request):
    fresh, _, _ = _first_load(browser, request, isolated_dev_server, tmp_path / 'fresh-workspace')
    left_client, left_settings_mtime = _leave_everything_open(
        browser, request, picture_server, tmp_path / 'busy-workspace', tmp_path / 'elsewhere')
    reused, reused_client, reused_settings_mtime = _first_load(
        browser, request, picture_server, tmp_path / 'next-workspace')
    # Compare key by key so a failure names the part of the page's state that leaked.
    assert reused.keys() == fresh.keys()
    for key in fresh:
        assert reused[key] == fresh[key], f'{key} differs on the reused server: {reused[key]!r} != {fresh[key]!r}'
    # The server tracks watches and activity per browser client id, so the next case must be a new client.
    assert reused_client != left_client
    # The saved settings file is the one piece of server state a case could change, and it was not.
    assert reused_settings_mtime == left_settings_mtime
