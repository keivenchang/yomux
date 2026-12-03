function layoutWithoutItemFromSlots(item, slots = layoutSlots, options = {}) {
  const next = emptyLayoutSlots();
  next[layoutTreeKey] = slots?.[layoutTreeKey] || null;
  const preserveEmptySlot = options.preserveEmptySlot || null;
  const preserveRemovedSlot = options.preserveRemovedSlot === true;
  const preservePlaceholders = options.preservePlaceholders !== false;
  for (const side of layoutSlotKeys(slots)) {
    if (paneIsPlaceholder(side, slots)) {
      if (preservePlaceholders) next[side] = emptyPlaceholderPaneState();
      continue;
    }
    const hadItem = paneTabs(side, slots).includes(item);
    const active = activeItemForSide(side, slots);
    const tabs = paneTabs(side, slots).filter(value => value !== item);
    next[side] = !tabs.length && (side === preserveEmptySlot || (preserveRemovedSlot && hadItem))
      ? emptyPlaceholderPaneState(paneRoleForSlot(side, slots))
      : paneStateWithTabs(tabs, active, paneRoleForSlot(side, slots));
  }
  return next;
}

function layoutWithoutItem(item, options = {}) {
  return layoutWithoutItemFromSlots(item, layoutSlots, options);
}

function fileExplorerHiddenStatusMessage() {
  return t('finder.hiddenStatus', {name: fileExplorerLabel(), keys: appShortcutText('B')});
}

function hiddenFromLayoutStatusMessage(item) {
  return isFileExplorerItem(item) ? fileExplorerHiddenStatusMessage() : t('layout.status.hidden', {items: itemLabel(item)});
}

function removeSessionFromLayout(item, options = {}) {
  if (!itemInLayout(item)) return;
  if (!tabberIsAdvanced() && tabberNormalSelections?.includes(item)) {
    return toggleTabberNormalPane(item);
  }
  const isFiles = isFileExplorerItem(item);
  const sourceSlot = slotForItem(item);
  if (isFiles) rememberFileExplorerOpenIntent(false);
  if (typeof closePopoutsForLayoutItem === 'function') closePopoutsForLayoutItem(item);
  applyLayoutSlots(layoutWithoutItem(item, {
    // Generic tab closure keeps the pane as an intentional drop target. A Vertical Side Pane leaf
    // must instead compact when its final tab closes; preserving it creates a generic-looking empty
    // region beside the surviving Side leaf after a YO!* cross-role move.
    preserveRemovedSlot: !isFiles && !slotIsSidePane(sourceSlot),
    preservePlaceholders: !isFiles,
  }), {
    message: options.message || hiddenFromLayoutStatusMessage(item),
    focusSession: options.focusSession,
  });
}

function removePaneFromLayout(item) {
  if (!tabLayoutManipulationAllowed() && isTmuxSession(item) && tabberNormalSelections?.includes(item)) {
    return removeSessionFromLayout(item);
  }
  const slot = slotForSession(item);
  if (!slot) return;
  const moved = paneTabs(slot);
  if (moved.includes(fileExplorerItemId)) rememberFileExplorerOpenIntent(false);
  if (typeof closePopoutsForLayoutItem === 'function') moved.forEach(closePopoutsForLayoutItem);
  applyLayoutSlots(layoutWithoutSlot(slot, {preserveRemovedSlot: shouldPreserveClosedPaneSlot(slot)}), {
    message: moved.length ? t('layout.status.hidden', {items: moved.map(itemLabel).join(', ')}) : '',
  });
}

// Placeholders are deliberate drop targets after a split/move, but they are still disposable UI.
// Keep their dismissal on the same layout transaction path so Dockview, the
// DOM renderer, URL state, and shared layout snapshots cannot disagree about which leaf vanished.
function canCloseEmptyPane(slot, slots = layoutSlots) {
  if (!slot || !paneIsPlaceholder(slot, slots) || slotIsSidePane(slot, slots)) return false;
  return layoutSlotKeys(slots).some(candidate => (
    candidate !== slot
    && !slotIsSidePane(candidate, slots)
    && paneHasLayoutContent(candidate, slots)
  ));
}

function closeEmptyPaneFromLayout(slot) {
  if (!canCloseEmptyPane(slot)) return false;
  applyLayoutSlots(layoutWithoutSlot(slot), {
    preserveMissingSidePane: sidePaneSlots().length > 0,
    preservePlaceholderSlots: true,
    prune: false,
  });
  return true;
}

function shouldPreserveClosedPaneSlot(slot) {
  if (!slot || isFileExplorerItem(activeItemForSide(slot))) return false;
  return layoutSlotKeys().some(side => side !== slot && isFileExplorerItem(activeItemForSide(side)));
}

function layoutWithoutSlot(slot, options = {}) {
  const next = emptyLayoutSlots();
  next[layoutTreeKey] = layoutSlots[layoutTreeKey];
  for (const side of layoutSlotKeys()) {
    if (side === slot) {
      if (options.preserveRemovedSlot === true) next[side] = emptyPlaceholderPaneState();
      continue;
    }
    next[side] = paneStateForLayoutSlot(side);
  }
  return next;
}

function appendUniqueItems(target, items) {
  for (const item of items) {
    if (isLayoutItem(item) && !target.includes(item)) target.push(item);
  }
  return target;
}

// Keep activation order for active-tab fallback and per-pane LRU eviction. A sequence avoids ties
// when the user switches tabs more than once during the same clock millisecond.
let tabActivationSequence = 0;

function recordTabActivation(item) {
  if (!isLayoutItem(item)) return;
  tabLastActivatedAt.set(item, Date.now());
  tabActivationOrder.set(item, ++tabActivationSequence);
}

function restoreTabActivationHistory(history) {
  let sequence = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index];
    tabLastActivatedAt.set(item, ++sequence);
    tabActivationOrder.set(item, sequence);
  }
  tabActivationSequence = sequence;
}

function mostRecentlyActivatedTab(tabs) {
  let latest = null;
  let latestOrder = -1;
  for (const item of tabs) {
    const order = tabActivationOrder.get(item) || 0;
    if (order > latestOrder) {
      latest = item;
      latestOrder = order;
    }
  }
  return latest;
}

function maxTabsPerPane() {
  const raw = Math.floor(Number(initialSetting('appearance.max_tabs_per_pane', 12)));
  if (!Number.isFinite(raw)) return 12;
  return Math.max(2, Math.min(30, raw));
}

function capKeepItemSet(keepItem, keepItems = []) {
  const result = new Set();
  if (keepItem instanceof Set) {
    for (const item of keepItem) if (isLayoutItem(item)) result.add(item);
  } else if (isLayoutItem(keepItem)) {
    result.add(keepItem);
  }
  for (const item of keepItems || []) if (isLayoutItem(item)) result.add(item);
  return result;
}

// A tab may be auto-evicted unless it is being kept active, pinned, the Finder dock,
// or a dirty/unsaved editor (never silently drop unsaved edits).
function tabIsEvictableForCap(item, keepItem) {
  const keep = keepItem instanceof Set ? keepItem : capKeepItemSet(keepItem);
  if (keep.has(item) || tabIsPinned(item) || isFileExplorerItem(item)) return false;
  if (isFileEditorItem(item)) {
    const state = fileEditorTabState(item);
    if (state && state.dirty) return false;
  }
  return true;
}

function capRefusalReason(tabs, keep) {
  const protectedTabs = tabs.filter(item => !keep.has(item));
  return protectedTabs.length > 0 && protectedTabs.every(item => tabIsPinned(item)) ? 'all-pinned' : 'nothing-evictable';
}

function paneCapacityCheckForInsert(slot, incomingTabs = [], keepItem = null, slots = layoutSlots, options = {}) {
  const keep = capKeepItemSet(keepItem, options.keepItems);
  const baseTabs = Array.isArray(options.tabs) ? [...options.tabs] : paneTabs(slot, slots);
  const tabs = appendUniqueItems([...baseTabs], Array.isArray(incomingTabs) ? incomingTabs : [incomingTabs]);
  const cap = maxTabsPerPane();
  const overflow = tabs.length - cap;
  if (overflow <= 0) return {ok: true, cap, overflow: 0, evicted: [], finalTabs: tabs, reason: ''};
  const evictable = tabs.filter(item => tabIsEvictableForCap(item, keep));
  if (!evictable.length) return {ok: false, cap, overflow, evicted: [], finalTabs: tabs, reason: capRefusalReason(tabs, keep)};
  const originalIndex = new Map(tabs.map((item, index) => [item, index]));
  const byLeastRecent = [...evictable].sort((a, b) => {
    const delta = (tabLastActivatedAt.get(a) || 0) - (tabLastActivatedAt.get(b) || 0);
    return delta || ((originalIndex.get(a) || 0) - (originalIndex.get(b) || 0));
  });
  const evicted = byLeastRecent.slice(0, Math.min(overflow, byLeastRecent.length));
  if (evicted.length < overflow) return {ok: false, cap, overflow, evicted: [], finalTabs: tabs, reason: capRefusalReason(tabs, keep)};
  return {ok: true, cap, overflow, evicted, finalTabs: tabs.filter(item => !evicted.includes(item)), reason: ''};
}

// Given a pane's tab list (newest tab already inserted) return the least-recently-used evictable
// tabs to drop so the pane fits the cap. Keeps keepItem, dirty editors, and the Finder.
function tabsToEvictForCap(tabs, keepItem) {
  return paneCapacityCheckForInsert('', [], keepItem, layoutSlots, {tabs}).evicted;
}

function paneCapacityRefusalStatus(item, capacity, targetSlot = '') {
  return paneCapacityRefusalStatusForItems([item], capacity, targetSlot);
}

function layoutItemLabels(items = []) {
  return (Array.isArray(items) ? items : [items]).filter(isLayoutItem).map(itemLabel).join(', ');
}

function paneCapacityRefusalStatusForItems(items, capacity, targetSlot = '') {
  const statusKey = capacity?.reason === 'all-pinned'
    ? 'layout.status.paneFullPinned'
    : 'layout.status.nothingEvictable';
  return t(statusKey, {
    item: layoutItemLabels(items) || targetSlot || t('layout.zone.middle'),
    pane: targetSlot || t('layout.zone.middle'),
    limit: capacity?.cap || maxTabsPerPane(),
  });
}

function pinnedPaneAtCapStatus(items, cap = maxTabsPerPane()) {
  return t('layout.status.pinnedPaneAtCap', {items: layoutItemLabels(items) || t('tab.pinned'), limit: cap});
}

function pinnedTabsInSlot(slot, slots = layoutSlots) {
  return paneTabs(slot, slots).filter(tabIsPinned);
}

function unpinnedTabsInSlot(slot, slots = layoutSlots) {
  return paneTabs(slot, slots).filter(item => !tabIsPinned(item));
}

function dropIntentCapacityCheckForSession(session, intent, sourceSlot = null) {
  if (!intent?.targetSlot || intent.zone !== 'middle' || intent.boundary) return null;
  if (sourceSlot && sourceSlot === intent.targetSlot) return null;
  return paneCapacityCheckForInsert(intent.targetSlot, [session], session, layoutSlots);
}

function dropIntentCapacityAllowsSession(session, intent, sourceSlot = null) {
  const capacity = dropIntentCapacityCheckForSession(session, intent, sourceSlot);
  return !capacity || capacity.ok;
}

function dropIntentCapacityRefusalStatus(session, intent, sourceSlot = null) {
  const capacity = dropIntentCapacityCheckForSession(session, intent, sourceSlot);
  return capacity && !capacity.ok ? paneCapacityRefusalStatus(session, capacity, intent.targetSlot) : '';
}

function paneTabsForGenericActions(slot, slots = layoutSlots) {
  return slotIsSidePane(slot, slots) ? [] : paneTabs(slot, slots);
}

// A narrow touch layout has one shared tab strip, not independent panes. Its frame controls must
// therefore operate on the selected tab; removing the only pane would make the control appear to
// do nothing (or blank the whole view). Keep one remaining tab as the stable single-column view.
function narrowPaneFrameActionTargetsTab(item, slots = layoutSlots) {
  if (!narrowSingleColumnMode()) return false;
  const slot = slotForItem(item, slots);
  return Boolean(slot && paneTabs(slot, slots).length > 1);
}

function nextNarrowPaneFrameItem(item, slots = layoutSlots) {
  const slot = slotForItem(item, slots);
  if (!slot) return null;
  const remaining = paneTabs(slot, slots).filter(value => value !== item);
  return mostRecentlyActivatedTab(remaining.filter(value => !isFileExplorerItem(value)))
    || remaining.find(value => !isFileExplorerItem(value))
    || remaining[0]
    || null;
}

function canPaneExpand(item, slots = layoutSlots) {
  if (!tabLayoutManipulationAllowed()) return false;
  const targetSlot = slotForItem(item, slots);
  if (!targetSlot || slotIsSidePane(targetSlot, slots)) return false;
  if (!activeItemForSide(targetSlot, slots)) return false;
  return layoutSlotKeys(slots).some(slot => (
    slot !== targetSlot
    && !slotIsSidePane(slot, slots)
    && unpinnedTabsInSlot(slot, slots).length > 0
  ));
}

function canPaneMinimize(item) {
  if (bootstrap.guestWorkspace && item === tabberItemId) return false;
  if (urlFlagEnabled('pane_popout')) return false;
  if (!tabberIsAdvanced()) return item === tabberItemId || tabberNormalSelections?.includes(item) === true;
  return Boolean(gitDiffItemPath(item)) || !narrowSingleColumnMode() || narrowPaneFrameActionTargetsTab(item);
}

function minimizePaneFromLayout(item) {
  if (!canPaneMinimize(item)) return false;
  if (!tabberIsAdvanced() && item === tabberItemId) return toggleTabberSidebar();
  if (!tabberIsAdvanced() || gitDiffItemPath(item)) return removeSessionFromLayout(item);
  if (!tabLayoutManipulationAllowed()) return false;
  const sourceSlot = slotForSession(item);
  if (!sourceSlot) return;
  const returnItem = historicalFileReturnItem(item);
  if (narrowPaneFrameActionTargetsTab(item)) {
    removeSessionFromLayout(item, {focusSession: returnItem || nextNarrowPaneFrameItem(item)});
    return;
  }
  if (narrowSingleColumnMode()) return;
  if (slotIsSidePane(sourceSlot)) {
    removePaneFromLayout(item);
    return;
  }
  const sourceTabs = paneTabsForGenericActions(sourceSlot);
  const targetSlot = largestNonFileExplorerPaneSlot(new Set([sourceSlot]));
  if (!targetSlot || !sourceTabs.length) {
    if (returnItem) {
      if (sourceTabs.includes(returnItem)) activatePaneTab(sourceSlot, returnItem, {userInitiated: true});
      else applyLayoutSlots(
        layoutWithoutSlot(sourceSlot, {preserveRemovedSlot: shouldPreserveClosedPaneSlot(sourceSlot)}),
        {focusSession: returnItem},
      );
      return;
    }
    removePaneFromLayout(item);
    return;
  }
  const targetActive = activeItemForSide(targetSlot);
  const next = layoutWithoutSlot(sourceSlot, {preserveRemovedSlot: shouldPreserveClosedPaneSlot(sourceSlot)});
  const keepItems = returnItem ? Array.from(new Set([...sourceTabs, returnItem])) : sourceTabs;
  const capacity = paneCapacityCheckForInsert(targetSlot, sourceTabs, null, next, {keepItems});
  if (!capacity.ok) {
    showLayoutStatus(paneCapacityRefusalStatusForItems(sourceTabs, capacity, targetSlot), 'danger');
    return;
  }
  next[targetSlot] = paneStateWithTabsForSlot(targetSlot, capacity.finalTabs, targetActive || capacity.finalTabs[0], next);
  const returnSlot = returnItem ? slotForItem(returnItem, next) : null;
  if (returnSlot) {
    next[returnSlot] = paneStateWithTabsForSlot(returnSlot, paneTabs(returnSlot, next), returnItem, next);
  }
  const nextActive = returnSlot ? returnItem : targetActive || capacity.finalTabs[0];
  const messages = [t('layout.status.minimized', {items: sourceTabs.map(itemLabel).join(', ')})];
  if (capacity.evicted.length) {
    messages.push(t('layout.status.autoClosed', {items: capacity.evicted.map(itemLabel).join(', '), limit: capacity.cap}));
  }
  applyLayoutSlots(next, {
    focusSession: nextActive,
    prune: false,
    message: messages.filter(Boolean).join('; '),
  });
}

function expandPaneFromLayout(item) {
  const targetSlot = slotForSession(item);
  if (!targetSlot || !canPaneExpand(item)) return;
  const active = activeItemForSide(targetSlot);
  if (!active) return;
  const incomingTabs = [];
  for (const slot of layoutSlotKeys()) {
    if (slot === targetSlot) continue;
    appendUniqueItems(incomingTabs, unpinnedTabsInSlot(slot));
  }
  if (!incomingTabs.length) return;
  const capacity = paneCapacityCheckForInsert(targetSlot, incomingTabs, active, layoutSlots);
  if (!capacity.ok) {
    showLayoutStatus(paneCapacityRefusalStatusForItems(incomingTabs, capacity, targetSlot), 'danger');
    return;
  }
  if (!incomingTabs.some(tab => capacity.finalTabs.includes(tab))) {
    showLayoutStatus(paneCapacityRefusalStatusForItems(incomingTabs, {
      ...capacity,
      ok: false,
      reason: 'nothing-evictable',
    }, targetSlot), 'danger');
    return;
  }
  const next = cloneLayoutSlots(layoutSlots);
  next[targetSlot] = paneStateWithTabsForSlot(targetSlot, capacity.finalTabs, active, next);
  for (const slot of layoutSlotKeys(next)) {
    if (slot === targetSlot || slotIsSidePane(slot, next)) continue;
    const pinnedTabs = pinnedTabsInSlot(slot, next);
    next[slot] = pinnedTabs.length
      ? paneStateWithTabsForSlot(slot, pinnedTabs, pinnedTabs[0], next)
      : emptyPaneState(paneRoleForSlot(slot, next));
  }
  applyLayoutSlots(next, {
    focusSession: active,
    prune: false,
    preserveMissingSidePane: sidePaneSlots(next).length > 0,
    preservePlaceholderSlots: true,
    message: t('layout.status.expanded', {item: itemLabel(active)}),
  });
}

function visibleNonFinderPaneItems(slots = layoutSlots) {
  const result = [];
  for (const slot of layoutSlotKeys(slots)) appendUniqueItems(result, paneTabsForGenericActions(slot, slots));
  return result;
}

function firstNonFinderPaneSlot(slots = layoutSlots) {
  return layoutSlotKeys(slots).find(slot => !slotIsSidePane(slot, slots) && paneTabsForGenericActions(slot, slots).length > 0) || null;
}

function preferredNonFinderLayoutSlots(finderSlot = null) {
  return layoutSlotKeys().filter(slot => slot !== finderSlot && paneTabsForGenericActions(slot).length > 0);
}

function layoutModeStatusMessage(mode) {
  const normalized = normalizeLayoutMode(mode);
  return t(`menu.view.layout.${normalized}`);
}

function applyNonFinderLayoutMode(mode) {
  if (!tabLayoutManipulationAllowed()) return false;
  const items = visibleNonFinderPaneItems();
  if (!items.length) return;
  const normalized = normalizeLayoutMode(mode);
  const active = items.includes(focusedPanelItem) ? focusedPanelItem : items[0];
  const preserveSlots = normalized === 'single' || normalized === 'split';
  const content = layoutSlotsForItems(items, normalized, {
    active,
    preferredSlots: preserveSlots ? preferredNonFinderLayoutSlots() : [],
    reservedSlots: sidePaneSlots(),
  });
  const next = layoutWithPreservedSidePanes(content);
  applyLayoutSlots(next, {focusSession: active, prune: false, message: layoutModeStatusMessage(normalized)});
}

function applyLayoutMode(mode) {
  applyNonFinderLayoutMode(narrowSingleColumnMode() ? 'single' : normalizeLayoutMode(mode));
}

function setLayoutToSinglePane() {
  applyLayoutMode('single');
}

function setLayoutToSplitPanes() {
  applyLayoutMode('split');
}

function setLayoutToGridPanes() {
  applyLayoutMode('grid');
}

function setLayoutToWallPanes() {
  applyLayoutMode('wall');
}

function layoutWithFileExplorerDockedLeft(slots = layoutSlots, options = {}) {
  // Compatibility callers still use the old Finder-specific name. Rebuild through the shared
  // Side Pane transaction so this path cannot drop Differ/Tabber or silently create a generic pane.
  const withoutFileSurfaces = layoutWithoutFileSurfaces(slots);
  return layoutWithSidePaneItems(withoutFileSurfaces, layoutFileSurfaceItems(), {
    side: paneSideLeft,
    forceCreate: true,
    active: options.active || fileExplorerItemId,
  });
}

function dockFileExplorerPane() {
  rememberFileExplorerOpenIntent(true);
  if (fileExplorerUsesNormalTabMovement()) {
    void openFileSurfacePane(fileExplorerItemId);
    return;
  }
  applyLayoutSlots(layoutWithFileExplorerDockedLeft(), {
    focusSession: fileExplorerItemId,
    prune: false,
  });
}

function firstEmptyPane(slots = layoutSlots) {
  const placeholderSlot = layoutSlotKeys(slots).find(slot => !slotIsSidePane(slot, slots) && paneIsPlaceholder(slot, slots));
  if (placeholderSlot) return placeholderSlot;
  return layoutSlotKeys(slots).length ? null : 'left';
}

function slotForNewSession() {
  const empty = firstEmptyPane();
  if (empty) return empty;
  const focusedSlot = focusedPanelItem ? slotForSession(focusedPanelItem) : null;
  if (focusedSlot && !slotIsSidePane(focusedSlot)) return focusedSlot;
  return layoutSlotKeys().find(slot => !slotIsSidePane(slot)) || 'left';
}

function focusedActivationSlot() {
  const item = currentActiveMenuItem();
  const slot = item ? slotForSession(item) : null;
  return slot && !slotIsFileExplorerPane(slot) ? slot : null;
}

function fileEditorActivationSlot() {
  const focusedSlot = focusedActivationSlot();
  if (focusedSlot) return focusedSlot;
  const previousSlot = lastActiveNonFileExplorerPaneItem ? slotForSession(lastActiveNonFileExplorerPaneItem) : null;
  return previousSlot && !slotIsFileExplorerPane(previousSlot) ? previousSlot : null;
}

function slotForTabActivation(item) {
  const currentSlot = slotForSession(item);
  if (currentSlot) return currentSlot;
  return fileEditorActivationSlot() || largestNonFileExplorerPaneSlot() || firstEmptyPane() || largestPaneSlot() || slotForNewSession();
}

async function activateTabInExistingPane(item, options = {}) {
  if (!isLayoutItem(item)) return;
  const targetSlot = options.preferFocused === true
    ? (fileEditorActivationSlot() || slotForTabActivation(item))
    : slotForTabActivation(item);
  if (!targetSlot) return;
  const currentSlot = slotForSession(item);
  if (currentSlot === targetSlot) {
    activatePaneTab(targetSlot, item, options);
    return;
  }
  await moveSessionToSlot(item, targetSlot, currentSlot, paneTabs(targetSlot).length, options);
  if (options.userInitiated === true && itemInLayout(item)) activatePaneTab(slotForSession(item), item, options);
}

function filesOnlySlotForSession(session) {
  const filesSlot = slotForSession(fileExplorerItemId);
  if (!filesSlot) return null;
  const stack = paneTabs(filesSlot).filter(item => item !== session);
  return stack.length === 1 && stack[0] === fileExplorerItemId ? filesSlot : null;
}

function slotForNewTmuxSession(session) {
  const currentSlot = slotForSession(session);
  if (currentSlot) return currentSlot;
  const empty = firstEmptyPane();
  if (empty) return empty;
  const targetSlot = largestNonFileExplorerPaneSlot();
  if (targetSlot) return targetSlot;
  return filesOnlySlotForSession(session) || largestPaneSlot() || slotForNewSession();
}

async function placeTmuxSession(session, options = {}) {
  if (!tabLayoutManipulationAllowed()) return selectSession(session, options);
  const currentSlot = slotForSession(session);
  if (currentSlot) {
    activatePaneTab(currentSlot, session, options);
    return;
  }
  const targetSlot = slotForNewTmuxSession(session);
  if (!targetSlot) return;
  if (paneIsPlaceholder(targetSlot) || !paneTabs(targetSlot).length) {
    await moveSessionToSlot(session, targetSlot, null, 0, options);
  } else if (isFileExplorerItem(activeItemForSide(targetSlot))) {
    await splitSessionAtSlot(session, targetSlot, 'right', null, sidePaneDefaultWidthPercent, options);
  } else {
    await moveSessionToSlot(session, targetSlot, null, paneTabs(targetSlot).length, options);
  }
  if (options.userInitiated === true && itemInLayout(session)) activatePaneTab(slotForSession(session), session, options);
}

// File -> Finder and Mod+B toggle the reserved Finder/Differ/Tabber pane. Hide it when it is already in
// the layout (same path as the close button), otherwise open/focus it. The menu's `checked` state tracks this.
function toggleFinderPane() {
  if (itemInLayout(fileExplorerItemId)) {
    removeSessionFromLayout(fileExplorerItemId);
    return false;
  }
  selectSession(fileExplorerItemId);
  return true;
}

async function openFileExplorerPane() {
  rememberFileExplorerOpenIntent(true);
  return openFileSurfacePane(fileExplorerItemId);
}

// The menu and shortcuts call this shared placement transaction for Finder, Differ, and Tabber.
// Existing tabs are activated in place.  Only a missing item is inserted into the left home column.
async function openFileSurfacePane(item) {
  const resolved = resolveLayoutItem(item);
  if (typeof paneItemCapabilityAvailable === 'function' && !paneItemCapabilityAvailable(resolved)) return false;
  if (!layoutIsFileSurfaceItem(resolved)) return false;
  if (!tabberIsAdvanced() && resolved !== tabberItemId) {
    if (itemInLayout(resolved)) return activatePaneTab(slotForItem(resolved), resolved, {userInitiated: true});
    return toggleTabberNormalPane(resolved);
  }
  const currentSlot = slotForItem(resolved);
  if (currentSlot) {
    activatePaneTab(currentSlot, resolved, {userInitiated: true});
    return true;
  }
  if (sidePaneConstrainedMode()) {
    const next = layoutWithItems(layoutSlots, [resolved], slotForNewSession());
    const placed = narrowSingleColumnMode()
      ? narrowSingleColumnLayoutSlots(next, {focusSession: resolved})
      : next;
    applyLayoutSlots(placed, {focusSession: resolved, prune: false, preserveMissingSidePane: true});
    return true;
  }
  const next = layoutWithSidePaneItems(layoutSlots, [resolved], {side: paneSideLeft});
  const homeSlot = sidePaneSlot(paneSideLeft, next);
  applyLayoutSlots(next, {focusSession: resolved, prune: false});
  if (homeSlot) activatePaneTab(homeSlot, resolved, {userInitiated: true});
  return true;
}

// Public triplet placement entry point used by menus, keyboard shortcuts, and future callers.
// Keep the alias here with the slot mutation rather than teaching each consumer where a home
// column lives.
async function openFileSurface(item) {
  return openFileSurfacePane(item);
}

// File-menu navigation is intentionally broader on a desktop/wide tablet: choosing any triplet
// destination restores all missing Finder/Differ/Tabber tabs, while retaining every existing
// placement, then activates the item the user chose. Narrow touch remains one selected surface.
async function openFileSurfaceFromMenu(item) {
  const resolved = resolveLayoutItem(item);
  if (!layoutIsFileSurfaceItem(resolved)) return false;
  if (!tabberIsAdvanced()) return openFileSurfacePane(resolved);
  if (sidePaneConstrainedMode()) return openFileSurfacePane(resolved);
  // Pass only absent items to the left-edge creator. Existing triplet tabs are already placed by the
  // user, possibly in the right Vertical Side Pane or another vertical leaf, and must not be re-homed.
  const missing = fileSurfaceItems.filter(candidate => !itemInLayout(candidate));
  const next = missing.length
    ? layoutWithSidePaneItems(layoutSlots, missing, {
      side: paneSideLeft,
      forceCreate: true,
      active: missing.includes(resolved) ? resolved : missing[0],
    })
    : layoutSlots;
  const targetSlot = slotForItem(resolved, next);
  applyLayoutSlots(next, {focusSession: resolved, prune: false});
  if (targetSlot) activatePaneTab(targetSlot, resolved, {userInitiated: true});
  return true;
}

