const {
  assert,
  fs,
  vm,
  TestElement,
  sourceBetween,
  test,
  testAsync,
  runSuites,
} = require('./browser_helpers/layout_test_helper');
const {runEditorPreviewSuite} = require('./browser_helpers/editor_preview_suite');

test('HTML ViewEdit retries belong to their path and mode', () => {
  const source = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
  const timers = [];
  const schedule = vm.runInNewContext(sourceBetween(source,
    'const htmlViewEditLoadRetryDelaysMs', 'async function renderHtmlViewEditWhenReady') +
    '\nscheduleHtmlViewEditLoadRetry', {
      setTimeout: (callback, delay) => timers.push({callback, delay}),
      recordJsDebugEvent() {}, retryHtmlViewEditLoad() {},
    });
  const pane = {}, panel = {isConnected: true};
  const attempt = (path, mode) => ({path, mode, failed: true});
  schedule(panel, pane, attempt('/first.html', 'split'));
  schedule(panel, pane, attempt('/first.html', 'split'));
  schedule(panel, pane, attempt('/second.html', 'split'));
  schedule(panel, pane, attempt('/second.html', 'preview'));
  assert.deepStrictEqual(timers.map(timer => timer.delay), [3000, 10000, 3000, 3000]);
});

test('HTML runtime errors refresh the actual preview pane', () => {
  const source = fs.readFileSync('static_src/js/yomux/89_preview_renderers.js', 'utf8');
  const listeners = {}, pane = {}, panel = {pane}, refreshed = [];
  vm.runInNewContext(sourceBetween(source, "// The debug capture in 10_core_utils", 'function syncHtmlViewEditProblems'), {
    window: {addEventListener: (type, callback) => { listeners[type] = callback; }},
    document: {querySelectorAll: () => [panel]},
    fileEditorPanelPreviewPane: panel => panel.pane,
    syncHtmlViewEditProblems: value => refreshed.push(value),
  });
  listeners.error();
  listeners.unhandledrejection();
  assert.deepStrictEqual(refreshed, [pane, pane]);
});

test('HTML embedded scroll restoration consumes its saved position', () => {
  const source = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
  const restored = [], element = {}, container = {_previewEmbeddedScrollPosition: {top: 75, left: 4}};
  const restore = vm.runInNewContext(sourceBetween(source, 'function restorePreviewEmbeddedScrollPosition',
    'function restoreElementScrollPosition') + '\nrestorePreviewEmbeddedScrollPosition', {
    installPreviewEmbeddedScrollOwnershipCapture: () => element,
    restoreElementScrollPosition: (_element, top, left) => restored.push({top, left}),
  });
  assert.equal(restore(container, {}), true);
  assert.equal(restore(container, {}), true);
  assert.deepStrictEqual(restored, [{top: 75, left: 4}]);
  assert.equal(container._previewEmbeddedScrollPosition, undefined);
});

test('HTML visual source edits preserve surrounding bytes at every text boundary', () => {
  const js = fs.readFileSync('static_src/js/yomux/89_preview_renderers.js', 'utf8');
  const [patch, boundary] = vm.runInNewContext(sourceBetween(js, 'function htmlViewEditPatch', 'function installHtmlViewEdit') +
    '\n[htmlViewEditPatch, htmlViewEditDeletionBoundary]');
  const prefix = "<!DOCTYPE HTML><!-- keep --><HTML lang=en><P title='exact'>";
  const suffix = '</P><hr/><SCRIPT type=application/json>{}</SCRIPT></HTML>';
  const replacement = [['', ''], ['z', 'z'], ['<>&', '&lt;&gt;&amp;'], ['\r\n', '<br>'], ['x\ny', 'x<br>y']];
  for (const raw of ['', 'x', 'ab cd', '  a\tb  ', 'first\nsecond']) {
    const source = prefix + raw + suffix;
    for (let start = 0; start <= raw.length; start++) {
      for (let end = start; end <= raw.length; end++) {
        for (const [value, encoded] of replacement) {
          const edit = patch({from: prefix.length}, start, end, value, false);
          const {from, to, insert} = edit.changes;
          assert.equal(source.slice(0, from) + insert + source.slice(to),
            prefix + raw.slice(0, start) + encoded + raw.slice(end) + suffix);
          assert.equal(edit.caret, from + encoded.length);
          assert.equal(edit.structural, encoded.includes('<br>'));
        }
      }
    }
  }
  const atom = {from: 4, offsets: [0, 1, undefined, 8, 9]};
  assert.equal(patch(atom, 2, 3, '', false), null);
  assert.equal(patch(atom, 1, 2, 'a', false), null);
  assert.equal(patch(atom, 1, 3, '', false).changes.to, 12);
  assert.equal(patch({from: 4}, 0, 0, '\n', true).changes.insert, '\n');
  const afterRule = patch({from: 4, wrap: true}, 0, 0, '<', false);
  assert.equal(afterRule.changes.insert, '<p>&lt;</p>');
  assert.equal(afterRule.caret, 11);
  for (const grapheme of ['é', 'e\u0301', '😀', '👩‍💻', '🇺🇸']) {
    const text = 'a' + grapheme + 'b';
    const end = 1 + grapheme.length;
    assert.equal(boundary(text, 1, false), end);
    assert.equal(boundary(text, end, true), 1);
    assert.equal(boundary(text, 0, true), 0);
    assert.equal(boundary(text, text.length, false), text.length);
  }
  assert.equal(boundary('afjb', 1, false, atom.offsets), 3, 'a multi-character reference is one source atom');
});

