// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Shared panel layout, pane-tab shell, tmux sub-window controls, and search/history panel helpers.

function renderPanels(previousActive = [], options = {}) {
  const perf = clientPerfStart('renderPanels');
  try {
    reconcileEditorNav();
    return renderPanelsMeasured(previousActive, options);
  } finally {
    clientPerfEnd(perf, {nodes: grid?.childElementCount || 0});
  }
}

function renderPanelsMeasured(previousActive = [], options = {}) {
  if (renderPanelsDockview(previousActive, options)) return;
  // a full panel re-render pools every panel and clears the grid, which detaches
  // the node being dragged and aborts the native HTML5 drag. Defer the re-render until the drag
  // ends. The shared layout scheduler stores a forced-full request so metadata-driven renders do
  // not get mistaken for a cheap same-shape layout update on drop.
  if (dragState.item != null) {
    requestLayoutRender({
      previousActive,
      options,
      reason: 'renderPanels',
      forceFull: true,
    });
    return;
  }
  movePanelsToPool();
  const activePaneCount = layoutSlotKeys().filter(side => activeItemForSide(side) || paneIsPlaceholder(side)).length;
  grid.className = `grid ${activePaneCount === 1 ? 'full' : ''} ${activePaneCount === 0 ? 'empty' : ''}`.trim();
  grid.innerHTML = '';
  const tree = layoutSlots[layoutTreeKey];
  if (tree) grid.appendChild(renderLayoutRoot(tree));

  bindDropTargets();
  finishPanelLayoutRender(previousActive, options, {updateInactiveOverlays: true});
  completeLayoutMutationGeneration(options.completionGeneration);
}

function finishPanelLayoutRender(previousActive = [], options = {}, {updateInactiveOverlays = false} = {}) {
  finishEditorNavFocus();
  syncPanelVisibility(previousActive);
  renderAutoApproveButtons();
  scheduleAgentWindowActivityAnimationSync();
  if (options.prune === false) {
    if (responsiveLayoutPruneTimer) {
      clearTimeout(responsiveLayoutPruneTimer);
      responsiveLayoutPruneTimer = null;
    }
  } else scheduleResponsiveLayoutPrune();
  if (updateInactiveOverlays) updatePanelInactiveOverlays();
}

function movePanelsToPool() {
  for (const [item, panel] of panelNodes.entries()) {
    capturePaneViewState(item, panel);
    panel.classList.remove('active-pane');
    panel.dataset.slot = '';
    panelPool.appendChild(panel);
  }
}

// the registered item for a mounted panel node (reverse lookup of panelNodes).
function panelItemForNode(node) {
  if (!node) return null;
  for (const [item, panel] of panelNodes.entries()) {
    if (panel === node) return item;
  }
  return null;
}

// move ONE displaced panel back to the pool (preserving editor state), like movePanelsToPool
// does for all. An empty-pane placeholder (not in panelNodes) is just dropped.
function poolDisplacedPanel(node) {
  const item = panelItemForNode(node);
  if (item == null) return;
  capturePaneViewState(item, node);
  node.classList.remove('active-pane');
  node.dataset.slot = '';
  panelPool.appendChild(node);
}

// for a SAME-SHAPE layout change, swap only the slots whose ACTIVE item changed — no
// grid.innerHTML='' / topbar teardown, no detach/reattach of unrelated panes. A pure reorder touches
// zero panels (active unchanged) and only reconciles the tab strip via updatePanelSlot.
function syncActivePanelsInPlace(previousActive = []) {
  if (dockviewLayoutActive()) {
    syncActivePanelsDockview(previousActive);
    return;
  }
  for (const dropSlot of grid.querySelectorAll('.drop-slot[data-slot]')) {
    const slot = dropSlot.dataset.slot;
    const item = activeItemForSide(slot);
    const mounted = dropSlot.querySelector(':scope > .panel');
    if (!item) {
      if (!mounted || !mounted.classList.contains('empty-pane-panel')) {
        poolDisplacedPanel(mounted);
        dropSlot.replaceChildren(renderEmptyPane(slot));
      }
      continue;
    }
    const desired = getOrCreatePanel(item);
    if (mounted === desired) {
      updatePanelSlot(desired, item, slot);
      continue;
    }
    poolDisplacedPanel(mounted);
    dropSlot.replaceChildren(desired);
    updatePanelSlot(desired, item, slot);
    renderAttachedPanelContent(item);
    restorePaneViewState(item, desired);
  }
  updatePanelInactiveOverlays();
}

function renderAttachedPanelContent(item) {
  const renderAttached = tabTypeForItem(item)?.renderAttached;
  if (typeof renderAttached === 'function') renderAttached(item);
}

function bindDropTargets() {
  grid.ondragover = handleDropDragOver;
  grid.ondragleave = handleDropDragLeave;
  grid.ondrop = dropSessionAtEvent;
  grid.querySelectorAll('[data-side], [data-slot]').forEach(node => {
    node.addEventListener('dragover', handleDropDragOver);
    node.addEventListener('dragleave', handleDropDragLeave);
    node.addEventListener('drop', dropSessionAtEvent);
  });
}

function renderLayoutRoot(node) {
  const section = document.createElement('section');
  section.className = 'layout-root';
  section.appendChild(renderLayoutNode(node, ''));
  return section;
}

function renderLayoutNode(node, path) {
  if (node.slot) return renderLayoutColumn(node.slot);
  const section = document.createElement('section');
  section.className = `layout-split ${node.split === 'column' ? 'split-column' : 'split-row'}`;
  section.dataset.splitPath = path;
  const children = node.children || [];
  const first = renderLayoutNode(children[0], layoutChildPath(path, 0));
  const second = renderLayoutNode(children[1], layoutChildPath(path, 1));
  const handle = document.createElement('div');
  handle.className = `layout-resizer ${node.split === 'column' ? 'resizer-column' : 'resizer-row'}`;
  handle.role = 'separator';
  handle.tabIndex = 0;
  handle.dataset.splitPath = path;
  handle.setAttribute('aria-orientation', node.split === 'column' ? 'horizontal' : 'vertical');
  handle.setAttribute('aria-label', t('pane.resize'));
  section.append(first, handle, second);
  applySplitPercentToSection(section, node.pct);
  bindLayoutResizer(handle, section, path);
  return section;
}

function layoutChildPath(path, index) {
  return path ? `${path}.${index}` : String(index);
}

function layoutNodeAtPath(path, root = layoutSlots[layoutTreeKey]) {
  let node = root;
  if (!path) return node;
  for (const part of String(path).split('.')) {
    const index = Number(part);
    if (!node?.children || !Number.isInteger(index)) return null;
    node = node.children[index];
  }
  return node || null;
}

function applySplitPercentToSection(section, pct) {
  const first = section.children[0];
  const second = section.children[2];
  if (!first || !second) return;
  const value = splitPercent(pct);
  first.style.flex = `0 1 ${value}%`;
  second.style.flex = `1 1 ${100 - value}%`;
  const handle = section.children[1];
  if (handle?.style) handle.style.setProperty('--split-percent', `${value}%`);
}

function bindLayoutResizer(handle, section, path) {
  handle.addEventListener('pointerdown', event => {
    const node = layoutNodeAtPath(path);
    if (!node || !node.children) return;
    event.preventDefault();
    event.stopPropagation();
    layoutResizeState = {section, path, pointerId: event.pointerId};
    handle.setPointerCapture?.(event.pointerId);
    document.body.classList.add('layout-resizing', node.split === 'column' ? 'layout-resizing-column' : 'layout-resizing-row');
    window.addEventListener('pointermove', onLayoutResizeMove, {capture: true});
    window.addEventListener('pointerup', onLayoutResizeEnd, {capture: true});
    onLayoutResizeMove(event);
  });
}

function onLayoutResizeMove(event) {
  const state = layoutResizeState;
  if (!state) return;
  event.preventDefault();
  const node = layoutNodeAtPath(state.path);
  if (!node || !node.children) return;
  const pct = splitPercentForPointer(state.section, node, event);
  node.pct = pct;
  applySplitPercentToSection(state.section, pct);
  for (const session of activeSessions.filter(isTmuxSession)) scheduleFit(session);
}

function onLayoutResizeEnd(event) {
  if (!layoutResizeState) return;
  event.preventDefault();
  const state = layoutResizeState;
  const handle = state.section.querySelector(`:scope > .layout-resizer[data-split-path="${cssEscape(state.path)}"]`);
  try { handle?.releasePointerCapture?.(state.pointerId); } catch (_) {}
  layoutResizeState = null;
  document.body.classList.remove('layout-resizing', 'layout-resizing-column', 'layout-resizing-row');
  window.removeEventListener('pointermove', onLayoutResizeMove, {capture: true});
  window.removeEventListener('pointerup', onLayoutResizeEnd, {capture: true});
  updateActiveSessionParam();
  scheduleResponsiveLayoutPrune();
}

function splitPercentForPointer(section, nodeOrDirection, event) {
  const direction = typeof nodeOrDirection === 'string' ? nodeOrDirection : nodeOrDirection?.split;
  const rect = section.getBoundingClientRect();
  const size = direction === 'column' ? rect.height : rect.width;
  if (!size) return defaultSplitPercent;
  const offset = direction === 'column' ? event.clientY - rect.top : event.clientX - rect.left;
  const raw = (offset / size) * 100;
  const children = Array.isArray(nodeOrDirection?.children) ? nodeOrDirection.children : null;
  const minFirst = children
    ? (direction === 'column' ? layoutNodeMinHeight(children[0]) : layoutNodeMinWidth(children[0]))
    : (direction === 'column' ? minSplitPaneHeightPx() : minSplitPaneWidthPx());
  const minSecond = children
    ? (direction === 'column' ? layoutNodeMinHeight(children[1]) : layoutNodeMinWidth(children[1]))
    : (direction === 'column' ? minSplitPaneHeightPx() : minSplitPaneWidthPx());
  if (size >= minFirst + minSecond) {
    const minFirstPct = (minFirst / size) * 100;
    const maxFirstPct = 100 - (minSecond / size) * 100;
    return Math.min(maxFirstPct, Math.max(minFirstPct, raw));
  }
  return splitPercent(raw);
}

function scheduleResponsiveLayoutPrune() {
  if (layoutResizeState || responsiveLayoutPruneTimer) return;
  responsiveLayoutPruneTimer = setTimeout(() => {
    responsiveLayoutPruneTimer = null;
    requestAnimationFrame(pruneSmallLayoutSlots);
  }, 80);
}

function pruneSmallLayoutSlots() {
  if (layoutResizeState) return;
  // Viewport policy owns the hard one-column/mobile invariant for both renderers. Dockview has no
  // legacy .layout-column nodes for the DOM-size candidate loop below, so relying on that loop
  // left a stale second pane visibly clipped after Safari resized or rotated. Reuse the shared
  // layout normalizer before the renderer-specific minimum-size cleanup.
  if (compactCurrentLayoutSlots({focusSession: visualActivePaneItem()})) return;
  if (layoutVisiblePaneCount() <= 1) return;
  const candidate = smallLayoutSlotCandidate();
  if (!candidate) return;
  const moved = paneTabs(candidate.slot);
  applyLayoutSlots(layoutWithoutSlot(candidate.slot), {
    message: moved.length ? t('layout.status.hiddenNoRoom', {items: moved.map(itemLabel).join(', ')}) : '',
  });
}

function minWidthForLayoutItem(item) {
  const type = tabTypeForItem(item);
  const width = type?.minWidth ? type.minWidth(item) : minSplitPaneWidthPx();
  return bootstrap.guestWorkspace ? Math.min(width, rootCssLengthPx('--share-guest-pane-min-inline-size') || width) : width;
}

function minWidthForSidePaneItem(item) {
  return Math.min(
    minWidthForLayoutItem(item),
    rootCssLengthPx('--file-pane-min-inline-size') || minSplitPaneWidthPx(),
  );
}

function minWidthForLayoutSlot(slot, slots = layoutSlots) {
  if (slotIsSidePane(slot, slots)) return minWidthForSidePaneItem(activeItemForSide(slot, slots));
  return minWidthForLayoutItem(activeItemForSide(slot, slots));
}

function layoutVisiblePaneCount(slots = layoutSlots) {
  return layoutSlotKeys(slots).filter(slot => paneHasLayoutContent(slot, slots)).length;
}

function layoutNodeMinWidth(node, slots = layoutSlots) {
  if (!node) return minSplitPaneWidthPx();
  if (node.slot) return paneHasLayoutContent(node.slot, slots) ? minWidthForLayoutSlot(node.slot, slots) : minSplitPaneWidthPx();
  const children = node.children || [];
  if (node.split === 'column') return Math.max(...children.map(child => layoutNodeMinWidth(child, slots)), minSplitPaneWidthPx());
  return children.reduce((sum, child) => sum + layoutNodeMinWidth(child, slots), 0);
}

function layoutNodeMinHeight(node, slots = layoutSlots) {
  if (!node) return minSplitPaneHeightPx();
  if (node.slot) return minSplitPaneHeightPx();
  const children = node.children || [];
  if (node.split === 'column') return children.reduce((sum, child) => sum + layoutNodeMinHeight(child, slots), 0);
  return Math.max(...children.map(child => layoutNodeMinHeight(child, slots)), minSplitPaneHeightPx());
}

function prunePriorityForLayoutSlot(slot) {
  const item = activeItemForSide(slot);
  const type = tabTypeForItem(item);
  if (type?.prunePriority) return type.prunePriority(item);
  return 2;
}

function slotCanAutoPrune(slot) {
  return !paneTabs(slot).some(isFileExplorerItem);
}

function smallLayoutSlotCandidate() {
  let candidate = null;
  let virtualCandidate = null;
  for (const column of grid.querySelectorAll('.layout-column[data-slot]')) {
    const slot = column.dataset.slot;
    if (!slot || !paneTabs(slot).length) continue;
    if (!slotCanAutoPrune(slot)) continue;
    const rect = column.getBoundingClientRect();
    const area = Math.max(0, rect.width) * Math.max(0, rect.height);
    const priority = prunePriorityForLayoutSlot(slot);
    const item = activeItemForSide(slot);
    if (isVirtualItem(item) && (!virtualCandidate || area < virtualCandidate.area)) {
      virtualCandidate = {slot, area, priority};
    }
    const tooSmall = rect.width < minWidthForLayoutSlot(slot) || rect.height < minSplitPaneHeightPx();
    if (!tooSmall) continue;
    const nextCandidate = {slot, area, priority};
    if (!candidate || priority < candidate.priority || (priority === candidate.priority && area < candidate.area)) {
      candidate = nextCandidate;
    }
  }
  if (candidate && prunePriorityForLayoutSlot(candidate.slot) >= 2 && virtualCandidate) return virtualCandidate;
  return candidate;
}

function syncPaneRoleDom(node, slot, slots = layoutSlots) {
  if (!node) return null;
  const role = paneRoleForSlot(slot, slots);
  node.dataset.paneRole = role.kind;
  if (role.kind === paneRoleSide) {
    node.dataset.paneSide = role.side;
    node.style?.setProperty('--side-pane-max-viewport-fraction', String(role.maxViewportFraction));
  } else {
    delete node.dataset.paneSide;
    node.style?.removeProperty('--side-pane-max-viewport-fraction');
  }
  node.classList.toggle('side-pane-role', role.kind === paneRoleSide);
  return role;
}