function layoutWithoutFileSurfaces(slots = layoutSlots) {
  const next = cloneLayoutSlots(slots);
  for (const slot of layoutSlotKeys(next)) {
    const tabs = paneTabs(slot, next).filter(item => !layoutIsFileSurfaceItem(item));
    if (tabs.length) {
      next[slot] = paneStateWithTabsForSlot(slot, tabs, activeItemForSide(slot, next), next);
    } else if (slotIsSidePane(slot, next)) {
      delete next[slot];
    } else {
      next[slot] = emptyPlaceholderPaneState();
    }
  }
  return compactLayoutSlots(next, {preservePlaceholderSlots: false});
}

// Cmd/Ctrl+B deliberately differs from an individual close: it is an explicit whole-triplet
// transaction. Hiding retains no second layout source; restoring intentionally creates the
// documented default 22% home column with Finder active.
async function toggleAllFileSurfaces() {
  if (layoutFileSurfaceItems().some(item => itemInLayout(item))) {
    applyLayoutSlots(layoutWithoutFileSurfaces(), {
      preserveMissingSidePane: true,
      message: fileExplorerHiddenStatusMessage(),
    });
    return false;
  }
  const next = layoutWithDefaultLeftSidePane(layoutSlots);
  const homeSlot = sidePaneSlot(paneSideLeft, next);
  applyLayoutSlots(next, {focusSession: finderItemId, prune: false});
  if (homeSlot) activatePaneTab(homeSlot, finderItemId, {userInitiated: true});
  return true;
}

async function splitSessionBesidePlaceholder(session, targetSlot, zone, pct = defaultSplitPercent) {
  if (!isLayoutItem(session) || !targetSlot || !['top', 'bottom', 'left', 'right'].includes(zone)) return;
  if (!paneIsPlaceholder(targetSlot)) {
    await splitSessionAtSlot(session, targetSlot, zone, null, pct);
    return;
  }
  const next = layoutWithoutItem(session);
  if (!next[layoutTreeKey]) next[layoutTreeKey] = leafNode(targetSlot);
  if (!next[targetSlot]) next[targetSlot] = emptyPlaceholderPaneState();
  const newSlot = nextLayoutSlot(next);
  next[newSlot] = paneStateWithTabs([session], session);
  const direction = zone === 'left' || zone === 'right' ? 'row' : 'column';
  const existingNode = leafNode(targetSlot);
  const newNode = leafNode(newSlot);
  const splitPct = splitPercentForNewItem(session, zone, pct);
  const replacement = zone === 'right' || zone === 'bottom'
    ? splitNode(direction, existingNode, newNode, splitPct)
    : splitNode(direction, newNode, existingNode, splitPct);
  next[layoutTreeKey] = replaceLayoutLeaf(next[layoutTreeKey], targetSlot, replacement);
  applyLayoutSlots(next, {focusSession: session, prune: false});
}

async function moveSessionToSlot(session, targetSlot, sourceSlot = null, insertIndex = 0, options = {}) {
  if (!isLayoutItem(session) || !targetSlot) return false;
  const actualSourceSlot = sourceSlot || slotForItem(session);
  if (!paneRoleAllowsItemTransfer(session, actualSourceSlot, targetSlot, layoutSlots, {
    allowRequiredInGeneric: sidePaneConstrainedMode(),
  })) return false;
  // Placement is always visual-first. applyLayoutSlots -> ensureTerminalRunning owns the
  // asynchronous readiness check and renders the shared connecting/unavailable state while it
  // reconciles. Never put /api/ensure-session back in this user-action critical path.
  const next = layoutWithoutItem(session, {
    // Directional Move deliberately leaves the source as an explicit drop target when its
    // final tab leaves. Ordinary tab drag/move continues to compact that now-empty slot.
    preserveRemovedSlot: options.preserveSourcePlaceholder === true,
  });
  if (!next[layoutTreeKey]) next[layoutTreeKey] = leafNode(targetSlot);
  if (!next[targetSlot]) next[targetSlot] = emptyPaneState();
  const tabs = next[targetSlot].tabs;
  const index = Math.max(0, Math.min(Number.isFinite(insertIndex) ? insertIndex : 0, tabs.length));
  tabs.splice(index, 0, session);
  recordTabActivation(session);
  // Enforce the per-pane tab cap through the shared capacity owner. Later pinned/cap items reuse
  // the same result shape for visible refusals, preview parity, minimize, and expand.
  const capacity = paneCapacityCheckForInsert(targetSlot, [], session, next, {tabs});
  if (!capacity.ok) {
    showLayoutStatus(paneCapacityRefusalStatus(session, capacity, targetSlot), 'danger');
    return false;
  }
  next[targetSlot] = paneStateWithTabsForSlot(targetSlot, capacity.finalTabs, session, next);
  applyLayoutSlots(next, {
    focusSession: session,
    userInitiated: options.userInitiated === true,
    prune: false,
    preservePlaceholderSlots: options.preserveSourcePlaceholder === true,
    message: capacity.evicted.length ? t('layout.status.autoClosed', {items: capacity.evicted.map(itemLabel).join(', '), limit: capacity.cap}) : '',
  });
  return true;
}

async function dropSessionWithIntent(session, intent, sourceSlot = null) {
  if (!dropIntentAllowsSession(session, intent, {sourceSlot})) return false;
  if (intent?.boundary === 'gutter') {
    return splitSessionAtGutter(session, intent.splitPath, intent.zone, sourceSlot);
  }
  if (intent?.boundary === 'root') {
    return splitSessionAtLayoutBoundary(session, intent.zone, sourceSlot);
  }
  if (!intent?.targetSlot || intent.zone === 'middle') {
    return moveSessionToSlot(session, intent?.targetSlot || slotForNewSession(), sourceSlot);
  }
  return splitSessionAtSlot(session, intent.targetSlot, intent.zone, sourceSlot);
}

function splitPercentForNewItem(session, zone, pct = null) {
  if (pct !== null && pct !== undefined && pct !== '' && Number.isFinite(Number(pct))) return Number(pct);
  return defaultSplitPercent;
}

function rootBoundarySplitPercent(existingNode, zone, pct = null, slots = layoutSlots, movingItem = null) {
  if (pct !== null && pct !== undefined && pct !== '' && Number.isFinite(Number(pct))) return splitPercent(pct);
  const existingPaneCount = Math.max(1, layoutLeafSlots(existingNode).filter(slot => (
    paneTabs(slot, slots).some(item => item !== movingItem)
      || (paneIsPlaceholder(slot, slots) && !paneTabs(slot, slots).includes(movingItem))
  )).length);
  const newPanePercent = 100 / (existingPaneCount + 1);
  return splitPercent(zone === 'right' || zone === 'bottom' ? 100 - newPanePercent : newPanePercent);
}

function shouldPreserveSourceSlotForSplit(sourceSlot, targetSlot, item, slots = layoutSlots) {
  if (!sourceSlot || sourceSlot === targetSlot || !slotIsSidePane(targetSlot, slots)) return false;
  if (slotIsSidePane(sourceSlot, slots) || paneTabs(sourceSlot, slots).some(tab => tab !== item)) return false;
  // A Vertical Side Pane cannot become the only workspace content: retain the final Generic leaf as
  // its protected filler. When another Generic pane already exists, retaining this emptied source
  // creates an orphaned Drop-a-tab-here region after the moved YO!* tab is later closed.
  return !layoutSlotKeys(slots).some(slot => (
    slot !== sourceSlot
      && !slotIsSidePane(slot, slots)
      && paneHasLayoutContent(slot, slots)
  ));
}

function layoutSidePaneRootSplit(node, slots = layoutSlots, requestedSide = null) {
  if (!node || node.split !== 'row' || !Array.isArray(node.children) || node.children.length !== 2) return null;
  const sideIndex = node.children.findIndex(child => {
    const leaves = layoutLeafSlots(child);
    const populated = leaves.filter(slot => paneHasLayoutContent(slot, slots));
    if (!populated.length || populated.length !== leaves.length || populated.some(slot => !slotIsSidePane(slot, slots))) return false;
    const sides = new Set(populated.map(slot => paneRoleForSlot(slot, slots).side));
    if (sides.size !== 1) return false;
    return !requestedSide || sides.has(requestedSide);
  });
  if (sideIndex < 0) return null;
  const sideSlots = layoutLeafSlots(node.children[sideIndex]).filter(slot => slotIsSidePane(slot, slots));
  const sideSlot = sideSlots[0];
  return {
    sideIndex,
    sideSlot,
    sideSlots,
    side: paneRoleForSlot(sideSlot, slots).side,
    contentIndex: sideIndex === 0 ? 1 : 0,
    pct: Number.isFinite(Number(node.pct)) ? Number(node.pct) : sidePaneDefaultWidthPercent,
  };
}

function splitRootPreservingSidePane(root, newNode, session, zone, pct = null, slots = layoutSlots) {
  const docked = layoutSidePaneRootSplit(root, slots);
  if (!docked) return null;
  const children = [...(root.children || [])];
  const contentNode = children[docked.contentIndex];
  if (!contentNode) return null;
  const direction = layoutSplitDirectionForZone(zone);
  const splitPct = rootBoundarySplitPercent(contentNode, zone, pct, slots);
  children[docked.contentIndex] = zone === 'right' || zone === 'bottom'
    ? splitNode(direction, contentNode, newNode, splitPct)
    : splitNode(direction, newNode, contentNode, splitPct);
  return splitNode('row', children[0], children[1], docked.pct);
}

async function splitLayoutItemAtSlot(item, targetSlot, zone, sourceSlot = null, pct = null, options = {}) {
  if (!isLayoutItem(item) || !targetSlot || !['top', 'bottom', 'left', 'right'].includes(zone)) return false;
  const actualSourceSlot = sourceSlot || slotForItem(item);
  const targetRole = paneRoleForSlot(targetSlot);
  if ((targetRole.kind === paneRoleSide && !['top', 'bottom'].includes(zone))
    || !paneRoleAllowsItemTransfer(item, actualSourceSlot, targetSlot, layoutSlots)) return false;
  const preserveRemovedSlot = options.preserveSourcePlaceholder === true
    && sourceSlot === targetSlot
    && paneTabs(sourceSlot).length === 1;
  // Layout placement is synchronous, so the source cannot drift during a readiness round trip;
  // applyLayoutSlots delegates any cold terminal reconciliation to ensureTerminalRunning.
  const liveSourceSlot = slotForItem(item) || actualSourceSlot;
  const liveTargetSlot = targetSlot === actualSourceSlot ? liveSourceSlot : targetSlot;
  // Dockview can retain an unrendered empty group from an earlier arrangement. Directional Move
  // operates on what the user can see, so that old group cannot become a hidden third pane.
  const sourceSlots = options.forceSplitEmpty === true
    ? layoutSlotsWithoutUnrenderedPlaceholders()
    : layoutSlots;
  const preserveEmptySlot = preserveRemovedSlot || shouldPreserveSourceSlotForSplit(
    liveSourceSlot, liveTargetSlot, item, sourceSlots,
  )
    ? liveSourceSlot
    : null;
  const next = layoutWithoutItemFromSlots(item, sourceSlots, {
    preserveEmptySlot,
    preserveRemovedSlot,
  });
  const targetTabs = paneTabs(liveTargetSlot, next);
  if (!targetTabs.length && options.forceSplitEmpty !== true) {
    await moveSessionToSlot(item, liveTargetSlot, liveSourceSlot, 0, options);
    return true;
  }
  const newSlot = nextLayoutSlot(next);
  next[newSlot] = paneStateWithTabs([item], item, targetRole);
  const direction = zone === 'left' || zone === 'right' ? 'row' : 'column';
  const existingNode = leafNode(liveTargetSlot);
  const newNode = leafNode(newSlot);
  const splitPct = splitPercentForNewItem(item, zone, pct);
  const replacement = zone === 'right' || zone === 'bottom'
    ? splitNode(direction, existingNode, newNode, splitPct)
    : splitNode(direction, newNode, existingNode, splitPct);
  next[layoutTreeKey] = replaceLayoutLeaf(next[layoutTreeKey], liveTargetSlot, replacement);
  applyLayoutSlots(next, {
    focusSession: item,
    userInitiated: options.userInitiated === true,
    preservePlaceholderSlots: preserveRemovedSlot || targetRole.kind === paneRoleSide,
    prune: false,
  });
  return true;
}

async function splitSessionAtSlot(session, targetSlot, zone, sourceSlot = null, pct = null, options = {}) {
  return splitLayoutItemAtSlot(session, targetSlot, zone, sourceSlot, pct, options);
}

function layoutSlotsWithoutUnrenderedPlaceholders(slots = layoutSlots) {
  const next = emptyLayoutSlots();
  const copy = node => {
    if (!node) return null;
    if (node.slot) {
      const slot = node.slot;
      if (!paneHasLayoutContent(slot, slots)) return null;
      // An empty group with no DOM rectangle is a Dockview bookkeeping artifact. A rendered
      // placeholder remains a real user-visible pane and must keep its position.
      if (paneIsPlaceholder(slot, slots) && !layoutSlotScreenRect(slot)) return null;
      next[slot] = paneStateForLayoutSlot(slot, slots);
      return leafNode(slot);
    }
    const children = (node.children || []).map(copy).filter(Boolean);
    if (children.length === 1) return children[0];
    if (children.length < 2) return null;
    return splitNode(node.split === 'column' ? 'column' : 'row', children[0], children[1], node.pct);
  };
  next[layoutTreeKey] = copy(slots[layoutTreeKey]);
  return compactLayoutSlots(next, {preservePlaceholderSlots: true});
}

function directionalRectValue(rect, edge) {
  if (!rect) return 0;
  if (Number.isFinite(Number(rect[edge]))) return Number(rect[edge]);
  if (edge === 'right') return Number(rect.left || 0) + Number(rect.width || 0);
  if (edge === 'bottom') return Number(rect.top || 0) + Number(rect.height || 0);
  return Number(rect[edge] || 0);
}

function directionalRectOverlap(firstStart, firstEnd, secondStart, secondEnd) {
  return Math.max(0, Math.min(firstEnd, secondEnd) - Math.max(firstStart, secondStart));
}

function layoutSlotsTouchingDirection(sourceSlot, zone, slots = layoutSlots) {
  const sourceRect = layoutSlotScreenRect(sourceSlot);
  if (!sourceRect) return [];
  const tolerance = directionalPaneAdjacencyTolerancePx;
  const sourceLeft = directionalRectValue(sourceRect, 'left');
  const sourceRight = directionalRectValue(sourceRect, 'right');
  const sourceTop = directionalRectValue(sourceRect, 'top');
  const sourceBottom = directionalRectValue(sourceRect, 'bottom');
  return layoutSlotKeys(slots).filter(targetSlot => {
    if (targetSlot === sourceSlot) return false;
    const targetRect = layoutSlotScreenRect(targetSlot);
    if (!targetRect) return false;
    const targetLeft = directionalRectValue(targetRect, 'left');
    const targetRight = directionalRectValue(targetRect, 'right');
    const targetTop = directionalRectValue(targetRect, 'top');
    const targetBottom = directionalRectValue(targetRect, 'bottom');
    if (zone === 'left') {
      return Math.abs(targetRight - sourceLeft) <= tolerance
        && directionalRectOverlap(sourceTop, sourceBottom, targetTop, targetBottom) > tolerance;
    }
    if (zone === 'right') {
      return Math.abs(targetLeft - sourceRight) <= tolerance
        && directionalRectOverlap(sourceTop, sourceBottom, targetTop, targetBottom) > tolerance;
    }
    if (zone === 'top') {
      return Math.abs(targetBottom - sourceTop) <= tolerance
        && directionalRectOverlap(sourceLeft, sourceRight, targetLeft, targetRight) > tolerance;
    }
    return Math.abs(targetTop - sourceBottom) <= tolerance
      && directionalRectOverlap(sourceLeft, sourceRight, targetLeft, targetRight) > tolerance;
  });
}

function directionalLocalSplitHasRoom(rect, zone) {
  if (zone === 'left' || zone === 'right') return rect.width / 2 >= minSplitPaneWidthPx();
  return rect.height / 2 >= minSplitPaneHeightPx();
}

function directionalLocalSplitAvailable(sourceSlot, zone, sourceRect, slots, targets) {
  const directTargets = Array.isArray(targets) ? targets : layoutSlotsTouchingDirection(sourceSlot, zone, slots);
  const finderOnly = directTargets.length === 1 && isFileExplorerItem(activeItemForSide(directTargets[0], slots));
  if (directTargets.length && !finderOnly) return false;
  const oppositeZone = zone === 'left' ? 'right'
    : zone === 'right' ? 'left'
      : zone === 'top' ? 'bottom'
        : 'top';
  // Finder/Differ is a reserved pane, not a peer tab target. It must not block creating a
  // local terminal split on the content side of its boundary.
  const oppositeContentTargets = layoutSlotsTouchingDirection(sourceSlot, oppositeZone, slots)
    .filter(slot => !isFileExplorerItem(activeItemForSide(slot, slots)));
  return oppositeContentTargets.length === 0 && directionalLocalSplitHasRoom(sourceRect, zone);
}

// Directional tab actions resolve visible pane geometry first. A layout tree can encode the same
// rendered grid in more than one way; users must get the same Move/Swap choices in both forms.
// If a side touches more than one leaf, moving into an arbitrary one would be surprising, so that
// direction is intentionally unavailable rather than using a hidden tree-order tie breaker.
function tabDirectionalActionCapabilities(item, sourceSlot = slotForItem(item), slots = layoutSlots) {
  const visibleSlots = layoutSlotsWithoutUnrenderedPlaceholders(slots);
  const sourceRect = sourceSlot ? layoutSlotScreenRect(sourceSlot) : null;
  const sourceRole = sourceSlot ? paneRoleForSlot(sourceSlot, slots) : paneRoleDefinition(paneRoleGeneric);
  const allowed = Boolean(
    tabLayoutManipulationAllowed()
      && isLayoutItem(item)
      && sourceSlot
      && !narrowSingleColumnMode()
      && !tabIsPinned(item)
      && sourceRect,
  );
  const result = {move: {}, swap: {}, targets: {}};
  for (const zone of ['left', 'right', 'top', 'bottom']) {
    if (!allowed) {
      result.move[zone] = false;
      result.swap[zone] = false;
      result.targets[zone] = null;
      continue;
    }
    if (sourceRole.kind === paneRoleSide && (zone === 'left' || zone === 'right')) {
      const targetSide = zone;
      const oppositeEdge = sourceRole.side !== targetSide;
      result.move[zone] = oppositeEdge;
      result.swap[zone] = false;
      result.targets[zone] = oppositeEdge ? sidePaneSlot(targetSide, slots) : null;
      continue;
    }
    const targets = layoutSlotsTouchingDirection(sourceSlot, zone, visibleSlots);
    if (targets.length === 1) {
      const targetSlot = targets[0];
      const targetRole = paneRoleForSlot(targetSlot, visibleSlots);
      const targetIsUsable = sourceRole.kind === paneRoleSide
        ? targetRole.kind === paneRoleSide && targetRole.side === sourceRole.side
        : targetRole.kind === paneRoleGeneric;
      const targetItem = activeItemForSide(targetSlot, visibleSlots);
      const targetHasTab = Boolean(targetItem);
      if (!targetIsUsable) {
        result.targets[zone] = null;
        result.move[zone] = directionalLocalSplitAvailable(sourceSlot, zone, sourceRect, visibleSlots, targets);
        result.swap[zone] = false;
        continue;
      }
      result.targets[zone] = targetSlot;
      result.move[zone] = true;
      result.swap[zone] = targetHasTab && !tabIsPinned(targetItem) && !paneIsPlaceholder(targetSlot, slots);
      continue;
    }
    result.targets[zone] = null;
    result.move[zone] = directionalLocalSplitAvailable(sourceSlot, zone, sourceRect, visibleSlots, targets);
    result.swap[zone] = false;
  }
  return Object.freeze({
    move: Object.freeze(result.move),
    swap: Object.freeze(result.swap),
    targets: Object.freeze(result.targets),
  });
}

// Compatibility adapter for callers that only need the Move availability map.
function tabSplitCapabilities(item, sourceSlot = slotForItem(item), slots = layoutSlots) {
  return tabDirectionalActionCapabilities(item, sourceSlot, slots).move;
}

function tabCanFillWorkspace(item, slots = layoutSlots) {
  const sourceSlot = slotForItem(item, slots);
  return Boolean(
    tabLayoutManipulationAllowed()
      && isLayoutItem(item)
      && sourceSlot
      && !slotIsSidePane(sourceSlot, slots)
      && layoutLeafSlots(slots[layoutTreeKey]).length > 1
      && !paneIsPlaceholder(sourceSlot, slots),
  );
}

function tabWorkspaceIsFilled(item) {
  return filledWorkspaceLayout?.item === item;
}

function toggleTabWorkspaceFill(item) {
  if (!tabLayoutManipulationAllowed()) return false;
  if (!isLayoutItem(item)) return false;
  if (tabWorkspaceIsFilled(item)) {
    const saved = filledWorkspaceLayout;
    filledWorkspaceLayout = null;
    applyLayoutSlots(cloneLayoutSlots(saved.slots), {
      focusSession: item,
      message: t('layout.status.restored', {item: itemLabel(item)}),
      preserveFilledWorkspaceLayout: true,
      preservePlaceholderSlots: true,
      prune: false,
    });
    return true;
  }
  if (!tabCanFillWorkspace(item)) return false;
  const sourceSlot = slotForItem(item);
  const content = emptyLayoutSlots();
  content[sourceSlot] = paneStateForLayoutSlot(sourceSlot);
  content[layoutTreeKey] = leafNode(sourceSlot);
  const next = layoutWithPreservedSidePanes(content);
  filledWorkspaceLayout = {item, slots: cloneLayoutSlots(layoutSlots)};
  applyLayoutSlots(next, {
    focusSession: item,
    message: t('layout.status.expanded', {item: itemLabel(item)}),
    preserveFilledWorkspaceLayout: true,
    preservePlaceholderSlots: true,
    prune: false,
  });
  return true;
}

async function moveLayoutItemDirectional(item, sourceSlot = slotForItem(item), zone) {
  const capabilities = tabDirectionalActionCapabilities(item, sourceSlot);
  if (capabilities.move[zone] !== true) return false;
  const sourceRole = paneRoleForSlot(sourceSlot);
  if (sourceRole.kind === paneRoleSide && (zone === 'left' || zone === 'right')) {
    return splitSessionAtLayoutBoundary(item, zone, sourceSlot);
  }
  const targetSlot = capabilities.targets[zone];
  if (targetSlot) {
    await moveSessionToSlot(item, targetSlot, sourceSlot, 0, {preserveSourcePlaceholder: true});
    return true;
  }
  return splitLayoutItemAtSlot(item, sourceSlot, zone, sourceSlot, null, {
    forceSplitEmpty: true,
    preserveSourcePlaceholder: true,
  });
}

async function swapLayoutItemDirectional(item, sourceSlot = slotForItem(item), zone) {
  const capabilities = tabDirectionalActionCapabilities(item, sourceSlot);
  const targetSlot = capabilities.targets[zone];
  if (capabilities.swap[zone] !== true || !targetSlot) return false;
  const targetItem = activeItemForSide(targetSlot);
  if (!targetItem) return false;
  const next = cloneLayoutSlots(layoutSlots);
  const sourceTabs = paneTabs(sourceSlot, next).map(tab => tab === item ? targetItem : tab);
  const targetTabs = paneTabs(targetSlot, next).map(tab => tab === targetItem ? item : tab);
  next[sourceSlot] = paneStateWithTabsForSlot(sourceSlot, sourceTabs, targetItem, next);
  next[targetSlot] = paneStateWithTabsForSlot(targetSlot, targetTabs, item, next);
  applyLayoutSlots(next, {focusSession: item, prune: false});
  return true;
}

// Existing callers use the old verb. Keep it as the one-line alias so Split and Move cannot drift.
async function splitLayoutItemDirectional(item, sourceSlot = slotForItem(item), zone) {
  return moveLayoutItemDirectional(item, sourceSlot, zone);
}

async function splitSessionAtLayoutBoundary(session, zone, sourceSlot = null, pct = null) {
  if (!isLayoutItem(session) || !layoutSplitZone(zone)) return false;
  const actualSourceSlot = sourceSlot || slotForItem(session);
  const sourceRole = actualSourceSlot ? paneRoleForSlot(actualSourceSlot) : paneRoleDefinition(paneRoleGeneric);
  let targetRole = paneRoleDefinition(paneRoleGeneric);
  if (sourceRole.kind === paneRoleSide) {
    if (!['left', 'right'].includes(zone) || sourceRole.side === zone) return false;
    const existingTarget = sidePaneSlot(zone);
    if (existingTarget) return moveSessionToSlot(session, existingTarget, actualSourceSlot, paneTabs(existingTarget).length);
    targetRole = paneRoleDefinition(paneRoleSide, zone);
    if (pct === null || pct === undefined || pct === '') {
      const sourceWidth = sidePaneWidthPercent(sourceRole.side, layoutSlots);
      pct = zone === paneSideRight ? 100 - sourceWidth : sourceWidth;
    }
  }
  if (!paneRoleAllowsItemTransfer(session, actualSourceSlot, null, layoutSlots, {targetRole})) return false;
  const next = layoutWithoutItem(session);
  const root = next[layoutTreeKey] || legacyLayoutTree(next);
  if (!root) {
    return moveSessionToSlot(session, actualSourceSlot || slotForNewSession(), actualSourceSlot);
  }
  const newSlot = nextLayoutSlot(next);
  next[newSlot] = paneStateWithTabs([session], session, targetRole);
  const newNode = leafNode(newSlot);
  const direction = layoutSplitDirectionForZone(zone);
  const splitPct = rootBoundarySplitPercent(root, zone, pct, next);
  next[layoutTreeKey] = splitRootPreservingSidePane(root, newNode, session, zone, pct, next)
    || (zone === 'right' || zone === 'bottom'
    ? splitNode(direction, root, newNode, splitPct)
    : splitNode(direction, newNode, root, splitPct));
  const pointerReleaseMutation = dockviewLayoutActive() && runtimeState.layoutMutationSnapshot().pending > 0;
  applyLayoutSlots(next, {
    focusSession: session,
    prune: false,
    // Only a real pointer-release transaction may defer its Dockview reload. Programmatic callers
    // await this shared mutation and must observe the realized topology before issuing the next one.
    sessionButtons: false,
    deferDockviewLoad: pointerReleaseMutation,
    deferDockviewLoadAfterPaint: false,
    forceFull: dockviewLayoutActive(),
  });
  return true;
}

async function splitSessionAtGutter(session, splitPath, zone, sourceSlot = null, pct = null) {
  if (!isLayoutItem(session) || !layoutSplitZone(zone)) return false;
  const actualSourceSlot = sourceSlot || slotForItem(session);
  if (!paneRoleAllowsItemTransfer(session, actualSourceSlot, null, layoutSlots, {
    targetRole: paneRoleDefinition(paneRoleGeneric),
  })) return false;
  const next = layoutWithoutItem(session);
  const root = next[layoutTreeKey] || legacyLayoutTree(next);
  const target = layoutNodeAtPath(splitPath, root);
  if (layoutNodeContainsSidePane(target, next)) return false;
  if (!root || !target?.children?.length) {
    return splitSessionAtLayoutBoundary(session, zone, actualSourceSlot, pct);
  }
  const newSlot = nextLayoutSlot(next);
  next[newSlot] = paneStateWithTabs([session], session, paneRoleDefinition(paneRoleGeneric));
  const replacement = splitLayoutNodeAtGutter(target, leafNode(newSlot), session, zone, pct);
  next[layoutTreeKey] = replaceLayoutNodeAtPath(root, splitPath, replacement);
  applyLayoutSlots(next, {focusSession: session, prune: false});
  return true;
}

function layoutSplitZone(zone) {
  return zone === 'top' || zone === 'bottom' || zone === 'left' || zone === 'right';
}

function layoutSplitDirectionForZone(zone) {
  return zone === 'left' || zone === 'right' ? 'row' : 'column';
}

function splitLayoutNodeAtGutter(node, newNode, session, zone, pct = null) {
  const direction = node.split === 'column' ? 'column' : 'row';
  const first = node.children?.[0] || null;
  const second = node.children?.[1] || null;
  if (!first || !second) return newNode;
  const insertAfterFirst = direction === 'row' ? zone === 'left' : zone === 'top';
  if (insertAfterFirst) {
    const nestedZone = direction === 'row' ? 'right' : 'bottom';
    return splitNode(direction, splitNode(direction, first, newNode, splitPercentForNewItem(session, nestedZone, pct)), second, node.pct);
  }
  const nestedZone = direction === 'row' ? 'left' : 'top';
  return splitNode(direction, first, splitNode(direction, newNode, second, splitPercentForNewItem(session, nestedZone, pct)), node.pct);
}