test('file merges retain compatible changes and keep line endings exact', () => {
  const source = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
  const merge = vm.runInNewContext(sourceBetween(source, 'function diffRowsForLines', 'function fileCompareLineHtml') + '\nmergeOpenFileText');
  assert.equal(merge('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n').content, 'A\nb\nC\n');
  assert.equal(merge('a\nb\nc', 'a\n\nb\nc', 'a\nb\nC').content, 'a\n\nb\nC');
  assert.equal(merge('a\nb\nc\n', 'a\nc\n', 'a\nb\nc\nend\n').content, 'a\nc\nend\n');
  assert.equal(merge('a\nb\nc\n', 'A\nb\nC\n', 'A\nB\nc\n').content, 'A\nB\nC\n');
  const overlap = merge('a\nb\nc\nd\ne\n', 'A\nb\nMine\nd\ne\n', 'a\nb\nTheirs\nd\nE\n');
  assert.equal(overlap.useDraft, 'A\nb\nMine\nd\nE\n');
  assert.equal(overlap.useDisk, 'A\nb\nTheirs\nd\nE\n');
  const adjacent = merge('a\nb\nc\n', 'A\nMine\nc\n', 'a\nTheirs\nC\n');
  assert.equal(adjacent.useDraft, 'A\nMine\nC\n');
  assert.equal(adjacent.useDisk, 'A\nTheirs\nC\n');
  assert.equal(merge('a\nb\nc\n', 'A\nMine\nextra\nc\n', 'a\nTheirs\nC\n').needsManual, true);
  assert.equal(merge('a\nb\nc\n', 'a\nb\nextra\nc\n', 'a\nb\nC\n').content, 'a\nb\nextra\nC\n');
  const insertions = merge('a\nb\n', 'a\nleft\nb\n', 'a\nright\nb\n');
  assert.equal(insertions.useDraft, 'a\nleft\nb\n');
  assert.equal(insertions.useDisk, 'a\nright\nb\n');
});

test('Markdown and HTML Split preview deadlines keep the latest draft with or without sharing', () => {
  const source = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
  const timers = [];
  const renders = [];
  const context = vm.createContext({
    performance: {now: () => 100},
    setTimeout(callback, delay) { return timers.push({callback, delay}); },
    previewKindForPath: path => path.endsWith('.html') ? 'html' : 'markdown',
    fileEditorPanelPreviewPane: panel => panel.pane,
    fileEditorPanelMode: () => 'split',
    fileEditorPanelState: panel => panel.state,
    fileEditorStateWritable: state => state.writable !== false,
    previewScrollUserOwnsElementNow: () => false,
    renderFileEditorPreviewSurface(_panel, _pane, _path, text) { renders.push(text); },
  });
  vm.runInContext(sourceBetween(source, 'function codeMirrorSplitPreviewDelay', 'function commitCodeMirrorSource'), context);
  for (const [length, lines, expected] of [[300, 10, 0], [16000, 700, 60], [291587, 3141, 125],
    [290000, 10800, 250], [700000, 18000, 400]]) {
    for (const shared of [false, true]) {
      for (const [path, minimumDelay] of [['year.md', 0], ['test.html', 50]]) {
        const doc = {length, lines, toString: () => 'first'};
        const panel = {_cmPath: path, _cmView: {state: {doc}}, pane: {},
          state: {kind: 'text', content: 'saved', _shareActive: shared}};
        assert(context.scheduleCodeMirrorSplitPreview(panel, path));
        const timer = timers.at(-1);
        assert.equal(timer.delay, Math.max(expected, minimumDelay), path);
        panel._cmView.state.doc = {...doc, toString: () => 'latest'};
        if (path.endsWith('.html')) assert.equal(context.codeMirrorSplitPreviewText(panel, path, panel.state), 'latest');
        assert(context.scheduleCodeMirrorSplitPreview(panel, path));
        assert.equal(timers.at(-1), timer, 'later input keeps the scheduled deadline');
        timer.callback();
        assert.equal(renders.at(-1), 'latest');
        assert.equal(panel.state.content, 'saved');
        assert.equal(context.codeMirrorSplitPreviewText(panel, path, panel.state), 'latest');
      }
    }
  }
});