function renderLayoutColumn(side) {
  const column = document.createElement('section');
  const session = activeItemForSide(side);
  column.className = 'layout-column';
  if (isFileExplorerItem(session)) column.classList.add('file-explorer-column');
  syncPaneRoleDom(column, side);
  if (isPreferencesItem(session)) column.classList.add('preferences-column');
  if (isFileEditorItem(session)) column.classList.add('file-editor-column');
  if (!session) column.classList.add('empty-pane-column');
  column.dataset.slot = side;
  column.dataset.side = slotSide(side);
  column.appendChild(renderDropSlot(side, session));
  return column;
}

function renderDropSlot(slot, session) {
  const node = document.createElement('section');
  node.className = 'drop-slot';
  node.dataset.slot = slot;
  node.dataset.side = slotSide(slot);
  syncPaneRoleDom(node, slot);
  if (!session) {
    node.appendChild(renderEmptyPane(slot));
    return node;
  }
  const panel = getOrCreatePanel(session);
  updatePanelSlot(panel, session, slot);
  node.appendChild(panel);
  renderAttachedPanelContent(session);
  restorePaneViewState(session, panel);
  return node;
}

function renderEmptyPane(slot) {
  const panel = document.createElement('article');
  panel.className = 'panel empty-pane-panel';
  panel.dataset.slot = slot;
  panel.setAttribute('aria-label', t('pane.empty'));
  if (canCloseEmptyPane(slot)) {
    const controls = document.createElement('div');
    controls.className = 'empty-pane-controls';
    const close = makeButton({
      label: t('editor.closePane'),
      onClick: () => closeEmptyPaneFromLayout(slot),
    });
    close.dataset.emptyPaneClose = '';
    controls.appendChild(close);
    panel.appendChild(controls);
  }
  const fill = document.createElement('div');
  fill.className = 'empty-pane-fill';
  fill.dataset.dockviewRegion = 'content';
  const title = document.createElement('strong');
  title.textContent = t('pane.dropTab');
  title.hidden = !tabberIsAdvanced();
  const hint = document.createElement('span');
  hint.className = 'empty-pane-hint';
  hint.textContent = t('pane.empty');
  const add = makeButton({
    className: 'empty-pane-add control-active-hover',
    label: t('pane.addTab'),
    title: `${t('palette.quickOpen')} (${appShortcutText('P')})`,
    ariaLabel: t('palette.quickOpen'),
    onClick: () => openCommandPalette({mode: 'files', targetSlot: slot}),
  });
  fill.append(title, hint, add);
  panel.appendChild(fill);
  return panel;
}

function syncEmptyPaneDropPromptVisibility() {
  const visible = tabberIsAdvanced();
  for (const title of document.querySelectorAll('.empty-pane-panel .empty-pane-fill > strong')) {
    title.hidden = !visible;
  }
}

function renderPaneTabStrips(options = {}) {
  const perf = clientPerfStart('renderPaneTabStrips');
  try {
    return renderPaneTabStripsMeasured(options);
  } finally {
    clientPerfEnd(perf, {nodes: document.querySelectorAll?.('.pane-tab')?.length || 0});
  }
}

function renderPaneTabStripsMeasured(options = {}) {
  if (dockviewLayoutActive()) {
    if (options.deferDuringTerminalActivation === true && dockviewLayoutState.tabActivationPerf) {
      dockviewLayoutState.deferredMetadataTabStripRefresh = true;
      return false;
    }
    dockviewRefreshTabs();
    dockviewSyncMountedPanels({renderAttached: options.renderAttached});
    return;
  }
  // do not rebuild tab DOM while a tab is being dragged — replacing the dragged node
  // aborts the native drag. Defer to the endSessionDrag flush.
  if (dragState.item != null) { pendingTabStripRender = true; return; }
  for (const side of layoutSlotKeys()) {
    const session = activeItemForSide(side);
    if (!session) continue;
    const panel = panelNodes.get(session);
    if (panel) {
      updatePaneExpandButton(panel, session);
      updatePaneTabStrip(panel, side);
    }
  }
}

function refreshPaneTabLabel(item) {
  if (!item) return;
  const label = itemLabel(item);
  document.querySelectorAll(`[data-pane-tab="${cssEscape(item)}"]`).forEach(tab => {
    const visibleLabel = tab.querySelector?.('.session-button-dir');
    if (visibleLabel) visibleLabel.textContent = label;
    tab.setAttribute?.('aria-label', paneTabAriaLabel(item));
  });
}

function updatePaneTabStrip(panel, side) {
  const strip = panel.querySelector('.pane-tabs');
  if (!strip) return;
  const stack = paneTabs(side);
  strip.dataset.side = side;
  strip.hidden = normalTabberPaneTabStripHidden(side);
  if (strip.hidden) {
    strip.replaceChildren();
    return;
  }
  const restorePopoverItem = paneTabPopoverItemToRestore(strip);
  const activeItem = activeItemForSide(side);
  const items = stack.slice();
  if (activeItem && !items.includes(activeItem)) items.push(activeItem);
  reconcilePaneTabChildren(strip, side, items, paneTabDisplayContext(items));
  bindPaneTabStrip(strip, side);
  restorePaneTabPopover(strip, restorePopoverItem);
  scheduleTabStripOverflowCheck(strip);
}

function reconcilePaneTabChildren(strip, side, items, displayContext = {}) {
  const existingByItem = new Map(Array.from(strip.querySelectorAll(':scope > .pane-tab')).map(tab => [tab.dataset.paneTab || '', tab]));
  const nextNodes = [];
  for (const item of items) {
    const fresh = createPaneTab(side, item, displayContext);
    const existing = existingByItem.get(item);
    if (existing && paneTabShouldPreserve(existing)) {
      syncPreservedPaneTab(existing, fresh);
      nextNodes.push(existing);
    } else {
      nextNodes.push(fresh);
    }
    existingByItem.delete(item);
  }
  for (const leftover of existingByItem.values()) leftover.remove();
  reconcileChildNodes(strip, nextNodes, {lockedNodes: nextNodes.filter(paneTabShouldPreserve)});
}

function paneTabDisplayContext(items) {
  return {fileParentLabels: fileTabParentDisambiguators(items)};
}

function fileTabParentDisambiguators(items) {
  const byName = new Map();
  for (const item of items) {
    if (!isFileEditorItem(item)) continue;
    const path = fileItemPath(item);
    if (!path) continue;
    const name = basenameOf(path);
    if (!byName.has(name)) byName.set(name, new Map());
    byName.get(name).set(path, item);
  }
  const labels = new Map();
  for (const pathsByName of byName.values()) {
    const paths = Array.from(pathsByName.keys());
    if (paths.length <= 1) continue;
    const parentSegments = paths.map(path => dirnameOf(path).split('/').filter(Boolean));
    const maxDepth = Math.max(1, ...parentSegments.map(parts => parts.length));
    let depth = 1;
    for (; depth <= maxDepth; depth++) {
      const seen = new Set(parentSegments.map(parts => fileTabParentSuffix(parts, depth)));
      if (seen.size === paths.length) break;
    }
    for (let index = 0; index < paths.length; index++) {
      labels.set(paths[index], fileTabParentSuffix(parentSegments[index], depth));
    }
  }
  return labels;
}

function fileTabParentSuffix(segments, depth) {
  if (!segments.length) return '/';
  return segments.slice(Math.max(0, segments.length - depth)).join('/');
}

function paneTabPopoverForAnchor(tab) {
  return tab?.querySelector?.(':scope > .session-popover') || tab?.__yomuxDetachedPopover || null;
}

function paneTabShouldPreserve(tab) {
  const popover = paneTabPopoverForAnchor(tab);
  return Boolean(popover && (popoverLifecycleActive(tab, popover) || popoverStillActive(tab, popover)));
}

function classNameSet(value) {
  return new Set(String(value || '').split(/\s+/).filter(Boolean));
}

function syncClassListPreserving(node, freshClassName, preservedNames = []) {
  const current = classNameSet(node.className);
  const next = classNameSet(freshClassName);
  for (const name of preservedNames) {
    if (current.has(name) || node.classList?.contains?.(name)) next.add(name);
  }
  for (const name of current) {
    if (!next.has(name)) node.classList?.remove?.(name);
  }
  for (const name of next) {
    if (!current.has(name)) node.classList?.add?.(name);
  }
  // Test fakes do not keep className and classList synchronized; browsers do.
  if (!(globalThis.DOMTokenList && node.classList instanceof globalThis.DOMTokenList)) {
    node.className = Array.from(next).join(' ');
  }
}

function syncPaneTabPinnedIcon(tab, item) {
  const existing = tab.querySelector(':scope > .pane-tab-pin-icon');
  if (!tabIsPinned(item)) {
    existing?.remove();
    return;
  }
  if (existing) return;
  tab.insertAdjacentHTML('afterbegin', pinnedTabIconHtml(item));
}

function syncPaneTabDismissControl(tab, item) {
  const existing = tab.querySelector(':scope > .pane-tab-dismiss-controls');
  const nextButtons = paneTabDismissButtonsHtml(item);
  if (!nextButtons) {
    existing?.remove();
    return;
  }
  if (existing) setInnerHtmlIfChanged(existing, nextButtons);
  else tab.insertAdjacentHTML('beforeend', paneTabDismissControlHtml(item));
}

const paneTabDismissSelector = '[data-pane-tab-minimize], [data-pane-tab-close]';
const paneTabInteractiveSelector = `[data-auto-session], ${paneTabDismissSelector}`;