function replaceLayoutLeaf(node, slot, replacement) {
  if (!node) return replacement;
  if (node.slot) return node.slot === slot ? replacement : node;
  const children = (node.children || []).map(child => replaceLayoutLeaf(child, slot, replacement));
  return splitNode(node.split === 'column' ? 'column' : 'row', children[0], children[1], node.pct);
}

function replaceLayoutNodeAtPath(node, path, replacement) {
  if (!path) return replacement;
  if (!node?.children) return node;
  const parts = String(path).split('.');
  const index = Number(parts[0]);
  if (!Number.isInteger(index) || index < 0 || index > 1) return node;
  const children = [...node.children];
  children[index] = replaceLayoutNodeAtPath(children[index], parts.slice(1).join('.'), replacement);
  return splitNode(node.split === 'column' ? 'column' : 'row', children[0], children[1], node.pct);
}

// Highlight-first tab switching (two-phase paint order). Phase 1 is synchronous DOM-only chrome:
// update the layout state and flip the active-tab highlight in the same frame as the input so the new
// tab lights up immediately and focuses the terminal. Phase 2 is the heavy session-side follow-up
// after a paint opportunity and generation-guarded, so rapid cycling updates only the FINAL target and
// never blocks the highlight paint. See docs/specs/GUI.md "Tab switch: highlight first, content
// follows".
let tabSwitchHighlightGeneration = 0;

function nextTabSwitchHighlightGeneration() {
  tabSwitchHighlightGeneration += 1;
  return tabSwitchHighlightGeneration;
}

// Test hook: a positive window.__yomuxTabSwitchPhaseTwoDelayMs deliberately slows phase 2 so a
// browser test can prove the highlight flips in the input frame while content strictly follows.
function tabSwitchPhaseTwoDelayMs() {
  if (typeof window === 'undefined') return 0;
  const raw = Number(window.__yomuxTabSwitchPhaseTwoDelayMs);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function scheduleTabSwitchPhaseTwo(generation, work) {
  const run = () => {
    // A newer switch superseded this one (rapid cycling); its highlight already tracked every step,
    // so the intermediate targets must not do any terminal/content work.
    if (generation !== tabSwitchHighlightGeneration) return;
    work();
  };
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : callback => setTimeout(callback, 0);
  // The first animation-frame callback runs before paint. Cross one more frame so the active
  // terminal and its focus target have had a paint opportunity before secondary work starts.
  raf(() => raf(() => {
    const delay = tabSwitchPhaseTwoDelayMs();
    if (delay > 0) setTimeout(run, delay);
    else run();
  }));
}

function syncFileExplorerAfterTerminalActivation(session) {
  if (focusedTerminal !== session || fileExplorerExplicitSyncSessionTarget() !== session) return false;
  const changesPanelExists = Boolean(document.querySelector('.file-explorer-changes-panel'));
  const interactionIsCurrent = fileExplorerChangesSessionInteractionIsCurrent(session);
  const differSession = String(fileExplorerSessionFilesState.payload?.session || '');
  if (changesPanelExists && (!interactionIsCurrent || differSession !== session)) {
    // This owner updates stale Differ payloads even when the selected-session marker already
    // matches, and it schedules the matching Finder sync itself.
    switchFileExplorerChangesSession(session);
    return true;
  }
  if (!interactionIsCurrent) noteFileExplorerChangesSessionInteraction(session);
  scheduleFileExplorerActiveTabSync(session, {explicit: true});
  return true;
}

function scheduleTerminalActivationFollowup(session, generation, gesture = null) {
  if (!gesture?.resizeAuthorityScheduled) {
    if (gesture) gesture.resizeAuthorityScheduled = true;
    scheduleVisibleTerminalResizeAuthority();
  }
  scheduleTabSwitchPhaseTwo(generation, () => {
    syncFileExplorerAfterTerminalActivation(session);
  });
}

function acknowledgeUserTerminalTabActivation(session, options = {}, gesture = null) {
  if (!gesture?.attentionAttempted) {
    if (gesture) gesture.attentionAttempted = true;
    acknowledgeTerminalAttentionFromUserAction(session, null, options);
  }
  return {...options, acknowledgeAgentWindow: false, acknowledgePromptAttention: false};
}

function commitUserTerminalTabActivation(session, focusOptions = {}, generation = nextTabSwitchHighlightGeneration(), gesture = null) {
  dockviewBeginTabActivationPerf(session);
  activateTab(session, 'terminal', {...focusOptions, userInitiated: true, syncFinder: false});
  rememberFileExplorerExplicitSyncSession(session);
  dockviewFinishTabActivationPerf(session);
  scheduleTerminalActivationFollowup(session, generation, gesture);
}

function activatePaneTab(side, session, options = {}) {
  if (!layoutSlotKeys().includes(side) || !itemInLayout(session)) return;
  if (options.userInitiated === true && isTmuxSession(session)
      && typeof dockviewActivateUserTerminalTab === 'function' && dockviewActivateUserTerminalTab(session, options)) return;
  const focusOptions = {...options};
  if (options.userInitiated === true) {
    dismissSessionToasts(session);
    acknowledgeNotificationTarget(session);
    if (isTmuxSession(session)) {
      // Capture the red/yellow generation at the actual tab click. Waiting for the deferred
      // terminal focus can leave a visibly opened pane unacknowledged, or acknowledge a newer
      // child after tmux/status state advances.
      Object.assign(focusOptions, acknowledgeUserTerminalTabActivation(session, options));
    }
  }
  if (options.userInitiated === true && isTmuxSession(session)) {
    rememberFileExplorerExplicitSyncSession(session);
  }
  if (options.userInitiated === true && isFileEditorItem(session)) {
    const path = fileItemPath(session);
    const owners = openFileOwnerSessionsForPath(path);
    const owner = changedFileOwnerSessionForPath(path, {owners}) || (owners.length === 1 ? owners[0] : '');
    if (owner) noteFileExplorerChangesSessionInteraction(owner);
  }
  recordTabActivation(session);
  const previous = activeItemForSide(side);
  if (previous && previous !== session) {
    if (dockviewLayoutActive() && typeof captureDockviewPaneBeforeDetach === 'function') captureDockviewPaneBeforeDetach(previous);
    else capturePaneViewStateForItemIfPresent(previous);
  }
  if (isFileEditorItem(session)) {
    activeFile = fileItemPath(session);
    updateFileExplorerCurrentFileHighlight({yieldToInput: true});
  }
  if (activeItemForSide(side) === session) {
    if (options.userInitiated === true && isTmuxSession(session)) {
      commitUserTerminalTabActivation(session, focusOptions);
      return;
    }
    // A user-initiated tab switch is navigation. Record focus only after the layout already names
    // this item active so Tabber never renders the transient old-active/new-focus combination.
    setFocusedPanelItem(session, {userInitiated: options.userInitiated === true, deferSideSync: options.userInitiated === true});
    if (isFileExplorerItem(session)) {
      const generation = nextTabSwitchHighlightGeneration();
      scheduleTabSwitchPhaseTwo(generation, () => {
        if (activeItemForSide(side) === session) activateFileExplorerSurface(session);
      });
    }
    focusPanel(session, focusOptions);
    return;
  }
  const generation = nextTabSwitchHighlightGeneration();
  dockviewBeginTabActivationPerf(session);
  // Phase 1 (synchronous, input frame): update the layout state and flip the active-tab chrome. For an
  // active-only switch applyLayoutSlots takes Dockview's cheap pre-rendered activate path (no fromJSON)
  // and swaps the shown pane body to the target, so the highlight paints and the previous tab's content
  // never lingers under the new highlight.
  const next = emptyLayoutSlots();
  next[layoutTreeKey] = layoutSlots[layoutTreeKey];
  for (const key of layoutSlotKeys()) next[key] = paneStateForLayoutSlot(key);
  next[side].active = session;
  applyLayoutSlots(next, {focusSession: session, userInitiated: options.userInitiated === true});
  if (options.userInitiated && isTmuxSession(session)) {
    commitUserTerminalTabActivation(session, focusOptions, generation);
  } else {
    setFocusedPanelItem(session, {userInitiated: options.userInitiated === true, deferSideSync: options.userInitiated === true});
    dockviewFinishTabActivationPerf(session);
    if (options.userInitiated === true) focusPanel(session, focusOptions);
  }
}

async function selectSession(session, options = {}) {
  if (!tabLayoutManipulationAllowed() && session !== tabberItemId) {
    const slot = slotForItem(session);
    if (slot) return activatePaneTab(slot, session, options);
    return toggleTabberNormalPane(session);
  }
  if (isFileEditorItem(session)) {
    activeFile = fileItemPath(session);
    updateFileExplorerCurrentFileHighlight({yieldToInput: true});
  }
  if (layoutIsFileSurfaceItem(session)) {
    await openFileSurfacePane(session);
    scheduleFileExplorerActiveTabSync();
    return;
  }
  if (activeSessions.includes(session)) {
    if (options.userInitiated === true && isTmuxSession(session)) activatePaneTab(slotForItem(session), session, options);
    else focusPanel(session, options);
    return;
  }
  if (isTmuxSession(session) && filesOnlySlotForSession(session)) {
    await placeTmuxSession(session, options);
    return;
  }
  await activateTabInExistingPane(session, options);
}

function layoutPaneTabTraversalPositions(slots = layoutSlots) {
  return layoutLeafSlots(slots?.[layoutTreeKey])
    .flatMap(slot => paneTabs(slot, slots).map(item => ({slot, item})))
    .filter(position => position.item);
}

function renderedPaneTabTraversalPositions(slots = layoutSlots) {
  const groups = Array.from(grid?.querySelectorAll?.('.dv-groupview') || []);
  const knownSlots = new Set(layoutSlotKeys(slots));
  const seenSlots = new Set();
  const records = [];
  groups.forEach((group, index) => {
    const slot = typeof dockviewSlotForGroupElement === 'function' ? dockviewSlotForGroupElement(group) : '';
    if (!knownSlots.has(slot) || seenSlots.has(slot)) return;
    const rect = group.getBoundingClientRect?.() || {};
    const width = Number(rect.width || 0);
    const height = Number(rect.height || 0);
    if (width <= 0 && height <= 0) return;
    seenSlots.add(slot);
    records.push({
      slot,
      group,
      index,
      left: Number.isFinite(Number(rect.left)) ? Number(rect.left) : index,
      top: Number.isFinite(Number(rect.top)) ? Number(rect.top) : index,
    });
  });
  if (!records.length) return [];
  records.sort((a, b) => (a.left - b.left) || (a.top - b.top) || (a.index - b.index));
  const positions = [];
  const seenItems = new Set();
  const appendItem = (slot, item) => {
    if (!item || seenItems.has(item) || !paneTabs(slot, slots).includes(item)) return;
    seenItems.add(item);
    positions.push({slot, item});
  };
  for (const record of records) {
    const renderedTabs = Array.from(record.group.querySelectorAll?.('.dockview-pane-tab') || [])
      .map(tab => tab?.dataset?.paneTab || '')
      .filter(Boolean);
    const tabItems = renderedTabs.length ? renderedTabs : paneTabs(record.slot, slots);
    tabItems.forEach(item => appendItem(record.slot, item));
  }
  for (const position of layoutPaneTabTraversalPositions(slots)) appendItem(position.slot, position.item);
  return positions;
}

function paneTabTraversalPositions(slots = layoutSlots) {
  const rendered = renderedPaneTabTraversalPositions(slots);
  return rendered.length ? rendered : layoutPaneTabTraversalPositions(slots);
}

function adjacentPaneTabPosition(direction, options = {}) {
  const slots = options.slots || layoutSlots;
  const positions = paneTabTraversalPositions(slots);
  if (positions.length < 2) return null;
  const currentItem = String(options.item || visualActivePaneItem() || activePaneItems(slots)[0] || '');
  const currentSlot = options.slot || slotForItem(currentItem, slots);
  if (!currentItem || !currentSlot) return null;
  const index = positions.findIndex(position => position.slot === currentSlot && position.item === currentItem);
  if (index < 0) return null;
  const offset = direction < 0 ? -1 : 1;
  const nextIndex = index + offset;
  if (nextIndex < 0 || nextIndex >= positions.length) return null;
  return positions[nextIndex] || null;
}

function selectAdjacentPaneTab(direction, options = {}) {
  const target = adjacentPaneTabPosition(direction, options);
  if (!target?.item || !target.slot) return false;
  const currentItem = String(options.item || visualActivePaneItem() || '');
  if (target.item === currentItem && target.slot === (options.slot || slotForItem(currentItem))) return false;
  const activationOptions = {...options};
  delete activationOptions.item;
  delete activationOptions.slot;
  delete activationOptions.slots;
  activatePaneTab(target.slot, target.item, activationOptions);
  return true;
}

function sessionAgentKind(session) {
  const tabberView = tabberViewSessions.get(String(session || ''));
  if (tabberView?.agentKey) return visibleAgentClient(String(tabberView.agentKey).toLowerCase());
  const sourceSession = tabberView?.sourceSession || session;
  const info = transcriptMetadataState.payload.sessions?.[sourceSession];
  const agent = info?.agents?.find(item => item.transcript) || info?.agents?.[0];
  const kind = String(agent?.kind || '').toLowerCase();
  return visibleAgentClient(kind);
}

function terminalContextMenuPaneTargetForSession(session) {
  const windows = typeof tmuxSignalWindowsForSession === 'function' ? tmuxSignalWindowsForSession(session) : [];
  const activeWindows = windows.filter(window => window?.active === true);
  if (activeWindows.length === 1) return terminalContextMenuPaneTargetForWindow(activeWindows[0]);
  if (activeWindows.length > 1) return '';
  // The first terminal bind can precede the initial tmux signal snapshot. Use only an
  // unambiguous active metadata pane for that short bootstrap window; once live signals arrive,
  // they remain authoritative and replace this provisional identity.
  const info = transcriptMetadataState.payload.sessions?.[session];
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  const selectedTarget = String(info?.selected_pane?.target || info?.selected_pane?.pane_id || '').trim();
  if (selectedTarget && panes.filter(pane => String(pane?.target || pane?.pane_id || '').trim() === selectedTarget).length === 1) {
    return selectedTarget;
  }
  const activePanes = panes.filter(pane => pane?.window_active === true && pane?.active === true);
  if (activePanes.length !== 1) return '';
  return String(activePanes[0]?.target || activePanes[0]?.pane_id || '').trim();
}

function terminalContextMenuPaneTargetForWindow(windowRecord) {
  const panes = Array.isArray(windowRecord?.panes) ? windowRecord.panes : [];
  const activePanes = panes.filter(pane => pane?.active === true);
  if (activePanes.length !== 1) return '';
  return String(activePanes[0]?.target || activePanes[0]?.pane_id || '').trim();
}

function terminalContextMenuPaneTargetForContainer(container) {
  return String(container?.dataset?.terminalPaneTarget || '').trim();
}

function setTerminalContextMenuPaneTarget(container, paneTarget) {
  if (!container?.dataset) return '';
  const target = String(paneTarget || '').trim();
  if (target) container.dataset.terminalPaneTarget = target;
  else delete container.dataset.terminalPaneTarget;
  return target;
}

function terminalContextMenuCapabilityForSession(session, options = {}) {
  const info = transcriptMetadataState.payload.sessions?.[session];
  const paneTarget = String(
    typeof options.paneTarget === 'function' ? options.paneTarget() : options.paneTarget,
  ).trim();
  const matches = paneTarget && Array.isArray(info?.agents)
    ? info.agents.filter(agent => String(agent?.pane_target || agent?.pane_id || '').trim() === paneTarget)
    : [];
  const clientKind = matches.length === 1 ? String(matches[0]?.kind || '').trim().toLowerCase() : '';
  return Object.freeze({
    paneTarget,
    clientKind,
    // Only a positively identified OpenCode pane owns native selection/copy behavior. Unknown
    // identity must stay on the established YOmux path rather than accidentally bypassing it.
    preserveNativeContextMenu: clientKind === 'opencode',
  });
}

function terminalContextMenuPreservesNativeBehavior(session, container) {
  return terminalContextMenuCapabilityForSession(session, {
    paneTarget: () => terminalContextMenuPaneTargetForContainer(container),
  }).preserveNativeContextMenu;
}

function terminalWindowViewScrollCapability(session) {
  const view = tabberViewDescriptorForSession(session);
  if (!view) return null;
  const source = view.sourceSession;
  const windows = tmuxSignalWindowsForSession(source);
  const signal = windows.find(window => window.window_id === view.windowId);
  const panes = transcriptMetadataState.payload.sessions?.[source]?.panes;
  const window = signal || (!windows.length && view.windowIndex >= 0
    ? {panes: panes?.filter(pane => Number(pane.window ?? pane.window_index) === view.windowIndex)}
    : null);
  return terminalContextMenuCapabilityForSession(source, {
    paneTarget: () => terminalContextMenuPaneTargetForWindow(window),
  });
}

function terminalScrollCapability(session, container) {
  const containerTarget = terminalContextMenuPaneTargetForContainer(container);
  if (containerTarget) {
    return terminalContextMenuCapabilityForSession(session, {
      paneTarget: () => containerTarget,
    });
  }
  // A live terminal may receive the signal snapshot before its cheap DOM target handoff runs. Only
  // real terminal elements may use this narrow fallback; plain test/data objects with no identity
  // must remain fail-closed.
  if (container?.nodeType !== 1) return null;
  return terminalContextMenuCapabilityForSession(session, {
    paneTarget: () => terminalContextMenuPaneTargetForSession(session),
  });
}

function terminalScrollClientKind(session, container) {
  return terminalScrollCapability(session, container)?.clientKind || '';
}

function terminalUsesAppWheel(session, container) {
  const clientKind = terminalScrollClientKind(session, container);
  return clientKind === 'opencode' || clientKind === 'codex';
}

function terminalUsesOpenCodeAppWheel(session, container) {
  return terminalScrollClientKind(session, container) === 'opencode';
}

function terminalOpenCodeNativeShortcut(session, container, event) {
  if (!terminalUsesOpenCodeAppWheel(session, container) || event?.type !== 'keydown') return false;
  if (event.ctrlKey !== true || event.altKey !== true || event.metaKey === true || event.shiftKey === true) return false;
  const key = String(event.key || '').toLowerCase();
  const code = String(event.code || '');
  const keyCode = Number(event.keyCode || event.which);
  return code === 'KeyB' || code === 'KeyF'
    || key === 'b' || key === 'f'
    || keyCode === 66 || keyCode === 70;
}

function agentIcon(kind, options = {}) {
  const name = agentLabel(kind);
  const label = options.label || name;
  const labelAttr = label ? ` aria-label="${esc(label)}" title="${esc(label)}"` : '';
  const extraClass = String(options.className || '').trim();
  const classes = agentKind => ['agent-icon', agentKind, extraClass].filter(Boolean).join(' ');
  if (kind === 'codex') {
    return `<span class="${esc(classes('codex'))}"${labelAttr}>${codexIcon()}</span>`;
  }
  if (kind === 'claude') {
    return `<span class="${esc(classes('claude'))}"${labelAttr}>${claudeIcon()}</span>`;
  }
  if (kind === 'opencode') {
    return `<span class="${esc(classes('opencode'))}"${labelAttr}>${opencodeIcon()}</span>`;
  }
  return '';
}

function codexIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#667ef8" d="M7.3 20.8c-3.1 0-5.7-2.4-5.9-5.5-.2-2.4 1.1-4.6 3.1-5.7C4.8 5.9 7.9 3 11.8 3c3.3 0 6.2 2.2 7 5.4 2.4.7 4 2.8 4 5.4 0 3.2-2.6 5.8-5.8 5.8-.9 1.1-2.2 1.8-3.8 1.8-1.2 0-2.3-.4-3.1-1.1-.8.3-1.8.5-2.8.5z"/>
    <path fill="#fff" d="M6.4 8.2c.5-.5 1.2-.5 1.7 0l2.8 2.8c.5.5.5 1.2 0 1.7l-2.8 2.8c-.5.5-1.2.5-1.7 0s-.5-1.2 0-1.7l1.9-1.9-1.9-1.9c-.5-.5-.5-1.3 0-1.8zM13 13.2h5.1c.7 0 1.2.5 1.2 1.2s-.5 1.2-1.2 1.2H13c-.7 0-1.2-.5-1.2-1.2s.5-1.2 1.2-1.2z"/>
  </svg>`;
}

function claudeIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">
    <rect width="24" height="24" rx="5.5" fill="#cf7554"/>
    <g fill="#fff7f1">
      <path d="M11.1 2.4h1.8l1.1 7.9-2 .6-2-.6 1.1-7.9z"/>
      <path d="m17.8 4.3 1.4 1.1-4.3 6.7-2.1-1.3 5-6.5z"/>
      <path d="m21.5 10.2.3 1.8-8.2 2-1-2.3 8.9-1.5z"/>
      <path d="m20.2 16.8-1.1 1.4-6.7-4.3 1.3-2.1 6.5 5z"/>
      <path d="m13.8 21.5-1.8.3-2-8.2 2.3-1 1.5 8.9z"/>
      <path d="m6.2 19.7-1.4-1.1 4.3-6.7 2.1 1.3-5 6.5z"/>
      <path d="m2.5 13.8-.3-1.8 8.2-2 1 2.3-8.9 1.5z"/>
      <path d="m3.8 7.2 1.1-1.4 6.7 4.3-1.3 2.1-6.5-5z"/>
      <circle cx="12" cy="12" r="2.2"/>
    </g>
  </svg>`;
}

function opencodeIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="9" cy="12" r="6" fill="none" stroke="currentColor" stroke-width="2.2"/>
    <path d="M20 7.5a6 6 0 1 0 0 9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
  </svg>`;
}

function agentName(kind) {
  return kind === 'codex' ? 'Codex' : kind === 'claude' ? 'Claude' : kind === 'opencode' ? 'OpenCode' : kind === 'term' ? 'Xterm' : '';
}

function numericSessionName(session) {
  const match = String(session).match(/^[1-9]\d*$/);
  return match ? Number(match[0]) : null;
}

function sessionLabelAssignments() {
  const assigned = new Map();
  const used = new Set();
  for (const session of visibleSessions) {
    const numeric = numericSessionName(session);
    if (numeric !== null) {
      assigned.set(session, String(numeric));
      used.add(numeric);
    }
  }

  const backfill = [];
  for (let value = 9; value >= 1; value -= 1) {
    if (!used.has(value)) backfill.push(value);
  }

  let overflow = 10;
  for (const session of visibleSessions) {
    if (assigned.has(session)) continue;
    let label = backfill.length ? backfill.shift() : overflow;
    while (used.has(label)) label += 1;
    assigned.set(session, String(label));
    used.add(label);
    if (label >= overflow) overflow = label + 1;
  }
  return assigned;
}

function sessionForLabel(label) {
  const text = String(label);
  for (const [session, assignedLabel] of sessionLabelAssignments()) {
    if (assignedLabel === text) return session;
  }
  return null;
}

function sessionShortcutLabel(session) {
  const assigned = sessionLabelAssignments().get(session);
  if (assigned) return assigned;
  const numeric = numericSessionName(session);
  if (numeric !== null) return String(numeric);
  return String(session);
}

function sessionLabel(session) {
  const item = String(session || '');
  const tabberView = tabberViewSessions.get(item);
  if (tabberView?.sourceSession && tabberView.sourceSession !== item) {
    const sourceLabel = sessionLabel(tabberView.sourceSession);
    const storedLabel = String(tabberView.label || '').trim();
    const windowLabel = String(tabberView.windowName || '').trim()
      || (storedLabel.startsWith(sourceLabel) ? storedLabel.slice(sourceLabel.length).trim() : '')
      || (storedLabel.startsWith(tabberViewSessionPrefix) ? '' : storedLabel)
      || `window ${tabberView.windowIndex}`;
    const label = `${sourceLabel} ${windowLabel}`.trim();
    if (tabberView.label !== label) {
      tabberViewSessions.set(item, {...tabberView, label});
      persistTabberViewSessions();
    }
    return label;
  }
  const rename = tmuxSessionMutationCurrent;
  if (rename?.state === 'active' && rename.kind === 'rename' && rename.session === session) {
    session = rename.newName;
  }
  const numeric = numericSessionName(session);
  return numeric !== null ? String(numeric) : String(session);
}

function shortText(value, limit = 96) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
}

function shortBranch(value) {
  const text = String(value || '');
  if (text.length <= 46) return text;
  return `${text.slice(0, 18)}...${text.slice(-25)}`;
}

function linkHtml(url, label, title = '', className = '') {
  if (!url) return `<span>${esc(label)}</span>`;
  const titleAttr = title ? ` title="${esc(title)}"` : '';
  const classAttr = className ? ` class="${esc(className)}"` : '';
  return `<a href="${esc(url)}" target="_blank" rel="noreferrer noopener" draggable="false"${titleAttr}${classAttr}>${esc(label)}</a>`;
}

function pullRequestStatusLabel(pr) {
  if (!pr) return '';
  if (pr.status_label) return pr.status_label;
  if (pr.source_only) return '';
  if (pr.draft) return 'draft';
  if (pr.merged || pr.merged_at) return 'merged';
  return pr.state || '';
}

function pullRequestStatusDisplay(pr) {
  const status = pullRequestStatusLabel(pr);
  if (!status) return '';
  const lifecycle = pullRequestLifecycleStatus(pr);
  if (lifecycle.state && lifecycle.state !== 'open') return lifecycle.text;
  const key = status.toLowerCase();
  if (key === 'unknown') return '';
  if (['draft', 'closed', 'open'].includes(key)) return lifecycle.text;
  const ci = pullRequestCiStatus(pr);
  if (ci) return ci.text;
  return status.replace(/\bci\b/gi, 'CI').toUpperCase();
}

function pullRequestIsMerged(pr) {
  if (!pr) return false;
  if (pr.merged === true || pr.merged_at) return true;
  return /\bmerged\b/.test(pullRequestStatusLabel(pr).toLowerCase());
}

const PULL_REQUEST_LIFECYCLE_SPECS = Object.freeze({
  merged: Object.freeze({className: 'pr-status-merged', key: 'pr.status.merged'}),
  draft: Object.freeze({className: 'pr-status-draft', key: 'pr.status.draft'}),
  closed: Object.freeze({className: 'pr-status-closed', key: 'pr.status.closed'}),
  open: Object.freeze({className: 'pr-status-open', key: 'pr.status.open'}),
});

function pullRequestLifecycleState(pr) {
  if (!pr?.number) return '';
  if (pullRequestIsMerged(pr)) return 'merged';
  const status = pullRequestStatusLabel(pr).toLowerCase();
  if (String(pr.state || '').toLowerCase() === 'closed' || /\bclosed\b/.test(status)) return 'closed';
  if (pr.draft === true || /\bdraft\b/.test(status)) return 'draft';
  return 'open';
}

function pullRequestLifecycleStatus(pr) {
  const state = pullRequestLifecycleState(pr);
  const spec = PULL_REQUEST_LIFECYCLE_SPECS[state];
  return spec ? {state, className: spec.className, text: t(spec.key)} : {state: '', className: '', text: ''};
}

function pullRequestInlineStatusDisplay(pr) {
  const lifecycle = pullRequestLifecycleState(pr);
  if (lifecycle === 'merged') return '';
  const status = pullRequestStatusLabel(pr).trim().toLowerCase();
  if (lifecycle === 'open' && status === 'open') return '';
  return pullRequestStatusDisplay(pr);
}

function pullRequestLinkLabel(pr) {
  const status = pullRequestInlineStatusDisplay(pr);
  return `#${pr.number}${status ? ` ${status}` : ''}`;
}

const PULL_REQUEST_CI_STATUS_SPECS = Object.freeze({
  passing: Object.freeze({className: 'pr-status-passing', key: 'pr.ci.passing', fallback: 'CI passing'}),
  failing: Object.freeze({className: 'pr-status-failing', key: 'pr.ci.failing', fallback: 'CI failing'}),
  pending: Object.freeze({className: 'pr-status-pending', key: 'pr.ci.pending', fallback: 'CI pending'}),
});

function pullRequestCiState(pr) {
  if (!pr || pullRequestIsMerged(pr)) return '';
  const checks = pr.checks && typeof pr.checks === 'object' ? pr.checks : {};
  const candidates = [checks.state, checks.status_label, checks.conclusion, pr.status_label];
  for (const value of candidates) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw || raw === 'unknown' || raw === 'ci unknown') continue;
    if (/\b(failure|failing|failed|red|error|cancelled|timed_out|action_required)\b/.test(raw)) return 'failing';
    if (/\b(pending|queued|in_progress|running|waiting|requested)\b/.test(raw)) return 'pending';
    if (/\b(success|passing|passed|green)\b/.test(raw)) return 'passing';
  }
  return '';
}