test('Markdown source anchors skip unmatched lists without rescanning source text', () => {
  const source = fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8');
  const context = vm.createContext({document: {createElement: () => ({dataset: {}})}});
  vm.runInContext(sourceBetween(source, 'function markdownTextWithSourceAnchors', 'const MARKDOWN_PREVIEW_BLOCKED_TAGS'), context);
  let normalizations = 0;
  const normalize = context.markdownInlinePlainText;
  context.markdownInlinePlainText = text => { normalizations += 1; return normalize(text); };
  const blocks = [];
  const lines = [];
  const addBlock = (tagName, nodeValue) => {
    const block = {tagName, nodeType: 1, dataset: {}, childNodes: [{nodeType: 3, nodeValue}],
      appendChild(anchor) { this.anchor = anchor; }};
    blocks.push(block);
    return block;
  };
  for (let day = 0; day < 80; day++) {
    lines.push('  ### Day', '', '- first item', '- second item', '');
    addBlock('H3', 'Day');
    addBlock('UL', 'first item\nsecond item');
  }
  lines.push('---', '', '| Name | Value |', '| --- | --- |', '| A | B |', '', '**End**');
  const rule = addBlock('HR', '');
  const table = addBlock('TABLE', 'Name Value A B');
  const end = addBlock('P', 'End');
  context.applyMarkdownSourceLines({querySelectorAll: () => blocks}, lines.join('\n'));
  for (let day = 0; day < 80; day++) {
    assert.equal(blocks[day * 2].anchor.dataset.sourceLine, String(day * 5 + 1));
    assert.equal(blocks[day * 2 + 1].anchor, undefined);
  }
  assert.deepEqual([rule, table, end].map(block => block.dataset.sourceLine), ['401', '403', '407']);
  assert(normalizations <= lines.length + blocks.length, `normalized ${normalizations} lines and blocks`);
});