function bindPaneTabDismissInteraction(tab) {
  // iOS Safari can drop the synthesized click after a touch on a small tab control, so a touch or pen
  // tap dismisses on pointerup, like tab activation, and the click that may follow is swallowed.
  let touchStart = null;
  let touchDismissed = false;
  const dismiss = button => {
    const item = tab.dataset.paneTab;
    if (!item || button.disabled) return;
    if (button.dataset.paneTabMinimize !== undefined) removeSessionFromLayout(item);
    else if (isTmuxSession(item)) killTmuxSession(item);
    else closeLayoutTabItem(item);
  };
  for (const type of ['pointerdown', 'mousedown']) {
    tab.addEventListener(type, event => {
      const button = event.target.closest(paneTabDismissSelector);
      if (!button) return;
      if (event.type === 'pointerdown') {
        touchStart = event.pointerType === 'mouse' ? null : {button, x: event.clientX, y: event.clientY};
        touchDismissed = false;
      }
      // Dismissal must not transfer content focus to chrome that is about to disappear.
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }
  tab.addEventListener('pointerup', event => {
    const start = touchStart;
    touchStart = null;
    if (!start || event.pointerType === 'mouse') return;
    const button = event.target.closest(paneTabDismissSelector);
    if (button !== start.button || Math.abs(event.clientX - start.x) > 10 || Math.abs(event.clientY - start.y) > 10) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    touchDismissed = true;
    dismiss(button);
  }, true);
  tab.addEventListener('pointercancel', () => {
    touchStart = null;
  }, true);
  tab.addEventListener('keydown', event => {
    const button = event.target.closest(paneTabDismissSelector);
    if (!button || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    touchDismissed = false;
    button.click();
  }, true);
  tab.addEventListener('click', event => {
    const button = event.target.closest(paneTabDismissSelector);
    if (!button) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (touchDismissed) {
      touchDismissed = false;
      return;
    }
    dismiss(button);
  }, true);
}

function syncPaneTabPinnedChrome(tab, item) {
  syncPaneTabPinnedIcon(tab, item);
  syncPaneTabDismissControl(tab, item);
}

function syncPreservedPaneTab(tab, fresh) {
  const hoverState = tab.dataset.popoverHoverState || '';
  syncClassListPreserving(tab, fresh.className, ['popover-open', 'dragging']);
  tab.role = fresh.role;
  tab.tabIndex = fresh.tabIndex;
  tab.draggable = fresh.draggable;
  tab.dataset.paneTab = fresh.dataset.paneTab;
  if (hoverState) tab.dataset.popoverHoverState = hoverState;
  else delete tab.dataset.popoverHoverState;
  const label = fresh.getAttribute('aria-label');
  if (label) tab.setAttribute('aria-label', label);
  else tab.removeAttribute('aria-label');
  syncPaneTabPinnedChrome(tab, fresh.dataset.paneTab);
}

function paneTabPopoverItemToRestore(strip) {
  for (const tab of strip.querySelectorAll(':scope > .pane-tab')) {
    const popover = paneTabPopoverForAnchor(tab);
    if (popover && (popoverLifecycleActive(tab, popover) || popoverStillActive(tab, popover))) return tab.dataset.paneTab || null;
  }
  return null;
}

function restorePaneTabPopover(strip, item) {
  if (!item) return;
  const tab = strip.querySelector(`:scope > .pane-tab[data-pane-tab="${cssEscape(item)}"]`);
  const popover = paneTabPopoverForAnchor(tab);
  if (!tab || !popover) return;
  if (tab.classList.contains('popover-open') && popoverLifecycleActive(tab, popover)) return;
  positionPaneTabPopover(tab, popover);
  closeOtherSessionPopovers(tab);
  tab.classList.add('popover-open');
}

function paneTabDismissButtonsHtml(item) {
  const canClose = paneItemHasCloseAction(item);
  if (tabTypeForItem(item)?.key === 'files' || (tabIsPinned(item) && !canClose)) return '';
  const buttonHtml = (kind, dataset, label, disabled = false) => toolbarButtonHtml({
    className: `pane-tab-close ${platformWindowControlClass(kind)}`,
    dataset,
    title: disabled ? t('menu.common.adminOnly') : label,
    ariaLabel: label,
    disabled,
  });
  const minimize = buttonHtml('minimize', {paneTabMinimize: ''}, t('finder.hideFromLayout', {name: itemLabel(item)}));
  const close = canClose ? buttonHtml('close', {paneTabClose: ''}, paneTabCloseLabel(item), paneItemCloseDisabled(item)) : '';
  return minimize + close;
}

function paneTabDismissControlHtml(item) {
  const buttons = paneTabDismissButtonsHtml(item);
  return buttons ? `<span class="pane-tab-dismiss-controls">${buttons}</span>` : '';
}

// the inner markup of a pane tab — pin icon + row (virtual rowHtml or tmux) + optional dismiss control +
// the file/session popover — built once here and shared by BOTH the DOM factory (createPaneTab) and the
// Dockview string builder (dockviewPaneTabHtml in 75_dockview_layout.js), so pin/close/popover parity is
// enforced in one place instead of by hand across two renderers.
function paneTabInnerHtml(item, rowOptions = {}) {
  const type = tabTypeForItem(item);
  const isEditor = isFileEditorItem(item);
  const isVirtual = Boolean(type);
  const info = transcriptMetadataState.payload.sessions?.[item];
  const auto = autoApproveStates.get(item)?.enabled === true && !isVirtual;
  const state = isVirtual ? null : sessionState(item, info);
  const agentKind = isVirtual ? '' : sessionAgentKind(item);
  let html = type?.rowHtml ? type.rowHtml(item, rowOptions) : tmuxPaneTabHtml(item, info, state, auto);
  html = `${pinnedTabIconHtml(item)}${html}`;
  html += paneTabDismissControlHtml(item);
  if (isEditor) html += filePopoverHtml(item);
  else if (!isVirtual) html += sessionPopoverHtml(item, info, agentKind, auto, state);
  return html;
}

// Virtual panels differ in their toolbars and bodies, but their frame is one contract. Keep the
// head/tablist, overlay root, and toast identity here so a new panel cannot quietly omit one.
function panelToastStackHtml(item, contentHtml = '') {
  return `<div id="panel-toasts-${esc(item)}" class="panel-toast-stack">${contentHtml}</div>`;
}

function panelFrameHtml({item, headClass = '', controlsHtml = '', headAfterTabsHtml = '', afterHeadHtml = '', bodyClass = '', bodyHtml = '', toastStack = true, toastContentHtml = '', bodyAttributes = '', afterBodyHtml = ''} = {}) {
  const classes = ['panel-overlay-root', bodyClass].filter(Boolean).join(' ');
  return `<div class="panel-head ${esc(headClass)}">
    ${controlsHtml}
    <div class="pane-tabs" role="tablist" aria-label="${esc(t('common.tabsLabel'))}"></div>
    ${headAfterTabsHtml}
  </div>
  ${afterHeadHtml}
  <div class="${classes}" data-dockview-region="content"${bodyAttributes ? ` ${bodyAttributes}` : ''}>${toastStack ? panelToastStackHtml(item, toastContentHtml) : ''}${bodyHtml}</div>
  ${afterBodyHtml}`;
}

function createFramedPanel({item, className = 'panel', dataset = {}, frame = {}, bind = null, recordPointerActivity = true} = {}) {
  const panel = document.createElement('article');
  panel.className = className;
  panel.id = panelDomId(item);
  for (const [key, value] of Object.entries(dataset)) panel.dataset[key] = String(value ?? '');
  panel.innerHTML = panelFrameHtml({item, ...frame});
  bindPanelShell(panel, item, recordPointerActivity);
  if (typeof bind === 'function') bind(panel, item);
  return panel;
}

function paneTabDragSourceItem(itemOrGetter, event) {
  return typeof itemOrGetter === 'function' ? String(itemOrGetter(event) || '') : String(itemOrGetter || '');
}

function paneTabDragSourceSlot(item, sourceSlotOrGetter, event) {
  const slot = typeof sourceSlotOrGetter === 'function' ? sourceSlotOrGetter(item, event) : sourceSlotOrGetter;
  return slot || slotForItem(item);
}

function bindPaneTabNativeDragSource(tab, itemOrGetter, sourceSlotOrGetter = null, options = {}) {
  if (!tab) return;
  bindOnce(tab, 'pane-tab-native-drag', () => {
    tab.draggable = true;
    const dragstart = event => {
      if (options.ignore?.(event) === true) {
        event.preventDefault?.();
        return;
      }
      const item = paneTabDragSourceItem(itemOrGetter, event);
      if (!isLayoutItem(item)) {
        event.preventDefault?.();
        return;
      }
      event.stopPropagation();
      startSessionDrag(event, item, paneTabDragSourceSlot(item, sourceSlotOrGetter, event), {
        dragImage: options.dragImage,
      });
    };
    tab.addEventListener('dragstart', dragstart);
    tab.addEventListener('dragend', endSessionDrag);
    return () => {
      tab.draggable = false;
      tab.removeEventListener('dragstart', dragstart);
      tab.removeEventListener('dragend', endSessionDrag);
    };
  });
}

function createPaneTab(side, item, displayContext = {}) {
  const type = tabTypeForItem(item);
  const isEditor = isFileEditorItem(item);
  const isVirtual = Boolean(type);
  const info = transcriptMetadataState.payload.sessions?.[item];
  const state = isVirtual ? null : sessionState(item, info);
  const active = item === activeItemForSide(side);
  const tab = document.createElement('div');
  tab.role = 'button';
  tab.tabIndex = 0;
  const virtualClass = type?.className?.(item) || '';
  const missingFileClass = isEditor && fileEditorTabIsMissing(item) ? 'file-missing' : '';
  const tmuxTabClass = !isVirtual && !isEditor ? 'tmux-pane-tab-token' : '';
  tab.className = `pane-tab session-popover-host ${tmuxTabClass} ${virtualClass} ${missingFileClass} ${tabIsPinned(item) ? 'pinned-tab' : ''} ${active ? 'active' : ''}`;
  applySessionStateClasses(tab, state);
  tab.draggable = true;
  tab.dataset.paneTab = item;
  const rowOptions = isEditor ? {parentLabel: displayContext.fileParentLabels?.get(fileItemPath(item)) || ''} : {};
  tab.innerHTML = paneTabInnerHtml(item, rowOptions);
  if (isEditor) {
    if (!isHistoricalFileEditorItem(item)) bindFilePopoverActions(tab);
    bindPaneTabPopover(tab, item);
  } else if (!isVirtual) {
    bindPaneTabPopover(tab, item);
  } else bindTabInteraction({anchor: tab, item, sourceSlot: () => side});
  tab.setAttribute('aria-label', paneTabAriaLabel(item));
  bindPaneTabDismissInteraction(tab);
  tab.addEventListener('pointerdown', event => {
    dragTimingReset();           // S14: starts the opt-in drag-timing window (no-op unless the flag is on)
    dragTimingMark('pointerdown');
    const autoTarget = event.target.closest('[data-auto-session]');
    if (!autoTarget) return;
    event.preventDefault();
    event.stopPropagation();
    if (item === activeItemForSide(side)) setFocusedPanelItem(item, {userInitiated: true});
  });
  const toggleTabAutoApprove = async autoTarget => {
    const shouldRefocus = item === activeItemForSide(side);
    await toggleAutoApprove(autoTarget.dataset.autoSession);
    if (shouldRefocus) focusPanel(item, {userInitiated: true});
  };
  bindActionDispatcher(tab, {
    'pane-tab-auto-approve': (_event, autoTarget) => toggleTabAutoApprove(autoTarget),
  });
  // The pointerdown guard above makes iOS Safari drop the tap's click, so touch toggles on release.
  bindScopedOnce(tab, 'pane-tab-auto-touch', scope => bindTouchTapActivation(scope, tab, '[data-auto-session]', (event, autoTarget) => {
    event.preventDefault();
    void toggleTabAutoApprove(autoTarget);
    return true;
  }));
  tab.addEventListener('keydown', event => {
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    activatePaneTab(side, item, {userInitiated: true});
  });
  bindTabActivation(tab, () => activatePaneTab(side, item, {userInitiated: true}), {
    stopPropagation: true,
    ignore: event => Boolean(event.target.closest(paneTabInteractiveSelector)),
  });
  if (isEditor && !isHistoricalFileEditorItem(item)) {
    tab.addEventListener('dblclick', event => {
      if (event.target.closest(paneTabDismissSelector)) return;
      event.preventDefault();
      event.stopPropagation();
      beginPaneTabRename(tab, item);
    });
  } else if (!isVirtual) {
    tab.addEventListener('dblclick', event => {
      if (event.target.closest(paneTabInteractiveSelector)) return;
      event.preventDefault();
      event.stopPropagation();
      beginPaneTabRename(tab, item);
    });
  }
  bindPaneTabNativeDragSource(tab, item, () => side);
  return tab;
}

function paneTabAriaLabel(item) {
  if (isFileEditorItem(item)) {
    const missing = fileEditorTabIsMissing(item) ? ` ${t('filetab.missingTitle')}` : '';
    return `${itemLabel(item)} ${fileItemPath(item)}${missing}`;
  }
  const type = tabTypeForItem(item);
  if (type) return itemLabel(item);
  return `${sessionLabel(item)} ${sessionWorkDescription(item, transcriptMetadataState.payload.sessions?.[item], 140)}`.trim();
}

function beginPaneTabRename(tab, session) {
  if (isFileEditorItem(session)) {
    beginFileTabRename(tab, session);
    return;
  }
  if (isTmuxSession(session)) renameTmuxSession(session);
}

function beginFileTabRename(tab, item) {
  if (isHistoricalFileEditorItem(item)) return;
  const path = fileItemPath(item);
  if (!path) return;
  const entry = {kind: 'file', name: basenameOf(path)};
  const row = document.querySelector(`.file-tree-row[data-path="${cssEscape(path)}"]`);
  if (row) {
    beginFileTreeRename(row, path, entry);
    return;
  }
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyRenameFiles'));
    return;
  }
  const currentName = basenameOf(path);
  const nextName = window.prompt(t('common.renameNamed', {name: currentName}), currentName);
  if (nextName === null) return;
  renameFileTreePath(path, entry, nextName);
}

function bindPaneTabPopover(tab, session) {
  const popover = tab.querySelector?.(':scope > .session-popover');
  if (!popover) return bindTabInteraction({anchor: tab, item: session});
  const detached = tab.classList?.contains('dockview-pane-tab') === true;
  if (detached) detachPaneTabPopover(tab, popover);
  return bindTabInteraction({
    anchor: tab,
    item: session,
    sourceSlot: () => slotForItem(session),
    popover: () => paneTabPopoverForAnchor(tab),
    hover: false,
    positionDetail: () => {
      const currentPopover = paneTabPopoverForAnchor(tab);
      if (currentPopover) positionPaneTabPopover(tab, currentPopover);
    },
    onDetailOpen: () => {
      paneTabPopoverForAnchor(tab)?.classList.add('popover-open');
      maybeLoadFileTabForPopover(tab, session);
    },
    onDetailClose: () => paneTabPopoverForAnchor(tab)?.classList.remove('popover-open'),
  });
}

function detachPaneTabPopover(tab, popover) {
  cleanupDetachedPaneTabPopover(tab, popover);
  popover.classList.add('pane-tab-detached-popover');
  const host = appOverlayRootElement();
  if (popover.parentElement !== host) host.appendChild(popover);
  tab.__yomuxDetachedPopover = popover;
}

function cleanupDetachedPaneTabPopover(tab, keep = null) {
  cleanupDetachedPopoverAnchor(tab, keep);
}

function maybeLoadFileTabForPopover(tab, item) {
  if (!isFileEditorItem(item)) return;
  const state = ensureFileTabStateForItem(item);
  refreshFileTabPopover(tab, item);
  if (!state?.loading) return;
  const path = fileItemPath(item);
  if (!state.loadingPromise) loadFileEditorState(path, panelNodes.get(item), item);
  const pending = fileState.get(path)?.loadingPromise;
  pending?.finally?.(() => refreshFilePopoversForPath(path));
}

function ensureFileTabStateForItem(item) {
  const path = fileItemPath(item);
  if (!path) return null;
  if (!isImageViewerItem(item)) addFileEditorTabItem(path, item);
  if (isHistoricalFileEditorItem(item)) {
    return ensureHistoricalFileState(item, {
      mtime: 0,
      kind: 'text',
      original: '',
      content: '',
      dirty: false,
      loading: true,
    });
  }
  let state = fileStateFor(path);
  if (!state || !state.kind) {
    state = ensureFileState(path, {
      mtime: 0,
      kind: isImageViewerItem(item) ? 'image' : 'file',
      original: '',
      content: '',
      dirty: false,
      loading: true,
    });
  }
  return state;
}

function refreshFilePopoversForPath(path) {
  for (const item of [imageViewerItemFor(path), fileEditorItemFor(path)]) {
    document.querySelectorAll(`.pane-tab[data-pane-tab="${cssEscape(item)}"]`).forEach(tab => refreshFileTabPopover(tab, item));
  }
}

function refreshFileTabPopover(tab, item) {
  const detached = tab?.__yomuxDetachedPopover?.classList?.contains('file-popover') ? tab.__yomuxDetachedPopover : null;
  const popover = tab?.querySelector?.(':scope > .file-popover') || detached;
  if (!popover) return;
  const path = fileItemPath(item);
  const rows = filePopoverRows(path, fileEditorTabState(item) || {});
  popover.innerHTML = `
    <div class="popover-head">
      <div>
        <div class="popover-title">${esc(basenameOf(path))}</div>
      </div>
    </div>
    ${rows.join('')}`;
  bindFilePopoverActions(popover);
}

function paneTabPopoverOwningPane(tab) {
  const directPane = tab?.closest?.('.panel');
  if (directPane) return directPane;
  // Dockview renders its tab strip beside its active panel rather than inside it.
  return tab?.closest?.('.dv-groupview')?.querySelector?.('.dockview-panel-content > .panel') || null;
}

function positionPaneTabPopover(tab, popover = null) {
  const rect = tab.getBoundingClientRect();
  popover = popover || paneTabPopoverForAnchor(tab);
  // A session detail explains the pane that owns the tab, not the tab's narrow label. Prefer the
  // owning pane width with one small bounded overflow allowance. File previews retain their
  // existing content-sized path.
  const filePopover = popover?.classList?.contains?.('file-popover') === true;
  const sessionPane = !filePopover
    ? paneTabPopoverOwningPane(tab)
    : null;
  const sessionPaneRect = sessionPane ? appSpaceRect(sessionPane) : null;
  const paneRect = sessionPaneRect;
  const bridgeGap = 3;
  const edgeGap = popoverEdgeGapPx();
  const topbarBottom = Math.ceil(topbar?.getBoundingClientRect?.().bottom || rootCssLengthPx('--topbar-height') || 0);
  const bounds = viewportBounds(edgeGap);
  const maxInline = Math.max(0, bounds.right - bounds.left);
  const useAvailableInlineWidth = narrowSingleColumnMode();
  // #45: when the live popover width measures 0 (e.g. before first paint), fall back to the popover's
  // CSS inline size (capped to the viewport) — NOT the tiny tab width. Over-estimating only pulls a
  // near-right-edge popover further left; clamping to the tab width let a wide needs-input popover
  // overflow and clip off the top-right corner.
  if (popover?.style) popover.style.height = '';
  if (!filePopover && !useAvailableInlineWidth && popover?.style) {
    popover.style.width = 'max-content';
    popover.style.maxWidth = `${Math.round(maxInline)}px`;
  }
  const measured = Math.ceil(popover?.getBoundingClientRect?.().width || 0);
  const paneGutter = sessionPaneRect ? edgeGap : 0;
  const contentWidth = measured || rootCssLengthPx('--pane-tab-popover-inline-size') || maxInline;
  const paneWidth = Math.max(0, Number(paneRect?.width) || 0);
  const paneOverflowAllowance = Math.min(64, paneWidth * 0.15);
  const sessionWidthLimit = paneWidth > 0 ? paneWidth + paneOverflowAllowance : maxInline;
  const width = useAvailableInlineWidth
    ? maxInline
    : Math.min(maxInline, contentWidth, filePopover ? maxInline : sessionWidthLimit);
  const inlineSize = `${Math.round(width)}px`;
  if (popover?.style) {
    popover.style.width = inlineSize;
    popover.style.maxWidth = (!filePopover || useAvailableInlineWidth) ? inlineSize : '';
  }
  const height = Math.ceil(popover?.getBoundingClientRect?.().height || 0);
  const blockSize = height > 0 ? `${Math.round(height)}px` : '';
  const position = clampToViewport(
    Math.floor(paneRect ? paneRect.left + paneGutter : rect.left),
    Math.ceil(rect.bottom) + bridgeGap,
    width,
    height,
    {edgeGap, minTop: topbarBottom + edgeGap},
  );
  const top = `${Math.round(position.top)}px`;
  const left = `${Math.round(position.left)}px`;
  document.documentElement.style.setProperty('--pane-tab-popover-top', top);
  document.documentElement.style.setProperty('--pane-tab-popover-left', left);
  if (popover?.style) {
    popover.style.top = top;
    popover.style.left = left;
    if (blockSize) popover.style.height = blockSize;
    else popover.style.height = '';
  }
}

function paneInfoTabHtml(item = infoItemId, options = {}) {
  // use .session-button-dir (like the Finder/Prefs tabs) so the label gets the themed
  // active/inactive colors; the old .pane-tab-info-label set no color and went white-on-white in light.
  const status = item === chatItemId && typeof chatStatusMarkerHtml === 'function' ? chatStatusMarkerHtml() : '';
  return `<span class="pane-tab-core">${status}${tabTypeIconHtml(item, options)}<span class="session-button-dir pane-tab-info-label">${esc(itemLabel(item))}</span></span>`;
}

function fileExplorerPaneTabHtml(item = fileExplorerItemId, options = {}) {
  if (item === tabberItemId && !tabberIsAdvanced() && options.menu !== true) {
    return `<span class="pane-tab-core">${tabTypeIconHtml(item, options)}</span>`;
  }
  return `<span class="pane-tab-core">${tabTypeIconHtml(item, options)}<span class="session-button-dir">${esc(itemLabel(item))}</span></span>`;
}

function preferencesPaneTabHtml(item = prefsItemId, options = {}) {
  return `<span class="pane-tab-core">${tabTypeIconHtml(item, options)}<span class="session-button-dir">${esc(t('common.preferences'))}</span></span>`;
}

function debugPaneTabHtml(item = debugPaneItemId, options = {}) {
  return `<span class="pane-tab-core">${tabTypeIconHtml(item, options)}<span class="session-button-dir">${esc(t('tab.debug'))}</span></span>`;
}

function searchHistoryPaneTabHtml(item = searchHistoryItemId, options = {}) {
  return `<span class="pane-tab-core">${tabTypeIconHtml(item, options)}<span class="session-button-dir">${esc(searchHistoryTabLabel())}</span></span>`;
}

function fileEditorPaneTabHtml(item, options = {}) {
  const path = fileItemPath(item);
  const state = fileEditorTabState(item) || {};
  const owners = isHistoricalFileEditorItem(item) ? [] : openFileOwnerSessionsForPath(path);
  const ownerTitle = owners.length > 1 ? t('filetab.ownersMulti', {sessions: owners.join(', ')}) : owners[0] ? t('filetab.owner', {session: owners[0]}) : '';
  const ownerText = owners.length > 1 ? t('filetab.multi') : owners[0] || '';
  const owner = ownerText ? `<span class="file-tab-owner" title="${esc(ownerTitle)}">${esc(ownerText)}</span>` : '';
  const dirty = state.dirty ? `<span class="file-tab-dirty" title="${esc(t('state.modified'))}" aria-label="${esc(t('state.modified'))}"></span>` : '';
  const missing = fileEditorTabIsMissing(item) ? `<span class="file-tab-missing-badge" title="${esc(t('filetab.missingTitle'))}" aria-label="${esc(t('filetab.missingTitle'))}">${esc(t('filetab.missing'))}</span>` : '';
  const parentLabel = options.parentLabel ? `<span class="file-tab-parent" title="${esc(path)}">${esc(options.parentLabel)}</span>` : '';
  return `<span class="pane-tab-core">${tabTypeIconHtml(item, options)}<span class="session-button-text">${owner}${dirty}${missing}<span class="session-button-dir">${esc(itemLabel(item))}</span>${parentLabel}</span></span>`;
}

function tmuxPaneTabHtml(session, info, state, auto, options = {}) {
  const desc = options.showDetail === false
    ? ''
    : (options.detail !== undefined ? String(options.detail || '') : sessionTabDescription(session, info));
  const detailHtml = desc ? `<span class="session-button-dir tab-inline-detail">${esc(desc)}</span>` : '';
  const leadingHtml = options.leadingHtml !== undefined
    ? String(options.leadingHtml || '')
    : options.showLeading === false
    ? ''
    : sessionTabLeadingActivityHtml(session, info, auto, {enabledOnly: false, toggle: options.toggleYolo !== false, state});
  const stateHtml = options.showState === false || !state ? '' : sessionStateHtml(state, {leadingTab: true});
  const badgeHtml = options.showBadges === false ? '' : `${defaultBranchBadgeHtml(session, info)}${pullRequestSummaryBadgesHtml(session, info)}`;
  const windowIdentityHtml = String(options.windowIdentityHtml || '');
  return `<span class="pane-tab-core"><span class="session-tab-leading-activity">${leadingHtml}</span><span class="session-button-prefix">${sessionNumberNameHtml(session, {labelHtml: options.sessionLabelHtml})}</span>
    ${windowIdentityHtml}<span class="session-button-text">${stateHtml}${badgeHtml}${detailHtml}</span></span>`;
}

function tmuxPaneTabTokenHtml(session, options = {}) {
  const item = String(options.item || session || '').trim();
  if (!item) return '';
  const info = Object.prototype.hasOwnProperty.call(options, 'info') ? options.info : transcriptMetadataState.payload.sessions?.[item];
  const state = Object.prototype.hasOwnProperty.call(options, 'state') ? options.state : sessionState(item, info);
  const auto = Object.prototype.hasOwnProperty.call(options, 'auto') ? options.auto : autoApproveStates.get(item)?.enabled === true;
  const active = Object.prototype.hasOwnProperty.call(options, 'active') ? options.active === true : itemIsActivePaneTab(item);
  const tag = options.tag || (options.action === false ? 'span' : 'button');
  const actionClass = options.action === false ? 'tmux-pane-tab-token-static' : 'tmux-pane-tab-token-action';
  const classes = [
    'tmux-pane-tab-token',
    actionClass,
    ...(Array.isArray(options.classes) ? options.classes : []),
    tabIsPinned(item) ? 'pinned-tab' : '',
    active ? 'active' : '',
  ].filter(Boolean).join(' ');
  const attrs = [`class="${esc(classes)}"`, `data-pane-tab="${esc(item)}"`, `data-tmux-pane-tab-state="${active ? 'active' : 'inactive'}"`];
  if (tag === 'button') attrs.unshift('type="button"');
  if (options.title) attrs.push(`title="${esc(options.title)}"`);
  if (Array.isArray(options.attrs)) attrs.push(...options.attrs.filter(Boolean));
  const rawContentHtml = options.contentHtml || tmuxPaneTabHtml(item, info, state, auto, options);
  const contentHtml = options.stripContentTitles === true ? stripTitleAttrs(rawContentHtml) : rawContentHtml;
  const pinHtml = options.showPin === false ? '' : pinnedTabIconHtml(item);
  return `<${tag} ${attrs.join(' ')}>${pinHtml}${contentHtml}${options.afterHtml || ''}</${tag}>`;
}

function bindPaneTabStrip(strip, side) {
  const rejectDisabledTabStripDrag = event => {
    if (tabDragAllowed()) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    clearPaneTabDropPreview(strip);
    clearDropPreview();
    return true;
  };
  strip.ondragover = event => {
    if (rejectDisabledTabStripDrag(event)) return;
    const filePayload = fileDragPayload(event);
    if (filePayload?.path) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (slotIsFileExplorerPane(side)) {
        event.dataTransfer.dropEffect = 'none';
        clearPaneTabDropPreview(strip);
        return;
      }
      event.dataTransfer.dropEffect = 'copy';
      clearDropPreview();
      showPaneTabDropPreview(strip, event, '');
      return;
    }
    const payload = dragPayload(event);
    if (!payload?.session) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (slotIsFileExplorerPane(side)) {
      event.dataTransfer.dropEffect = 'none';
      clearPaneTabDropPreview(strip);
      return;
    }
    event.dataTransfer.dropEffect = 'move';
    clearDropPreview();
    showPaneTabDropPreview(strip, event, payload.session);
  };
  strip.ondragleave = event => {
    event.stopImmediatePropagation();
    if (!strip.contains(event.relatedTarget)) clearPaneTabDropPreview(strip);
  };
  strip.ondrop = event => {
    if (rejectDisabledTabStripDrag(event)) return;
    const filePayload = fileDragPayload(event);
  if (filePayload?.path) {
      clearPaneTabDropPreview(strip);
      event.preventDefault();
      event.stopImmediatePropagation();
      if (slotIsFileExplorerPane(side)) return;
      openDraggedFilesInEditor(filePayload, {targetSlot: side, targetIndex: paneTabDropIndex(strip, event, '')});
      return;
    }
    const payload = dragPayload(event);
    clearPaneTabDropPreview(strip);
    if (!payload?.session) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (slotIsFileExplorerPane(side)) return;
    const placement = paneTabDropPlacement(strip, event, payload.session);
    if (placement.noop) return;
    moveSessionToSlot(payload.session, side, payload.sourceSlot || slotForSession(payload.session), placement.index);
  };
}

function showPaneTabDropPreview(strip, event, movingSession) {
  const placement = paneTabDropPlacement(strip, event, movingSession);
  if (placement.noop) {
    clearPaneTabDropPreview(strip);
    return;
  }
  strip.style.setProperty('--tab-drop-x', `${Math.round(placement.x)}px`);
  strip.style.setProperty('--tab-drop-y', `${Math.round(placement.y)}px`);
  strip.style.setProperty('--tab-drop-height', `${Math.round(placement.height)}px`);
  strip.classList.add(CLS.dragOver, CLS.tabDropPreview);
}

function clearPaneTabDropPreview(strip) {
  strip.classList.remove(CLS.dragOver, CLS.tabDropPreview);
  strip.style.removeProperty('--tab-drop-x');
  strip.style.removeProperty('--tab-drop-y');
  strip.style.removeProperty('--tab-drop-height');
}

// #47: reset the per-drag tab-rect cache (called at drag start/end). See dragMeasureStrip.
function resetDragTabRectCache() {
  dragState.tabRectCache = null;
}

// During a live drag the tabs do not move (renders are deferred, #30), so measure each strip's rect +
// its tab rects ONCE and reuse them for every dragover instead of forcing sync layout on every move.
// Outside a drag (e.g. unit tests calling paneTabDropPlacement directly), measure fresh each time.
function dragMeasureStrip(strip) {
  dragTimingMarkOnce('dragMeasureStrip:first');   // S14: first strip getBoundingClientRect of the drag
  if (dragState.item != null) {
    if (!dragState.tabRectCache || dragState.tabRectCache.strip !== strip) {
      dragState.tabRectCache = {strip, stripRect: strip.getBoundingClientRect(), rects: new Map()};
    }
    return dragState.tabRectCache;
  }
  return {strip, stripRect: strip.getBoundingClientRect(), rects: new Map()};
}

function dragMeasureTab(cache, tab) {
  let rect = cache.rects.get(tab);
  if (!rect) {
    rect = tab.getBoundingClientRect();
    cache.rects.set(tab, rect);
  }
  return rect;
}

function paneTabDropPlacementResult(index, x, y, height, sourceVisualIndex = -1) {
  return {
    index,
    x,
    y,
    height,
    noop: sourceVisualIndex >= 0 && index === sourceVisualIndex,
  };
}

function paneTabDropPlacement(strip, event, movingSession) {
  dragTimingMarkOnce('paneTabDropPlacement:first');   // S14: first drop-placement pass (first real dragover)
  const allTabs = Array.from(strip.querySelectorAll('.pane-tab'));
  // The source's position in the FULL strip (before filtering) drives a directional insert threshold
  // for same-strip reorder; -1 means a cross-pane move (keep the centered threshold).
  const sourceVisualIndex = movingSession ? allTabs.findIndex(tab => tab.dataset.paneTab === movingSession) : -1;
  const tabs = allTabs.filter(tab => tab.dataset.paneTab !== movingSession);
  const measure = dragMeasureStrip(strip);
  const stripRect = measure.stripRect;
  const clampX = value => Math.max(2, Math.min(stripRect.width - 2, value));
  const clampY = (value, height) => Math.max(0, Math.min(Math.max(0, stripRect.height - height), value));
  const defaultHeight = Math.min(32, Math.max(24, stripRect.height || 27));
  if (!tabs.length) {
    return paneTabDropPlacementResult(
      0,
      clampX(event.clientX - stripRect.left),
      clampY(event.clientY - stripRect.top - defaultHeight / 2, defaultHeight),
      defaultHeight,
      sourceVisualIndex,
    );
  }
  const rows = paneTabRows(tabs, tab => dragMeasureTab(measure, tab));
  const row = rows.reduce((best, item) => {
    const distance = Math.abs(event.clientY - item.centerY);
    return !best || distance < best.distance ? {row: item, distance} : best;
  }, null)?.row || rows[0];
  const rowTabs = row.items.slice().sort((left, right) => left.rect.left - right.rect.left);
  const sameStrip = sourceVisualIndex >= 0;
  for (const item of rowTabs) {
    const rect = item.rect;
    // Cross-pane drops insert at the tab center. Same-strip reorder uses the FAR edge relative to the
    // source (item.index >= sourceVisualIndex means the source sits to its LEFT) so dropping the source
    // anywhere on a neighbor moves it PAST that neighbor — fixes left->right needing a center overshoot.
    let threshold = rect.left + rect.width / 2;
    if (sameStrip) threshold = item.index >= sourceVisualIndex ? rect.left : rect.right;
    if (event.clientX < threshold) {
      return paneTabDropPlacementResult(
        item.index,
        clampX(rect.left - stripRect.left),
        clampY(row.top - stripRect.top, row.height),
        row.height,
        sourceVisualIndex,
      );
    }
  }
  const last = rowTabs[rowTabs.length - 1];
  return paneTabDropPlacementResult(
    last.index + 1,
    clampX(last.rect.right - stripRect.left),
    clampY(row.top - stripRect.top, row.height),
    row.height,
    sourceVisualIndex,
  );
}

function paneTabRows(tabs, rectFor = tab => tab.getBoundingClientRect()) {
  const rows = [];
  tabs.forEach((tab, index) => {
    const rect = rectFor(tab);
    const centerY = rect.top + rect.height / 2;
    const row = rows.find(item => Math.abs(centerY - item.centerY) <= Math.max(4, item.height / 2));
    const target = row || {items: [], top: rect.top, bottom: rect.bottom, centerY, height: rect.height};
    target.items.push({index, rect});
    target.top = Math.min(target.top, rect.top);
    target.bottom = Math.max(target.bottom, rect.bottom);
    target.height = Math.max(1, target.bottom - target.top);
    target.centerY = target.top + target.height / 2;
    if (!row) rows.push(target);
  });
  return rows.sort((left, right) => left.top - right.top);
}

function paneTabDropIndex(strip, event, movingSession) {
  return paneTabDropPlacement(strip, event, movingSession).index;
}

function getOrCreatePanel(session) {
  let panel = panelNodes.get(session);
  if (panel) return panel;
  const type = tabTypeForItem(session);
  if (type?.createPanel) panel = type.createPanel(session);
  else panel = createPanel(session);
  panelNodes.set(session, panel);
  panelPool.appendChild(panel);
  return panel;
}

function bindPanelShell(panel, session, recordPointerActivity) {
  bindPanelPopover(panel);
  bindPaneFrameControls(panel, session);
  panel.addEventListener('pointerenter', event => selectPanelOnHover(session, event));
  panel.addEventListener('pointerdown', event => {
    // Normal row selection owns focus; focusing its shell first forces a second
    // chrome/layout transition before the selected terminal can receive input.
    if (session === tabberItemId && tabberNormalPaneActivationRow(event)) return;
    // Native range dragging must keep the same input node for the whole gesture;
    // focusing YO!stats here would rerender the panel before the browser moves the thumb.
    if (event.target?.closest?.('[data-js-debug-range-slider], .js-debug-line-chart, [data-js-debug-zoom-reset]')) return;
    if (isTmuxSession(session)) {
      const windowTarget = event.target?.closest?.('[data-window-index]');
      const autoTarget = event.target?.closest?.('[data-auto-session]');
      // Toggling YO changes the tab's state and can rebuild its chrome. Do not rebuild on pointerdown
      // before its shared click dispatcher receives the same control.
      if (autoTarget) return;
      const chromeTarget = event.target?.closest?.(`[data-window-dir], [data-window-index], [data-detail-toggle], ${paneFrameActionSelector}, ${repoSelectorControlSelector}`);
      if (windowTarget) {
        // Run the original target before polling or focus-side updates can replace it.
        // The marker suppresses the later delegated click if the browser still emits one.
        event.preventDefault();
        event.stopPropagation();
        windowTarget.dataset.pointerActionHandled = '1';
        handleWindowStepButtonClick({target: windowTarget, currentTarget: windowTarget});
        return;
      }
      if (chromeTarget) {
        setFocusedTerminal(session, {userInitiated: true, acknowledgeAgentWindow: false});
        return;
      }
      if (eventTargetIsTerminalFocusSurface(event?.target)) {
        // enableTerminalScroll owns the tap-versus-pan decision for touch.
        // Calling xterm.focus() on pointerdown raises the iPad keyboard before
        // its following touchmove can claim a vertical scroll.
        if (event.pointerType === 'touch') return;
        focusTerminalFromUserAction(session);
      } else {
        noteFileExplorerChangesSessionInteraction(session);
        setFocusedTerminal(session, {userInitiated: true});
      }
    } else {
      setFocusedPanelItem(session, {userInitiated: true, recordActivity: recordPointerActivity});
    }
  }, {capture: true});
  panel.addEventListener('focusin', event => {
    if (!isTmuxSession(session)) {
      setFocusedPanelItem(session);
    }
  });
  panel.addEventListener('scroll', event => {
    const target = event.target;
    if (target?.matches?.(paneScrollContainerSelector) && panel.contains(target)) {
      schedulePaneViewStateCapture(session, panel);
    }
  }, true);
  panel.querySelector('[data-detail-toggle]')?.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    setPanelDetailsCollapsed(panel, !panel.classList.contains('details-collapsed'));
  });
}