function pullRequestCiStatus(pr) {
  const state = pullRequestCiState(pr);
  const spec = PULL_REQUEST_CI_STATUS_SPECS[state];
  if (!spec) return null;
  const descriptor = {key: spec.key, params: {}, fallback: spec.fallback};
  return {state, className: spec.className, descriptor, text: messageDescriptorText(descriptor)};
}

function pullRequestStatusClass(pr) {
  const lifecycle = pullRequestLifecycleStatus(pr);
  if (lifecycle.state && lifecycle.state !== 'open') return lifecycle.className;
  const ci = pullRequestCiStatus(pr);
  if (ci) return ci.className;
  return 'pr-status-unknown';
}

function pullRequestStatusBadgeHtml(session, text, statusClass, options = {}) {
  const label = String(text || '').trim();
  if (!label) return '';
  const labelHtml = options.labelHtml === undefined ? esc(label) : String(options.labelHtml || '');
  const stateClass = statusClass || 'pr-status-unknown';
  let classes;
  if (options.variant === 'meta') {
    classes = `meta-pr-status ${stateClass}`;
  } else if (options.variant === 'muted') {
    classes = 'meta-muted';
  } else {
    const extraClass = String(options.extraClass || '').trim();
    classes = metadataBadgeClasses(
      session,
      options.kind || 'status',
      ['ci-indicator', 'tab-symbol', extraClass, stateClass, 'chip-base'].filter(Boolean).join(' '),
    );
  }
  return `<span class="${esc(classes)}">${labelHtml}</span>`;
}

function pullRequestStatusIndicatorHtml(session, pr) {
  if (!pr?.number) return '';
  const lifecycle = pullRequestLifecycleStatus(pr);
  if (!['draft', 'closed'].includes(lifecycle.state)) return '';
  return pullRequestStatusBadgeHtml(session, lifecycle.text, lifecycle.className);
}

function pullRequestCiIndicatorHtml(session, pr) {
  const ci = pullRequestCiStatus(pr);
  if (!ci) return '';
  return pullRequestStatusBadgeHtml(session, 'CI', ci.className, {kind: 'ci'});
}

function pullRequestNumberIndicatorHtml(session, pr) {
  if (!pr?.number) return '';
  if (pr.provider === 'github' || pr.provider === 'gitlab') {
    const lifecycle = pullRequestLifecycleStatus(pr);
    const label = `${pr.provider === 'gitlab' ? 'MR' : 'PR'}#${pr.number}`;
    const classes = metadataBadgeClasses(session, 'pr', `ci-indicator tab-symbol pr-number-chip hosted-request-number ${lifecycle.className} chip-base`);
    return `<span class="${esc(classes)}" aria-label="${esc(`${label} ${lifecycle.text}`)}">${esc(label)}</span>`;
  }
  // No native title — the rich custom session popover already shows PR #, CI, and review state
  // (avoid a duplicate browser tooltip alongside the popover).
  const classes = pullRequestIsMerged(pr)
    ? metadataBadgeClasses(session, 'status', `ci-indicator tab-symbol pr-number-chip ${pullRequestStatusClass(pr)} chip-base`)
    : 'ci-indicator tab-symbol pr-number-chip chip-base';
  return `<span class="${esc(classes)}">#${esc(String(pr.number))}</span>`;
}

// #38: GitHub reviewDecision (APPROVED / CHANGES_REQUESTED / REVIEW_REQUIRED) per PR.
function pullRequestReviewDecision(pr) {
  return String(pr?.review_decision || '').toUpperCase();
}

function pullRequestApprovalClass(decision) {
  if (decision === 'APPROVED') return 'pr-review-approved';
  if (decision === 'CHANGES_REQUESTED') return 'pr-review-changes';
  if (decision === 'REVIEW_REQUIRED') return 'pr-review-required';
  return '';
}

function pullRequestApprovalLabel(decision) {
  if (decision === 'APPROVED') return t('pr.review.approvedShort');
  if (decision === 'CHANGES_REQUESTED') return t('pr.review.changesShort');
  if (decision === 'REVIEW_REQUIRED') return t('pr.review.reviewShort');
  return '';
}

function pullRequestApprovalIndicatorHtml(session, pr) {
  if (!pr?.number) return '';
  // No review badge once the PR is merged/closed (review state no longer actionable).
  if (['merged', 'closed'].includes(pullRequestLifecycleState(pr))) return '';
  const decision = pullRequestReviewDecision(pr);
  const cls = pullRequestApprovalClass(decision);
  if (!cls) return '';
  const label = pullRequestApprovalLabel(decision);
  // No native title — the session popover carries the review state (no duplicate tooltip).
  return pullRequestStatusBadgeHtml(session, label, cls, {kind: 'review', extraClass: 'pr-review-chip'});
}

// review status + reviewer(s) for the session popover PR row ("Approved by alice" /
// "Changes requested by bob" / "Review required"). Reuses the meta-pr-status color classes.
function pullRequestReviewInlineHtml(pr) {
  const decision = pullRequestReviewDecision(pr);
  if (!decision) return '';
  const reviewers = Array.isArray(pr?.review_reviewers) ? pr.review_reviewers : [];
  const loginsFor = state => reviewers
    .filter(reviewer => String(reviewer?.state || '').toUpperCase() === state)
    .map(reviewer => reviewer.login)
    .filter(Boolean);
  const by = logins => (logins.length ? t('pr.by', {logins: logins.join(', ')}) : '');
  if (decision === 'APPROVED') {
    const text = `${t('pr.approved')}${by(loginsFor('APPROVED'))}`;
    return pullRequestStatusBadgeHtml('', text, 'pr-status-passing', {variant: 'meta'});
  }
  if (decision === 'CHANGES_REQUESTED') {
    const text = `${t('pr.changesRequested')}${by(loginsFor('CHANGES_REQUESTED'))}`;
    return pullRequestStatusBadgeHtml('', text, 'pr-status-failing', {variant: 'meta'});
  }
  if (decision === 'REVIEW_REQUIRED') {
    return pullRequestStatusBadgeHtml('', t('pr.reviewRequired'), '', {variant: 'muted'});
  }
  return '';
}

function pullRequestLinkHtml(pr) {
  if (pr.provider === 'github' || pr.provider === 'gitlab') {
    const lifecycle = pullRequestLifecycleStatus(pr);
    const label = `${pr.provider === 'gitlab' ? 'MR' : 'PR'}#${pr.number} ${lifecycle.text}`;
    return linkHtml(pr.url, label, pr.title || '', `ci-indicator pr-number-chip hosted-request-number chip-base ${lifecycle.className}`);
  }
  return linkHtml(pr.url, pullRequestLinkLabel(pr), pr.title || pr.description || '', pullRequestStatusClass(pr));
}

function pullRequestAuthorHtml(pr) {
  const author = String(pr?.author_login || '').trim();
  return author ? `<span class="meta-muted">${esc(t('pr.authorBy', {author}))}</span>` : '';
}

function pullRequestChecksHtml(pr) {
  const ci = pullRequestCiStatus(pr);
  if (!ci) return '';
  const checks = pr?.checks && typeof pr.checks === 'object' ? pr.checks : {};
  const parts = [pullRequestStatusBadgeHtml('', ci.text, ci.className, {variant: 'meta'})];
  const checkLinks = items => (items || []).map(item => (
    item?.name ? linkHtml(item.url || '', item.name, item.state || '') : ''
  )).filter(Boolean).join(', ');
  const failing = checkLinks(checks.failing);
  const pending = checkLinks(checks.pending);
  if (failing) parts.push(`<span class="meta-muted">${esc(t('pr.checks.failing'))}: ${failing}</span>`);
  if (pending) parts.push(`<span class="meta-muted">${esc(t('pr.checks.pending'))}: ${pending}</span>`);
  if (Number.isFinite(checks.total)) parts.push(`<span class="meta-muted">${esc(t('pr.checks.count', {count: checks.total}))}</span>`);
  return metaJoin(parts);
}

function activeWindowPaneForProjectMeta(session, info) {
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  return panes.length ? terminalDisplayPane(info, session) : null;
}

function repoSummaryAsGit(repo) {
  return gitFromRepoSummary(repo);
}

function projectMetaContextOverridesPrimaryPullRequest(info, contextGit) {
  return Boolean(displayPullRequestForGit(info, contextGit)?.number);
}

function projectMetaSelection(session, info) {
  const explicitRoot = repoRootKey(sessionRepoDisplayRoot.get(session));
  const activePane = activeWindowPaneForProjectMeta(session, info);
  const activeTarget = String(activePane?.target || '');
  // The active TmuxWindow's PathObservation owns the Info Bar context. Browser-selected terminal
  // state and auto-approve status are presentation inputs only; neither may recreate a parallel
  // per-window Git owner or displace the active tmux window's canonical worktree.
  const workSummary = sessionTabWorkSummary(session, info);
  const repos = workSummary.repositories;
  const activePath = workSummary.selectedPath;
  const hasActiveTmuxTarget = Boolean(activeTarget);
  const primaryRoot = repoRootKey(workSummary.git?.root);
  const primaryRepoIndex = primaryRoot ? repos.findIndex(repo => repoRootKey(repo.root) === primaryRoot) : -1;
  let repoIndex = selectedSessionRepoIndex(session, info);
  const hasPinnedRepoSelection = selectedSessionRepoIndex(session, info) >= 0 && Boolean(sessionRepoDisplayRoot.get(session));
  if (!explicitRoot && !hasPinnedRepoSelection && hasActiveTmuxTarget && primaryRepoIndex >= 0) {
    repoIndex = primaryRepoIndex;
  } else if (!explicitRoot && !hasPinnedRepoSelection && hasActiveTmuxTarget && activePath && repos.length) {
    const activeRepoIndex = repos.findIndex(repo => repo?.root && pathIsInsideDirectory(activePath, repo.root));
    const activeRepoGit = activeRepoIndex >= 0 ? repoSummaryAsGit(repos[activeRepoIndex]) : null;
    if (activeRepoIndex >= 0 && projectMetaContextOverridesPrimaryPullRequest(info, activeRepoGit)) repoIndex = activeRepoIndex;
  }
  let selectedRepo = repoIndex >= 0 ? repos[repoIndex] : null;
  let git = selectedRepo ? repoSummaryAsGit(selectedRepo) : displayedSessionGit(session, info);
  let repoSwitchRepos = repos;
  let fullPath = selectedRepo?.cwd || selectedRepo?.root || panelFullPath(session, info);
  if (!explicitRoot && activePane && git?.root && (!activePath || !pathIsInsideDirectory(activePath, git.root))) {
    git = null;
    selectedRepo = null;
    repoIndex = -1;
    repoSwitchRepos = [];
    fullPath = activePath;
  }
  return {repos: repoSwitchRepos, repoIndex, selectedRepo, git, fullPath};
}

function panelFullPath(session, info) {
  const summary = sessionTabWorkSummary(session, info);
  const git = summary.git;
  const activePane = activeWindowPaneForProjectMeta(session, info);
  if (activePane || summary.target) return summary.selectedPath;
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  const nonHomePane = panes.find(pane => pane?.current_path && pane.current_path !== homePath && !['claude', 'codex', 'opencode'].includes(String(pane.command || '').toLowerCase()));
  if (nonHomePane?.current_path) return nonHomePane.current_path;
  if (git?.cwd) return git.cwd;
  if (git?.root) return git.root;
  if (summary.selectedPath) return summary.selectedPath;
  if (info?.selected_pane?.current_path) return info.selected_pane.current_path;
  return '';
}

function compactHomePath(path) {
  const text = String(path || '').replace(/\/+$/, '');
  const home = String(homePath || '').replace(/\/+$/, '');
  if (!text || !home) return text;
  if (text === home) return '~';
  if (text.startsWith(`${home}/`)) return `~/${text.slice(home.length + 1)}`;
  return text;
}

function projectMetaPathHtml(path) {
  const fullPath = String(path || '');
  return fullPath
    ? `<button type="button" class="meta-path meta-path-action" data-info-open-path="${esc(fullPath)}" title="${esc(fullPath)}">${esc(compactHomePath(fullPath))}</button>`
    : '';
}

function projectMetaParts(session, info, options = {}) {
  const summary = sessionWorkSummary(session, info);
  const {repos, repoIndex, selectedRepo, git, fullPath} = projectMetaSelection(session, info);
  const showingPrimaryGit = !selectedRepo || repoRootKey(git?.root) === repoRootKey(selectedRepo.root);
  const metadataParts = [];
  const fullText = options.fullText === true;
  const repoSwitchHtml = repos.length > 1 ? (() => {
    const position = Math.max(0, repoIndex) + 1;
    const switchLabel = `${position}/${repos.length}`;
    return `<span class="meta-repo-switch" aria-label="${esc(t('detail.repos.switch', {position, count: repos.length}))}">
      <button type="button" class="btn-base meta-repo-cycle" data-repo-cycle="${esc(session)}" data-repo-cycle-dir="-1" title="${esc(t('detail.repos.previous'))}" aria-label="${esc(t('detail.repos.previous'))}">&lt;</button>
      <button type="button" class="btn-base chip-base meta-repo-chip" data-repo-chip="${esc(session)}" title="${esc(t('detail.repos.more', {count: repos.length - 1}))}" aria-label="${esc(t('detail.repos.switch', {position, count: repos.length}))}">${esc(switchLabel)}</button>
      <button type="button" class="btn-base meta-repo-cycle" data-repo-cycle="${esc(session)}" data-repo-cycle-dir="1" title="${esc(t('detail.repos.next'))}" aria-label="${esc(t('detail.repos.next'))}">&gt;</button>
    </span>`;
  })() : '';
  if (!git) {
    if (fullPath) metadataParts.push(projectMetaPathHtml(fullPath));
    metadataParts.push(`<span class="meta-muted">${esc(t('git.noCheckout'))}</span>`);
    return {repoSwitchHtml, metadataParts};
  }
  const branch = git?.other_branches?.branches?.find(branch => branch.current);
  const requests = branch?.pull_requests || [];
  const pr = requests[0];
  metadataParts.push(...requests.map(pullRequestLinkHtml));
  for (const issue of branch?.github_issues || []) metadataParts.push(githubIssueLinkHtml(issue));
  for (const issue of branch?.linear || []) metadataParts.push(linearIssueHtml(issue));
  if (!requests.length && git?.github_repo?.provider) metadataParts.push(hostedRepositoryLinkHtml(git.github_repo));
  if (git.branch) metadataParts.push(`<span class="meta-branch">${esc(fullText ? git.branch : shortBranch(git.branch))}</span>`);
  if (fullPath) metadataParts.push(projectMetaPathHtml(fullPath));
  if (Number.isFinite(git.behind) && git.behind > 0) metadataParts.push(`<span class="meta-muted">${esc(t('git.behind', {count: git.behind}))}</span>`);
  if (Number.isFinite(git.ahead) && git.ahead > 0) metadataParts.push(`<span class="meta-muted">${esc(t('git.ahead', {count: git.ahead}))}</span>`);
  if (Number.isFinite(git.dirty_count)) metadataParts.push(`<span class="meta-muted">${esc(t('git.dirty', {count: git.dirty_count}))}</span>`);
  if (pr?.number) {
    const ci = pullRequestCiStatus(pr);
    if (ci) metadataParts.push(pullRequestStatusBadgeHtml('', ci.text, ci.className, {variant: 'meta'}));
  }
  const desc = pr?.title || pr?.description || (showingPrimaryGit ? summary.linearIssues.find(issue => issue.title)?.title : '');
  if (desc) {
    const descText = fullText ? String(desc || '').replace(/\s+/g, ' ').trim() : shortText(desc, 160);
    if (descText) metadataParts.push(`<span class="meta-desc">${esc(descText)}</span>`);
  }
  if (!metadataParts.length) metadataParts.push(`<span class="meta-muted">${esc(t('git.checkoutDetected'))}</span>`);
  return {repoSwitchHtml, metadataParts};
}

function projectMetaHtml(session, info, options = {}) {
  const {repoSwitchHtml, metadataParts} = projectMetaParts(session, info, options);
  return metaJoin([repoSwitchHtml, ...metadataParts]);
}

function paneInfoBarMetaParts(session, info) {
  const {repoSwitchHtml, metadataParts} = projectMetaParts(session, info, {fullText: true});
  const scrollHtml = metaJoin(metadataParts);
  return {
    controlsHtml: repoSwitchHtml,
    metadataHtml: scrollHtml
    ? `<span class="pane-info-bar-scroll-viewport"><span class="pane-info-bar-scroll-text">${scrollHtml}</span></span>`
    : '',
  };
}

function paneInfoBarMetaHtml(session, info) {
  return paneInfoBarMetaParts(session, info).metadataHtml;
}

const repoSelectorControlSelector = '[data-repo-cycle], [data-repo-chip]';

function refreshSessionRepoDisplay(session) {
  if (fileExplorerRootMode === 'sync' && fileExplorerExplicitSyncSessionTarget() === session) {
    cancelPendingFileExplorerActiveSync({invalidateOpen: false});
    scheduleFileExplorerActiveTabSync(session, {explicit: true});
  }
  updatePanelHeader(session, transcriptMetadataState.payload.sessions?.[session]);
  renderSessionButtons();
  renderPaneTabStrips();
}

function activateRepoSelectorControl(event, button, panelSession) {
  event.preventDefault();
  event.stopPropagation();
  const cycleSession = button.dataset.repoCycle;
  if (cycleSession !== undefined) {
    const session = cycleSession || panelSession;
    cycleSessionRepoDisplay(session, transcriptMetadataState.payload.sessions?.[session], button.dataset.repoCycleDir || 1);
    refreshSessionRepoDisplay(session);
    return;
  }
  const session = button.dataset.repoChip || panelSession;
  showRepoChipMenu(session, event.clientX, event.clientY);
}

// C9: popover listing every repo a session touches (focused first), each row: path, branch, dirty,
// ahead/behind. Clicking a row scopes the Finder to that repo. Reuses the shared context-menu controller.
function repoChipMenuRowHtml(repo) {
  const label = compactHomePath(repo.root || '');
  const status = [];
  if (Number.isFinite(repo.dirty_count) && repo.dirty_count > 0) status.push(`<span class="meta-muted">${esc(t('git.dirty', {count: repo.dirty_count}))}</span>`);
  if (Number.isFinite(repo.ahead) && repo.ahead > 0) status.push(`<span class="meta-muted">${esc(t('git.ahead', {count: repo.ahead}))}</span>`);
  if (Number.isFinite(repo.behind) && repo.behind > 0) status.push(`<span class="meta-muted">${esc(t('git.behind', {count: repo.behind}))}</span>`);
  const primary = repo.primary ? ' repo-chip-row-primary' : '';
  return `<button type="button" class="repo-chip-row${primary}" data-repo-chip-open="${esc(repo.root || '')}">
    <span class="repo-chip-path">${esc(label)}</span>
    <span class="repo-chip-branch meta-branch">${esc(shortBranch(repo.branch || ''))}</span>
    <span class="repo-chip-status">${status.join('')}</span>
  </button>`;
}

function showRepoChipMenu(session, x, y) {
  const info = transcriptMetadataState.payload.sessions?.[session];
  const repos = sessionRepoSummaries(info);
  if (repos.length < 2) return;
  const menu = document.createElement('div');
  menu.className = 'terminal-context-menu repo-chip-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = repos.map(repoChipMenuRowHtml).join('');
  delegate(menu, 'click', '[data-repo-chip-open]', (event, row) => {
    const root = row.dataset.repoChipOpen || '';
    repoChipContextMenu.close();
    if (!root) return;
    // Pick this repo as the Info Bar's displayed repo (the <N/M>) and refresh — same effect as
    // cycling with the < / > arrows, but jumps straight to the chosen repo.
    sessionRepoDisplayRoot.set(session, root);
    refreshSessionRepoDisplay(session);
  });
  repoChipContextMenu.open(menu, x, y);
}

function summaryAgentContextText(agent) {
  const params = {
    agent: agent?.kind || t('common.agentLabel'),
    pid: agent?.pid || '',
    status: agent?.status || '',
  };
  return t(agent?.status ? 'summary.agentDetailsWithStatus' : 'summary.agentDetails', params);
}

function summaryContextHtml(session, info, agent) {
  const lines = [];
  const pane = info?.selected_pane;
  if (agent) {
    lines.push(summaryContextLine(t('common.agentLabel'), summaryAgentContextText(agent)));
    if (agent.transcript) lines.push(summaryContextLine(t('common.transcript'), agent.transcript));
    if (agent.error && !agent.transcript) lines.push(summaryContextLine(t('common.transcript'), agent.error));
  } else {
    lines.push(summaryContextLine(t('common.agentLabel'), t('agent.notDetected')));
  }
  if (pane) {
    lines.push(summaryContextLine(t('yoagent.action.row.pane'), t('summary.paneLocation', {
      command: pane.command || 'tmux',
      target: pane.target || session,
      path: pane.current_path || '',
    })));
  }

  const summary = sessionWorkSummary(session, info);
  const git = summary.git;
  if (git) {
    lines.push(summaryContextLine(t('common.field.branch'), `${repoBranchDisplayText(git)}${git.upstream ? ` -> ${git.upstream}` : ''}`));
    if (git.root) lines.push(summaryContextLine(t('popover.repo'), git.root));
    // S7: name a linked worktree vs its parent repo so the focused path isn't mistaken for the main checkout.
    if (git.worktree) lines.push(summaryContextLine(t('popover.worktree'), worktreeDisplayText(git.worktree)));
    if (git.head) lines.push(summaryContextLine(t('info.meta.gitCommit'), git.head));
  } else {
    lines.push(summaryContextLine(t('popover.repo'), t('git.noCheckout')));
  }
  const pr = displayPullRequest(info);
  if (pr?.number) {
    const label = pullRequestLinkLabel(pr);
    lines.push(summaryContextLine(t('pref.section.github'), `${label} ${pr.title || pr.description || ''}`, pr.url, label, pullRequestStatusClass(pr)));
  }
  for (const issue of summary.linearIssues) {
    const label = `${issue.identifier}${issue.state ? ` ${issue.state}` : ''}`;
    lines.push(summaryContextLine(t('info.field.linear'), `${label} ${issue.title || ''}`, issue.url, issue.identifier));
  }
  return lines.join('');
}

function summaryContextLine(label, text, url = '', linkLabel = '', linkClass = '') {
  const value = url && linkLabel
    ? `${linkHtml(url, linkLabel, text, linkClass)} ${esc(text.replace(linkLabel, '').trim())}`
    : esc(text);
  return `<div class="summary-context-line"><span class="summary-context-label">${esc(label)}:</span> ${value}</div>`;
}

async function ensureSession(session) {
  if (readOnlyMode) return true;
  const key = String(session || '');
  const existing = ensureSessionPromises.get(key);
  if (existing) return existing;
  const promise = (async () => {
    try {
      if (tabberViewSessions.has(key) && !await ensureTabberViewSessionReady(key)) return false;
      const payload = await apiFetchJson(`/api/ensure-session?session=${encodeURIComponent(session)}`, {method: 'POST'});
      setStatusHtml(payload.created
        ? `<span class="ok">${localizedHtml('status.sessionCreatedWithAgent', {session: sessionLabel(session), agent: 'Claude'})}</span>`
        : `<span class="ok">${localizedHtml('status.sessionReady', {session: sessionLabel(session)})}</span>`);
      return true;
    } catch (error) {
      if (error?.status) {
        statusErr(esc(userMessageText(error, t('status.sessionCreateFailedDefault'))));
        return false;
      }
      statusErr(localizedHtml('status.sessionCheckFailed', {error}));
      return false;
    }
  })();
  ensureSessionPromises.set(key, promise);
  try {
    return await promise;
  } finally {
    if (ensureSessionPromises.get(key) === promise) ensureSessionPromises.delete(key);
  }
}

async function tmuxSessionExistsForReconnect(session) {
  try {
    const payload = await apiFetchJson(`/api/tmux-session-exists?session=${encodeURIComponent(session)}`, {cache: 'no-store'});
    if (payload?.exists === true) return true;
    if (payload?.exists === false) return false;
    return null;
  } catch (error) {
    if (error?.status === 404) return false;
    return null;
  }
}

// One owner for the post-mutation convergence verdict. The mutation is already committed by the
// time this runs, so a non-converged refresh must never roll it back -- but it must not be
// invisible either. Before this, a forced refresh that timed out (or that answered from a
// replacement server's pre-request cache) resolved exactly like one that observed the mutation, and
// the only way to tell them apart was to read `transcriptMetadataState.lastApply` from a console.
function noteTmuxSessionMutationMetadataConvergence(result) {
  if (result?.ok === true) {
    delete statusEl.dataset.metadataConvergence;
    return result;
  }
  // Local state for the caller and for assertions.
  statusEl.dataset.metadataConvergence = String(result?.reason || 'reconciliation_failed');
  // The release-blocking signal goes to the structured diagnostic owner, not to console. A raw
  // console warning is unowned: the strict browser gate treats every warning as a failure with no
  // identity behind it, and it duplicates the typed verdict this function already returns. As a
  // `client_failure` event the same fact is machine-readable, rendered in Logs, attributable to the
  // observation epoch and receipt barrier, and still release-blocking through
  // jsDebugFailureEvents(). A healthy mutation emits none of these.
  recordJsDebugEvent('client_failure', {
    failure: 'session_metadata_convergence',
    message: 'post-mutation session metadata did not converge',
    reason: String(result?.reason || 'reconciliation_failed'),
    stage: String(result?.stage || ''),
    epoch: String(result?.epoch || ''),
    generation: Number(result?.generation || 0),
    pendingGeneration: Number(result?.pendingGeneration || 0),
    awaitedGeneration: Number(result?.awaitedGeneration || 0),
    cause: String(result?.cause || ''),
  });
  return result;
}

function tmuxSessionMutationReconciliation(metadata, autoStatuses) {
  if (metadata.status === 'rejected') {
    return {
      ok: false,
      reason: 'reconciliation_failed',
      stage: 'session_metadata',
      cause: userMessageText(metadata.reason, String(metadata.reason?.message || metadata.reason || '')),
    };
  }
  if (autoStatuses.status === 'rejected') {
    return {
      ...(metadata.value || {}),
      ok: false,
      reason: 'reconciliation_failed',
      stage: 'auto_status',
      metadataReason: String(metadata.value?.reason || ''),
      cause: userMessageText(autoStatuses.reason, String(autoStatuses.reason?.message || autoStatuses.reason || '')),
    };
  }
  return metadata.value || {ok: false, reason: 'reconciliation_failed', stage: 'session_metadata'};
}

// Reconciliation NEVER throws. It runs after the server mutation and the local commit, so a
// rejection here is a stale view, not a failed mutation, and letting it propagate would put a
// post-commit failure on a path whose only handler rolls the mutation back.
async function refreshTmuxSessionMutationState(options = {}) {
  // Create/remove mutations are reconciled by the backend's asynchronous
  // `transcripts_changed` publication. Only an explicit rename needs the
  // short, bounded forced read because tmux can report the old and new names
  // across separate events. Keep the no-kind path forced for direct callers
  // and focused diagnostics that explicitly request reconciliation.
  const metadataPromise = options.kind && options.kind !== 'rename'
    ? Promise.resolve({ok: true, reason: 'backend_async'})
    : refreshTranscripts({force: true, refreshActivity: false});
  const [metadata, autoStatuses] = await Promise.allSettled([
    metadataPromise,
    refreshAutoStatuses({force: true, sessionFallback: false}),
  ]);
  return noteTmuxSessionMutationMetadataConvergence(tmuxSessionMutationReconciliation(metadata, autoStatuses));
}

async function runTmuxSessionMutation(kind, options, request, commit) {
  const transaction = beginTmuxSessionLifecycleMutation(kind, options);
  if (!await waitForTmuxSessionLifecycleMutationLeases(transaction)) {
    return {committed: false, superseded: true, transaction, metadata: null};
  }
  let payload;
  let requestSucceeded = false;
  let clientCommitted = false;
  let failure = null;
  try {
    payload = await request(transaction);
    requestSucceeded = true;
    if (tmuxSessionLifecycleMutationIsCurrent(transaction)) {
      commitTmuxSessionLifecycleMutation(transaction, {
        session: payload?.session || options?.session,
        newName: payload?.new_session || options?.newName,
      });
      clientCommitted = true;
      await commit(payload, transaction);
    }
  } catch (error) {
    // Only a PRE-commit failure may roll back. Past the commit there is a real session on the
    // server and in this client's model, and discarding it because a follow-up read was slow
    // would be a worse defect than the stale render it was trying to avoid.
    if (tmuxSessionLifecycleMutationIsCurrent(transaction)) {
      rollbackTmuxSessionLifecycleMutation(transaction);
      throw error;
    }
    failure = error;
  }
  const metadata = await refreshTmuxSessionMutationState({kind, payload});
  if (requestSucceeded) {
    return {
      committed: true,
      clientCommitted,
      superseded: !clientCommitted,
      transaction,
      payload,
      metadata,
      ...(failure ? {error: failure} : {}),
    };
  }
  return {committed: false, superseded: true, transaction, payload, metadata, ...(failure ? {error: failure} : {})};
}