test('numbered Markdown task labels are a post-parse presentation transform', () => {
  const source = fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8');
  const context = {};
  vm.createContext(context);
  vm.runInContext(sourceBetween(
    source,
    'function markdownTextWithSourceAnchors',
    'function applyMarkdownSourceLines'
  ), context);
  vm.runInContext(sourceBetween(
    source,
    'function markdownTextWithTaskLineToggled',
    'function updateMarkdownTaskFromPreview'
  ), context);
  vm.runInContext(sourceBetween(
    source,
    'function bindMarkdownTaskCheckboxes',
    'function markdownFallbackDestinationAndTitle'
  ), context);

  const markedContext = {globalThis: {}};
  markedContext.window = markedContext.globalThis;
  vm.createContext(markedContext);
  vm.runInContext(fs.readFileSync('static/vendor/marked.min.js', 'utf8'), markedContext);
  const numberedMarkdown = [
    '<input type="checkbox">',
    '',
    '<ul><li><input type="checkbox">raw</li></ul>',
    '',
    '- [x] 1. one',
    '- [ ] 2. two',
    '- [x] 3) three',
  ].join('\n');
  const parsed = markedContext.globalThis.marked.parse(numberedMarkdown, {
    gfm: true,
    breaks: true,
    renderer: context.markdownMarkedTaskRenderer(markedContext.globalThis.marked),
  });
  assert.match(parsed, /<ol>/, 'the vendored parser receives the original 1. task syntax');
  assert.match(parsed, /<ol start="2">/, 'the vendored parser retains the original 2. list start');
  assert.match(parsed, /<ol start="3">/, 'the vendored parser retains the original 3) list start');
  assert.equal((parsed.match(/markdown-rendered-task-checkbox/g) || []).length, 3, 'only parser-generated task inputs carry task provenance');
  assert.equal(source.includes('markdownTextForMarkedParser'), false, 'the preview path has no source-text preprocessor');
  assert.match(source, /parser\.parse\(markdownTextWithSourceAnchors\(text\)/, 'marked parses the unmodified source text');

  const createElement = tagName => {
    const node = new TestElement('', tagName);
    const appendChild = node.appendChild.bind(node);
    node.appendChild = child => {
      const previous = child.parentElement;
      const index = previous?.children?.indexOf(child) ?? -1;
      if (index >= 0) previous.children.splice(index, 1);
      return appendChild(child);
    };
    return node;
  };
  context.document = {createElement};
  const root = createElement('div');
  const rawHtmlCheckbox = createElement('input');
  rawHtmlCheckbox.setAttribute('type', 'checkbox');
  root.appendChild(rawHtmlCheckbox);
  const rawHtmlList = createElement('ul');
  const rawHtmlListItem = createElement('li');
  const rawHtmlListCheckbox = createElement('input');
  rawHtmlListCheckbox.setAttribute('type', 'checkbox');
  rawHtmlListCheckbox.setAttribute('disabled', '');
  rawHtmlListItem.appendChild(rawHtmlListCheckbox);
  rawHtmlListItem.appendChild(createElement('span'));
  rawHtmlList.appendChild(rawHtmlListItem);
  root.appendChild(rawHtmlList);
  const list = createElement('ul');
  root.appendChild(list);
  const renderedTaskCheckboxClass = vm.runInContext('MARKDOWN_RENDERED_TASK_CHECKBOX_CLASS', context);

  const addTask = ({start = null, childCount = 1, inlineCode = false} = {}) => {
    const item = createElement('li');
    const checkbox = createElement('input');
    checkbox.setAttribute('type', 'checkbox');
    checkbox.classList.add(renderedTaskCheckboxClass);
    Object.defineProperty(checkbox, 'nextSibling', {
      get() {
        const index = item.children.indexOf(checkbox);
        return item.children[index + 1] || null;
      },
    });
    const ordered = createElement('ol');
    if (start !== null) ordered.setAttribute('start', String(start));
    for (let index = 0; index < childCount; index += 1) {
      const nestedItem = createElement('li');
      const content = createElement(inlineCode && index === 0 ? 'code' : 'span');
      content.textContent = inlineCode && index === 0 ? 'serversLoad' : `nested-${index + 1}`;
      nestedItem.appendChild(content);
      ordered.appendChild(nestedItem);
    }
    item.appendChild(checkbox);
    item.appendChild(ordered);
    list.appendChild(item);
    return {item, checkbox, ordered};
  };

  const one = addTask({inlineCode: true});
  const two = addTask({start: 2});
  const three = addTask({start: 3});
  const malformed = addTask({start: 2});
  const genuineNested = addTask({childCount: 2});
  const sourceText = [
    '<input type="checkbox">',
    '',
    '<ul><li><input type="checkbox">raw</li></ul>',
    '',
    '- [x] 1. one `serversLoad`',
    '- [ ] 2. two',
    '- [x] 3) three',
    '- [ ] 2.not-a-list',
    '- [x] Parent',
    '  1. nested one',
    '  2. nested two',
  ].join('\n');

  context.applyMarkdownTaskListClasses(root, sourceText);

  assert.ok(one.item.querySelector('.markdown-task-number'), 'raw HTML checkbox cannot steal numbered-task presentation pairing');
  assert.equal(rawHtmlListItem.classList.contains('task-list-item'), false, 'raw HTML list inputs remain ordinary sanitized HTML');
  assert.equal(list.classList.contains('contains-task-list'), true, 'the rendered task-list parent owns marker removal');
  for (const [task, expected] of [[one, '1. '], [two, '2. '], [three, '3) ']]) {
    const label = task.item.querySelector(':scope > .markdown-task-label');
    assert.equal(task.item.classList.contains('task-list-item'), true);
    assert.equal(label.children[0].classList.contains('markdown-task-number'), true);
    assert.equal(label.children[0].textContent, expected, 'the original number and delimiter remain visible');
    assert.equal(task.item.querySelector('ol'), null, 'only the qualifying single-item nested list is flattened for display');
  }
  assert.equal(one.item.querySelector('.markdown-task-label').children[1].tagName, 'CODE', 'inline markup stays inside the shared label');
  assert.equal(malformed.item.querySelector('.markdown-task-number'), null, 'a malformed pseudo-item is ordinary task prose');
  assert.equal(malformed.item.querySelector('ol'), malformed.ordered, 'a malformed source shape cannot authorize list flattening');
  assert.equal(genuineNested.item.querySelector('.markdown-task-number'), null, 'a genuine multi-item nested list has no inline number prefix');
  assert.equal(genuineNested.item.querySelector('ol').children.length, 2, 'a genuine multi-item nested list keeps its structure');

  context.bindMarkdownTaskCheckboxes(root, sourceText, '');
  assert.equal(rawHtmlCheckbox.dataset.sourceLine, undefined, 'sanitized raw HTML inputs do not steal Markdown task source lines');
  assert.equal(rawHtmlListCheckbox.dataset.sourceLine, undefined, 'sanitized raw list inputs do not steal Markdown task source lines');
  assert.equal(one.checkbox.dataset.sourceLine, '5', 'the first parser-generated task keeps the first task source line');
  assert.equal(genuineNested.checkbox.dataset.sourceLine, '9', 'parser-generated task pairing remains ordinal through nested content');
  one.checkbox.classList.remove(renderedTaskCheckboxClass);
  delete one.checkbox.dataset.sourceLine;
  context.bindMarkdownTaskCheckboxes(root, sourceText, '');
  assert.equal(one.checkbox.dataset.sourceLine, '5', 'an already-bound task remains eligible when preview code binds it again');

  const taskEntries = context.markdownTaskLineEntries(sourceText);
  assert.deepEqual(taskEntries.map(entry => [entry.line, entry.inlineNumber, entry.inlineDelimiter]), [
    [5, 1, '.'], [6, 2, '.'], [7, 3, ')'], [8, null, ''], [9, null, ''],
  ]);
  assert.equal(context.markdownTextWithTaskLineToggled(sourceText, 6, true).split('\n')[5], '- [x] 2. two', 'numbered task writes retain the source label');

  const css = fs.readFileSync('static_src/css/yomux/60_editor_file_panels.css', 'utf8');
  const taskRowCss = sourceBetween(css, '.markdown-body li.task-list-item {', '}');
  assert.match(taskRowCss, /minmax\(0, 1fr\)/, 'the label column can shrink and wrap beside the checkbox');
  assert.equal(/white-space:\s*nowrap/.test(taskRowCss), false, 'task labels are not forced onto one physical line');
  const taskLabelCss = sourceBetween(css, '.markdown-body li.task-list-item > .markdown-task-label {', '}');
  assert.match(taskLabelCss, /grid-column:\s*2/, 'the unified task label owns the prose column');
  assert.match(taskLabelCss, /min-width:\s*0/, 'long task prose can wrap within the label column');
});

test('Markdown Preview editing converts plain paragraph and inline emphasis changes back to source', () => {
  const source = fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8');
  const context = {};
  vm.createContext(context);
  vm.runInContext(sourceBetween(
    source,
    'function markdownInlinePlainText',
    'const MARKDOWN_TASK_LINE_RE'
  ), context);

  const textNode = value => ({nodeType: 3, nodeValue: value});
  const element = (tagName, ...children) => ({
    nodeType: 1,
    tagName,
    childNodes: children,
    classList: {contains: () => false},
  });
  const formatted = element('P', element('STRONG', textNode('bold')), textNode(' words'));
  const previewSource = fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8');
  const prosemirrorSource = fs.readFileSync('static_src/js/yomux/93_prosemirror_editor.js', 'utf8');
  assert.equal(context.markdownInlineSourceFromNode(formatted), '**bold** words');
  assert.deepEqual(
    [...context.markdownTextWithInlineLineEdited('Intro\n\n**old** words\n\nTail', 3, '**new** words', 'paragraph').split('\n')],
    ['Intro', '', '**new** words', '', 'Tail'],
  );
  assert.deepEqual(
    [...context.markdownTextWithInlineLineEdited('# Old title\nBody', 1, 'New title', 'heading').split('\n')],
    ['# New title', 'Body'],
  );
  assert.equal(context.markdownTextWithInlineFormat('Say hello here', 1, 'hello', 'bold'), 'Say **hello** here');
  assert.equal(context.markdownTextWithInlineFormat('Say hello here', 1, 'hello', 'italic'), 'Say *hello* here');
  assert.equal(context.markdownTextWithInlineFormat('Say hello here', 1, 'hello', 'strike'), 'Say ~~hello~~ here');
  assert.equal(context.markdownTextWithInlineFormat('Say hello here', 1, 'hello', 'underline'), 'Say <u>hello</u> here');
  assert.equal(context.markdownTextWithInlineFormat('Say **hello** here', 1, 'hello', 'bold'), 'Say hello here');
  assert.equal(context.markdownTextWithInlineFormat('Say *hello* here', 1, 'hello', 'italic'), 'Say hello here');
  assert.equal(context.markdownTextWithBlockFormat('A paragraph', 1, 'bullet'), '- A paragraph');
  assert.equal(context.markdownTextWithBlockFormat('A paragraph', 1, 'h2'), '## A paragraph');
  assert.equal(context.markdownTextWithInlineLineEdited('Title\nFirst line\nsecond line\n\nNext', 2, 'Changed', 'paragraph'), 'Title\nChanged\n\nNext');
  assert.equal(context.markdownTextWithInlineFormat('Say `hello` here', 1, 'hello', 'bold'), 'Say **`hello`** here');
  assert.equal(context.markdownTextWithInlineFormat('***~~<u>*product*</u>~~***', 1, 'product', 'clearInline'), 'product');
  const formats = ['bold', 'italic', 'strike', 'underline', 'code'];
  for (const command of formats) {
    const once = context.markdownTextWithInlineFormat('product', 1, 'product', command);
    assert.equal(context.markdownTextWithInlineFormat(once, 1, 'product', command), 'product', `${command} toggles off`);
  }
  let combined = 'product';
  for (const command of formats) combined = context.markdownTextWithInlineFormat(combined, 1, 'product', command);
  assert.equal(combined, '** * ~~ <u>`product`</u> ~~ * **'.replaceAll(' ', ''), 'format combinations use canonical nesting');
  assert.match(previewSource, /markdownPreviewLastEdit/, 'Preview keeps a source-level undo transaction');
  assert.equal(context.markdownTextWithInlineLineEdited('- list item', 1, 'changed', 'paragraph'), null);
  assert.match(previewSource, /block\.contentEditable = 'true'/, 'simple Markdown blocks are editable in Preview');
  assert.match(previewSource, /dispatchMarkdownFormat/, 'source context formatting uses the shared native command owner');
  assert.doesNotMatch(previewSource, /markdownPreviewEditorToolbar/);
  assert.match(previewSource, /handleFileEditorContentChanged\(sourcePanel, path, next/, 'Preview edits use the canonical content owner');
  assert.match(previewSource, /scope\.ownEvent\('contextmenu'/, 'Preview owns the browser context menu for editable blocks');
  assert.match(previewSource, /markdownPreviewContextMenuController\.open/, 'Preview opens the formatting context menu');
  assert.match(previewSource, /skipPreviewPanel: container/, 'Preview edits do not redraw the active editable surface while typing');
  assert.match(previewSource, /markdownPreviewSourceChange/, 'Preview edits use an explicit source transaction helper');
  assert.match(previewSource, /keydown-preview-enter/, 'Preview Enter has an explicit source split path');
  assert.match(previewSource, /for \(const entry of markdownFormatCommands\)/);
  assert.match(fs.readFileSync('static_src/js/yomux/94_markdown_formatting.js', 'utf8'), /length: 6/);
  assert.doesNotMatch(previewSource, /inlineHeading\.textContent = t\('editor\.toolbar\.aria'\)/);
  assert.doesNotMatch(previewSource, /blockHeading\.textContent = t\('editor\.toolbar\.aria'\)/);
  assert.match(previewSource, /checked\}/);
  assert.match(fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8'), /context-menu-check/);
  assert.match(previewSource, /function markdownInlineFormatState/);
  assert.match(previewSource, /function markdownPreviewSourceChange/);
  assert.match(previewSource, /function handleMarkdownPreviewEnter/);
  assert.match(previewSource, /function handleMarkdownPreviewInput/);
  assert.match(previewSource, /<br>/);
  assert.match(previewSource, /markdownSourceOffsetAtVisibleOffset/);
  assert.match(previewSource, /function markdownTextWithBackspaceAtOffset/);
  assert.match(previewSource, /deleteContentBackward/);
  assert.equal(context.markdownTextWithBackspaceAtOffset('one\n\ntwo', 5, 0), 'one\ntwo');
  assert.equal(context.markdownTextWithBackspaceAtOffset('one<br>two', 7, 0), 'onetwo');
  assert.equal(context.markdownSourceOffsetAtVisibleOffset('one<br>two', 4), 7);
  assert.equal(context.markdownTextWithBackspaceAtOffset('one two', 4, 0), null);
  assert.match(previewSource, /insertParagraph|insertLineBreak/);
  assert.match(previewSource, /markdownPreviewCaptureSelection/, 'Preview captures the selection before context-menu collapse');
  assert.match(previewSource, /function markdownFormattingContextMenu/, 'Editor and Preview share one formatting context-menu owner');
  assert.match(previewSource, /markdownEditorContextMenu\(view, panel, path/, 'Markdown CodeMirror selection opens the shared formatting menu');
  assert.ok(prosemirrorSource.includes("const link = event.target?.closest?.('a[href]')"), 'ViewEdit links own the shared URL context menu before formatting selection handling');
  assert.match(prosemirrorSource, /href: link && view\.dom\.contains\(link\) \? link\.getAttribute\('href'\) \|\| '' : ''/, 'ViewEdit link context menus pass authored URLs to the shared Markdown path resolver');
  assert.match(prosemirrorSource, /copyHref: link && view\.dom\.contains\(link\) \? link\.href : ''/, 'ViewEdit link menus preserve the browser-resolved URL for Copy URL');
  assert.match(prosemirrorSource, /markdownPath: path/, 'ViewEdit link context menus pass their owning Markdown file to the shared resolver');
  assert.match(previewSource, /clearInlineFormatting|markdownTextWithInlineFormat/, 'Preview formatting has a source-level toggle path');
});

test('preview popouts transfer all root tokens through the common host and preserve editor aliases', () => {
  const hostSource = fs.readFileSync('static_src/js/yomux/90_pane_popout.js', 'utf8');
  const previewSource = fs.readFileSync('static_src/js/yomux/91_preview_popout.js', 'utf8');
  const values = new Map([
    ['--future-preview-token', '#123456'],
    ['--editor-scheme-bg', '#112233'],
    ['--editor-scheme-fg', '#eeeeee'],
    ['color', 'red'],
  ]);
  const context = {
    document: {documentElement: {}},
    getComputedStyle: () => ({
      length: values.size,
      item: index => [...values.keys()][index],
      getPropertyValue: name => values.get(name) || '',
    }),
    fileEditorPreviewDisplayMode: 'dark',
  };
  vm.createContext(context);
  vm.runInContext(sourceBetween(hostSource, 'function panePopoutVariableStyle', 'function writePanePopoutDocument'), context);
  vm.runInContext(sourceBetween(previewSource, 'function previewPopoutVariableStyle', 'function previewPopoutToolbarHtml'), context);
  const style = context.previewPopoutVariableStyle();
  assert.ok(style.includes('--future-preview-token: #123456'));
  assert.ok(style.includes('--popout-editor-scheme-bg: #112233'));
  assert.ok(style.includes('--popout-editor-scheme-fg: #eeeeee'));
  assert.ok(style.includes('--text: var(--editor-scheme-fg)'));
  assert.ok(style.indexOf('--editor-scheme-bg: var(--popout-editor-scheme-bg)') > style.indexOf('--editor-scheme-bg: #112233'));
  assert.ok(!style.includes('color: red'));
  values.set('--future-preview-token', '#654321');
  assert.ok(context.previewPopoutVariableStyle().includes('--future-preview-token: #654321'));
  context.fileEditorPreviewDisplayMode = 'vanilla';
  assert.ok(context.previewPopoutVariableStyle().includes('--editor-preview-bg: var(--paint-white)'));
});




async function testRecentReviewResponses() {
await testAsync('recent review rejects delayed ranges and retired file identities', async () => {
  const source = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
  const pending = [];
  const state = {trackingId: 'file-1', recentReview: {id: 'review-1', tracking: 'file-1', minutes: 0}};
  const context = {fileState: new Map([['/outside.txt', state]]), browserClientId: 'browser',
    saveRecentFileReview() {}, apiFetchJson(_url, options) {
      return new Promise(resolve => pending.push({resolve, body: JSON.parse(options.body)}));
    }};
  vm.createContext(context);
  vm.runInContext(sourceBetween(source, 'async function requestRecentFileReview', 'async function refreshRecentFileReview'), context);
  const review = state.recentReview;
  const full = context.requestRecentFileReview('/outside.txt', review, 'read');
  review.minutes = 1;
  const rolling = context.requestRecentFileReview('/outside.txt', review, 'read');
  pending[1].resolve({review_id: 'review-1', original: 'rolling'});
  assert.equal(await rolling, true);
  pending[0].resolve({review_id: 'review-1', original: 'stale full'});
  assert.equal(await full, false);
  assert.equal(review.original, 'rolling');
  const retired = context.requestRecentFileReview('/outside.txt', review, 'read');
  state.trackingId = 'file-2';
  pending[2].resolve({review_id: 'review-1', original: 'retired identity'});
  assert.equal(await retired, false);
  assert.equal(review.original, 'rolling');
  state.trackingId = 'file-1';
  const oldReview = context.requestRecentFileReview('/outside.txt', review, 'read');
  review.id = 'review-2';
  pending[3].resolve({review_id: 'review-1', original: 'retired review'});
  assert.equal(await oldReview, false);
  assert.equal(review.original, 'rolling');
  assert.equal(pending[1].body.minutes, 1);
  const reset = context.requestRecentFileReview('/outside.txt', review, 'reset');
  review.minutes = 15;
  pending[4].resolve({review_id: 'review-3', original: 'new baseline'});
  assert.equal(await reset, true, 'a range change cannot discard a successful reset capability');
  assert.equal(review.id, 'review-3');
  const end = context.requestRecentFileReview('/outside.txt', review, 'end');
  review.minutes = 0;
  pending[5].resolve({ok: true});
  assert.equal(await end, true, 'a range change cannot discard a successful end');
  const renameReset = context.requestRecentFileReview('/outside.txt', review, 'reset');
  context.fileState.delete('/outside.txt');
  context.fileState.set('/renamed.txt', state);
  review.path = '/renamed.txt';
  pending[6].resolve({review_id: 'review-4', original: 'renamed baseline'});
  assert.equal(await renameReset, true, 'confirmed rename retains a pending reset');
  assert.equal(review.id, 'review-4');
  assert.equal(review.path, '/renamed.txt');
  const atomicReset = context.requestRecentFileReview('/renamed.txt', review, 'reset');
  state.trackingId = '';
  pending[7].resolve({review_id: 'review-5', original: 'atomic baseline'});
  assert.equal(await atomicReset, true, 'same review identity survives a verified atomic replacement');
  assert.equal(review.id, 'review-5');

});

}

async function testRecentReviewRecovery() {
  await testAsync('expired reviews clear their capability and allow a fresh toolbar start', async () => {
    const source = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
    const state = {trackingId: 'file-1', recentReview: {id: 'expired', tracking: 'file-1'}};
    const saved = [], actions = [];
    const context = {fileState: new Map([['/outside.txt', state]]), browserClientId: 'browser',
      serverWatchRootsState: {registered: true, openFileTrackingIds: new Set(['file-1'])},
      fileEditorPanelsForPath: () => [], scheduleRecentFileReviews() {}, syncRecentReviewControls() {},
      editorViewModeFor: () => 'edit', fileEditorPanelItem: () => 'item', renderOpenFilePath() {},
      syncServerWatchRootsNow: async () => {}, setFileEditorPanelStatus() {},
      saveRecentFileReview(_path, review) {saved.push(review?.id || null);},
      async apiFetchJson(_url, options) {
        const request = JSON.parse(options.body); actions.push(request.action);
        if (request.action === 'read') throw Object.assign(new Error('Review ended'), {status:410});
        return {review_id: 'fresh', original: 'saved baseline'};
      }};
    vm.createContext(context);
    vm.runInContext(sourceBetween(source, 'async function requestRecentFileReview', 'function navigateRecentFileReview'), context);
    await context.refreshRecentFileReview('/outside.txt');
    assert.equal(state.recentReview.id, undefined);
    assert.equal(saved[0], null);
    await context.changeRecentFileReview({}, '/outside.txt', 'toggle');
    assert.equal(state.recentReview.id, 'fresh');
    assert.equal(state.recentReview.error, '');
    assert.deepEqual(actions, ['read', 'start']);
  });
}

test('Split scroll uses current source text blocks around deleted widgets', () => {
  const source = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
  const context = {};
  vm.createContext(context);
  vm.runInContext(sourceBetween(source, 'function codeMirrorSourceTextBlock', 'function sourcePositionForEditorScroll'), context);
  for (const deletedHeight of [0, 1, 100, 10000]) {
    const current = {type:0, top:deletedHeight, height:20};
    const group = {top:0,height:deletedHeight+20,type:[{type:1,top:0,height:deletedHeight},current]};
    assert.equal(context.codeMirrorSourceTextBlock(group), current);
    assert.equal(context.codeMirrorSourceTextBlock(current), current);
  }
});

runSuites([testRecentReviewResponses, testRecentReviewRecovery, () => runEditorPreviewSuite({shardIndex: 0, shardCount: 3})]);