function eventTargetIsTerminalFocusSurface(target) {
  return Boolean(target?.closest?.('.terminal, .xterm'));
}

const paneFrameActionSelector = '[data-pane-actions], [data-pane-minimize], [data-pane-expand], [data-pane-popout]';

function handlePaneFrameActionClick(event, fallbackItem) {
  const button = event.target?.closest?.(paneFrameActionSelector);
  if (!button) return false;
  event.preventDefault();
  event.stopPropagation();
  if (button.disabled) return true;
  const {paneActions, paneMinimize, paneExpand, panePopout} = button.dataset;
  if (paneActions !== undefined) {
    const rect = button.getBoundingClientRect();
    showSessionContextMenu(paneActions || fallbackItem, rect.left, rect.bottom + 4);
  } else if (paneMinimize !== undefined) {
    minimizePaneFromLayout(paneMinimize || fallbackItem);
  } else if (paneExpand !== undefined) {
    expandPaneFromLayout(paneExpand || fallbackItem);
  } else if (panePopout !== undefined) {
    openPanePopout(panePopout || fallbackItem);
  }
  return true;
}

function bindPaneFrameControls(panel, session) {
  if (!panel) return null;
  return bindOnce(panel, 'pane-frame-controls', () => {
    const handleClick = event => {
      if (handlePaneFrameActionClick(event, session)) event.stopImmediatePropagation?.();
    };
    panel.addEventListener('click', handleClick, true);
    return () => panel.removeEventListener('click', handleClick, true);
  });
}