async function createNextSession(agent, options = {}) {
  // Creation adds a conversation; a second click must not supersede the first intent.
  return withTmuxSessionCreationLease(() => createNextSessionWithLease(agent, options));
}

async function createNextSessionWithLease(agent, options = {}) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyCreateSessions'));
    return;
  }
  const agentLabel = agentName(agent) || t('common.agentLabel');
  showLayoutStatus(t('status.sessionCreating', {agent: agentLabel}));
  try {
    const dangerouslyYolo = options.dangerouslyYolo === true;
    const terminal = agent === 'term' ? String(options.terminal || '').trim() : '';
    const terminalQuery = terminal ? `&terminal=${encodeURIComponent(terminal)}` : '';
    let mutation;
    // A plan is a lifecycle identity, not a tmux name reservation. A competing creator
    // can consume that name; only the backend's explicit pre-mutation refusal permits replanning.
    for (let attempt = 0; attempt < 99; attempt += 1) {
      try {
        const plan = await apiFetchJson('/api/create-session-plan', {cache: 'no-store'});
        const reservedSession = String(plan?.session || '').trim();
        const serverGeneration = Number(plan?.generation || 0);
        if (!reservedSession || !Number.isSafeInteger(serverGeneration) || serverGeneration <= 0) {
          throw new Error('create-session plan did not provide a bounded lifecycle identity');
        }
        mutation = await runTmuxSessionMutation(
          'create',
          {session: reservedSession, serverGeneration},
          () => apiFetchJson(`/api/create-session?agent=${encodeURIComponent(agent)}&dangerously_yolo=${dangerouslyYolo ? '1' : '0'}&session=${encodeURIComponent(reservedSession)}&generation=${encodeURIComponent(String(serverGeneration))}${terminalQuery}`, {method: 'POST'}),
          async payload => {
            adoptTopologyGeneration(payload);
            markPendingTmuxSession(payload.session);
            const previousActive = activeSessions.slice();
            updateSessionList(payload.sessions || []);
            renderSessionButtons();
            renderPanels(previousActive);
            if (!tabberIsAdvanced()) await toggleTabberNormalPane(payload.session);
            else await placeTmuxSession(payload.session);
            await ensureTerminalRunning(payload.session);
          },
        );
        break;
      } catch (error) {
        if (error?.status !== 409 || error.payload?.reason_code !== 'create_session_plan_stale' || attempt === 98) throw error;
      }
    }
    if (!mutation.committed) return false;
    const payload = mutation.payload;
    renderAutoApproveButtons();
    statusOk(localizedHtml('status.sessionCreated', {
      label: sessionLabel(payload.session),
      session: payload.session,
      agent: agentName(payload.agent) || agentLabel,
    }));
  } catch (error) {
    if (error?.status) {
      statusErr(esc(userMessageText(error, t('status.sessionCreateFailedDefault'))));
      return;
    }
    statusErr(localizedHtml('status.sessionCreateFailed', {error}));
  }
}

function tmuxSessionNameError(name) {
  const text = String(name || '').trim();
  if (!text) return t('rename.error.required');
  if (text.length > 64) return t('rename.error.tooLong');
  // The server separately validates launch names in validSessionLaunchName.
  if (!/^[A-Za-z0-9_. -]+$/.test(text)) return t('rename.error.invalidChars');
  return '';
}

function rekeyMap(map, oldKey, newKey) {
  if (!map.has(oldKey) || oldKey === newKey) return;
  if (!map.has(newKey)) map.set(newKey, map.get(oldKey));
  map.delete(oldKey);
}

function rekeyMapEntries(map, replacements) {
  const entries = Array.from(replacements, ([oldKey, newKey]) => [oldKey, newKey, map.get(oldKey)])
    .filter(([oldKey, newKey, value]) => oldKey !== newKey && value !== undefined && map.has(oldKey));
  const sourceKeys = new Set(entries.map(([oldKey]) => oldKey));
  for (const [oldKey] of entries) map.delete(oldKey);
  for (const [, newKey, value] of entries) {
    if (sourceKeys.has(newKey) || !map.has(newKey)) map.set(newKey, value);
  }
}

function clearSessionEphemeralRuntimeState(session) {
  tmuxWindowNavigationRecords.delete(session);
  terminalTmuxInputStates.delete(session);
  terminalFrameRecoveryAttempts.delete(session);
  terminalMobileAccessoryStates.delete(session);
  altScreenWheelRemainder.delete(session);
  altScreenPageWheelRemainder.delete(session);
  clearAgentWindowActivityRecordsForSession(session);
  clearSessionAttentionAcknowledgementRecords(session);
}

function runSessionUiCleanup(groups, commit = null) {
  const cleanup = createLifecycleScope({onDispose: commit});
  groups.reverse().forEach((dispose, index) => cleanup.replace(index, index, dispose));
  cleanup.dispose('session-ui-retired');
}

function detachSessionUi(session) {
  runSessionUiCleanup([
    () => stopTranscriptStream(session),
    () => stopSummaryStream(session),
    () => {
      const item = terminals.get(session);
      terminals.delete(session);
      if (item) closeTerminalItem(session, item);
    },
    () => pendingPaneViewStateCaptures.delete(session),
    () => {
      const panel = panelNodes.get(session);
      panelNodes.delete(session);
      panel?.remove();
    },
    () => clearSessionEphemeralRuntimeState(session),
    () => dismissSessionToasts(session),
  ]);
}

function clearSessionUiState(session) {
  autoApproveStates.delete(session);
  paneViewState.delete(session);
  deleteUploadResultRecord(session);
  if (typeof clearWorkingAgentTransitionNotificationSession === 'function') clearWorkingAgentTransitionNotificationSession(session);
  sessionStatusRecords.delete(session);
  sessionRepoDisplayRoot.delete(session);
  tmuxStatusModes.delete(session);
  terminalAppClipboardText.delete(session);
  pasteCounters.delete(session);
  tabLastActivatedAt.delete(session);
  tabActivationOrder.delete(session);
}

function stopSessionUi(session, commit = null) {
  runSessionUiCleanup([() => detachSessionUi(session), () => clearSessionUiState(session)], commit);
}

function replaceSessionMetadataEntries(replacements) {
  if (!replacements.size) return;
  if (typeof rekeyWorkingAgentTransitionNotificationSession === 'function') {
    rekeyWorkingAgentTransitionNotificationSession(replacements);
  }
  for (const map of [
    autoApproveStates,
    sessionStatusRecords,
    sessionRepoDisplayRoot,
    tmuxStatusModes,
    terminalAppClipboardText,
    pasteCounters,
    paneViewState,
    // carry the per-pane LRU timestamp across a session rename too, or the renamed tab's
    // eviction ordering glitches (it reads as never-activated).
    tabLastActivatedAt,
    tabActivationOrder,
  ]) {
    rekeyMapEntries(map, replacements);
  }
  const payloadSessions = transcriptMetadataState.payload.sessions || {};
  const hasTranscriptSession = Array.from(replacements.keys()).some(session => Object.hasOwn(payloadSessions, session));
  const hasTranscriptOrderEntry = Array.isArray(transcriptMetadataState.payload.session_order)
    && transcriptMetadataState.payload.session_order.some(session => replacements.has(session));
  if (hasTranscriptSession || hasTranscriptOrderEntry) {
    const nextSessions = {...payloadSessions};
    const movedSessions = Array.from(replacements, ([oldSession, newSession]) => [oldSession, payloadSessions[oldSession], newSession])
      .filter(([oldSession]) => Object.hasOwn(payloadSessions, oldSession));
    for (const [oldSession] of movedSessions) delete nextSessions[oldSession];
    for (const [oldSession, metadata, newSession] of movedSessions) {
      if (replacements.has(newSession) || !Object.hasOwn(nextSessions, newSession)) nextSessions[newSession] = metadata;
    }
    setTranscriptMetadataPayload({
      ...transcriptMetadataState.payload,
      sessions: nextSessions,
      session_order: Array.isArray(transcriptMetadataState.payload.session_order)
        ? transcriptMetadataState.payload.session_order.map(item => replacements.get(item) || item)
        : transcriptMetadataState.payload.session_order,
    });
  }
}

function replaceTmuxSessionsInClient(renameEntries, nextSessions, options = {}) {
  // Detaching the old terminal clears focus; retain it for the replacement.
  const previousFocusedTerminal = focusedTerminal;
  const previousFocusedPanelItem = focusedPanelItem;
  const replacements = renameEntries instanceof Map ? new Map(renameEntries) : new Map(renameEntries || []);
  for (const [oldSession, newSession] of Array.from(replacements)) {
    if (!oldSession || !newSession || oldSession === newSession) replacements.delete(oldSession);
  }
  const roster = normalizedSessionOrder(nextSessions);
  const eligibleSessions = (roster || sessions).filter(tmuxSessionLifecycleAllowsTopologySession);
  const next = options.authoritativeRoster === true
    ? eligibleSessions
    : normalizedSessionOrder(eligibleSessions.map(item => replacements.get(item) || item)) || [];
  replaceEditorNavItems(replacements);
  runSessionUiCleanup([...replacements.keys()].map(oldSession => () => {
    clearPendingTmuxSession(oldSession);
    detachSessionUi(oldSession);
  }), () => {
    if (options.authoritativeRoster !== true) {
      for (const newSession of replacements.values()) markPendingTmuxSession(newSession);
    }
    moveUploadResultRecords(replacements);
    replaceSessionMetadataEntries(replacements);
    renameTabberSessionsInClient(replacements);
    setSessionOrder(next);
    const focusSession = previousFocusedPanelItem
      ? replacements.get(previousFocusedPanelItem) || previousFocusedPanelItem
      : replacements.values().next().value;
    focusedTerminal = replacements.get(previousFocusedTerminal) || previousFocusedTerminal;
    focusedPanelItem = replacements.get(previousFocusedPanelItem) || previousFocusedPanelItem;
    lastFocusedTmuxSession = replacements.get(lastFocusedTmuxSession) || lastFocusedTmuxSession;
    const layoutOptions = {
      focusSession,
      prune: false,
    };
    if (replacements.size === 1) {
      const [[oldSession, newSession]] = replacements;
      layoutOptions.message = localizedHtml('common.renamed', {oldName: oldSession, newName: newSession});
      layoutOptions.messageKind = 'advisory';
    }
    if (Number.isSafeInteger(options.completionGeneration) && options.completionGeneration > 0) {
      layoutOptions.completionGeneration = options.completionGeneration;
    }
    applyLayoutSlots(layoutWithReplacedItems(replacements), layoutOptions);
    for (const newSession of replacements.values()) renderUploadResult(newSession);
  });
}

function replaceTmuxSessionInClient(oldSession, newSession, nextSessions, options = {}) {
  replaceTmuxSessionsInClient(new Map([[oldSession, newSession]]), nextSessions, options);
}

function closeSessionRenameDialog() {
  if (!sessionRenameDialog) return;
  sessionRenameDialog.remove();
  sessionRenameDialog = null;
  document.removeEventListener('keydown', sessionRenameDialogKeydown, true);
}

function sessionRenameDialogKeydown(event) {
  if (event.key === 'Escape') closeSessionRenameDialog();
}

function showSessionRenameDialog(session, descriptionWindow = null, descriptionWindowId = '') {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyRenameSessions'));
    return false;
  }
  if (!isTmuxSession(session)) return false;
  closeContextMenus();
  closeAppMenus();
  closeSessionRenameDialog();
  const overlay = document.createElement('div');
  overlay.className = 'app-modal-overlay session-rename-backdrop';
  overlay.setAttribute('role', 'presentation');
  const titleName = sessionLabel(session);
  const descriptionMode = descriptionWindow !== null;
  const renameLabel = descriptionMode ? 'Rename Description' : t('common.renameTmuxSession');
  const initialValue = descriptionMode
    ? tmuxWindowDescriptionForIndex(transcriptMetadataState.payload.sessions?.[session], descriptionWindow)
    : session;
  overlay.innerHTML = `
    <form class="session-rename-dialog" role="dialog" aria-modal="true" aria-label="${esc(renameLabel)}">
      <div class="session-rename-title">${esc(descriptionMode ? renameLabel : t('common.renameNamed', {name: titleName}))}</div>
      <input class="session-rename-input" name="sessionName" value="${esc(initialValue)}" aria-label="${esc(descriptionMode ? renameLabel : t('rename.inputAria'))}" autocomplete="off">
      <div class="session-rename-error" hidden></div>
      <div class="session-rename-actions">
        <button type="button" class="session-rename-cancel">${esc(t('common.cancel'))}</button>
        <button type="submit" class="session-rename-submit">${esc(t('common.rename'))}</button>
      </div>
    </form>`;
  const form = overlay.querySelector('form');
  const input = overlay.querySelector('.session-rename-input');
  const errorNode = overlay.querySelector('.session-rename-error');
  const cancel = overlay.querySelector('.session-rename-cancel');
  const submit = overlay.querySelector('.session-rename-submit');
  const showError = message => {
    errorNode.textContent = message;
    errorNode.hidden = false;
  };
  overlay.addEventListener('pointerdown', event => {
    if (event.target === overlay) closeSessionRenameDialog();
  });
  cancel.addEventListener('click', closeSessionRenameDialog);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const nextName = input.value.trim();
    const nameError = descriptionMode ? (nextName.length > 160 ? 'Description must be 160 characters or fewer' : '') : tmuxSessionNameError(nextName);
    if (nameError) {
      showError(nameError);
      input.focus();
      return;
    }
    errorNode.hidden = true;
    submit.disabled = true;
    input.readOnly = true;
    try {
      const renameResult = descriptionMode
        ? await renameTabberDescription(session, descriptionWindow, descriptionWindowId, nextName)
        : await renameTmuxSession(session, nextName);
      if (renameResult !== true) {
        showError(renameResult?.error || t('status.renameFailedSeeStatus'));
        input.focus();
      }
    } finally {
      submit.disabled = false;
      input.readOnly = false;
    }
  });
  appOverlayRootElement().appendChild(overlay);
  sessionRenameDialog = overlay;
  document.addEventListener('keydown', sessionRenameDialogKeydown, true);
  setTimeout(() => {
    input.focus();
    input.select();
  }, 0);
  return true;
}

async function renameTmuxSession(session, proposedName) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyRenameSessions'));
    return false;
  }
  if (!isTmuxSession(session)) return false;
  if (proposedName === undefined) return showSessionRenameDialog(session);
  const rawName = proposedName;
  const newName = String(rawName || '').trim();
  const nameError = tmuxSessionNameError(newName);
  if (nameError) {
    statusErr(`${esc(nameError)}`);
    return false;
  }
  if (newName === session) {
    closeSessionRenameDialog();
    return true;
  }
  showLayoutStatus(t('status.sessionRenaming', {session: sessionLabel(session)}));
  try {
    const mutation = await runTmuxSessionMutation(
      'rename',
      {session, newName},
      async () => {
        // Paint the lifecycle owner's proposed name while transport is pending.
        // Keep the real session identity until the backend accepts the rename.
        renderPaneTabStrips();
        renderSessionButtons({force: true});
        return apiFetchJson(`/api/rename-session?session=${encodeURIComponent(session)}&new_name=${encodeURIComponent(newName)}`, {method: 'POST', lifecycleBypass: true});
      },
      async payload => {
        const renamed = payload.new_session || newName;
        adoptTopologyGeneration(payload);
        const layoutGeneration = beginLayoutMutationCompletion();
        const authoritativeRoster = Array.isArray(payload.sessions) && payload.sessions.includes(renamed);
        replaceTmuxSessionInClient(session, renamed, payload.sessions, {
          completionGeneration: layoutGeneration,
          authoritativeRoster,
        });
        await Promise.all([
          waitForLayoutMutationCompletion(layoutGeneration),
          promiseWithDeadline(ensureTerminalRunning(renamed), 5000, `terminal startup for ${renamed}`),
        ]);
        showTimedStatusNotice(t('common.renamed', {oldName: session, newName: renamed}));
        closeSessionRenameDialog();
      },
    );
    if (!mutation.committed) return false;
    const renamed = mutation.payload.new_session || newName;
    closeSessionRenameDialog();
    renderAutoApproveButtons();
    if (mutation.error) {
      const message = `${t('common.renamed', {oldName: session, newName: renamed})} — ${mutation.error.message || String(mutation.error)}`;
      showTimedStatusNotice(message);
      recordJsDebugEvent('client_failure', {
        failure: 'session_rename_client_convergence',
        message,
        reason: String(mutation.error.code || mutation.error.name || 'client_convergence_failed'),
        session,
        renamed,
      });
    } else {
      statusOk(localizedHtml('common.renamed', {oldName: session, newName: renamed}));
    }
    return true;
  } catch (error) {
    const errorText = error?.status
      ? userMessageText(error, t('status.sessionRenameFailedDefault'))
      : t('status.sessionRenameFailed', {error: error?.message || String(error)});
    statusErr(esc(errorText));
    return {error: errorText};
  } finally {
    renderPaneTabStrips();
    renderSessionButtons({force: true});
  }
}

async function killTmuxSession(session) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyKillSessions'));
    return false;
  }
  session = tabberViewDescriptorForSession(session)?.sourceSession || session;
  if (!isTmuxSession(session)) return false;
  if (!window.confirm(t('dialog.sessionKill', {session: sessionLabel(session)}))) return false;
  showLayoutStatus(t('status.sessionKilling', {session: sessionLabel(session)}));
  try {
    const mutation = await runTmuxSessionMutation(
      'kill',
      {session},
      () => apiFetchJson(`/api/kill-session?session=${encodeURIComponent(session)}`, {method: 'POST', lifecycleBypass: true}),
       async payload => {
         adoptTopologyGeneration(payload);
         const previousActive = activeSessions.slice();
        clearPendingTmuxSession(session);
        stopSessionUi(session, () => {
          const sessionsChanged = updateSessionList(payload.sessions || []);
          updateDocumentTitle();
          renderSessionButtons();
          renderPanels(previousActive);
          if (sessionsChanged) renderPaneTabStrips();
        });
      },
    );
    if (!mutation.committed) return false;
    renderAutoApproveButtons();
    statusOk(localizedHtml('status.sessionKilled', {session: sessionLabel(session)}));
    return true;
  } catch (error) {
    if (error?.status) {
      statusErr(esc(userMessageText(error, t('status.sessionKillFailedDefault'))));
      return false;
    }
    statusErr(localizedHtml('status.sessionKillFailed', {error}));
    return false;
  }
}

async function killTmuxWindow(session, windowRecord) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyKillSessions'));
    return false;
  }
  const windowId = String(windowRecord?.windowId || '');
  const windowName = String(windowRecord?.name || '').trim();
  if (!isTmuxSession(session) || !/^@[0-9]+$/.test(windowId) || !windowName) return false;
  const sessionName = sessionLabel(session) || session;
  if (!window.confirm(localizedLabel('status.tmux.windowKill.confirm', "Kill {window} in tmux session '{session}'?", {window: windowName, session: sessionName}))) return false;
  showLayoutStatus(localizedLabel('status.tmux.windowKill.pending', "Killing {window} in tmux session '{session}'", {window: windowName, session: sessionName}));
  let payload;
  try {
    payload = await apiFetchJson(
      `/api/kill-window?session=${encodeURIComponent(session)}&window_id=${encodeURIComponent(windowId)}`,
      {method: 'POST', lifecycleBypass: true},
    );
  } catch (error) {
    if (error?.status === 409) {
      void refreshTranscripts({force: true, refreshActivity: false});
      refreshTabberPanels({reorder: true});
    }
    statusErr(esc(userMessageText(error, localizedLabel('status.tmux.windowKill.failed', "Could not kill {window} in tmux session '{session}'", {window: windowName, session: sessionName}))));
    return false;
  }
  adoptTopologyGeneration(payload);
  try {
    await refreshTranscripts({force: true, refreshActivity: false});
  } catch (error) {
    recordJsDebugEvent('client_failure', {
      failure: 'tmux_window_kill_metadata_refresh',
      message: error?.message || String(error),
      session,
      windowId,
    });
  }
  renderSessionButtons({force: true});
  renderPaneTabStrips();
  refreshTabberPanels({reorder: true});
  statusOk(localizedLabel('status.tmux.windowKill.success', "Killed {window} in tmux session '{session}'", {window: windowName, session: sessionName}));
  return true;
}

function focusPanel(session, options = {}) {
  const panel = document.getElementById(panelDomId(session));
  if (!panel) return;
  if (options.userInitiated === true) {
    dismissSessionToasts(session);
    acknowledgeNotificationTarget(session);
  }
  if (options.scrollIntoView === true) {
    panel.scrollIntoView({block: 'nearest', inline: 'nearest'});
  }
  if (isFileEditorItem(session)) {
    focusedTerminal = null;
    setFocusedPanelItem(session, {userInitiated: options.userInitiated === true});
    if (autoFocusCanFollowCursor() || options.userInitiated === true || options.focusContent === true) {
      requestFileEditorPanelFocus(session, {explicit: options.userInitiated === true || options.focusContent === true});
      focusFileEditorPanelIfReady(panel, session);
    }
    return;
  }
  if (isVirtualItem(session)) {
    focusedTerminal = null;
    setFocusedPanelItem(session, {userInitiated: options.userInitiated === true});
    if (options.userInitiated === true || options.focusContent === true) {
      const content = panel.querySelector('[role="tree"], input, textarea, [tabindex="0"]') || panel;
      if (!content.hasAttribute('tabindex')) content.tabIndex = -1;
      content.focus({preventScroll: true});
    }
    return;
  }
  if (options.focusContent !== true || !document.getElementById(`terminal-pane-${session}`)?.classList.contains(CLS.active)) {
    activateTab(session, 'terminal', options);
  }
  if (options.focusContent === true) {
    setFocusedTerminal(session);
    focusTerminalDom(session);
  }
}

function terminalFitMetricKey(value, scale = 1000) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number * scale) / scale;
}

function terminalFitSignature(size) {
  if (!size) return '';
  return [
    Math.round(Number(size.contentWidth) || 0),
    Math.round(Number(size.contentHeight) || 0),
    terminalFitMetricKey(size.cellWidth),
    terminalFitMetricKey(size.cellHeight),
    size.cols,
    size.rows,
    terminalFitMetricKey(terminalFontSize),
    terminalFontFamily,
  ].join(':');
}

function terminalFitIsUnchanged(item, size) {
  if (!item?.term || !size) return false;
  return item.lastFitSignature === terminalFitSignature(size)
    && item.term.cols === size.cols
    && item.term.rows === size.rows;
}

function terminalCanPublishRemoteSize() {
  return document.visibilityState !== 'hidden';
}

let lastTerminalResizeAuthoritySignature = '';
let lastTerminalResizeAuthoritySessions = new Set();
let lastTerminalResizeAuthorityFocused = '';
let terminalResizeAuthorityHandlersInstalled = false;
let terminalResizeAuthorityFrame = 0;
let terminalResizeAuthoritySettleTimer = 0;
let terminalAppearanceForceClaim = false;

function clearTerminalResizeAuthorityFocus() {
  lastTerminalResizeAuthorityFocused = '';
}

function scheduleVisibleTerminalResizeAuthority(reason = 'activation') {
  terminalAppearanceForceClaim ||= reason === 'focus' || reason === 'refresh';
  if (terminalResizeAuthorityFrame) return;
  // Browser focus and Dockview activation from one interaction share a claim.
  // Finder generations must not cancel this ownership transition.
  terminalResizeAuthorityFrame = requestAnimationFrame(() => {
    terminalResizeAuthorityFrame = requestAnimationFrame(() => {
      terminalResizeAuthorityFrame = 0;
      claimVisibleTerminalResizeAuthority('interaction', {force: terminalAppearanceForceClaim});
      terminalAppearanceForceClaim = false;
    });
  });
}

function scheduleSettledTerminalResizeAuthority() {
  if (terminalResizeAuthoritySettleTimer) clearTimeout(terminalResizeAuthoritySettleTimer);
  terminalResizeAuthoritySettleTimer = setTimeout(() => {
    terminalResizeAuthoritySettleTimer = 0;
    for (const {session} of visibleTerminalResizeAuthorityEntries()) fitTerminal(session, {force: true});
  }, nativeAppViewportSettleDelayMs);
}

function terminalFocusWindowId(session) {
  return String(tabberViewSessions.get(session)?.windowId
    || activeTmuxSignalWindowForSession(session)?.window_id || '');
}

function visibleTerminalResizeAuthorityEntries() {
  if (!terminalCanPublishRemoteSize()) return [];
  return activeSessions
    .filter(isTmuxSession)
    .map(session => ({session, item: terminals.get(session), windowId: terminalFocusWindowId(session)}))
    .filter(entry => entry.item?.term && terminalIsVisible(entry.session, entry.item.container));
}

function terminalResizeAuthoritySignature(entries) {
  return entries
    .map(({session}) => session)
    .join('|');
}

function claimVisibleTerminalResizeAuthority(reason = '', options = {}) {
  const entries = visibleTerminalResizeAuthorityEntries();
  const signature = terminalResizeAuthoritySignature(entries);
  const focused = entries.some(entry => entry.session === focusedPanelItem) ? focusedPanelItem : lastTerminalResizeAuthorityFocused;
  if (options.force !== true && signature === lastTerminalResizeAuthoritySignature && focused === lastTerminalResizeAuthorityFocused) return;
  const claim = options.force === true || entries.some(entry => !lastTerminalResizeAuthoritySessions.has(entry.session))
    || Boolean(focused && focused !== lastTerminalResizeAuthorityFocused);
  lastTerminalResizeAuthoritySignature = signature;
  lastTerminalResizeAuthoritySessions = new Set(entries.map(entry => entry.session));
  lastTerminalResizeAuthorityFocused = entries.length ? focused : '';
  if (!claim) return;
  const windows = new Map();
  for (const entry of entries) {
    const key = entry.windowId || entry.session;
    if (!windows.has(key) || entry.session === focusedPanelItem) windows.set(key, entry);
  }
  for (const {session} of windows.values()) {
    fitTerminal(session, {claim: true});
  }
}

function installTerminalResizeAuthorityHandlers() {
  if (terminalResizeAuthorityHandlersInstalled) return;
  terminalResizeAuthorityHandlersInstalled = true;
  window.addEventListener('focus', () => scheduleVisibleTerminalResizeAuthority('focus'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleVisibleTerminalResizeAuthority('focus');
  });
}

function fitTerminal(session, options = {}) {
  const item = terminals.get(session);
  if (!item || !item.term || !item.container) return;
  if (!terminalIsVisible(session, item.container)) return;
  const size = estimateTerminalSize(item.container, item.term);
  const signature = terminalFitSignature(size);
  const claim = options.claim === true;
  const unchanged = terminalFitIsUnchanged(item, size);
  if (options.force !== true && !claim && unchanged) return;
  item.lastFitSignature = signature;
  const changed = item.term.cols !== size.cols || item.term.rows !== size.rows;
  if (changed) item.term.resize(size.cols, size.rows);
  if (claim) sendRemoteResize(session, {activate: true});
  else if (changed) scheduleRemoteResize(session);
  // A remote ownership claim renews tmux's foreground client even when the browser's
  // measured viewport moved by a pixel. Repainting xterm is only needed when its cell grid changed.
  if (claim ? changed : (!unchanged || options.force === true)) refreshTerminal(session);
}

function sendRemoteResize(session, options = {}) {
  if (!terminalCanPublishRemoteSize()) return false;
  const item = terminals.get(session);
  if (!item?.term) return false;
  if (!readOnlyMode && options.activate === true) item.pendingAppearanceClaim = true;
  if (item.socket?.readyState !== WebSocket.OPEN) return false;
  const claim = !readOnlyMode && item.pendingAppearanceClaim === true;
  const message = {type: 'resize', cols: item.term.cols, rows: item.term.rows, foreground: true, focus_claim: claim};
  if (claim) {
    message.activate = true;
    message.appearance = terminalFocusAppearance(session);
  }
  if (!readOnlyMode && !claim && item.resizeOwner) message.owner = item.resizeOwner;
  if (browserClientId) message.client = browserClientId;
  if (item.resizeTimer) {
    clearTimeout(item.resizeTimer);
    tmuxSessionLifecycleReleaseTimer(item.sessionLifecycleToken, item.resizeTimer);
    item.resizeTimer = null;
  }
  item.socket.send(JSON.stringify(message));
  item.pendingAppearanceClaim = false;
  item.remoteResizePending = false;
  return true;
}

function scheduleRemoteResize(session, delay = remoteResizeDelayMs, options = {}) {
  const item = terminals.get(session);
  if (!item) return;
  const lifecycleToken = item.sessionLifecycleToken;
  if (item.resizeTimer) {
    clearTimeout(item.resizeTimer);
    tmuxSessionLifecycleReleaseTimer(lifecycleToken, item.resizeTimer);
  }
  if (!terminalCanPublishRemoteSize()) {
    item.remoteResizePending = true;
    item.resizeTimer = null;
    return;
  }
  item.resizeTimer = setTimeout(() => {
    tmuxSessionLifecycleReleaseTimer(lifecycleToken, item.resizeTimer);
    item.resizeTimer = null;
    if (terminals.get(session) !== item || !tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return;
    sendRemoteResize(session, options);
  }, delay);
  tmuxSessionLifecycleOwnTimer(lifecycleToken, item.resizeTimer);
}


function refreshTerminal(session, options = {}) {
  const item = terminals.get(session);
  if (!item?.term) return;
  if (item.refreshPending) {
    item.refreshVisibleOnly = item.refreshVisibleOnly && options.visibleOnly === true;
    if (options.afterParse) item.refreshAfterParse.push(options.afterParse);
    else return;
  } else {
    item.refreshPending = true;
    item.refreshVisibleOnly = options.visibleOnly === true;
    item.refreshAfterParse = options.afterParse ? [options.afterParse] : [];
  }
  // Activation must fence output queued since an earlier fit requested a refresh.
  // Superseding that fence keeps all subscribers on one final viewport repaint.
  const generation = item.refreshParseGeneration = (item.refreshParseGeneration || 0) + 1;
  const parsed = () => {
    if (terminals.get(session) !== item || item.refreshParseGeneration !== generation) return;
    const callbacks = item.refreshAfterParse;
    item.refreshAfterParse = [];
    // A request after this fence needs a new fence for any newly queued output.
    // Keeping the parsing owner alive until paint strands late subscribers.
    item.refreshPending = false;
    if (item.refreshVisibleOnly && !terminalIsVisible(session, item.container, {measure: false})) {
      return;
    }
    for (const callback of callbacks) callback();
    // xterm already owns an animation-frame renderer; another frame here delays activation.
    // Fit and activation subscribers can join that queued repaint after parsing has settled.
    if (!item.refreshViewportFrame || item.refreshViewportRows !== item.term.rows) {
      item.refreshViewportRows = item.term.rows;
      item.term.refresh(0, Math.max(0, item.term.rows - 1));
      if (!item.refreshViewportFrame) {
        item.refreshViewportFrame = requestAnimationFrame(() => {
          if (terminals.get(session) !== item) return;
          item.refreshViewportFrame = 0;
        });
      }
    }
    scheduleTerminalReferenceUnderlineRepaint(session);
    syncTerminalAttentionHighlight(session);
  };
  // One parse fence and viewport refresh serve fit, activation, and paint completion.
  if (item.pendingTerminalWrites === 0) parsed();
  else if (typeof item.term.write === 'function') item.term.write('', parsed);
  else parsed();
}

function terminalIsVisible(session, container, options = {}) {
  if (!container) return false;
  const pane = document.getElementById(`terminal-pane-${session}`);
  // Refresh does not need dimensions: xterm owns rendering and fit/recovery own
  // physical geometry. A parse callback may run inside the activation handler.
  if (options.measure === false) {
    return Boolean(pane?.classList.contains(CLS.active)
      && container.isConnected !== false && itemIsActivePaneTab(session));
  }
  return Boolean(
    pane?.classList.contains(CLS.active)
    && container.clientWidth > 40
    && container.clientHeight > 40
  );
}

const terminalAttentionQuestionRowClass = 'terminal-attention-question-row';
const terminalAttentionQuestionOverlayClass = 'terminal-attention-question-overlay';

function terminalAttentionRawText(value) {
  return String(value || '').replace(/\u00a0/g, ' ');
}

function terminalAttentionQuestionChromeHintText(value) {
  const text = singleLineText(value).replace(/^[>❯$#\s]+/, '').trim();
  return /^[?？]\s+for\s+(?:shortcuts|help|commands)\b/i.test(text);
}

function terminalAttentionQuestionTexts(session) {
  const state = sessionState(session, transcriptMetadataState.payload.sessions?.[session]);
  if (![STATE_KEY.needsInput, STATE_KEY.needsApproval].includes(String(state?.key || '')) || state?.attention === false) return [];
  const payload = autoApproveStates.get(session) || {};
  const candidates = [
    payload.display?.question_text,
    payload.screen?.question_text,
    payload.prompt?.question_text,
    payload.screen?.text,
    payload.prompt?.text,
    payload.prompt?.rule_input_text,
    payload.prompt?.command,
  ];
  for (const agentWindow of Array.isArray(payload.agent_windows) ? payload.agent_windows : []) {
    candidates.push(
      agentWindow?.question_text,
      agentWindow?.screen_text,
      agentWindow?.display?.question_text,
      agentWindow?.screen?.question_text,
      agentWindow?.screen?.text,
    );
  }
  candidates.push(state.reason);
  const seen = new Set();
  const texts = [];
  for (const candidate of candidates) {
    const text = singleLineText(candidate);
    if (!text || terminalAttentionQuestionChromeHintText(text) || seen.has(text)) continue;
    seen.add(text);
    texts.push(text);
  }
  return texts;
}

function terminalAttentionRowTexts(item) {
  const rows = Array.from(item?.container?.querySelector?.('.xterm-rows')?.children || [])
    .map((row, index) => {
      const rawText = terminalAttentionRawText(row?.textContent || '');
      return {index, row, rawText, text: singleLineText(rawText)};
    })
    .filter(record => record.text);
  if (rows.length) return rows;
  const buffer = item?.term?.buffer?.active;
  const bufferLength = Number(buffer?.length);
  if (!Number.isFinite(bufferLength) || typeof buffer?.getLine !== 'function') return [];
  const visibleRows = Math.max(1, Number(item.term.rows || 0));
  const start = Math.max(0, Number(buffer.viewportY || 0));
  const end = Math.min(bufferLength, start + visibleRows);
  const records = [];
  for (let lineIndex = start; lineIndex < end; lineIndex += 1) {
    const line = buffer.getLine(lineIndex);
    const rawText = terminalAttentionRawText(typeof line?.translateToString === 'function' ? line.translateToString(true) : '');
    const text = singleLineText(rawText);
    if (text) records.push({index: lineIndex - start, row: null, rawText, text});
  }
  return records;
}

function terminalAttentionNormalizeMappedText(rawText, rawMap = []) {
  const raw = terminalAttentionRawText(rawText);
  let text = '';
  const map = [];
  let hasPendingSpace = false;
  let pendingSpaceSource = null;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (/\s/.test(char)) {
      if (text && !hasPendingSpace) {
        hasPendingSpace = true;
        pendingSpaceSource = rawMap[index] || null;
      }
      continue;
    }
    if (hasPendingSpace && text) {
      text += ' ';
      map.push(pendingSpaceSource);
      hasPendingSpace = false;
      pendingSpaceSource = null;
    }
    text += char;
    map.push(rawMap[index] || null);
  }
  return {text, map};
}

function terminalAttentionJoinedContext(rows, separator = '') {
  let rawText = '';
  const rawMap = [];
  rows.forEach((record, rowIndex) => {
    if (rowIndex > 0 && separator) {
      for (let index = 0; index < separator.length; index += 1) {
        rawText += separator[index];
        rawMap.push(null);
      }
    }
    const rowText = terminalAttentionRawText(record?.rawText || record?.text || '');
    for (let index = 0; index < rowText.length; index += 1) {
      rawText += rowText[index];
      rawMap.push({record, column: index});
    }
  });
  return terminalAttentionNormalizeMappedText(rawText, rawMap);
}

function terminalAttentionRowsLikelyWrapped(previous, item) {
  const rawText = terminalAttentionRawText(previous?.rawText || previous?.text || '').replace(/\s+$/g, '');
  if (!rawText) return false;
  if (/[A-Za-z0-9)]-$/.test(rawText)) return true;
  const cols = Math.floor(Number(item?.term?.cols || 0));
  return cols > 0 && rawText.length >= Math.max(1, cols - 2);
}

function terminalAttentionSegmentsForRange(context, start, length, highlightText) {
  const end = start + length;
  const segments = [];
  for (let index = start; index < end; index += 1) {
    const source = context.map[index];
    if (!source?.record) continue;
    let segment = segments.find(item => item.record === source.record);
    if (!segment) {
      segment = {
        record: source.record,
        highlightStart: source.column,
        highlightEnd: source.column + 1,
      };
      segments.push(segment);
    } else {
      segment.highlightStart = Math.min(segment.highlightStart, source.column);
      segment.highlightEnd = Math.max(segment.highlightEnd, source.column + 1);
    }
  }
  return segments
    .sort((a, b) => Number(a.record.index || 0) - Number(b.record.index || 0))
    .map(segment => ({
      ...segment.record,
      highlightStart: Math.max(0, segment.highlightStart),
      highlightLength: Math.max(1, segment.highlightEnd - segment.highlightStart),
      highlightText,
    }));
}

function terminalAttentionCharIsAlphaNumeric(char) {
  return /[A-Za-z0-9]/.test(String(char || ''));
}

function terminalAttentionDotIsSentenceBoundary(source, index) {
  return !(
    terminalAttentionCharIsAlphaNumeric(source[index - 1])
    && terminalAttentionCharIsAlphaNumeric(source[index + 1])
  );
}

function terminalAttentionCharIsQuestionSentenceBoundary(source, index) {
  const char = source[index];
  if (char === '.') return terminalAttentionDotIsSentenceBoundary(source, index);
  return /[!?？|│—–]/.test(char);
}

function terminalAttentionCharIsHardQuestionSentenceBoundary(source, index) {
  const char = source[index];
  if (char === '.') return terminalAttentionDotIsSentenceBoundary(source, index);
  return /[!?？|│]/.test(char);
}

function terminalAttentionDashContinuesNoteSentence(source, index) {
  let sentenceStart = 0;
  for (let scan = index - 1; scan >= 0; scan -= 1) {
    if (terminalAttentionCharIsHardQuestionSentenceBoundary(source, scan)) {
      sentenceStart = scan + 1;
      break;
    }
  }
  return /^Note:\s+\S/i.test(source.slice(sentenceStart, index).trimStart());
}

function terminalAttentionSkipPromptPrefix(source, start) {
  let index = Math.max(0, Number(start) || 0);
  while (/\s/.test(source[index] || '')) index += 1;
  while (/[>❯]/.test(source[index] || '')) {
    index += 1;
    while (/\s/.test(source[index] || '')) index += 1;
  }
  if (/[$#]/.test(source[index] || '') && /\s/.test(source[index + 1] || '')) {
    index += 1;
    while (/\s/.test(source[index] || '')) index += 1;
  }
  return index;
}

function terminalAttentionQuestionSentenceStart(source, questionIndex) {
  let start = 0;
  for (let index = questionIndex - 1; index >= 0; index -= 1) {
    if (terminalAttentionCharIsQuestionSentenceBoundary(source, index)) {
      if (/[—–]/.test(source[index] || '') && terminalAttentionDashContinuesNoteSentence(source, index)) continue;
      start = index + 1;
      break;
    }
  }
  return terminalAttentionSkipPromptPrefix(source, start);
}

function terminalAttentionQuestionSentenceRanges(text) {
  const source = singleLineText(text);
  if (!source || !/[?？]/.test(source)) return [];
  const ranges = [];
  for (let questionIndex = 0; questionIndex < source.length; questionIndex += 1) {
    if (!/[?？]/.test(source[questionIndex])) continue;
    const end = questionIndex + 1;
    const start = terminalAttentionQuestionSentenceStart(source, questionIndex);
    const rawSentence = source.slice(start, end);
    const trimOffset = rawSentence.length - rawSentence.trimStart().length;
    const sentence = rawSentence.trim();
    if (terminalAttentionQuestionChromeHintText(sentence)) continue;
    const content = sentence.replace(/[?？]/g, '').replace(/^[>❯$#\s]+/, '').trim();
    if (content) {
      ranges.push({
        start: start + trimOffset,
        length: sentence.length,
        text: sentence,
      });
    }
  }
  return ranges;
}

function terminalAttentionContainingQuestionRange(context, start, length) {
  const matchStart = Math.max(0, Number(start) || 0);
  const matchEnd = matchStart + Math.max(0, Number(length) || 0);
  return terminalAttentionQuestionSentenceRanges(context?.text || '')
    .filter(range => range.start <= matchStart && range.start + range.length >= matchEnd)
    .sort((left, right) => left.length - right.length)[0] || null;
}

function terminalAttentionShouldExpandQuestionFragment(item, rows, context, start) {
  const source = context?.map?.[start];
  if (!source?.record || Number(source.column || 0) !== 0) return false;
  const rowIndex = rows.findIndex(record => record === source.record);
  if (rowIndex <= 0) return false;
  return terminalAttentionRowsLikelyWrapped(rows[rowIndex - 1], item);
}

function terminalAttentionQuestionRangeStartsOnMatchRow(context, range, start) {
  const rangeSource = context?.map?.[range?.start];
  const matchSource = context?.map?.[start];
  return Boolean(rangeSource?.record && rangeSource.record === matchSource?.record);
}

function terminalAttentionQuestionRangeHasNoteLead(context, range, start) {
  if (!context || !range || range.start >= start) return false;
  const lead = String(context.text || '').slice(range.start, start);
  return /^Note:\s+\S/i.test(lead.trimStart()) && /[—–]\s*$/.test(lead);
}

function terminalAttentionQuestionCandidateTexts(questionTexts) {
  const seen = new Set();
  const candidates = [];
  const add = value => {
    const text = singleLineText(value);
    if (!text || terminalAttentionQuestionChromeHintText(text) || seen.has(text)) return;
    seen.add(text);
    candidates.push(text);
  };
  for (const candidate of questionTexts) {
    const text = singleLineText(candidate);
    for (const range of terminalAttentionQuestionSentenceRanges(text)) add(range.text);
    add(text);
  }
  return candidates;
}

function terminalAttentionSingleRowSpan(record, candidate) {
  const needle = singleLineText(candidate);
  if (!needle) return null;
  const rawText = terminalAttentionRawText(record?.rawText || record?.text || '');
  const directStart = rawText.indexOf(needle);
  if (directStart >= 0) return {highlightStart: directStart, highlightLength: needle.length, highlightText: needle};
  const normalized = singleLineText(rawText);
  const normalizedStart = normalized.indexOf(needle);
  if (normalizedStart >= 0) {
    const leading = rawText.match(/^\s*/)?.[0]?.length || 0;
    return {highlightStart: leading + normalizedStart, highlightLength: needle.length, highlightText: needle};
  }
  if (normalized.length >= 8 && needle.includes(normalized)) {
    const leading = rawText.match(/^\s*/)?.[0]?.length || 0;
    return {highlightStart: leading, highlightLength: normalized.length, highlightText: normalized};
  }
  return null;
}

function terminalAttentionSpanSegments(item, rows, candidate) {
  const needle = singleLineText(candidate);
  if (!needle) return [];
  for (const separator of ['', ' ']) {
    const context = terminalAttentionJoinedContext(rows, separator);
    // A terminal viewport can retain an earlier copy of the same prompt. The active prompt is the
    // latest matching sentence, not the first one left in scrollback above it.
    const start = context.text.lastIndexOf(needle);
    if (start < 0) continue;
    const containingRange = terminalAttentionContainingQuestionRange(context, start, needle.length);
    const expandsWrappedFragment = terminalAttentionShouldExpandQuestionFragment(item, rows, context, start);
    const expandsNoteLead = terminalAttentionQuestionRangeHasNoteLead(context, containingRange, start);
    const mayExpandRange = containingRange && (
      terminalAttentionQuestionRangeStartsOnMatchRow(context, containingRange, start)
      || expandsWrappedFragment
      || expandsNoteLead
    );
    const expandsRange = containingRange && (
      containingRange.start < start
      || containingRange.length > needle.length
      || expandsWrappedFragment
      || expandsNoteLead
    );
    const range = containingRange && mayExpandRange && expandsRange ? containingRange : null;
    const highlightStart = range?.start ?? start;
    const highlightLength = range?.length ?? needle.length;
    const highlightText = range?.text ?? needle;
    const segments = terminalAttentionSegmentsForRange(context, highlightStart, highlightLength, highlightText);
    if (segments.length) return segments;
  }
  for (const record of rows) {
    const span = terminalAttentionSingleRowSpan(record, candidate);
    if (span) return [{...record, ...span}];
  }
  return [];
}

function terminalAttentionQuestionSegments(item, questionTexts = []) {
  const rows = terminalAttentionRowTexts(item);
  if (!rows.length) return [];
  const candidates = terminalAttentionQuestionCandidateTexts(questionTexts);
  for (const candidate of candidates) {
    const segments = terminalAttentionSpanSegments(item, rows, candidate);
    if (segments.length) return segments;
  }
  return [];
}

function terminalAttentionQuestionRow(item, questionTexts = []) {
  const segments = terminalAttentionQuestionSegments(item, questionTexts);
  if (!segments.length) return null;
  return {...segments[0], segments};
}

function terminalAttentionOverlay(session, item, index = 0) {
  if (!item?.container) return null;
  const overlay = document.createElement('div');
  overlay.className = terminalAttentionQuestionOverlayClass;
  overlay.dataset.session = String(session);
  overlay.dataset.attentionIndex = String(index);
  item.container.appendChild(overlay);
  return overlay;
}

function clearTerminalAttentionHighlight(session, item = terminals.get(session)) {
  const container = item?.container;
  if (!container) return;
  for (const row of container.querySelectorAll?.(`.${terminalAttentionQuestionRowClass}`) || []) {
    row.classList.remove(terminalAttentionQuestionRowClass);
  }
  for (const overlay of container.querySelectorAll?.(`.${terminalAttentionQuestionOverlayClass}[data-session="${cssEscape(session)}"]`) || []) {
    overlay.remove();
  }
}

function placeTerminalAttentionOverlay(session, item, record, index = 0) {
  const overlay = terminalAttentionOverlay(session, item, index);
  if (!overlay) return;
  const containerRect = item.container.getBoundingClientRect?.() || {};
  const rowRect = record.row?.getBoundingClientRect?.();
  const screenRect = terminalScreenElement(item.container)?.getBoundingClientRect?.() || containerRect;
  const cell = terminalCellDimensions(item.term, item.container);
  const cellWidth = Math.max(1, Number(cell.width || 0) || 0);
  const top = rowRect?.height
    ? rowRect.top - Number(containerRect.top || 0)
    : Number(screenRect.top || 0) - Number(containerRect.top || 0) + Math.max(0, Number(record.index || 0)) * Math.max(1, Number(cell.height || 0));
  const height = rowRect?.height || Math.max(1, Number(cell.height || 0));
  const leftBase = Number((rowRect || screenRect)?.left || 0) - Number(containerRect.left || 0);
  const start = Math.max(0, Number(record.highlightStart || 0));
  const length = Math.max(1, Number(record.highlightLength || singleLineText(record.text).length || 1));
  const left = Math.max(0, leftBase + start * cellWidth);
  const maxWidth = Math.max(cellWidth, Number(containerRect.width || 0) - left);
  const width = Math.max(cellWidth, Math.min(maxWidth, length * cellWidth));
  overlay.style.top = `${Math.max(0, top)}px`;
  overlay.style.height = `${height}px`;
  overlay.style.left = `${left}px`;
  overlay.style.width = `${width}px`;
  overlay.title = record.highlightText || record.text;
}

function syncTerminalAttentionHighlight(session) {
  const perf = clientPerfStart('terminalAttentionScan');
  try {
    return syncTerminalAttentionHighlightMeasured(session);
  } finally {
    const item = terminals.get(session);
    clientPerfEnd(perf, {rows: Math.max(0, Number(item?.term?.rows || 0))});
  }
}

function syncTerminalAttentionHighlightMeasured(session) {
  const item = terminals.get(session);
  if (!item?.container || !item?.term) return false;
  clearTerminalAttentionHighlight(session, item);
  const texts = terminalAttentionQuestionTexts(session);
  if (!texts.length) return false;
  const record = terminalAttentionQuestionRow(item, texts);
  if (!record) return false;
  const segments = Array.isArray(record.segments) && record.segments.length ? record.segments : [record];
  segments.forEach((segment, index) => {
    segment.row?.classList?.add(terminalAttentionQuestionRowClass);
    placeTerminalAttentionOverlay(session, item, segment, index);
  });
  return true;
}

function scheduleTerminalAttentionHighlight(session) {
  const item = terminals.get(session);
  if (!item) {
    requestAnimationFrame(() => syncTerminalAttentionHighlight(session));
    return;
  }
  if (item.attentionHighlightFrame) return;
  item.attentionHighlightFrame = requestAnimationFrame(() => {
    item.attentionHighlightFrame = 0;
    if (terminals.get(session) === item) syncTerminalAttentionHighlight(session);
  });
}

function syncTerminalAttentionHighlights(sessionNames = sessions) {
  for (const session of sessionNames.filter(isTmuxSession)) syncTerminalAttentionHighlight(session);
}

const terminalBlankScreenRefreshDelaysMs = Object.freeze([220, 650, 1400, 2800]);
const terminalBlankScreenRefreshRiskReasons = Object.freeze(new Set([
  'socket-open',
  'fit',
  'first-output',
  'terminal-tab',
  'tmux-window',
  'blank-risk',
]));

function terminalBlankScreenRefreshAllowed(reason) {
  return terminalBlankScreenRefreshRiskReasons.has(String(reason || 'blank-risk'));
}

function terminalRenderedContentPresent(session, item = terminals.get(session)) {
  const perf = clientPerfStart('terminalBlankProbe');
  try {
    return terminalRenderedContentPresentMeasured(session, item);
  } finally {
    clientPerfEnd(perf, {rows: Math.max(0, Number(item?.term?.rows || 0))});
  }
}

function terminalRenderedContentPresentMeasured(session, item = terminals.get(session)) {
  if (!item?.term) return false;
  const buffer = item.term.buffer?.active;
  const bufferLength = Number(buffer?.length);
  const visibleRows = Math.max(1, Number(item.term.rows || 0));
  if (Number.isFinite(bufferLength) && typeof buffer?.getLine === 'function') {
    const start = Math.max(0, Number(buffer.viewportY || 0));
    const end = Math.min(bufferLength, start + visibleRows);
    for (let index = start; index < end; index += 1) {
      const line = buffer.getLine(index);
      const text = typeof line?.translateToString === 'function' ? line.translateToString(true) : '';
      if (String(text || '').trim()) return true;
    }
  }
  const rows = item.container?.querySelectorAll?.('.xterm-rows > div, .xterm-rows div') || [];
  for (const row of rows) {
    if (String(row?.textContent || '').trim()) return true;
  }
  return false;
}

function requestTerminalScreenRefresh(session, item = terminals.get(session), reason = 'terminal-refresh') {
  if (item?.socket?.readyState !== WebSocket.OPEN) return false;
  try {
    const refreshReason = String(reason || 'terminal-refresh');
    item.socket.send(JSON.stringify({type: 'refresh', reason: refreshReason}));
    return true;
  } catch (_) {
    return false;
  }
}

function refreshVisibleTerminalScreens(reason = 'manual-refresh') {
  for (const session of activeSessions.filter(isTmuxSession)) {
    const item = terminals.get(session);
    if (!item?.term || !terminalIsVisible(session, item.container)) continue;
    refreshTerminal(session);
    requestTerminalScreenRefresh(session, item, reason);
  }
}

function runTerminalBlankScreenRefresh(session, item = terminals.get(session), lifecycleToken = item?.sessionLifecycleToken) {
  if (!item) return;
  tmuxSessionLifecycleReleaseTimer(lifecycleToken, item.blankScreenRefreshTimer);
  item.blankScreenRefreshTimer = 0;
  if (terminals.get(session) !== item || !tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return;
  if (terminalRenderedContentPresent(session, item)) {
    item.blankScreenRefreshAttempts = 0;
    return;
  }
  if (!terminalIsVisible(session, item.container)) return;
  const attempts = Math.max(0, Number(item.blankScreenRefreshAttempts || 0));
  if (attempts >= terminalBlankScreenRefreshDelaysMs.length) return;
  item.blankScreenRefreshAttempts = attempts + 1;
  if (requestTerminalScreenRefresh(session, item)) scheduleTerminalBlankScreenRefresh(session);
}

function scheduleTerminalBlankScreenRefresh(session, options = {}) {
  const item = terminals.get(session);
  if (!item) return;
  const reason = String(options.reason || 'blank-risk');
  if (!terminalBlankScreenRefreshAllowed(reason)) return;
  if (item.socket?.readyState !== WebSocket.OPEN) return;
  if (item.blankScreenRefreshTimer && options.reset !== true) return;
  if (terminalRenderedContentPresent(session, item)) {
    item.blankScreenRefreshAttempts = 0;
    if (item.blankScreenRefreshTimer) {
      clearTimeout(item.blankScreenRefreshTimer);
      item.blankScreenRefreshTimer = 0;
    }
    return;
  }
  if (!terminalIsVisible(session, item.container)) return;
  const attempts = Math.max(0, Number(item.blankScreenRefreshAttempts || 0));
  if (attempts >= terminalBlankScreenRefreshDelaysMs.length) return;
  const lifecycleToken = item.sessionLifecycleToken;
  if (item.blankScreenRefreshTimer) {
    clearTimeout(item.blankScreenRefreshTimer);
    tmuxSessionLifecycleReleaseTimer(lifecycleToken, item.blankScreenRefreshTimer);
  }
  const delayMs = Number.isFinite(Number(options.delayMs))
    ? Math.max(1, Number(options.delayMs))
    : terminalBlankScreenRefreshDelaysMs[attempts];
  item.blankScreenRefreshTimer = setTimeout(() => runTerminalBlankScreenRefresh(session, item, lifecycleToken), delayMs);
  tmuxSessionLifecycleOwnTimer(lifecycleToken, item.blankScreenRefreshTimer);
}

function scheduleFit(session) {
  const item = terminals.get(session);
  if (item) {
    if (item.fitFrame) return;
    if (item.fitTimer) clearTimeout(item.fitTimer);
    // C12 F3: one rAF fit for the common fast case + a SINGLE trailing fit to catch a late layout settle
    // (was rAF + 80ms + 250ms = three fits per resize). fitTerminal already skips the remote resize when
    // cols/rows are unchanged, so the trailing fit is a cheap no-op when nothing actually moved.
    item.fitFrame = requestAnimationFrame(() => {
      item.fitFrame = 0;
      if (terminals.get(session) !== item) return;
      fitTerminal(session);
      scheduleTerminalBlankScreenRefresh(session, {reason: 'fit'});
    });
    item.fitTimer = setTimeout(() => {
      item.fitTimer = 0;
      if (terminals.get(session) !== item) return;
      fitTerminal(session);
      scheduleTerminalBlankScreenRefresh(session, {reason: 'fit'});
    }, 250);
    return;
  }
  requestAnimationFrame(() => fitTerminal(session));
}

function observeTerminalResize(session, container) {
  const oldObserver = resizeObservers.get(session);
  if (oldObserver) oldObserver.disconnect();
  if (!window.ResizeObserver) return;
  const observer = new ResizeObserver(() => scheduleFit(session));
  observer.observe(container);
  resizeObservers.set(session, observer);
}

// Carries the synthetic wheel events we re-dispatch at xterm (see forwardAltScreenWheel) so the
// capture-phase handler below lets them through to xterm instead of re-processing them.
let dispatchingSyntheticWheel = false;
// Per-session fractional remainder so small touchpad deltas still accumulate into whole lines.
const altScreenWheelRemainder = new Map();
const terminalWheelGestures = new WeakMap();
const terminalWheelGestureGapMs = 150;
// Trackpad motion without mouse tracking becomes page keys, so keep its line budget separately.
const altScreenPageWheelRemainder = new Map();

const terminalTouchGestureSlopPx = 8;
const terminalTouchSendIntervalMs = 30;
const terminalTouchSyntheticMouseSuppressMs = 350;

function terminalTouchGestureDecision(deltaX, deltaY, slopPx = terminalTouchGestureSlopPx) {
  const x = Math.abs(Number(deltaX) || 0);
  const y = Math.abs(Number(deltaY) || 0);
  if (Math.max(x, y) < Math.max(0, Number(slopPx) || 0)) return 'pending';
  return y > x ? 'vertical' : 'horizontal';
}

function terminalTouchSignedRows(deltaY, rowHeight) {
  const height = Number(rowHeight);
  const distance = Number(deltaY);
  if (!Number.isFinite(distance) || !Number.isFinite(height) || height <= 0) return 0;
  // A downward finger movement reveals older content, which is tmux/app scroll-up (negative).
  return -distance / height;
}

function terminalTouchAlternateCommand(signedLines) {
  const signed = Number(signedLines) || 0;
  if (!signed) return null;
  return {
    action: signed < 0 ? 'arrow-up' : 'arrow-down',
    repeat: Math.max(1, Math.min(terminalWheelMaxLinesPerEvent, Math.ceil(Math.abs(signed)))),
  };
}

function enableTerminalScroll(session, term, container) {
  let touchState = null;
  let suppressSyntheticMouseUntil = 0;

  const armSyntheticMouseSuppression = () => {
    suppressSyntheticMouseUntil = performanceNow() + terminalTouchSyntheticMouseSuppressMs;
  };

  const clearTouchTimer = state => {
    if (!state?.timer) return;
    clearTimeout(state.timer);
    state.timer = 0;
  };
  const flushTouchLines = state => {
    if (!state) return false;
    clearTouchTimer(state);
    if (state.cancelled) return false;
    const whole = Math.trunc(state.pendingLines);
    if (!whole) return false;
    state.pendingLines -= whole;
    const handled = routeTerminalScrollLines(session, term, container, whole, {
      source: 'touch',
      clientX: state.lastX,
      clientY: state.lastY,
    });
    recordTerminalScrollRoute(session, term, container, 'touch', handled);
    return handled;
  };
  const queueTouchLines = (state, signedLines) => {
    if (terminalUsesOpenCodeAppWheel(session, container)) {
      // OpenCode's wheel handler scrolls the whole rendered terminal, which moves its prompt and
      // footer on iPadOS. Its documented Ctrl+Alt+Y/E bindings scroll the message viewport by one
      // line, so preserve fractional finger movement and emit one line command per crossed row.
      state.pendingLines += signedLines;
      const whole = Math.trunc(state.pendingLines);
      if (!whole) return;
      state.pendingLines -= whole;
      recordTerminalScrollRoute(session, term, container, 'touch',
        routeTerminalScrollLines(session, term, container, whole, {source: 'touch'}));
      return;
    }
    state.pendingLines += signedLines;
    if (Math.abs(state.pendingLines) < 1 || state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = 0;
      flushTouchLines(state);
    }, terminalTouchSendIntervalMs);
  };
  const cancelTouch = state => {
    if (!state) return;
    state.cancelled = true;
    state.pendingLines = 0;
    clearTouchTimer(state);
  };
  const touchForIdentifier = (event, identifier) => {
    const touches = [...(event?.touches || []), ...(event?.changedTouches || [])];
    return touches.find(touch => touch.identifier === identifier) || null;
  };

  container.addEventListener('touchstart', event => {
    if (event.touches?.length !== 1) {
      armSyntheticMouseSuppression();
      cancelTouch(touchState);
      touchState = null;
      return;
    }
    const touch = event.touches[0];
    touchState = {
      identifier: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      startAt: performanceNow(),
      claimed: false,
      cancelled: false,
      pendingLines: 0,
      timer: 0,
    };
    recordTerminalMobileInputTrace(session, 'touch-start', {
      touches: event.touches.length, clientX: touch.clientX, clientY: touch.clientY,
    });
  }, {passive: true});

  container.addEventListener('touchmove', event => {
    const state = touchState;
    if (!state || state.cancelled) return;
    if (event.touches?.length !== 1) {
      cancelTouch(state);
      touchState = null;
      return;
    }
    const touch = touchForIdentifier(event, state.identifier);
    if (!touch) return;
    if (state.touchSelection) {
      event.preventDefault();
      event.stopPropagation();
      terminalExtendTouchSelection(term, state.touchSelection, container, touch.clientX, touch.clientY);
      return;
    }
    if (!state.claimed) {
      const decision = terminalTouchGestureDecision(touch.clientX - state.startX, touch.clientY - state.startY);
      recordTerminalMobileInputTrace(session, 'touch-decision', {
        decision, deltaX: touch.clientX - state.startX, deltaY: touch.clientY - state.startY,
      });
      if (decision === 'pending') return;
      if (decision === 'horizontal') {
        armSyntheticMouseSuppression();
        cancelTouch(state);
        touchState = null;
        return;
      }
      state.claimed = true;
    }
    event.preventDefault();
    event.stopPropagation();
    const deltaY = touch.clientY - state.lastY;
    state.lastX = touch.clientX;
    state.lastY = touch.clientY;
    const rowHeight = terminalCellDimensions(term, container).height;
    const signedLines = terminalTouchSignedRows(deltaY, rowHeight);
    if (!signedLines) return;
    queueTouchLines(state, signedLines);
  }, {capture: true, passive: false});

  const finishTouch = (event, cancelled = false) => {
    const state = touchState;
    if (!state) return;
    const touch = touchForIdentifier(event, state.identifier);
    if (!touch && event.touches?.length) return;
    touchState = null;
    if (state.claimed || cancelled) {
      armSyntheticMouseSuppression();
    }
    if (state.claimed) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (cancelled) {
      cancelTouch(state);
    } else if (state.claimed) {
      flushTouchLines(state);
    } else {
      // Panel pointerdown deliberately defers touch focus until this shared
      // classifier proves the gesture was a tap. Focusing xterm sooner opens
      // the iPad keyboard before a vertical pan can claim terminal scroll.
      recordTerminalMobileInputTrace(session, 'touch-focus-attempt', {gesture: 'tap'});
      focusTerminalFromUserAction(session);
    }
  };
  container.addEventListener('touchend', event => finishTouch(event), {capture: true, passive: false});
  container.addEventListener('touchcancel', event => finishTouch(event, true), {capture: true, passive: false});

  // `installTouchContextMenuOwner` dispatches the shared long-press contextmenu event. The
  // terminal menu puts the selected range on that event, allowing this owner to claim and extend
  // it while preserving the existing tap/pan decision state.
  container.addEventListener('contextmenu', event => {
    const selection = event.yomuxTerminalTouchSelection;
    if (!selection || !touchState) return;
    touchState.claimed = true;
    touchState.touchSelection = selection;
  });

  // iPadOS may synthesize a complete mouse chain after touchend even when touchmove was prevented.
  // Swallow only that short post-pan/cancellation window; an unclaimed tap never arms the latch and
  // still focuses.
  const suppressSyntheticMouse = event => {
    if (performanceNow() > suppressSyntheticMouseUntil) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    if (event.type === 'click') suppressSyntheticMouseUntil = 0;
  };
  for (const type of ['mousedown', 'mouseup', 'click']) {
    container.addEventListener(type, suppressSyntheticMouse, {capture: true, passive: false});
  }

  // Some iPad WebKit builds finish a short tap through the synthesized click path without leaving
  // xterm's textarea focused after touchend. A claimed pan is stopped by the latch above; this
  // fallback therefore retries only an unclaimed terminal tap and keeps xterm's textarea/transport
  // as the single native-input owner.
  container.addEventListener('click', event => {
    if (event.button !== 0 || !eventTargetIsTerminalFocusSurface(event.target)) return;
    const textarea = term?.textarea || container.querySelector?.('textarea.xterm-helper-textarea');
    if (document.activeElement === textarea) return;
    recordTerminalMobileInputTrace(session, 'click-focus-fallback', {textareaPresent: Boolean(textarea)});
    focusTerminalFromUserAction(session);
  });

  container.addEventListener('wheel', event => {
    if (dispatchingSyntheticWheel) return;
    if (event.ctrlKey && event.deltaY !== 0) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const signedLines = terminalWheelSignedLines(event, term.rows);
    if (!signedLines) return;
    const handled = routeTerminalScrollLines(session, term, container, signedLines, {
      source: 'wheel',
      pageWheelSignedLines: terminalWheelSignedLines(event, term.rows, Number.POSITIVE_INFINITY),
      discreteWheel: terminalWheelEventIsDiscrete(event),
      discreteWheelCount: terminalWheelDiscreteNotchCount(event),
      modifiedWheel: event.altKey || event.metaKey,
      forceTmuxScrollback: event.shiftKey,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    recordTerminalScrollRoute(session, term, container, 'wheel', handled);
    if (!handled) return;
    event.preventDefault();
    event.stopPropagation();
  }, {capture: true, passive: false});
}

// Scroll failures are silent. Log each change in how a terminal routes wheel or touch scrolling,
// for YO!Stats Logs. Touch routing reads `alternate` and `mouse` from snapshots that can go stale.
function recordTerminalScrollRoute(session, term, container, source, handled) {
  const view = terminalWindowViewScrollCapability(session);
  const capability = view ?? terminalScrollCapability(session, container);
  const route = JSON.stringify({handled, view: Boolean(view), kind: capability?.clientKind || '', pane: capability?.paneTarget || '',
    mouse: term?.modes?.mouseTrackingMode || 'none', alternate: sessionPaneIsAlternateScreen(session), grid: `${term?.cols}x${term?.rows}`});
  container._terminalScrollRoutes ||= {};
  if (container._terminalScrollRoutes[source] === route) return;
  container._terminalScrollRoutes[source] = route;
  const label = source === 'touch' ? 'Touch' : 'Wheel';
  recordJsDebugEvent('terminal', {category: 'terminal', ok: true, message: `${label} route for ${session}: ${route}`});
}

function routeTerminalScrollLines(session, term, container, signedLines, options = {}) {
  if (!signedLines) return false;
  if (options.forceTmuxScrollback) terminalWheelGestures.delete(container);
  const appWheel = !options.forceTmuxScrollback && options.source === 'wheel';
  const view = appWheel ? terminalWindowViewScrollCapability(session) : null;
  const wheel = appWheel ? view ?? terminalScrollCapability(session, container) : null;
  const directWheel = wheel?.clientKind === 'codex' || (wheel?.clientKind === 'claude' && terminalHasMouseTracking(term));
  if (directWheel && !(view && options.modifiedWheel)) {
    // Send directly to the pane so tmux's attached client cannot consume the report. A browser grid
    // sized differently from the tmux window (another client resized it) would otherwise misplace it.
    const claude = wheel.clientKind === 'claude';
    return forwardApplicationWheelReport(session, term, container, signedLines, {
      ...options, paneTarget: wheel.paneTarget, immediateWheel: true,
      ...(claude ? {reportsPerStep: 3} : {wheelSpeed: terminalCodexWheelSpeed}),
    });
  }
  // xterm already encodes the negotiated mouse protocol and native page keys. The optional
  // tmux diagnostics snapshot may be absent; that must not turn application input into copy mode.
  if (!options.forceTmuxScrollback && (options.source === 'wheel' || options.source === 'page-key')
    && terminalUsesNativeScrollInput(session, term, container)) return false;
  if (!options.forceTmuxScrollback && options.source === 'page-key'
    && terminalUsesAppWheel(session, container)) {
    // OpenCode pages its internal message viewport with native PageUp/PageDown. Mouse reports
    // work for a finger/desktop wheel, but replacing a page key with them can leave its footer
    // moving or the message viewport unchanged. Keep keyboard and touch paging on the data owner.
    if (terminalScrollClientKind(session, container) === 'codex') {
      return sendTerminalApplicationScroll(session, container, {
        direction: signedLines < 0 ? 'up' : 'down', count: 1, column: 1, row: 1, page: true,
      });
    }
    const data = signedLines < 0 ? '\x1b[5~' : '\x1b[6~';
    noteTerminalExplicitInput(session);
    return handleTerminalData(session, data, {bypassMobileAccessoryModifiers: true});
  }
  if (!options.forceTmuxScrollback && options.source === 'touch'
    && terminalScrollClientKind(session, container) === 'codex') {
    // The backend writes literal pane input: tmux's client input path can consume mouse reports.
    forwardApplicationWheelReport(session, term, container, signedLines, options);
    return true;
  }
  if (!options.forceTmuxScrollback && options.source === 'wheel'
    && sessionPaneIsAlternateScreen(session) && !terminalHasMouseTracking(term)) {
    // Without mouse tracking, xterm cannot scroll an alternate screen. Send the native page key
    // directly to the pane after a page worth of trackpad motion. Physical wheel notches remain
    // immediate, and accumulated line units make the result independent of event batching.
    const pageWheelSignedLines = Number(options.pageWheelSignedLines ?? signedLines);
    const signedPages = terminalApplicationPageCount(
      session, term, pageWheelSignedLines, options.discreteWheel === true, options.discreteWheelCount,
    );
    if (!signedPages) return true;
    return sendTerminalApplicationScroll(session, container, {
      direction: signedPages < 0 ? 'up' : 'down', count: Math.abs(signedPages), column: 1, row: 1, page: true,
    });
  }
  if (!options.forceTmuxScrollback && options.source === 'touch' && terminalUsesOpenCodeAppWheel(session, container)) {
    const data = signedLines < 0 ? '\x1b\x19' : '\x1b\x05';
    const repeat = Math.max(1, Math.min(terminalWheelMaxLinesPerEvent, Math.ceil(Math.abs(signedLines))));
    noteTerminalExplicitInput(session);
    return handleTerminalData(session, data.repeat(repeat), {bypassMobileAccessoryModifiers: true, userInput: false});
  }
  const usesAppWheel = terminalUsesAppWheel(session, container);
  if (!options.forceTmuxScrollback && (sessionPaneIsAlternateScreen(session) || usesAppWheel)) {
    // Explicit tmux keys keep their native meaning in an alternate-screen TUI.
    // Native page keys for known application scroll owners were handled above.
    if (!usesAppWheel && (options.source === 'keyboard' || (options.source === 'page-key' && !terminalHasMouseTracking(term)))) return false;
    const usesMouseReports = terminalHasMouseTracking(term) || usesAppWheel;
    if (sessionPaneIsAlternateScreen(session) && terminalHasMouseTracking(term) && options.source !== 'keyboard') {
      // Send the report to the pane directly. Replaying it through xterm feeds tmux's attached
      // client decoder, which can consume the event before an alternate-screen app sees it.
      altScreenPageWheelRemainder.delete(session);
      forwardApplicationWheelReport(session, term, container, signedLines, options);
      return true;
    }
    if (options.source !== 'touch' || usesMouseReports) {
      forwardAltScreenWheel(session, container, signedLines, options);
      return true;
    }
    const command = terminalTouchAlternateCommand(signedLines);
    if (!command) return false;
    const data = terminalMobileAccessoryCursorData(session, command.action).repeat(command.repeat);
    noteTerminalExplicitInput(session);
    return handleTerminalData(session, data, {bypassMobileAccessoryModifiers: true, userInput: false});
  }
  altScreenPageWheelRemainder.delete(session);
  altScreenWheelRemainder.delete(session);
  const item = terminals.get(session);
  if (!readOnlyMode && item?.socket?.readyState === WebSocket.OPEN) {
    queueTmuxScroll(session, item, signedLines);
    return true;
  }
  queueLocalTerminalScroll(term, signedLines);
  return true;
}

function terminalScrollPageLines(term) {
  return Math.max(1, Math.floor((Number(term?.rows) || 24) * terminalWheelPageFraction));
}

function terminalApplicationPageCount(session, term, signedLines, discreteWheel, discreteWheelCount = 1) {
  if (discreteWheel) {
    altScreenPageWheelRemainder.delete(session);
    return Math.sign(signedLines) * Math.min(12, Math.max(1, Math.trunc(discreteWheelCount)));
  }
  const pageLines = terminalScrollPageLines(term);
  const accumulated = (altScreenPageWheelRemainder.get(session) || 0) + signedLines / pageLines;
  const wholePages = Math.trunc(accumulated);
  const signedPages = Math.sign(wholePages) * Math.min(12, Math.abs(wholePages));
  // Each wheel event can emit at most the backend's 12-key limit. Discard capped whole pages so a
  // later reverse scroll cannot emit stale keys in the old direction.
  altScreenPageWheelRemainder.set(session, accumulated - wholePages);
  return signedPages;
}

// Re-emit `lines` worth of single-line wheel events at xterm's screen element. xterm encodes each
// one into the app's negotiated mouse protocol and sends it over the data stream, so the alt-screen
// app scrolls one line per synthetic event — i.e. our full computed line count, not xterm's capped one.
function forwardAltScreenWheel(session, container, signedLines, options = {}) {
  if (typeof WheelEvent !== 'function') return false;
  const node = terminalScreenElement(container);
  if (!node?.dispatchEvent) return false;
  const count = terminalWheelReportCount(session, container, signedLines, options);
  if (!count) return options.immediateWheel === true;
  const deltaY = signedLines < 0 ? -1 : 1;
  const {clientX, clientY} = options;
  dispatchingSyntheticWheel = true;
  try {
    for (let i = 0; i < count; i++) {
      node.dispatchEvent(new WheelEvent('wheel', {deltaY, deltaMode: 1, clientX, clientY, bubbles: true, cancelable: true}));
    }
  } finally {
    dispatchingSyntheticWheel = false;
  }
  return true;
}

function terminalWheelReportCount(session, container, signedLines, {discreteWheel, wheelSpeed = 1, immediateWheel, paneTarget} = {}) {
  const scaledLines = signedLines * Math.max(0, Number(wheelSpeed) || 0);
  let count;
  if (discreteWheel) {
    altScreenWheelRemainder.delete(session);
    terminalWheelGestures.delete(container);
    // A physical notch cannot be split across events: always send at least one report so a
    // reduced wheel speed does not make the first notch appear to do nothing.
    const discreteCount = wheelSpeed < 1 ? Math.round(Math.abs(scaledLines)) : Math.ceil(Math.abs(scaledLines));
    count = Math.max(1, Math.min(terminalWheelMaxLinesPerEvent, discreteCount));
  } else if (immediateWheel) {
    const now = performanceNow();
    const direction = Math.sign(signedLines);
    const socket = terminals.get(session)?.socket;
    const previous = terminalWheelGestures.get(container);
    const continuing = previous?.direction === direction && previous.paneTarget === paneTarget
      && previous.socket === socket && now - previous.at <= terminalWheelGestureGapMs;
    const accumulated = Math.abs(scaledLines) + (continuing ? previous.remainder : 0);
    // Deliver the first step now, then subtract it from the gesture's remaining distance.
    count = Math.min(terminalWheelMaxLinesPerEvent, Math.max(continuing ? 0 : 1, Math.floor(accumulated)));
    terminalWheelGestures.set(container, {direction, paneTarget, socket, at: now, remainder: accumulated - count});
  } else {
    const accumulated = (altScreenWheelRemainder.get(session) || 0) + scaledLines;
    const whole = Math.trunc(accumulated);
    altScreenWheelRemainder.set(session, accumulated - whole);
    if (!whole) return;
    count = Math.min(terminalWheelMaxLinesPerEvent, Math.abs(whole));
  }
  return count;
}

function forwardApplicationWheelReport(session, term, container, signedLines, options = {}) {
  if (options.immediateWheel && (readOnlyMode || terminals.get(session)?.socket?.readyState !== WebSocket.OPEN)) {
    terminalWheelGestures.delete(container);
    return false;
  }
  const steps = terminalWheelReportCount(session, container, signedLines, options);
  if (!steps) return true;
  const count = Math.min(terminalWheelMaxLinesPerEvent, steps * (options.reportsPerStep || 1));
  const screen = terminalScreenElement(container);
  const rect = screen?.getBoundingClientRect?.();
  const cell = terminalCellDimensions(term, container);
  const clientX = Number(options.clientX);
  const clientY = Number(options.clientY);
  const hasCoordinates = rect && cell.width > 0 && cell.height > 0
    && Number.isFinite(clientX) && Number.isFinite(clientY);
  const column = hasCoordinates
    ? Math.max(1, Math.min(Number(term?.cols || 1), Math.floor((clientX - rect.left) / cell.width) + 1))
    : 1;
  const row = hasCoordinates
    ? Math.max(1, Math.min(Number(term?.rows || 1), Math.floor((clientY - rect.top) / cell.height) + 1))
    : 1;
  // xterm renders the tmux window; the server subtracts the destination pane's offsets.
  return sendTerminalApplicationScroll(session, container, {
    direction: signedLines < 0 ? 'up' : 'down', count, column, row,
    ...(hasCoordinates ? {global: true} : {}),
  }, options.paneTarget);
}

function sendTerminalApplicationScroll(session, container, scroll, paneTarget) {
  const item = terminals.get(session);
  if (readOnlyMode || item?.socket?.readyState !== WebSocket.OPEN) return false;
  const pane = paneTarget || terminalContextMenuPaneTargetForContainer(container)
    || terminalContextMenuPaneTargetForSession(session);
  if (!pane) return false;
  item.socket.send(JSON.stringify({type: 'application-scroll', pane, ...scroll}));
  return true;
}

// Chromium's physical-wheel legacy delta is expected to stay on the 120-unit notch grid even when
// deltaMode is pixels. This deliberately assumes trackpad wheelDeltaY values are off that grid;
// confirm that hardware-specific assumption on a machine with a real trackpad before changing it.
function terminalWheelEventIsDiscrete(event) {
  if (event?.deltaMode === 1) return true;
  const wheelDeltaY = Number(event?.wheelDeltaY);
  return Number.isFinite(wheelDeltaY)
    && wheelDeltaY !== 0
    && Number.isInteger(Math.abs(wheelDeltaY) / 120);
}

function terminalWheelDiscreteNotchCount(event) {
  const wheelDeltaY = Number(event?.wheelDeltaY);
  return Number.isFinite(wheelDeltaY) && wheelDeltaY !== 0
    && Number.isInteger(Math.abs(wheelDeltaY) / 120)
    ? Math.abs(wheelDeltaY) / 120
    : 1;
}

function terminalWheelSignedLines(event, rows = 0, maxLines = terminalWheelMaxLinesPerEvent) {
  const rawDeltaY = Number(event?.deltaY);
  const deltaY = event?.shiftKey && rawDeltaY === 0 ? Number(event?.deltaX) : rawDeltaY;
  if (!Number.isFinite(deltaY) || deltaY === 0 || event?.ctrlKey) return 0;
  const direction = deltaY < 0 ? -1 : 1;
  const pageLines = terminalScrollPageLines({rows});
  if (event?.shiftKey) return direction * pageLines;
  const magnitude = Math.abs(deltaY);
  let lines;
  if (event?.deltaMode === 1) lines = magnitude;
  else if (event?.deltaMode === 2) lines = magnitude * pageLines;
  else lines = magnitude / terminalWheelPixelLinePx;
  return direction * Math.min(maxLines, lines);
}

function queueTmuxScroll(session, item, signedLines) {
  item.pendingScrollLines = (item.pendingScrollLines || 0) + signedLines;
  if (item.scrollTimer) return;
  const lifecycleToken = item.sessionLifecycleToken;
  item.scrollTimer = setTimeout(() => {
    tmuxSessionLifecycleReleaseTimer(lifecycleToken, item.scrollTimer);
    item.scrollTimer = null;
    const signed = item.pendingScrollLines || 0;
    item.pendingScrollLines = 0;
    if (!signed || terminals.get(session) !== item || !tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)
        || item.socket?.readyState !== WebSocket.OPEN) return;
    const direction = signed < 0 ? 'up' : 'down';
    const lines = Math.max(1, Math.min(80, Math.ceil(Math.abs(signed))));
    item.socket.send(JSON.stringify({type: 'tmux-scroll', direction, lines}));
  }, 30);
  tmuxSessionLifecycleOwnTimer(lifecycleToken, item.scrollTimer);
}

function queueLocalTerminalScroll(term, signedLines) {
  term.pendingWheelScrollLines = (term.pendingWheelScrollLines || 0) + signedLines;
  if (term.wheelScrollTimer) return;
  term.wheelScrollTimer = setTimeout(() => {
    term.wheelScrollTimer = null;
    const signed = term.pendingWheelScrollLines || 0;
    term.pendingWheelScrollLines = 0;
    if (!signed) return;
    const direction = signed < 0 ? -1 : 1;
    const lines = Math.max(1, Math.min(80, Math.ceil(Math.abs(signed))));
    term.scrollLines(direction * lines);
  }, 30);
}

function closeTerminalItem(session, item) {
  item.manualClose = true;
  clearTerminalRemovalLatency('session', session);
  if (terminals.get(session) === item) terminals.delete(session);
  const cleanup = createLifecycleScope({onDispose: () => {
    for (const key of ['fitFrame', 'refreshViewportFrame', 'refreshViewportRows', 'fitTimer', 'blankScreenRefreshTimer', 'attentionHighlightFrame']) item[key] = 0;
    item.refreshPending = false;
    item.refreshAfterParse = [];
    item.fileUnderlineController = null;
    item.containerBindingDispose = null;
  }});
  cleanup.replace('terminal', item.term, term => term.dispose());
  cleanup.replace('socket', item.socket, socket => socket.close());
  const observer = resizeObservers.get(session);
  resizeObservers.delete(session);
  cleanup.ownObserver('resize-observer', observer);
  tmuxSessionLifecycleReleaseSource(item.socket?._tmuxSessionLifecycleToken, item.socket);
  cleanup.replace('container-binding', item.containerBindingDispose, dispose => dispose());
  cleanup.replace('file-underlines', item.fileUnderlineController, controller => controller.dispose());
  for (const key of ['fitFrame', 'refreshViewportFrame', 'attentionHighlightFrame']) {
    if (item[key]) cleanup.ownTimer(key, item[key], cancelAnimationFrame);
  }
  if (item.fitTimer) cleanup.ownTimer('fitTimer', item.fitTimer);
  for (const key of ['reconnectTimer', 'resizeTimer', 'scrollTimer', 'blankScreenRefreshTimer']) {
    if (item[key]) cleanup.replace(key, item[key], timer => {
      tmuxSessionLifecycleReleaseTimer(item.sessionLifecycleToken, timer);
      clearTimeout(timer);
    });
  }
  cleanup.dispose('terminal-closed');
}

function dismissTerminalConnectionToasts(session) {
  dismissSessionToasts(session, {kind: 'terminal-connection'});
}

function showTerminalConnectionToast(session, text, countdownMs = toastDurationMs) {
  dismissTerminalConnectionToasts(session);
  const node = emitNotification('terminalConnection', {
    session,
    title: compactNotificationTitle(sessionLabel(session), t('tab.terminal.short'), {inApp: true}),
    body: text,
    countdownMs,
    coalesceKey: `terminal-connection:${session}`,
    onClick: () => selectSession(session, {userInitiated: true}),
  }).inApp;
  if (node) {
    node.dataset.toastSession = session;
    node.dataset.toastKind = 'terminal-connection';
  }
}

function scheduleTerminalReconnect(session, item, lifecycleToken = item?.sessionLifecycleToken) {
  if (item.manualClose || terminals.get(session) !== item || !activeSessions.includes(session)
      || !tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return;
  const delay = Math.min(8000, 1000 * 2 ** item.reconnectAttempt);
  const seconds = Math.round(delay / 1000);
  item.reconnectAttempt += 1;
  if (item.reconnectTimer) {
    clearTimeout(item.reconnectTimer);
    tmuxSessionLifecycleReleaseTimer(lifecycleToken, item.reconnectTimer);
  }
  statusErr(localizedHtml('terminal.connection.reconnectingStatus', {session: sessionLabel(session), seconds}));
  showTerminalConnectionToast(session, t('terminal.connection.reconnectingToast', {seconds}), delay);
  showTerminalConnectionState(session, 'reconnecting', t('terminal.connection.reconnectingToast', {seconds}));
  item.reconnectTimer = setTimeout(() => {
    tmuxSessionLifecycleReleaseTimer(lifecycleToken, item.reconnectTimer);
    if (item.manualClose || terminals.get(session) !== item || !activeSessions.includes(session)
        || !tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return;
    item.reconnectTimer = null;
    connectTerminalSocket(session, item);
  }, delay);
  tmuxSessionLifecycleOwnTimer(lifecycleToken, item.reconnectTimer);
}

// A tmux session that is absent from the live roster has been killed (vs a transient disconnect).
function sessionConfirmedGone(session, order) {
  return isTmuxSession(session) && !isPendingTmuxSession(session) && Array.isArray(order) && !order.includes(session);
}

// Tear down a dead session's UI immediately (terminal, panel, metadata) — mirrors killSession's
// cleanup without the confirm/POST, for sessions that ended outside this client.
function pruneDeadSession(session) {
  const previousActive = activeSessions.slice();
  stopSessionUi(session, () => {
    completeTerminalRemovalLatency('session', session, {reason: 'prune-dead-session'});
    if (sessions.includes(session)) updateSessionList(sessions.filter(item => item !== session));
    updateDocumentTitle();
    renderSessionButtons();
    renderPanels(previousActive);
    renderPaneTabStrips();
    renderAutoApproveButtons();
    statusOk(localizedHtml('status.sessionEnded', {session: sessionLabel(session)}));
  });
}

// A WebSocket close describes the transport, not the tmux session. Confirm the session through the
// live tmux roster before pruning; a clean close can still be a transient transport disconnect.
async function confirmSessionGoneOrReconnect(session, item, event = null, lifecycleToken = item?.sessionLifecycleToken || tmuxSessionLifecycleToken(session)) {
  if (item.manualClose || item.closeHandled || terminals.get(session) !== item || !tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return;
  const closeDetails = {
    origin: 'ws-close',
    closeCode: Number(event?.code || 0),
    wasClean: event?.wasClean === true,
  };
  // one in-flight confirmation per terminal. A flapping WS could otherwise run several
  // concurrent confirmations, each scheduling a reconnect and double-incrementing reconnectAttempt
  // (distorting the backoff).
  if (item.confirmingGone) return;
  noteTerminalRemovalLatencyStart('session', session, closeDetails);
  item.confirmingGone = true;
  try {
    const exists = await tmuxSessionExistsForReconnect(session);
    if (item.manualClose || terminals.get(session) !== item || !tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) {
      if (terminals.get(session) === item) clearTerminalRemovalLatency('session', session);
      return;
    }
    item.closeHandled = true;
    if (exists === false) {
      pruneDeadSession(session);
      return;
    }
    if (exists === true) {
      scheduleTerminalReconnect(session, item, lifecycleToken);
      return;
    }
    scheduleTerminalReconnect(session, item, lifecycleToken);
  } finally {
    item.confirmingGone = false;
  }
}

function estimateTerminalSize(container, term = null) {
  const content = terminalContentSize(container);
  const measured = terminalRenderCellDimensions(term);
  if (measured?.width && measured?.height) {
    return {
      cols: Math.max(40, Math.floor((content.width - 2) / measured.width)),
      rows: Math.max(10, Math.floor((content.height - terminalFitBottomReservePx) / measured.height)),
      contentWidth: content.width,
      contentHeight: content.height,
      cellWidth: measured.width,
      cellHeight: measured.height,
      measuredCell: 'renderer',
    };
  }
  const probe = document.createElement('span');
  probe.textContent = 'W';
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.fontFamily = terminalProbeFontFamily(container);
  probe.style.fontSize = `${Math.max(6, Math.round(Number(terminalFontSize) || 13))}px`;
  probe.style.lineHeight = '1';
  document.body.appendChild(probe);
  const rect = probe.getBoundingClientRect();
  probe.remove();
  const charWidth = Math.max(7, rect.width || 8);
  const charHeight = Math.max(14, rect.height || 16);
  return {
    cols: Math.max(40, Math.floor((content.width - 2) / charWidth)),
    rows: Math.max(10, Math.floor((content.height - terminalFitBottomReservePx) / charHeight)),
    contentWidth: content.width,
    contentHeight: content.height,
    cellWidth: charWidth,
    cellHeight: charHeight,
    measuredCell: 'probe',
  };
}

function terminalProbeFontFamily(container) {
  const localToken = getComputedStyle(container || document.documentElement)?.getPropertyValue?.('--mono-font')?.trim();
  if (localToken) return localToken;
  const rootToken = getComputedStyle(document.documentElement)?.getPropertyValue?.('--mono-font')?.trim();
  return rootToken || terminalFontFamily;
}

function terminalContentSize(container) {
  const style = getComputedStyle(container);
  const horizontalPadding = px(style.paddingLeft) + px(style.paddingRight);
  const verticalPadding = px(style.paddingTop) + px(style.paddingBottom);
  return {
    width: Math.max(0, container.clientWidth - horizontalPadding),
    height: Math.max(0, container.clientHeight - verticalPadding),
  };
}

function px(value) {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}

function slotSide(slot) {
  return slotColumn(slot);
}

function slotForItem(item, slots = layoutSlots) {
  return layoutSlotKeys(slots).find(side => paneTabs(side, slots).includes(item)) || null;
}

function slotForSession(session) {
  return slotForItem(session);
}

function slotForDropEvent(event) {
  const rect = grid.getBoundingClientRect();
  return event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
}

function layoutBoundaryDropBandPx(size) {
  const scaled = Math.max(0, Number(size) || 0) * layoutBoundaryDropFraction;
  return Math.min(layoutBoundaryDropMaxPx, Math.max(layoutBoundaryDropMinPx, scaled));
}

function rootBoundaryDropZoneForEvent(event, rect, preferredZone = null) {
  if (!rect.width || !rect.height) return null;
  const insideX = event.clientX >= rect.left && event.clientX <= rect.right;
  const insideY = event.clientY >= rect.top && event.clientY <= rect.bottom;
  if (!insideX || !insideY) return null;
  const xBand = layoutBoundaryDropBandPx(rect.width);
  const yBand = layoutBoundaryDropBandPx(rect.height);
  const candidates = [
    {zone: 'left', distance: Math.abs(event.clientX - rect.left), active: event.clientX <= rect.left + xBand},
    {zone: 'right', distance: Math.abs(rect.right - event.clientX), active: event.clientX >= rect.right - xBand},
    {zone: 'top', distance: Math.abs(event.clientY - rect.top), active: event.clientY <= rect.top + yBand},
    {zone: 'bottom', distance: Math.abs(rect.bottom - event.clientY), active: event.clientY >= rect.bottom - yBand},
  ].filter(candidate => candidate.active);
  if (preferredZone) return candidates.find(candidate => candidate.zone === preferredZone)?.zone || null;
  candidates.sort((left, right) => left.distance - right.distance);
  return candidates[0]?.zone || null;
}

function rootBoundaryLayoutTarget(slots = layoutSlots) {
  const root = slots?.[layoutTreeKey];
  if (!root) return null;
  const docked = layoutSidePaneRootSplit(root, slots);
  const targetNode = docked ? root.children?.[docked.contentIndex] : root;
  if (!targetNode) return null;
  return {
    node: targetNode,
    rect: layoutNodeScreenRect(targetNode) || grid?.getBoundingClientRect?.() || null,
  };
}

function rootBoundaryDropIntentForEvent(event) {
  const target = rootBoundaryLayoutTarget();
  const targetRect = target?.rect || grid.getBoundingClientRect();
  const zone = rootBoundaryDropZoneForEvent(event, targetRect);
  if (!zone) return null;
  return {targetSlot: slotForDropEvent(event), zone, previewNode: grid, targetRect, targetNode: target?.node, boundary: 'root'};
}

function gutterDropZoneForEvent(event, node, rect) {
  if (!node?.children?.length || !rect.width || !rect.height) return null;
  if (node.split === 'column') return event.clientY < rect.top + rect.height / 2 ? 'top' : 'bottom';
  return event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
}

function gutterDropIntentForEvent(event) {
  const resizer = event.target?.closest?.('.layout-resizer');
  const splitPath = resizer?.dataset?.splitPath;
  if (!resizer || splitPath === undefined) return null;
  const targetRect = resizer.getBoundingClientRect();
  const node = layoutNodeAtPath(splitPath);
  const zone = gutterDropZoneForEvent(event, node, targetRect);
  if (!zone) return null;
  return {targetSlot: slotForDropEvent(event), zone, previewNode: grid, targetRect, boundary: 'gutter', splitPath};
}

function dropZoneForRect(event, rect) {
  if (!rect.width || !rect.height) return 'middle';
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  if (y < 0.24) return rect.height / 2 >= minSplitPaneHeightPx() ? 'top' : 'middle';
  if (y > 0.76) return rect.height / 2 >= minSplitPaneHeightPx() ? 'bottom' : 'middle';
  if (x < 0.24) return rect.width / 2 >= minSplitPaneWidthPx() ? 'left' : 'middle';
  if (x > 0.76) return rect.width / 2 >= minSplitPaneWidthPx() ? 'right' : 'middle';
  return 'middle';
}

function dropIntentForEvent(event, options = {}) {
  if (narrowSingleColumnMode()) {
    const slotNode = event.target?.closest?.('.drop-slot');
    const targetSlot = slotNode?.dataset.slot || firstNonFinderPaneSlot() || layoutSlotKeys()[0] || slotForNewSession();
    const targetRect = slotNode?.getBoundingClientRect?.() || grid.getBoundingClientRect();
    return {targetSlot, zone: 'middle', previewNode: slotNode || grid, targetRect};
  }
  if (options.allowBoundary === true) {
    const rootIntent = rootBoundaryDropIntentForEvent(event);
    if (rootIntent) return rootIntent;
    const gutterIntent = gutterDropIntentForEvent(event);
    if (gutterIntent) return gutterIntent;
  }
  const slotNode = event.target?.closest?.('.drop-slot');
  if (slotNode?.dataset.slot) {
    const targetSlot = slotNode.dataset.slot;
    const targetRect = slotNode.getBoundingClientRect();
    return {targetSlot, zone: dropZoneForRect(event, targetRect), previewNode: slotNode, targetRect};
  }
  return {targetSlot: slotForDropEvent(event), zone: 'middle', previewNode: null, targetRect: grid.getBoundingClientRect()};
}

function slotIsFileExplorerPane(slot) {
  return slotIsSidePane(slot);
}

function dropIntentTargetRect(intent) {
  if (!intent || typeof intent === 'string') return null;
  return intent.targetRect || intent.previewNode?.getBoundingClientRect?.() || null;
}

function minHeightForLayoutItem(_item) {
  return minSplitPaneHeightPx();
}

function dropIntentInlineSize(intent) {
  if (!intent || typeof intent === 'string') return 0;
  const rect = dropIntentTargetRect(intent);
  return Math.max(0, Number(rect?.width) || 0);
}

function tabDragAllowed() {
  return tabLayoutManipulationAllowed();
}

function tabLayoutManipulationAllowed() {
  return typeof tabberIsAdvanced !== 'function' || tabberIsAdvanced();
}

function dropItemCanBeDragged(item, options = {}) {
  if (!tabDragAllowed()) return false;
  if (isLayoutItem(item)) return true;
  return options.allowCandidate === true && isFileEditorItem(item);
}

function rectCanShowLayoutItem(rect, item) {
  if (!rect) return true;
  return (Number(rect.width) || 0) >= minWidthForLayoutItem(item)
    && (Number(rect.height) || 0) >= minHeightForLayoutItem(item);
}

function rectCanShowPaneTabs(rect, tabs) {
  if (!rect) return true;
  const items = (tabs || []).filter(isLayoutItem);
  if (!items.length) return false;
  const minWidth = Math.max(...items.map(minWidthForLayoutItem));
  const minHeight = Math.max(...items.map(minHeightForLayoutItem));
  return (Number(rect.width) || 0) >= minWidth
    && (Number(rect.height) || 0) >= minHeight;
}

function paneSwapAllowed(sourceSlot, targetSlot, slots = layoutSlots) {
  if (!sourceSlot || !targetSlot || sourceSlot === targetSlot) return false;
  const keys = layoutSlotKeys(slots);
  if (!keys.includes(sourceSlot) || !keys.includes(targetSlot)) return false;
  if (paneIsPlaceholder(sourceSlot, slots) || paneIsPlaceholder(targetSlot, slots)) return false;
  if (slotIsSidePane(sourceSlot, slots) || slotIsSidePane(targetSlot, slots)) return false;
  const sourceTabs = paneTabs(sourceSlot, slots);
  const targetTabs = paneTabs(targetSlot, slots);
  if (!sourceTabs.length || !targetTabs.length) return false;
  return rectCanShowPaneTabs(layoutSlotScreenRect(targetSlot), sourceTabs)
    && rectCanShowPaneTabs(layoutSlotScreenRect(sourceSlot), targetTabs);
}

function paneSwapTargetForEvent(event) {
  const slotNode = event.target?.closest?.('.drop-slot');
  if (slotNode?.dataset.slot) return {slot: slotNode.dataset.slot, previewNode: slotNode};
  const panel = event.target?.closest?.('.panel');
  if (panel?.dataset.slot) return {slot: panel.dataset.slot, previewNode: panel.closest?.('.drop-slot') || panel};
  if (typeof dockviewSlotForGroupElement === 'function') {
    const group = event.target?.closest?.('.dv-groupview');
    const slot = group ? dockviewSlotForGroupElement(group) : null;
    if (slot) return {slot, previewNode: group};
  }
  return {slot: null, previewNode: null};
}

function paneSwapIntentForEvent(event, sourceSlot) {
  const target = paneSwapTargetForEvent(event);
  if (!target.slot || target.slot === sourceSlot) return null;
  return {
    sourceSlot,
    targetSlot: target.slot,
    zone: 'middle',
    swap: true,
    previewNode: target.previewNode,
    targetRect: layoutSlotScreenRect(target.slot),
  };
}

function paneSwapIntentAllowed(intent) {
  return Boolean(intent?.swap && paneSwapAllowed(intent.sourceSlot, intent.targetSlot));
}

function swapPaneSlots(sourceSlot, targetSlot) {
  if (!paneSwapAllowed(sourceSlot, targetSlot)) return false;
  const next = cloneLayoutSlots(layoutSlots);
  const sourceState = paneStateForLayoutSlot(sourceSlot);
  const targetState = paneStateForLayoutSlot(targetSlot);
  next[sourceSlot] = targetState;
  next[targetSlot] = sourceState;
  applyLayoutSlots(next, {
    focusSession: activeItemForSide(targetSlot, next) || activeItemForSide(sourceSlot, next),
    prune: false,
    // A pane swap does not change the session roster; rebuilding global tabs only
    // combines unrelated work with Dockview's required group reconciliation.
    sessionButtons: false,
    deferDockviewLoad: dockviewLayoutActive(),
    forceFull: dockviewLayoutActive(),
    message: t('layout.status.swapped'),
  });
  return true;
}

function dropIntentHasRoomForItem(item, intent) {
  if (!intent || typeof intent === 'string') return true;
  if (intent.boundary === 'root' || intent.boundary === 'gutter') return true;
  const rect = dropIntentTargetRect(intent);
  if (!rect) return true;
  const zone = intent.zone || 'middle';
  if (!layoutSplitZone(zone)) return rectCanShowLayoutItem(rect, item);
  const targetItem = activeItemForSide(intent.targetSlot);
  const targetMinWidth = minWidthForLayoutItem(targetItem);
  const itemMinWidth = minWidthForLayoutItem(item);
  const targetMinHeight = minHeightForLayoutItem(targetItem);
  const itemMinHeight = minHeightForLayoutItem(item);
  // A Vertical Side Pane intentionally uses a narrower role-specific width than these items use in
  // Generic Panes. Top/bottom splitting preserves that width, so only the combined height can make
  // the drop impossible; applying the Generic Pane item width here shows an overlay that can never
  // commit for dual-role YO!* tabs.
  if (slotIsSidePane(intent.targetSlot) && (zone === 'top' || zone === 'bottom')) {
    return (Number(rect.height) || 0) >= targetMinHeight + itemMinHeight;
  }
  if (zone === 'left' || zone === 'right') {
    return (Number(rect.width) || 0) >= targetMinWidth + itemMinWidth
      && (Number(rect.height) || 0) >= Math.max(targetMinHeight, itemMinHeight);
  }
  return (Number(rect.width) || 0) >= Math.max(targetMinWidth, itemMinWidth)
    && (Number(rect.height) || 0) >= targetMinHeight + itemMinHeight;
}

function itemCanSplitSinglePurposePane(item, intent) {
  const zone = typeof intent === 'string' ? intent : intent?.zone;
  if (zone !== 'top' && zone !== 'bottom') return false;
  if (!layoutIsFileSurfaceItem(item)) return false;
  if (!dropIntentTargetRect(intent)) return false;
  return dropIntentHasRoomForItem(item, intent);
}

function dropIntentAllowsSession(session, intent, options = {}) {
  if (!dropItemCanBeDragged(session, options)) return false;
  const sourceSlot = options.sourceSlot || slotForItem(session);
  if (narrowSingleColumnMode()) {
    return Boolean(intent?.targetSlot)
      && intent.zone === 'middle'
      && paneRoleAllowsItemTransfer(session, sourceSlot, intent.targetSlot, layoutSlots, {
        allowRequiredInGeneric: true,
        allowCandidate: options.allowCandidate === true,
      });
  }
  if (intent?.boundary === 'root' && layoutSplitZone(intent.zone)) {
    const sourceRole = sourceSlot ? paneRoleForSlot(sourceSlot) : paneRoleDefinition(paneRoleGeneric);
    if (sourceRole.kind === paneRoleSide) {
      if (!['left', 'right'].includes(intent.zone) || sourceRole.side === intent.zone) return false;
      return paneRoleAllowsItemTransfer(session, sourceSlot, null, layoutSlots, {
        targetRole: paneRoleDefinition(paneRoleSide, intent.zone),
        allowCandidate: options.allowCandidate === true,
      });
    }
    return paneRoleAllowsItemTransfer(session, sourceSlot, null, layoutSlots, {
      targetRole: paneRoleDefinition(paneRoleGeneric),
      allowCandidate: options.allowCandidate === true,
    });
  }
  if (intent?.boundary === 'gutter' && layoutSplitZone(intent.zone)) {
    const targetNode = layoutNodeAtPath(intent.splitPath || '', layoutSlots[layoutTreeKey]);
    return !layoutNodeContainsSidePane(targetNode)
      && paneRoleAllowsItemTransfer(session, sourceSlot, null, layoutSlots, {
        targetRole: paneRoleDefinition(paneRoleGeneric),
        allowCandidate: options.allowCandidate === true,
      });
  }
  if (!intent?.targetSlot) return false;
  if (!paneRoleAllowsItemTransfer(session, sourceSlot, intent.targetSlot, layoutSlots, {
    allowCandidate: options.allowCandidate === true,
  })) return false;
  if (!dropIntentCapacityAllowsSession(session, intent, sourceSlot)) return false;
  if (slotIsSidePane(intent.targetSlot)) {
    return intent.zone === 'middle'
      || (['top', 'bottom'].includes(intent.zone) && dropIntentHasRoomForItem(session, intent));
  }
  return dropIntentHasRoomForItem(session, intent);
}

function fileDragLayoutItem(payload) {
  const path = payload?.path || payload?.paths?.find?.(Boolean) || '';
  if (!path || payload?.kind === 'dir') return null;
  return fileEditorItemFor(path);
}

function fileDropIntentAllowsPayload(payload, intent) {
  const item = fileDragLayoutItem(payload);
  return Boolean(item && dropIntentAllowsSession(item, intent, {allowCandidate: true}));
}

function pathDropIntentAllowsPayload(payload, intent) {
  const path = payload?.path || payload?.paths?.find?.(Boolean) || '';
  const item = path ? fileEditorItemFor(path) : null;
  return Boolean(item && dropIntentAllowsSession(item, intent, {allowCandidate: true}));
}

function clearDropPreview() {
  const nodes = new Set([grid]);
  for (const className of DROP_PREVIEW_CLASSES) {
    grid.querySelectorAll(`.${className}`).forEach(node => nodes.add(node));
  }
  nodes.forEach(node => {
    node.classList.remove(...DROP_PREVIEW_CLASSES);
    node.style?.removeProperty('--tab-drop-x');
    node.style?.removeProperty('--tab-drop-y');
    node.style?.removeProperty('--tab-drop-height');
    node.style?.removeProperty('--drop-preview-left');
    node.style?.removeProperty('--drop-preview-top');
    node.style?.removeProperty('--drop-preview-width');
    node.style?.removeProperty('--drop-preview-height');
    if (node.dataset) delete node.dataset.dropLabel;
  });
}

function applyGutterDropPreviewGeometry(node, intent) {
  if (intent?.boundary !== 'gutter' || node !== grid) return;
  const gridRect = grid.getBoundingClientRect();
  const targetRect = intent.targetRect || gridRect;
  const isHorizontalBand = intent.zone === 'left' || intent.zone === 'right';
  const inlineSize = isHorizontalBand ? gridRect.width : gridRect.height;
  const bandSize = Math.max(layoutBoundaryDropMinPx * 2, Math.min(layoutBoundaryDropMaxPx * 3, inlineSize * 0.24));
  if (isHorizontalBand) {
    const center = targetRect.left + targetRect.width / 2 - gridRect.left;
    const left = Math.max(6, Math.min(gridRect.width - bandSize - 6, center - bandSize / 2));
    node.style.setProperty('--drop-preview-left', `${Math.round(left)}px`);
    node.style.setProperty('--drop-preview-top', '6px');
    node.style.setProperty('--drop-preview-width', `${Math.round(bandSize)}px`);
    node.style.setProperty('--drop-preview-height', 'calc(100% - 12px)');
  } else {
    const center = targetRect.top + targetRect.height / 2 - gridRect.top;
    const top = Math.max(6, Math.min(gridRect.height - bandSize - 6, center - bandSize / 2));
    node.style.setProperty('--drop-preview-left', '6px');
    node.style.setProperty('--drop-preview-top', `${Math.round(top)}px`);
    node.style.setProperty('--drop-preview-width', 'calc(100% - 12px)');
    node.style.setProperty('--drop-preview-height', `${Math.round(bandSize)}px`);
  }
}

function layoutNodeScreenRect(layoutNode) {
  const rects = layoutLeafSlots(layoutNode)
    .map(slot => layoutSlotScreenRect(slot))
    .filter(rect => rect && rect.width > 0 && rect.height > 0);
  if (!rects.length) return null;
  const left = Math.min(...rects.map(rect => rect.left));
  const top = Math.min(...rects.map(rect => rect.top));
  const right = Math.max(...rects.map(rect => rect.right));
  const bottom = Math.max(...rects.map(rect => rect.bottom));
  return {left, top, right, bottom, width: right - left, height: bottom - top};
}

function layoutSlotScreenRect(slot) {
  const column = layoutColumnNode(slot);
  const columnRect = column?.getBoundingClientRect?.();
  if (columnRect?.width > 0 && columnRect?.height > 0) return columnRect;
  const panel = grid?.querySelector(`.dockview-panel-content > .panel[data-slot="${cssEscape(slot)}"]`);
  const panelGroup = panel?.closest?.('.dv-groupview');
  const panelGroupRect = panelGroup?.getBoundingClientRect?.();
  if (panelGroupRect?.width > 0 && panelGroupRect?.height > 0) return panelGroupRect;
  const item = activeItemForSide(slot) || paneTabs(slot)[0] || '';
  const tabGroup = item
    ? grid?.querySelector(`.dockview-pane-tab[data-pane-tab="${cssEscape(item)}"]`)?.closest?.('.dv-groupview')
    : null;
  const tabGroupRect = tabGroup?.getBoundingClientRect?.();
  return tabGroupRect?.width > 0 && tabGroupRect?.height > 0 ? tabGroupRect : null;
}

function applyRootBoundaryPreviewGeometry(node, intent) {
  if (intent?.boundary !== 'root' || node !== grid) return;
  const gridRect = grid.getBoundingClientRect();
  const target = rootBoundaryLayoutTarget();
  const targetRect = intent.targetRect || target?.rect || gridRect;
  const targetNode = intent.targetNode || target?.node;
  if (!gridRect || !targetRect || !targetNode) return;
  const zone = intent.zone || 'middle';
  const splitPct = rootBoundarySplitPercent(targetNode, zone, null, layoutSlots, intent.item || null);
  const splitX = targetRect.left + targetRect.width * splitPct / 100;
  const splitY = targetRect.top + targetRect.height * splitPct / 100;
  let left = targetRect.left - gridRect.left + 6;
  let top = targetRect.top - gridRect.top + 6;
  let right = targetRect.right - gridRect.left - 6;
  let bottom = targetRect.bottom - gridRect.top - 6;
  if (zone === 'left') right = splitX - gridRect.left - 3;
  else if (zone === 'right') left = splitX - gridRect.left + 3;
  else if (zone === 'top') bottom = splitY - gridRect.top - 3;
  else if (zone === 'bottom') top = splitY - gridRect.top + 3;
  node.style.setProperty('--drop-preview-left', `${Math.round(left)}px`);
  node.style.setProperty('--drop-preview-top', `${Math.round(top)}px`);
  node.style.setProperty('--drop-preview-width', `${Math.round(Math.max(0, right - left))}px`);
  node.style.setProperty('--drop-preview-height', `${Math.round(Math.max(0, bottom - top))}px`);
}

function dropPreviewLabel(intent = {}) {
  const zone = intent.zone || 'middle';
  if (intent.swap === true) return t('layout.drop.swap');
  if (intent.boundary === 'root') return t('layout.drop.fullZone', {zone: t(`layout.zone.${zone}`)});
  if (intent.boundary === 'gutter') return t('layout.drop.fullSpan');
  if (zone === 'middle') return t('layout.drop.takeOver');
  return t(`layout.zone.${zone}`);
}

function showDropPreview(intent) {
  clearDropPreview();
  const node = intent?.boundary ? grid : intent?.previewNode;
  if (!node) return;
  const zone = intent.zone || 'middle';
  node.classList.add(CLS.dragOver, CLS.dropPreview, `drop-preview-${zone}`);
  if (intent.boundary) node.classList.add(`drop-preview-${intent.boundary}`);
  node.dataset.dropLabel = dropPreviewLabel(intent);
  applyGutterDropPreviewGeometry(node, intent);
  applyRootBoundaryPreviewGeometry(node, intent);
}

// Grid and Dockview use different hit testing, not different drag semantics. Classify the payload
// once, then let each surface supply only its target-intent resolver.
function classifyLayoutDrag(event, {intentForFile, intentForSession, suppressSession = () => false, ignoreMissingIntent = false} = {}) {
  const pane = paneDragPayload(event);
  if (pane?.slot) {
    const intent = paneSwapIntentForEvent(event, pane.slot);
    return {kind: 'pane', payload: pane, intent, allowed: paneSwapIntentAllowed(intent), dropEffect: 'move'};
  }
  const file = fileDragPayload(event);
  if (file?.path) {
    const intent = intentForFile?.(event) || null;
    if (ignoreMissingIntent && !intent) return null;
    return {kind: 'file', payload: file, intent, allowed: Boolean(intent?.targetSlot && fileDropIntentAllowsPayload(file, intent)), dropEffect: 'copy'};
  }
  const session = dragPayload(event);
  if (!session?.session) return null;
  if (!tabDragAllowed()) return {kind: 'session', payload: session, intent: null, allowed: false, dropEffect: 'none'};
  if (suppressSession(event)) return {kind: 'session', payload: session, intent: null, allowed: false, dropEffect: 'none'};
  const intent = intentForSession?.(event) || null;
  if (intent) intent.item = session.session;
  if (ignoreMissingIntent && !intent) return null;
  return {kind: 'session', payload: session, intent, allowed: dropIntentAllowsSession(session.session, intent, {sourceSlot: session.sourceSlot}), dropEffect: 'move'};
}

function applyLayoutDragIntent(event, drag, {phase = 'over'} = {}) {
  if (!drag) return false;
  event.preventDefault();
  event.stopPropagation();
  if (phase === 'over') {
    event.dataTransfer.dropEffect = drag.allowed ? drag.dropEffect : 'none';
    if (drag.allowed) showDropPreview(drag.intent);
    else clearDropPreview();
    return true;
  }
  clearDropPreview();
  if (!drag.allowed) return true;
  if (drag.kind === 'pane') swapPaneSlots(drag.intent.sourceSlot, drag.intent.targetSlot);
  else if (drag.kind === 'file') openDraggedFilesInEditor(drag.payload, {targetSlot: drag.intent.targetSlot, targetZone: drag.intent.zone});
  else dropSessionWithIntent(drag.payload.session, drag.intent, drag.payload.sourceSlot || slotForSession(drag.payload.session));
  return true;
}

function dropSessionAtEvent(event) {
  applyLayoutDragIntent(event, classifyLayoutDrag(event, {
    intentForFile: candidate => dropIntentForEvent(candidate, {allowBoundary: false}),
    intentForSession: candidate => dropIntentForEvent(candidate, {allowBoundary: true}),
    suppressSession: candidate => Boolean(candidate.target?.closest?.('.panel-head')),
  }), {phase: 'drop'});
}

function handleDropDragOver(event) {
  applyLayoutDragIntent(event, classifyLayoutDrag(event, {
    intentForFile: candidate => dropIntentForEvent(candidate, {allowBoundary: false}),
    intentForSession: candidate => dropIntentForEvent(candidate, {allowBoundary: true}),
    suppressSession: candidate => Boolean(candidate.target?.closest?.('.panel-head')),
  }));
}

function handleDropDragLeave(event) {
  const current = event.currentTarget;
  if (current?.contains(event.relatedTarget)) return;
  clearDropPreview();
}