function bindPanelPopover(panel) {
  const zone = panel.querySelector('.panel-popover-zone');
  if (!zone) return null;
  return bindOnce(zone, 'panel-popover', () => {
    const controller = createHoverPopover({
      anchor: zone,
      popover: () => zone.querySelector(':scope > .session-popover'),
      hideDelay: () => popoverHideDelayMs,
    });
    return () => controller?.dispose?.();
  });
}

function panelDetailsToggleLabel(collapsed) {
  return collapsed ? t('pane.details.show') : t('pane.details.hide');
}

function syncPanelDetailsToggleButton(button, collapsed) {
  if (!button) return;
  const detailsLabel = panelDetailsToggleLabel(collapsed);
  button.classList.toggle(CLS.active, !collapsed);
  button.title = detailsLabel;
  button.setAttribute('aria-label', detailsLabel);
  button.setAttribute('aria-pressed', collapsed ? 'false' : 'true');
}

function panelDetailToggleButtons(panel) {
  if (!panel) return [];
  const buttons = [];
  const seen = new Set();
  const add = button => {
    if (!button || seen.has(button)) return;
    seen.add(button);
    buttons.push(button);
  };
  panel.querySelectorAll?.('[data-detail-toggle]')?.forEach(add);
  const item = panel.dataset?.layoutItem || String(panel.id || '').replace(/^panel-/, '') || panel.dataset?.slot || '';
  if (item) {
    document.body?.querySelectorAll?.(`[data-detail-toggle="${cssEscape(item)}"]`)?.forEach(add);
  }
  return buttons;
}

function syncPanelDetailsToggleState(panel) {
  const collapsed = panel?.classList?.contains('details-collapsed') === true;
  panelDetailToggleButtons(panel).forEach(button => syncPanelDetailsToggleButton(button, collapsed));
}

function setPanelDetailsCollapsed(panel, collapsed) {
  panel.classList.toggle('details-collapsed', collapsed);
  syncPanelDetailsToggleState(panel);
  schedulePanelDetailsFit(panel);
}

function panelItemFromPanel(panel) {
  const id = String(panel?.id || '');
  return id.startsWith('panel-') ? id.slice('panel-'.length) : '';
}

function schedulePanelDetailsFit(panel) {
  const item = panelItemFromPanel(panel);
  if (item && isTmuxSession(item)) scheduleFit(item);
}

function terminalTabDisplayLabel(session, info) {
  const tabberView = tabberViewSessions.get(String(session || ''));
  if (tabberView) return sessionLabel(session);
  return t('tab.terminal.short');
}

function terminalTabDetailLabel(session, info) {
  const tabberView = tabberViewSessions.get(String(session || ''));
  if (tabberView) return sessionLabel(session);
  const label = terminalProcessLabel(session, info);
  return label || t('tab.terminal.short');
}

function terminalTabLabel(session, info) {
  const type = tabTypeForItem(session);
  if (type?.shortLabel) return type.shortLabel(session);
  return shortText(terminalTabDisplayLabel(session, info), 16);
}

function terminalTabTitle(session, info) {
  const type = tabTypeForItem(session);
  if (type?.terminalTitle) return type.terminalTitle(session);
  return t('terminal.tab.title', {name: terminalTabDetailLabel(session, info)});
}

function terminalProcessLabel(session, info) {
  const pane = terminalDisplayPane(info, session);
  if (pane?.process_label) return pane.process_label;
  const agent = agentForPane(info, pane) || info?.agents?.[0];
  if (agent?.command) return processLabelFromCommand(agent.command);
  if (agent?.kind) return agent.kind;
  if (pane?.command) return pane.command;
  return t('tab.terminal.short');
}

function terminalDisplayPaneForWindowIndex(info, windowIndex) {
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  const indexKey = tmuxWindowIndexKey(windowIndex);
  if (!panes.length || indexKey === null) return null;
  return panes.find(pane => tmuxWindowIndexKey(pane.window ?? pane.window_index) === indexKey && pane.active)
    || panes.find(pane => tmuxWindowIndexKey(pane.window ?? pane.window_index) === indexKey)
    || null;
}

function terminalDisplayPane(info, session = '') {
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  const override = session ? tmuxWindowDisplayActiveIndex(session) : undefined;
  if (override !== undefined && override !== tmuxWindowPendingActiveIndex) {
    const overridePane = terminalDisplayPaneForWindowIndex(info, override);
    if (overridePane) return overridePane;
  }
  return panes.find(pane => pane.window_active && pane.active)
    || panes.find(pane => pane.window_active)
    || info?.selected_pane
    || panes[0]
    || null;
}

function tmuxWindowNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const tmuxWindowNavigationRecords = new Map();
const tmuxWindowPendingActiveIndex = '__pending__';
const tmuxWindowConfirmedOverrideHoldMs = 4000;
const tmuxWindowDirectTargetGuardMs = 17000;

function tmuxWindowIndexKey(value) {
  const index = tmuxWindowNumber(value);
  return index === null ? null : String(index);
}

function tmuxWindowNavigationRecord(session, options = {}) {
  const key = String(session || '');
  if (!key) return null;
  let record = tmuxWindowNavigationRecords.get(key) || null;
  if (!record && options.create === true) {
    record = {activeIndexOverride: undefined, sequence: 0, directTargetGuard: null, switchLoading: null};
    tmuxWindowNavigationRecords.set(key, record);
  }
  return record;
}

function pruneTmuxWindowNavigationRecord(session, record = tmuxWindowNavigationRecord(session)) {
  if (!record) return false;
  if (record.activeIndexOverride !== undefined || Number(record.sequence || 0) > 0 || record.directTargetGuard || record.switchLoading) return false;
  return tmuxWindowNavigationRecords.delete(String(session || ''));
}

// One masked switch transaction per session, owned by the same navigation record as the
// optimistic override/sequence/guard. Phases: requested -> confirmed (the select POST returned
// success, or the relative keystroke was delivered — tmux switches synchronously and repaints
// immediately) -> painted (xterm consumed a frame / the paint cap elapsed and the browser
// crossed a paint frame). `failed` marks an explicit rollback. Only a phase walk that survives
// every sequence check may lift the mask; the mask exists solely to bridge the
// click -> confirmation race, so the web reveals as instantly as native tmux.
const tmuxWindowSwitchPhases = Object.freeze(['requested', 'confirmed', 'painted', 'failed']);

function tmuxWindowSwitchLoading(session) {
  return tmuxWindowNavigationRecord(session)?.switchLoading || null;
}

function beginTmuxWindowSwitchLoading(session, options = {}) {
  const key = String(session || '');
  const sequence = tmuxWindowSwitchOptionSequence(options);
  if (!key || sequence <= 0) return null;
  const record = tmuxWindowNavigationRecord(key, {create: true});
  if (record.switchLoading?.revealTimer) clearTimeout(record.switchLoading.revealTimer);
  record.switchLoading = {
    phase: 'requested',
    sequence,
    targetLabel: String(options.targetLabel || ''),
    expectedIndex: tmuxWindowIndexKey(options.expectedIndex),
    startedAtMs: Date.now(),
    revealTimer: 0,
  };
  return record.switchLoading;
}

function setTmuxWindowSwitchLoadingPhase(session, phase, options = {}) {
  if (!tmuxWindowSwitchPhases.includes(phase)) return null;
  const loading = tmuxWindowSwitchLoading(session);
  if (!loading) return null;
  const sequence = tmuxWindowSwitchOptionSequence(options);
  if (sequence > 0 && Number(loading.sequence) !== sequence) return null;
  if (!tmuxWindowSwitchSequenceMatches(session, loading.sequence)) return null;
  loading.phase = phase;
  return loading;
}

function clearTmuxWindowSwitchLoading(session, options = {}) {
  const key = String(session || '');
  const record = tmuxWindowNavigationRecord(key);
  const loading = record?.switchLoading || null;
  if (!loading) return false;
  const sequence = tmuxWindowSwitchOptionSequence(options);
  if (sequence > 0 && Number(loading.sequence) !== sequence) return false;
  if (loading.revealTimer) clearTimeout(loading.revealTimer);
  record.switchLoading = null;
  pruneTmuxWindowNavigationRecord(key, record);
  return true;
}

function tmuxWindowActiveIndexOverride(session) {
  return tmuxWindowNavigationRecord(session)?.activeIndexOverride;
}

function tmuxWindowActiveIndexOverrideEntries() {
  const entries = [];
  for (const [session, record] of tmuxWindowNavigationRecords.entries()) {
    if (record.activeIndexOverride !== undefined) entries.push([session, record.activeIndexOverride]);
  }
  return entries;
}

function tmuxWindowDisplayActiveIndex(session) {
  const override = tmuxWindowActiveIndexOverride(session);
  if (override !== undefined) return override;
  return tmuxWindowDirectTargetGuard(session)?.index;
}

function tmuxWindowRecordIsActive(session, record) {
  const override = tmuxWindowDisplayActiveIndex(session);
  if (override !== undefined) return override !== tmuxWindowPendingActiveIndex && String(record?.index) === String(override);
  // `window_active` comes from the tmux snapshot that also selects the visible terminal. Agent
  // polling can lag it, so it must never independently choose a different highlighted window.
  return record?.active === true;
}

function tmuxWindowActiveRecord(session, info) {
  return tmuxWindowRecords(Array.isArray(info) ? info : info?.panes)
    .find(record => tmuxWindowRecordIsActive(session, record)) || null;
}

function tmuxWindowDirectTargetGuard(session) {
  const key = String(session || '');
  const record = tmuxWindowNavigationRecord(key);
  const guard = record?.directTargetGuard || null;
  if (!guard) return null;
  if (Number(guard.guardUntilMs || 0) > Date.now()) return guard;
  record.directTargetGuard = null;
  pruneTmuxWindowNavigationRecord(key, record);
  return null;
}

function tmuxWindowDirectTargetGuardEntries() {
  const entries = [];
  for (const [session] of tmuxWindowNavigationRecords.entries()) {
    const active = tmuxWindowDirectTargetGuard(session);
    if (active) entries.push([session, active]);
  }
  return entries;
}

function setTmuxWindowDirectTargetGuard(session, windowIndex, sequence) {
  const key = String(session || '');
  const indexKey = tmuxWindowIndexKey(windowIndex);
  if (!key || indexKey === null) return false;
  const now = Date.now();
  const record = tmuxWindowNavigationRecord(key, {create: true});
  record.directTargetGuard = {
    index: indexKey,
    sequence: Number(sequence) || 0,
    startedAtMs: now,
    confirmedAtMs: 0,
    guardUntilMs: now + tmuxWindowDirectTargetGuardMs,
  };
  return true;
}

function confirmTmuxWindowDirectTargetGuard(session, windowIndex, options = {}) {
  const key = String(session || '');
  const indexKey = tmuxWindowIndexKey(windowIndex);
  if (!key || indexKey === null) return false;
  const guard = tmuxWindowDirectTargetGuard(key);
  if (!guard || guard.index !== indexKey) return false;
  const sequence = tmuxWindowSwitchOptionSequence(options);
  if (sequence > 0 && Number(guard.sequence || 0) > 0 && Number(guard.sequence) !== sequence) return false;
  const now = Date.now();
  const record = tmuxWindowNavigationRecord(key, {create: true});
  record.directTargetGuard = {
    ...guard,
    confirmedAtMs: now,
    guardUntilMs: now + tmuxWindowDirectTargetGuardMs,
  };
  return true;
}

function clearTmuxWindowDirectTargetGuard(session, options = {}) {
  const key = String(session || '');
  if (!key) return false;
  const sequence = tmuxWindowSwitchOptionSequence(options);
  const guard = tmuxWindowDirectTargetGuard(key);
  if (!guard) return false;
  if (sequence > 0 && guard && Number(guard.sequence || 0) > 0 && Number(guard.sequence) !== sequence) return false;
  const record = tmuxWindowNavigationRecord(key);
  record.directTargetGuard = null;
  pruneTmuxWindowNavigationRecord(key, record);
  return true;
}

function tmuxWindowSwitchSequence(session) {
  return Number(tmuxWindowNavigationRecord(session)?.sequence || 0);
}

function tmuxWindowSwitchOptionSequence(options = {}) {
  const sequence = Number(options.sequence);
  return Number.isFinite(sequence) && sequence > 0 ? sequence : 0;
}

function tmuxWindowSwitchSequenceMatches(session, sequence) {
  const value = Number(sequence);
  return !Number.isFinite(value) || value <= 0 || tmuxWindowSwitchSequence(session) === value;
}

function nextTmuxWindowSwitchSequence(session) {
  const key = String(session || '');
  if (!key) return 0;
  const next = tmuxWindowSwitchSequence(key) + 1;
  tmuxWindowNavigationRecord(key, {create: true}).sequence = next;
  return next;
}

function tmuxWindowOverrideSequence(session, options = {}) {
  const key = String(session || '');
  if (!key) return 0;
  const explicit = tmuxWindowSwitchOptionSequence(options);
  if (explicit > 0) {
    tmuxWindowNavigationRecord(key, {create: true}).sequence = explicit;
    return explicit;
  }
  if (options.bumpSequence === false) return tmuxWindowSwitchSequence(key);
  return nextTmuxWindowSwitchSequence(key);
}

function updateTmuxWindowBarActiveButtons(session, windowIndex) {
  const indexKey = windowIndex === null ? null : tmuxWindowIndexKey(windowIndex);
  if (indexKey === null && windowIndex !== null) return false;
  let matched = false;
  document.body?.querySelectorAll?.(`[data-tmux-window-bar="${cssEscape(session)}"]`)?.forEach(bar => {
    bar.querySelectorAll?.('[data-window-index]')?.forEach(button => {
      const active = indexKey !== null && tmuxWindowIndexKey(button.dataset.windowIndex) === indexKey;
      matched = matched || active;
      button.classList.toggle(CLS.active, active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  });
  return matched;
}

function refreshTabberPanelsForTmuxWindowChange() {
  if (itemInLayout(tabberItemId) && typeof refreshTabberPanels === 'function') refreshTabberPanels();
}

function transcriptPaneMetadataEqual(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key]);
}

function transcriptInfoWithPaneSelection(info, panes, selectedPane) {
  const selection = transcriptPaneMetadataEqual(info.selected_pane, selectedPane) ? info.selected_pane : selectedPane;
  // Repeated resize/readback signals must not invalidate every metadata consumer.
  if (selection === info.selected_pane && panes.length === info.panes.length && panes.every((pane, index) => pane === info.panes[index])) return info;
  return {...info, selected_pane: selection, panes};
}

function tmuxWindowInfoWithActiveIndex(info, windowIndex) {
  const activeIndex = tmuxWindowIndexKey(windowIndex);
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  if (!info || activeIndex === null || !panes.length) return null;
  let selectedPane = null;
  let matched = false;
  const nextPanes = panes.map(pane => {
    const next = mergeTranscriptPaneWithSignalPane(pane, null, activeIndex);
    if (next.window_active) {
      matched = true;
      if (!selectedPane || next.active === true) selectedPane = next;
    }
    return next;
  });
  if (!matched) return null;
  return transcriptInfoWithPaneSelection(info, nextPanes, selectedPane || info.selected_pane || nextPanes.find(pane => pane.window_active) || null);
}

function applyTmuxWindowActiveIndexToTranscriptInfo(session, windowIndex, options = {}) {
  const info = transcriptMetadataState.payload.sessions?.[session];
  const nextInfo = tmuxWindowInfoWithActiveIndex(info, windowIndex);
  if (!nextInfo || nextInfo === info) return false;
  setTranscriptMetadataPayload({
    ...transcriptMetadataState.payload,
    sessions: {...(transcriptMetadataState.payload.sessions || {}), [session]: nextInfo},
  });
  if (options.render === true) {
    updatePanelHeader(session, nextInfo);
    renderInfoPanel();
  }
  return true;
}

function sessionMetadataIsLightweight(info) {
  if (!info || typeof info !== 'object') return false;
  if (info.metadata_loading === true) return true;
  const workGraph = info.work_graph;
  return Boolean(workGraph && typeof workGraph === 'object' && workGraph.loading === true);
}

function sessionMetadataIncarnationMatches(nextInfo, previousInfo) {
  const nextIdentity = nextInfo?.session_identity;
  const previousIdentity = previousInfo?.session_identity;
  if (!nextIdentity && !previousIdentity) return true;
  return typeof nextIdentity === 'string' && nextIdentity === previousIdentity;
}

function mergeSessionMetadataDuringLightweightRefresh(nextInfo, previousInfo, options = {}) {
  const nextIdentity = options.nextIdentity;
  const previousIdentity = sessionMetadataPayloadIdentity(previousInfo) || options.previousIdentity;
  // Root payloads can combine rows from different builds. Retain each row's
  // actual provenance through both the direct and activity metadata paths.
  if (nextIdentity && nextInfo && typeof nextInfo === 'object') nextInfo = {...nextInfo, metadata_identity: nextIdentity};
  if (!previousInfo || typeof previousInfo !== 'object'
      || !sessionMetadataIncarnationMatches(nextInfo, previousInfo)) return nextInfo;
  if (nextIdentity && previousIdentity) {
    if (nextIdentity.epoch !== previousIdentity.epoch) return nextInfo;
    if (nextIdentity.generation < previousIdentity.generation) return previousInfo;
  }
  // An acknowledged mutation can precede the build that publishes its new
  // details. Activity still brings useful roster/recency data during that gap.
  if (nextIdentity?.epoch === transcriptMetadataState.epoch
      && nextIdentity.generation < transcriptMetadataState.mutationGeneration) return previousInfo;
  if (!sessionMetadataIsLightweight(nextInfo)) return nextInfo;
  const preservePublishedDetails = nextInfo.work_graph?.loading === true
    && typeof nextInfo.session_identity === 'string'
    && nextInfo.session_identity === previousInfo.session_identity;
  return {
    ...nextInfo,
    ...(preservePublishedDetails ? {
      panes: Array.isArray(previousInfo.panes) ? previousInfo.panes : nextInfo.panes,
      selected_pane: Object.prototype.hasOwnProperty.call(previousInfo, 'selected_pane') ? previousInfo.selected_pane : nextInfo.selected_pane,
      agents: Array.isArray(previousInfo.agents) ? previousInfo.agents : nextInfo.agents,
      window_metadata: Array.isArray(previousInfo.window_metadata) ? previousInfo.window_metadata : nextInfo.window_metadata,
      ...(previousIdentity ? {metadata_identity: previousIdentity} : {}),
    } : {}),
    work_graph: previousInfo.work_graph || nextInfo.work_graph,
    metadata_loading: true,
  };
}

function transcriptPayloadWithPriorSessionMetadata(payload, previousPayload = transcriptMetadataState.payload) {
  if (!payload || typeof payload !== 'object' || !(payload.sessions && typeof payload.sessions === 'object')) return payload;
  const previousSessions = previousPayload?.sessions && typeof previousPayload.sessions === 'object' ? previousPayload.sessions : {};
  const identities = {nextIdentity: sessionMetadataPayloadIdentity(payload), previousIdentity: sessionMetadataPayloadIdentity(previousPayload)};
  let nextSessions = null;
  for (const [session, nextInfo] of Object.entries(payload.sessions)) {
    const merged = mergeSessionMetadataDuringLightweightRefresh(nextInfo, previousSessions[session], identities);
    if (merged === nextInfo) continue;
    if (!nextSessions) nextSessions = {...payload.sessions};
    nextSessions[session] = merged;
  }
  const previousIndexedRepos = Array.isArray(previousPayload?.indexed_repos) ? previousPayload.indexed_repos : null;
  const preserveIndexedRepos = payload.metadata_loading === true && previousIndexedRepos && !payload.indexed_repos?.length;
  if (!nextSessions && !preserveIndexedRepos) return payload;
  return {
    ...payload,
    ...(nextSessions ? {sessions: nextSessions} : {}),
    ...(preserveIndexedRepos ? {indexed_repos: previousIndexedRepos} : {}),
  };
}

function transcriptPayloadWithTmuxWindowOverrides(payload, previousPayload = transcriptMetadataState.payload) {
  payload = transcriptPayloadWithPriorSessionMetadata(payload, previousPayload);
  if (!payload || typeof payload !== 'object' || !(payload.sessions && typeof payload.sessions === 'object')) return payload;
  let nextSessions = null;
  for (const session of Object.keys(payload.sessions)) {
    const override = tmuxWindowDisplayActiveIndex(session);
    const activeIndex = override === tmuxWindowPendingActiveIndex
      ? null
      : override !== undefined
        ? override
        : tmuxWindowActiveIndexFromSignals(session);
    if (activeIndex === null) continue;
    const nextInfo = tmuxWindowInfoWithActiveIndex(payload.sessions[session], activeIndex);
    if (!nextInfo) continue;
    if (!nextSessions) nextSessions = {...payload.sessions};
    nextSessions[session] = nextInfo;
  }
  return nextSessions ? {...payload, sessions: nextSessions} : payload;
}

function tmuxWindowActiveIndexFromSignals(session) {
  if (typeof tmuxSignalWindowsForSession !== 'function') return null;
  const activeWindow = tmuxSignalWindowsForSession(session).find(windowRecord => windowRecord?.active === true);
  return tmuxWindowIndexKey(activeWindow?.window_index);
}

function setTmuxWindowActiveIndexOverride(session, windowIndex, options = {}) {
  const indexKey = tmuxWindowIndexKey(windowIndex);
  if (!session || indexKey === null) return false;
  const sequence = tmuxWindowOverrideSequence(session, options);
  tmuxWindowNavigationRecord(session, {create: true}).activeIndexOverride = indexKey;
  setTmuxWindowDirectTargetGuard(session, indexKey, sequence);
  applyTmuxWindowActiveIndexToTranscriptInfo(String(session), indexKey, {render: true});
  updateTmuxWindowBarActiveButtons(session, indexKey);
  refreshTabberPanelsForTmuxWindowChange();
  return sequence || true;
}

function setTmuxWindowActiveIndexPending(session, options = {}) {
  if (!session) return false;
  const sequence = tmuxWindowOverrideSequence(session, options);
  tmuxWindowNavigationRecord(session, {create: true}).activeIndexOverride = tmuxWindowPendingActiveIndex;
  clearTmuxWindowDirectTargetGuard(session);
  updateTmuxWindowBarActiveButtons(session, null);
  refreshTabberPanelsForTmuxWindowChange();
  return sequence || true;
}

function clearTmuxWindowActiveIndexOverride(session, options = {}) {
  if (!session) return false;
  const sequence = tmuxWindowSwitchOptionSequence(options);
  if (sequence > 0 && !tmuxWindowSwitchSequenceMatches(session, sequence)) return false;
  const record = tmuxWindowNavigationRecord(session);
  const deleted = record?.activeIndexOverride !== undefined;
  if (record) record.activeIndexOverride = undefined;
  if (options.clearDirectTarget === true) clearTmuxWindowDirectTargetGuard(session, {sequence});
  pruneTmuxWindowNavigationRecord(session, record);
  if (deleted) refreshTabberPanelsForTmuxWindowChange();
  return deleted;
}

function confirmTmuxWindowActiveIndexOverride(session, windowIndex, options = {}) {
  const indexKey = tmuxWindowIndexKey(windowIndex);
  if (!session || indexKey === null) return false;
  const sequence = tmuxWindowSwitchOptionSequence(options);
  if (sequence > 0 && !tmuxWindowSwitchSequenceMatches(session, sequence)) return false;
  tmuxWindowNavigationRecord(session, {create: true}).activeIndexOverride = indexKey;
  confirmTmuxWindowDirectTargetGuard(session, indexKey, {sequence});
  updateTmuxWindowBarActiveButtons(session, indexKey);
  refreshTabberPanelsForTmuxWindowChange();
  setTimeout(() => {
    if (sequence > 0 && !tmuxWindowSwitchSequenceMatches(session, sequence)) return;
    if (tmuxWindowActiveIndexOverride(session) !== indexKey) return;
    if (tmuxWindowInfoActiveIndex(transcriptMetadataState.payload.sessions?.[session]) === indexKey) {
      clearTmuxWindowActiveIndexOverride(session, {sequence});
    }
  }, tmuxWindowConfirmedOverrideHoldMs);
  return true;
}

function tmuxWindowInfoActiveIndex(info) {
  const active = tmuxWindowRecords(Array.isArray(info) ? info : info?.panes).find(record => record.active === true);
  return active ? String(active.index) : null;
}

function tmuxWindowCurrentActiveIndex(session, info) {
  const override = session ? tmuxWindowDisplayActiveIndex(session) : undefined;
  if (override !== undefined) {
    return override === tmuxWindowPendingActiveIndex ? null : tmuxWindowIndexKey(override);
  }
  const active = tmuxWindowInfoActiveIndex(info);
  if (active !== null) return active;
  const pane = info?.selected_pane || null;
  return tmuxWindowIndexKey(pane?.window ?? pane?.window_index);
}

function reconcileTmuxWindowActiveIndexOverride(session, info, options = {}) {
  const sequence = tmuxWindowSwitchOptionSequence(options);
  if (sequence > 0 && !tmuxWindowSwitchSequenceMatches(session, sequence)) return false;
  const override = tmuxWindowActiveIndexOverride(session);
  if (override === undefined) return false;
  const activeIndex = tmuxWindowInfoActiveIndex(info);
  if (override === tmuxWindowPendingActiveIndex) {
    if (activeIndex !== null) {
      confirmTmuxWindowActiveIndexOverride(session, activeIndex, {sequence});
      return true;
    }
    updateTmuxWindowBarActiveButtons(session, null);
    return false;
  }
  const expected = tmuxWindowIndexKey(options.expectedIndex);
  const target = expected === null ? override : expected;
  if (activeIndex === target) {
    confirmTmuxWindowActiveIndexOverride(session, activeIndex, {sequence});
    return true;
  }
  updateTmuxWindowBarActiveButtons(session, override);
  return false;
}

function tmuxWindowIndices(panes) {
  const windows = [];
  const seen = new Set();
  for (const pane of Array.isArray(panes) ? panes : []) {
    const index = tmuxWindowNumber(pane.window);
    if (index === null || seen.has(index)) continue;
    seen.add(index);
    windows.push(index);
  }
  return windows.sort((left, right) => left - right);
}

const tmuxWindowBarNumericFallbackCount = 8;
const tmuxWindowBarNamedCharLimit = 80;

function tmuxWindowDisplayName(pane) {
  const process = String(pane?.process_label || '').trim();
  if (process) return process;
  const name = String(pane?.window_name || '').trim();
  if (name) return name;
  const inferred = processLabelFromCommand(pane?.command || '');
  return String(inferred || '').trim() || t('terminal.window.unnamed', {index: pane?.window ?? ''});
}

function tmuxWindowProcessPid(pane) {
  const value = Number(pane?.process_label_pid || pane?.pid || 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function tmuxWindowPidText(pid) {
  const value = Number(pid);
  return Number.isFinite(value) && value > 0 ? t('terminal.window.pid', {pid: Math.floor(value)}) : '';
}

function tmuxWindowDisplayLabel(name, pid) {
  const pidText = tmuxWindowPidText(pid);
  return pidText ? `${name} ${pidText}` : name;
}

function tmuxWindowRecords(panes) {
  const byIndex = new Map();
  for (const pane of Array.isArray(panes) ? panes : []) {
    const index = tmuxWindowNumber(pane.window);
    if (index === null) continue;
    const indexText = String(pane.window);
    const existing = byIndex.get(index);
    const active = pane.window_active === true;
    const activePane = pane.active === true;
    const record = existing || {
      index, indexText, windowId: String(pane.window_id || ''), name: tmuxWindowDisplayName(pane), pid: tmuxWindowProcessPid(pane),
      paneTarget: String(pane.target || pane.pane_id || ''), currentPath: String(pane.current_path || ''), active: false,
    };
    if (!existing || activePane || (!record.paneTarget && pane.target) || !record.name) {
      record.name = tmuxWindowDisplayName(pane);
      record.pid = tmuxWindowProcessPid(pane);
      record.paneTarget = String(pane.target || pane.pane_id || '');
      record.currentPath = String(pane.current_path || '');
    }
    record.active = record.active || active;
    byIndex.set(index, record);
  }
  const records = [...byIndex.values()].sort((left, right) => left.index - right.index);
  const nameCounts = new Map();
  records.forEach(record => {
    nameCounts.set(record.name, (nameCounts.get(record.name) || 0) + 1);
  });
  return records.map(record => ({
    ...record,
    buttonNameLabel: nameCounts.get(record.name) > 1 ? `${record.name}(${record.indexText})` : record.name,
    processLabel: tmuxWindowDisplayLabel(record.name, record.pid),
    nameLabel: tmuxWindowDisplayLabel(nameCounts.get(record.name) > 1 ? `${record.name}(${record.indexText})` : record.name, record.pid),
    numberLabel: record.indexText,
  })).map(record => ({
    ...record,
    indexedButtonLabel: `${record.indexText}:${record.name}`,
    indexedNameLabel: `${record.indexText}:${tmuxWindowDisplayLabel(record.name, record.pid)}`,
  }));
}

function sessionMetadataForLayoutItem(session, fallback = null, windowIndex = null) {
  const direct = transcriptMetadataState.payload.sessions?.[session];
  const view = tabberViewDescriptorForSession(session);
  const index = windowIndex ?? view?.windowIndex;
  if (index == null) return fallback || direct || null;
  const source = view?.sourceSession ? transcriptMetadataState.payload.sessions?.[view.sourceSession] : fallback || direct;
  if (!source) return fallback || direct || null;
  const panes = (Array.isArray(source.panes) ? source.panes : [])
    .filter(pane => tmuxWindowNumber(pane.window) === index)
    .map(pane => ({...pane, window_active: true}));
  const agents = (Array.isArray(source.agents) ? source.agents : [])
    .filter(agent => tmuxWindowNumber(agent.window ?? agent.window_index) === index);
  return {
    ...source,
    ...(view ? direct : null),
    session: String(session),
    label: view?.label || direct?.label || source.label,
    panes,
    agents,
    selected_pane: panes.find(pane => pane.active === true) || panes[0] || null,
  };
}

function tmuxWindowBarLabelMode(records, options = {}) {
  if (options.labelMode === 'numbers' || options.labelMode === 'names') return options.labelMode;
  const items = Array.isArray(records) ? records : [];
  const fallbackCount = Number.isFinite(options.fallbackCount) ? options.fallbackCount : tmuxWindowBarNumericFallbackCount;
  const charLimit = Number.isFinite(options.namedCharLimit) ? options.namedCharLimit : tmuxWindowBarNamedCharLimit;
  const namedChars = items.reduce((total, item) => total + String(item.indexedButtonLabel || item.buttonNameLabel || '').length, 0);
  return items.length > fallbackCount || namedChars > charLimit ? 'numbers' : 'names';
}

function recordTmuxWindowRenderDiagnostic(reason, details = {}) {
  if (typeof recordJsDebugEvent !== 'function') return null;
  return recordJsDebugEvent('render_diagnostic', {
    ...details,
    surface: 'tmux-window-strip',
    reason: String(reason || 'unknown'),
  });
}

function tmuxWindowButtonHtml(options = {}) {
  const tag = options.tag || 'button';
  const visibleName = String(options.visibleName || '').trim();
  if (!visibleName) {
    recordTmuxWindowRenderDiagnostic('missing-visible-name', {
      session: String(options.session || ''),
      numberLabel: String(options.numberLabel || options.indexText || ''),
      tag: String(tag),
    });
    return '';
  }
  const active = options.active === true;
  const classes = [
    'tab',
    'tmux-window-button',
    ...(Array.isArray(options.classes) ? options.classes : []),
    active ? 'active' : '',
  ].filter(Boolean).join(' ');
  const title = String(options.title || visibleName);
  const disabled = options.disabled === true;
  const disabledTitle = String(options.disabledTitle || title);
  const attrs = [`class="${esc(classes)}"`];
  if (tag === 'button') attrs.unshift('type="button"');
  if (disabled) {
    attrs.push('disabled', `title="${esc(disabledTitle)}"`, `aria-label="${esc(title)}"`);
  } else {
    if (Array.isArray(options.attrs)) attrs.push(...options.attrs.filter(Boolean));
    attrs.push(`title="${esc(title)}"`, `aria-label="${esc(title)}"`);
    if (options.ariaPressed !== false) attrs.push(`aria-pressed="${active ? 'true' : 'false'}"`);
  }
  const agentStatus = options.agentStatus || null;
  const activityIconHtml = options.activityIconHtml !== undefined
    ? String(options.activityIconHtml || '')
    : agentWindowActivityIconHtmlForStatus(agentStatus, options.agentKey, options.session || '', {animate: options.activityAnimate !== false, reserveStatusSlot: true, statusBeforeAgent: true});
  const labelHtml = options.labelHtml !== undefined ? String(options.labelHtml || '') : esc(visibleName);
  const numberLabel = String(options.numberLabel || options.indexText || visibleName);
  const numberHtml = options.showNumberLabel === false ? '' : `<span class="tmux-window-number-label">${esc(numberLabel)}</span>`;
  return `<${tag} ${attrs.join(' ')}><span class="tmux-window-name-label">${activityIconHtml}<span class="tmux-window-name-text">${labelHtml}</span></span>${numberHtml}</${tag}>`;
}

function tmuxWindowAgentKey(name) {
  const base = String(name || '').trim().toLowerCase().replace(/\(\d+\)$/, '').split(/[\s:/]/)[0];
  if (base === 'claude' || base === 'codex' || base === 'opencode') return base;
  if (['bash', 'sh', 'zsh', 'fish', 'shell', '-bash', '-zsh'].includes(base)) return 'shell';
  if (['vim', 'nvim', 'vi', 'nano', 'emacs', 'hx', 'helix'].includes(base)) return 'editor';
  if (['python', 'python3', 'ipython', 'node', 'ruby', 'irb', 'bun', 'deno'].includes(base)) return 'repl';
  if (['git', 'lazygit', 'tig', 'gh'].includes(base)) return 'git';
  return 'other';
}

function tmuxWindowBarPaneFromSignal(windowRecord) {
  const windowIndex = tmuxWindowIndexKey(windowRecord?.window_index);
  if (windowIndex === null) return null;
  const activePane = (windowRecord.panes || []).find(pane => pane?.active === true) || windowRecord.panes?.[0] || {};
  return {
    window: windowIndex,
    window_name: windowRecord.window_name || activePane.current_command || `window ${windowIndex}`,
    pane: activePane.pane_index ?? '',
    pane_id: activePane.pane_id || activePane.target || '',
    target: activePane.target || activePane.pane_id || '',
    current_path: activePane.current_path || '',
    command: activePane.current_command || '',
    active: activePane.active === true,
    window_active: windowRecord.active === true,
  };
}

function tmuxWindowBarPanes(session, info) {
  const panes = Array.isArray(info) ? info : info?.panes;
  const signalWindows = typeof tmuxSignalWindowsForSession === 'function' ? tmuxSignalWindowsForSession(session) : [];
  const signalPanes = signalWindows.map(tmuxWindowBarPaneFromSignal).filter(Boolean);
  if (typeof tmuxSignalSnapshotAuthoritativeForSession === 'function' && tmuxSignalSnapshotAuthoritativeForSession(session) && signalPanes.length) {
    return signalPanes;
  }
  const result = Array.isArray(panes) ? [...panes] : [];
  const knownWindows = new Set(result.map(pane => tmuxWindowIndexKey(pane?.window ?? pane?.window_index)).filter(index => index !== null));
  for (const signalPane of signalPanes) {
    const windowIndex = tmuxWindowIndexKey(signalPane?.window);
    if (windowIndex === null || knownWindows.has(windowIndex)) continue;
    result.push(signalPane);
    knownWindows.add(windowIndex);
  }
  return result;
}

function tmuxWindowBarHtml(session, info, options = {}) {
  const panes = tmuxWindowBarPanes(session, info);
  const records = tmuxWindowRecords(panes);
  if (!records.length) {
    const fallbackPanes = Array.isArray(info) ? info : info?.panes;
    const fallbackPaneCount = Array.isArray(fallbackPanes) ? fallbackPanes.length : 0;
    const signalWindowCount = typeof tmuxSignalWindowsForSession === 'function' ? tmuxSignalWindowsForSession(session).length : 0;
    if (fallbackPaneCount || signalWindowCount) {
      recordTmuxWindowRenderDiagnostic('no-window-records', {
        session: String(session || ''),
        fallbackPaneCount,
        signalWindowCount,
      });
    }
    return '';
  }
  const disabled = options.disabled === true || readOnlyMode;
  const labelMode = tmuxWindowBarLabelMode(records, options.infoBar === true && !options.labelMode ? {...options, labelMode: 'names'} : options);
  const disabledTitle = readOnlyMode ? t('terminal.window.adminRequired') : t('tab.unavailableFor', {name: itemLabel(session)});
  const contextAttr = options.infoBar === true ? ' data-tmux-window-bar-context="info-bar"' : '';
  const buttons = records.map(record => {
    const infoPayload = Array.isArray(info) ? {panes: info} : info;
    const fallbackName = record.indexedButtonLabel || `${record.indexText}:${record.buttonNameLabel || record.nameLabel}`;
    const visibleName = tmuxWindowCanonicalLabel(session, record, fallbackName, infoPayload);
    const {status: agentStatus, agentKey} = tmuxWindowAgentStatus(session, record, infoPayload);
    const active = tmuxWindowRecordIsActive(session, record);
    const title = t('terminal.window.title', {name: visibleName});
    return tmuxWindowButtonHtml({
      session,
      visibleName,
      numberLabel: record.numberLabel,
      active,
      agentStatus,
      agentKey,
      title,
      disabled,
      disabledTitle,
      attrs: [
        `data-window-index="${esc(record.indexText)}"`,
        `data-window-session="${esc(session)}"`,
        `data-window-label="${esc(visibleName)}"`,
      ],
    });
  }).join('');
  return `<div class="tmux-window-bar" data-tmux-window-bar="${esc(session)}"${contextAttr} data-tmux-window-label-mode="${esc(labelMode)}" role="group" aria-label="${esc(t('terminal.window.groupAria'))}">${buttons}</div>`;
}

function handleWindowStepButtonClick(event) {
  const button = windowStepButtonFromEvent(event);
  if (!button) return;
  if (button.dataset.windowIndex !== undefined) {
    const label = button.dataset.windowLabel || button.dataset.windowIndex;
    activateTmuxWindowFromUserAction(
      button.dataset.windowSession,
      button.dataset.windowIndex,
      t('terminal.window.title', {name: label}),
    );
    return;
  }
  const key = button.dataset.windowDir === 'prev' ? 'p' : 'n';
  const label = button.dataset.windowDir === 'prev' ? t('terminal.window.previous') : t('terminal.window.next');
  const session = String(button.dataset.windowSession || '').trim();
  const target = tmuxWindowStepTarget(session, key);
  if (target) {
    activateTmuxWindowFromUserAction(session, target.index, t('terminal.window.title', {name: target.label}));
    return;
  }
  // A collapsed or not-yet-rendered window bar cannot name the next target. It must still use the
  // user-action transaction so leaving the current attention window never bypasses acknowledgement.
  acknowledgeTerminalAttentionFromUserAction(session, null);
  tmuxWindow(session, key, label);
}

function tmuxWindowStepTarget(session, direction) {
  const sessionKey = String(session || '').trim();
  if (!sessionKey || typeof document === 'undefined') return null;
  const records = [];
  const seen = new Set();
  for (const button of document.querySelectorAll('.tmux-window-bar [data-window-index][data-window-session]')) {
    if (String(button.dataset.windowSession || '').trim() !== sessionKey) continue;
    const index = tmuxWindowIndexKey(button.dataset.windowIndex);
    if (index === null || seen.has(index)) continue;
    seen.add(index);
    records.push({index, label: button.dataset.windowLabel || button.dataset.windowIndex || index});
  }
  if (!records.length) return null;
  const current = tmuxWindowUserInteractionIndex(sessionKey);
  const currentPosition = records.findIndex(record => record.index === current);
  if (currentPosition < 0) return null;
  const delta = direction === 'p' ? -1 : 1;
  return records[(currentPosition + delta + records.length) % records.length] || null;
}

function windowStepButtonFromEvent(event) {
  const current = event?.currentTarget;
  if (current?.matches?.('[data-window-dir]')) return current;
  if (current?.matches?.('[data-window-index]')) return current;
  return event?.target?.closest?.('[data-window-index]') || event?.target?.closest?.('[data-window-dir]') || null;
}

function collectSessionControlNodes(sessionNames = sessions, roots = null) {
  const controls = new Map(Array.from(sessionNames, session => [session, {yoloButtons: [], terminalTabs: [], windowBars: []}]));
  const selector = '[data-yolo-session], [data-tab][data-tab-name="terminal"], [data-tmux-window-bar]';
  const seen = new Set();
  const collect = root => {
    for (const node of root?.querySelectorAll?.(selector) || []) {
      if (seen.has(node)) continue;
      seen.add(node);
      controls.get(node.dataset.yoloSession)?.yoloButtons.push(node);
      if (node.dataset.tabName === 'terminal') controls.get(node.dataset.tab)?.terminalTabs.push(node);
      controls.get(node.dataset.tmuxWindowBar)?.windowBars.push(node);
    }
  };
  for (const root of roots || [document.body || document]) collect(root);
  // A pane can be built before attachment. Include that pane without rescanning attached Finder trees.
  for (const session of controls.keys()) {
    const panel = document.getElementById(panelDomId(session));
    if (panel && !document.body?.contains?.(panel)) collect(panel);
  }
  return controls;
}

function syncTmuxWindowBarOverflow(session, bars = null) {
  const currentBars = bars || collectSessionControlNodes([session]).get(session).windowBars;
  currentBars.forEach(bar => {
    if (bar?.dataset?.tmuxWindowBarContext === 'info-bar') return;
    if (!bar || bar.dataset.tmuxWindowLabelMode === 'numbers') return;
    if (bar.scrollWidth > bar.clientWidth + 1) bar.dataset.tmuxWindowLabelMode = 'numbers';
  });
}

function updatePanelWindowStepButtons(session, info, controlNodes = null) {
  const panel = document.getElementById(panelDomId(session));
  const nodes = controlNodes || collectSessionControlNodes([session]).get(session);
  const bars = nodes.windowBars;
  const html = tmuxWindowBarHtml(session, sessionMetadataForLayoutItem(session, info), {infoBar: true});
  let changed = false;
  if (!html) {
    bars.forEach(bar => {
      bar.remove();
      changed = true;
    });
    bars.length = 0;
    syncTmuxWindowBarOverflow(session, bars);
    if (changed) schedulePaneInfoBarMetaOverflowSync(panel);
    return;
  }
  const replacementFromHtml = () => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    return wrapper.firstElementChild;
  };
  const insertBarIntoDetailRow = () => {
    const row = panel?.querySelector(':scope > .pane-info-bar') || panel?.querySelector('.pane-info-bar') || panel?.querySelector(':scope > .panel-detail-row') || panel?.querySelector('.panel-detail-row');
    if (!row) return false;
    const replacement = replacementFromHtml();
    if (!replacement) return false;
    const controls = row.querySelector(':scope > .pane-info-bar-controls') || row.querySelector('.pane-info-bar-controls');
    const close = row.querySelector(':scope > .panel-detail-close') || row.querySelector('.panel-detail-close');
    if (controls?.parentElement === row) row.insertBefore(replacement, controls);
    else if (close?.parentElement === row) row.insertBefore(replacement, close);
    else row.appendChild(replacement);
    bars.push(replacement);
    changed = true;
    return true;
  };
  if (!bars.length) {
    insertBarIntoDetailRow();
    syncTmuxWindowBarOverflow(session, bars);
    if (changed) scheduleAgentWindowActivityAnimationSync(panel || document);
    if (changed) schedulePaneInfoBarMetaOverflowSync(panel);
    return;
  }
  bars.forEach((existing, index) => {
    const existingSignature = agentWindowActivityMarkupSignature(existing.outerHTML);
    const nextSignature = agentWindowActivityMarkupSignature(html);
    if (existingSignature === nextSignature) return;
    const replacement = replacementFromHtml();
    if (replacement) {
      existing.replaceWith(replacement);
      bars[index] = replacement;
      changed = true;
    }
  });
  syncTmuxWindowBarOverflow(session, bars);
  if (changed) scheduleAgentWindowActivityAnimationSync(panel || document);
  if (changed) schedulePaneInfoBarMetaOverflowSync(panel);
}

function agentForPane(info, pane) {
  if (!pane || !Array.isArray(info?.agents)) return null;
  return info.agents.find(agent => agent.pane_target === pane.target) || null;
}

function processLabelFromCommand(command) {
  const tokens = String(command || '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return '';
  const base = pathBasename(tokens[0]) || tokens[0];
  const lower = base.toLowerCase();
  if (lower.startsWith('python') && tokens[1] && !tokens[1].startsWith('-')) return pathBasename(tokens[1]) || tokens[1];
  if (lower === 'node' && tokens[1] && !tokens[1].startsWith('-')) return pathBasename(tokens[1]) || tokens[1];
  return base;
}

function updatePanelControlLabels(session, info, controlNodes = null) {
  const nodes = controlNodes || collectSessionControlNodes([session]).get(session);
  const button = nodes.terminalTabs[0];
  updatePanelWindowStepButtons(session, info, nodes);
  if (button) {
    const title = terminalTabTitle(session, info);
    button.title = title;
    button.setAttribute('aria-label', title);
  }
}

function searchHistoryResults() {
  return Array.isArray(searchHistoryState.payload?.results) ? searchHistoryState.payload.results : [];
}

function runHistoryRows() {
  return Array.isArray(runHistoryState.payload?.runs) ? runHistoryState.payload.runs : [];
}

function searchHistoryTimestampSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e11 ? value / 1000 : value;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed / 1000 : 0;
}

function searchHistoryTimeLabel(value, fallbackSeconds = 0) {
  const seconds = searchHistoryTimestampSeconds(value) || Number(fallbackSeconds || 0);
  return seconds ? localizedDateTimeFormat(seconds, {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'}) : '';
}

function runHistoryAgentLabel(row) {
  const agent = row?.agent && typeof row.agent === 'object' ? row.agent : null;
  return [agent?.kind, agent?.model].filter(Boolean).join(' ');
}

function runHistoryPrLabel(row) {
  const pr = row?.pr && typeof row.pr === 'object' ? row.pr : null;
  if (!pr?.number) return '';
  const status = pullRequestStatusDisplay(pr);
  return `${t('common.pullRequestShort')} #${pr.number}${status ? ` ${status}` : ''}`;
}

function runHistoryStateLabel(value) {
  const state = String(value || '');
  if (state && stateDefs[state]) return stateDef(state).label;
  if (state === 'waiting') return t('searchHistory.runState.waiting');
  return t('common.unknown');
}

const SEARCH_HISTORY_SOURCE_KEYS = Object.freeze({
  event: 'searchHistory.source.event',
  session_summary: 'searchHistory.source.sessionSummary',
  rolling_summary: 'searchHistory.source.rollingSummary',
  global_summary: 'searchHistory.source.globalSummary',
});
const SEARCH_HISTORY_SOURCE_BY_LEGACY_KIND = Object.freeze({
  event: 'event',
  summary: 'session_summary',
  global_summary: 'global_summary',
});

function searchHistorySourceLabel(result) {
  const kind = String(result?.kind || '');
  const source = String(result?.source || SEARCH_HISTORY_SOURCE_BY_LEGACY_KIND[kind] || '');
  const key = SEARCH_HISTORY_SOURCE_KEYS[source];
  return key ? t(key) : t('common.result');
}

function searchHistoryErrorText(payload) {
  if (!payload) return '';
  const message = structuredMessageText(payload, 'message');
  if (message) return message;
  return userMessageText(payload, String(payload?.error || payload?.message || payload));
}

function searchHistoryPanelErrors() {
  const payloadErrors = Array.isArray(runHistoryState.payload?.errors) ? runHistoryState.payload.errors : [];
  return [searchHistoryState.error, runHistoryState.error, ...payloadErrors]
    .filter(Boolean)
    .map(searchHistoryErrorText)
    .filter(Boolean);
}

function runHistoryMetaParts(row) {
  const started = searchHistoryTimeLabel(row?.started_at, row?.started_ts);
  const ended = searchHistoryTimeLabel(row?.ended_at, row?.ended_ts);
  return [
    row?.cwd ? compactHomePath(row.cwd) : '',
    runHistoryAgentLabel(row),
    started ? `${t('searchHistory.started')}: ${started}` : '',
    ended ? `${t('searchHistory.ended')}: ${ended}` : '',
    row?.final_state ? `${t('common.stateLabel')}: ${runHistoryStateLabel(row.final_state)}` : '',
    runHistoryPrLabel(row),
  ].filter(Boolean);
}

function searchHistoryResultHtml(result, index) {
  const target = result?.target && typeof result.target === 'object' ? result.target : {};
  const session = target.session || result?.session || '';
  const time = searchHistoryTimeLabel(result?.timestamp);
  const meta = [session, searchHistorySourceLabel(result), time].filter(Boolean).join(' · ');
  const title = structuredMessageText(result, 'title') || t('common.result');
  const snippet = structuredMessageText(result, 'snippet');
  return `${toolbarButtonHtml({className: 'search-history-result', action: 'search-history-result', dataset: {searchResultIndex: index}, html: `
    <span class="search-history-row-meta">${esc(meta)}</span>
    <span class="search-history-row-title">${esc(title)}</span>
    <span class="search-history-row-snippet">${esc(snippet)}</span>
  `})}`;
}

function searchHistoryResultsHtml() {
  const results = searchHistoryResults();
  if (searchHistoryState.loading) return `<div class="search-history-empty">${esc(t('common.loading'))}</div>`;
  if (!searchHistoryState.query.trim()) return `<div class="search-history-empty">${esc(t('searchHistory.emptyQuery'))}</div>`;
  if (!results.length) return `<div class="search-history-empty">${esc(t('searchHistory.emptyResults'))}</div>`;
  return `<div class="search-history-list">${results.map(searchHistoryResultHtml).join('')}</div>`;
}

function runHistoryRowHtml(row) {
  const session = String(row?.session || '');
  const meta = runHistoryMetaParts(row);
  const disabled = sessions.includes(session) ? '' : ' disabled';
  const prompt = row?.prompt ? `<div class="search-history-row-field"><span>${esc(t('searchHistory.prompt'))}</span>${esc(row.prompt)}</div>` : '';
  const summary = row?.latest_summary ? `<div class="search-history-row-field"><span>${esc(t('searchHistory.summary'))}</span>${esc(row.latest_summary)}</div>` : '';
  return `${toolbarButtonHtml({className: 'search-history-run', action: 'run-history-session', dataset: {runHistorySession: session}, disabled: Boolean(disabled), html: `
    <span class="search-history-row-title">${esc(session || t('common.unknown'))}</span>
    <span class="search-history-row-meta">${esc(meta.join(' · '))}</span>
    ${prompt}
    ${summary}
  `})}`;
}

function runHistoryRowsHtml() {
  const rows = runHistoryRows();
  if (runHistoryState.loading && !rows.length) return `<div class="search-history-empty">${esc(t('common.loading'))}</div>`;
  if (!rows.length) return `<div class="search-history-empty">${esc(t('searchHistory.emptyRuns'))}</div>`;
  return `<div class="search-history-list">${rows.map(runHistoryRowHtml).join('')}</div>`;
}

function searchHistoryPanelStatusText() {
  if (searchHistoryState.loading || runHistoryState.loading) return t('common.loading');
  const [error] = searchHistoryPanelErrors();
  if (error) return error;
  return t('searchHistory.detail');
}

function searchHistoryPanelHtml() {
  const errors = searchHistoryPanelErrors();
  const errorHtml = errors.length ? `<div class="search-history-error">${esc(errors.join(' · '))}</div>` : '';
  return `
    <form class="search-history-search" data-search-history-form>
      <input class="search-history-input" data-search-history-query value="${esc(searchHistoryState.query)}" placeholder="${esc(t('searchHistory.query.placeholder'))}" aria-label="${esc(t('searchHistory.query.placeholder'))}">
      ${toolbarButtonHtml({type: 'submit', className: 'preferences-search-button', label: t('common.search')})}
      ${toolbarButtonHtml({className: 'preferences-reset-all', action: 'run-history-refresh', dataset: {runHistoryRefresh: true}, label: t('common.refresh')})}
    </form>
    ${errorHtml}
    <section class="search-history-section" aria-label="${esc(t('searchHistory.results'))}">
      <div class="search-history-section-head">${esc(t('searchHistory.results'))}</div>
      ${searchHistoryResultsHtml()}
    </section>
    <section class="search-history-section" aria-label="${esc(t('searchHistory.runHistory'))}">
      <div class="search-history-section-head">${esc(t('searchHistory.runHistory'))}</div>
      ${runHistoryRowsHtml()}
    </section>`;
}

function renderSearchHistoryPanel(panel = document.getElementById(panelDomId(searchHistoryItemId))) {
  if (!panel) return;
  const meta = panel.querySelector(`#meta-${cssEscape(searchHistoryItemId)}`);
  if (meta) meta.textContent = searchHistoryPanelStatusText();
  const scroll = panel.querySelector('[data-search-history-scroll]');
  if (scroll) scroll.innerHTML = searchHistoryPanelHtml();
}

function renderSearchHistoryPanels() {
  document.querySelectorAll('.search-history-panel').forEach(panel => renderSearchHistoryPanel(panel));
}

async function refreshRunHistoryData() {
  const requestIsCurrent = runHistoryState.guard.begin();
  runHistoryState.loading = true;
  runHistoryState.error = null;
  renderSearchHistoryPanels();
  const request = (async () => {
    try {
      const payload = await apiFetchJson('/api/run-history', {cache: 'no-store'});
      if (requestIsCurrent()) runHistoryState.payload = payload;
    } catch (error) {
      if (requestIsCurrent()) {
        runHistoryState.error = error?.payload && typeof error.payload === 'object'
          ? error.payload
          : {error: String(error?.message || error)};
      }
    } finally {
      if (runHistoryState.request === request) {
        runHistoryState.loading = false;
        runHistoryState.request = null;
        renderSearchHistoryPanels();
      }
    }
    return runHistoryState.payload;
  })();
  runHistoryState.request = request;
  return request;
}

async function runSearchHistoryQuery(query = searchHistoryState.query) {
  const normalizedQuery = String(query || '').trim();
  searchHistoryState.query = normalizedQuery;
  searchHistoryState.error = null;
  const requestIsCurrent = searchHistoryState.guard.begin();
  if (!normalizedQuery) {
    searchHistoryState.payload = {query: '', results: []};
    searchHistoryState.loading = false;
    searchHistoryState.request = null;
    renderSearchHistoryPanels();
    return searchHistoryState.payload;
  }
  searchHistoryState.loading = true;
  renderSearchHistoryPanels();
  const request = (async () => {
    try {
      const payload = await apiFetchJson(`/api/search?q=${encodeURIComponent(normalizedQuery)}`, {cache: 'no-store'});
      if (requestIsCurrent()) searchHistoryState.payload = payload;
    } catch (error) {
      if (requestIsCurrent()) {
        searchHistoryState.error = error?.payload && typeof error.payload === 'object'
          ? error.payload
          : {error: String(error?.message || error)};
      }
    } finally {
      if (searchHistoryState.request === request) {
        searchHistoryState.loading = false;
        searchHistoryState.request = null;
        renderSearchHistoryPanels();
      }
    }
    return searchHistoryState.payload;
  })();
  searchHistoryState.request = request;
  return request;
}

async function loadSearchHistoryPanelData(options = {}) {
  renderSearchHistoryPanels();
  await refreshRunHistoryData();
  const query = options.query == null ? searchHistoryState.query : String(options.query || '');
  if (query.trim()) await runSearchHistoryQuery(query);
  else renderSearchHistoryPanels();
}

async function openSearchHistoryResult(index) {
  const result = searchHistoryResults()[Number(index)];
  const target = result?.target && typeof result.target === 'object' ? result.target : {};
  if (target.type === 'activity-summary' || target.tab === 'yoagent') {
    await selectSession(yoagentItemId, {userInitiated: true});
    activateYoagentPanel({focusChat: true});
    return;
  }
  const session = String(target.session || result?.session || '');
  if (!session || !sessions.includes(session)) {
    statusErr(localizedHtml('searchHistory.sessionUnavailable', {session: session || t('common.unknown')}));
    return;
  }
  await selectSession(session, {userInitiated: true});
  const tab = String(target.tab || '');
  if (['terminal', 'transcript', 'summary', 'events'].includes(tab)) activateTab(session, tab, {userInitiated: true});
}

async function openRunHistorySession(session) {
  const name = String(session || '');
  if (!name || !sessions.includes(name)) {
    statusErr(localizedHtml('searchHistory.sessionUnavailable', {session: name || t('common.unknown')}));
    return;
  }
  await selectSession(name, {userInitiated: true});
}

function bindSearchHistoryPanel(panel) {
  if (!panel) return null;
  return bindOnce(panel, 'search-history-panel', () => {
    const handleSubmit = event => {
      const form = event.target.closest('[data-search-history-form]');
      if (!form || !panel.contains(form)) return;
      event.preventDefault();
      runSearchHistoryQuery(form.querySelector('[data-search-history-query]')?.value || '');
    };
    panel.addEventListener('submit', handleSubmit);
    const disposeActions = bindActionDispatcher(panel, {
      'run-history-refresh': () => loadSearchHistoryPanelData({query: searchHistoryState.query}),
      'search-history-result': (_event, result) => openSearchHistoryResult(result.dataset.searchResultIndex),
      'run-history-session': (_event, run) => openRunHistorySession(run.dataset.runHistorySession),
    });
    return () => {
      panel.removeEventListener('submit', handleSubmit);
      disposeActions?.();
    };
  });
}

function createSearchHistoryPanel() {
  return createFramedPanel({
    item: searchHistoryItemId,
    className: 'panel search-history-panel',
    frame: {
      headClass: 'search-history-panel-head',
      controlsHtml: virtualPanelInnerControlsHtml(searchHistoryItemId),
      afterHeadHtml: `<div class="pane-info-bar panel-detail-row">
        <div class="pane-info-bar-copy panel-copy">
          <div id="panel-tab-${searchHistoryItemId}" class="panel-session-label"><span class="session-button-dir">${esc(searchHistoryTabLabel())}</span></div>
          <div id="meta-${searchHistoryItemId}" class="pane-info-bar-meta meta">${esc(searchHistoryPanelStatusText())}</div>
        </div>
        ${panelDetailCloseButtonHtml(searchHistoryItemId)}
      </div>`,
      bodyClass: 'search-history-body info-pane',
      bodyHtml: `<div class="search-history-scroll info-list" data-search-history-scroll>${searchHistoryPanelHtml()}</div>`,
    },
    bind: bindSearchHistoryPanel,
  });
}
