function emptyLayoutSlots() {
  return {[layoutTreeKey]: null};
}

function paneRoleStateFields(value = null) {
  const definition = paneRoleDefinition(value?.kind || value?.paneRole, value?.side);
  return definition.kind === paneRoleSide ? {paneRole: paneRoleSide, side: definition.side} : {};
}

function paneRoleForState(value = null) {
  return paneRoleDefinition(value?.kind || value?.paneRole, value?.side);
}

function paneRoleForSlot(slot, slots = layoutSlots) {
  return paneRoleForState(slots?.[slot]);
}

function emptyPaneState(role = null) {
  return {active: null, tabs: [], ...paneRoleStateFields(role)};
}

function emptyPlaceholderPaneState(role = null, options = {}) {
  return {
    active: null,
    tabs: [],
    placeholder: true,
    ...(options.legacy === true ? {legacyPlaceholder: true} : {}),
    ...paneRoleStateFields(role),
  };
}

function emptyPlaceholderLayoutSlots(slot = 'left') {
  const next = emptyLayoutSlots();
  next[slot] = emptyPlaceholderPaneState();
  next[layoutTreeKey] = leafNode(slot);
  return next;
}

function leafNode(slot) {
  return {slot};
}

function splitNode(direction, first, second, pct = defaultSplitPercent) {
  return {split: direction, pct: splitPercent(pct), children: [first, second]};
}

function splitPercent(value) {
  if (value === null || value === undefined || value === '') return defaultSplitPercent;
  const number = Number(value);
  if (!Number.isFinite(number)) return defaultSplitPercent;
  return Math.min(maxSplitPercent, Math.max(minSplitPercent, number));
}

function splitPercentForDisplay(value) {
  const rounded = Math.round(splitPercent(value) * 10) / 10;
  return String(rounded);
}

// Finder, Differ, and Tabber are independent tabs.  Keep every layout decision that treats them
// as a family here; callers must not infer the "Finder pane" from the currently active tab.
function layoutFileSurfaceItems() {
  if (typeof fileSurfaceItems === 'function') return fileSurfaceItems().filter(isLayoutItem);
  if (Array.isArray(fileExplorerItemIds)) return fileExplorerItemIds.filter(isLayoutItem);
  return [fileExplorerItemId].filter(isLayoutItem);
}

function layoutIsFileSurfaceItem(item) {
  if (typeof isFileSurfaceItem === 'function') return isFileSurfaceItem(item);
  return isFileExplorerItem(item);
}

function sidePaneSlots(slots = layoutSlots) {
  return layoutSlotKeys(slots).filter(slot => paneRoleForSlot(slot, slots).kind === paneRoleSide);
}

function sidePaneSlotsForSide(side, slots = layoutSlots) {
  const normalizedSide = paneSideValues.includes(side) ? side : null;
  if (!normalizedSide) return [];
  return sidePaneSlots(slots).filter(slot => paneRoleForSlot(slot, slots).side === normalizedSide);
}

function sidePaneSlot(side, slots = layoutSlots) {
  return sidePaneSlotsForSide(side, slots)[0] || null;
}

function slotIsSidePane(slot, slots = layoutSlots) {
  return Boolean(slot && paneRoleForSlot(slot, slots).kind === paneRoleSide);
}

function sidePaneMinimumViewportWidthPx() {
  return minSplitPaneWidthPx() / sidePaneRoleDefinition.maxViewportFraction;
}

function sidePanesAvailable(viewport = nativeViewport({widthOnly: true})) {
  const width = Math.max(0, Number(viewport?.width ?? viewport?.w) || 0);
  return width >= sidePaneMinimumViewportWidthPx();
}

function sidePaneConstrainedMode(viewport) {
  return !bootstrap.guestWorkspace && !sidePanesAvailable(viewport);
}

function paneRoleAllowsItemTransfer(item, sourceSlot = null, targetSlot = null, slots = layoutSlots, options = {}) {
  const targetRole = options.targetRole
    ? paneRoleForState(options.targetRole)
    : paneRoleForSlot(targetSlot, slots);
  const sourceRole = options.sourceRole
    ? paneRoleForState(options.sourceRole)
    : (sourceSlot ? paneRoleForSlot(sourceSlot, slots) : null);
  if (sourceRole && sourceSlot !== targetSlot && sourceRole.kind !== targetRole.kind
      && panePlacementForItem(item) !== panePlacementSideAllowed) return false;
  return paneRoleAllowsItem(targetRole, item, {
    allowRequiredInGeneric: options.allowRequiredInGeneric === true,
    allowCandidate: options.allowCandidate === true,
  });
}

function layoutNodeContainsSidePane(node, slots = layoutSlots) {
  return layoutLeafSlots(node).some(slot => slotIsSidePane(slot, slots));
}

function legacyUntypedFileSurfaceHomeLeaves(slots = layoutSlots) {
  const root = slots?.[layoutTreeKey];
  if (!root || root.split !== 'row' || !root.children?.length) return [];
  // The home is deliberately the *left* root branch.  A triplet the user dragged elsewhere is
  // ordinary content and must never be mistaken for a home pane during normalization.
  const left = root.children[0];
  const leaves = layoutLeafSlots(left);
  const populated = leaves.filter(slot => paneTabs(slot, slots).length > 0);
  if (!populated.length || !populated.every(slot => {
    const tabs = paneTabs(slot, slots);
    return tabs.every(layoutIsFileSurfaceItem);
  })) return [];
  return populated;
}

function layoutHasSidePane(side, slots = layoutSlots) {
  return Boolean(sidePaneSlot(side, slots));
}

function layoutWithSidePaneItems(slots = layoutSlots, items = layoutFileSurfaceItems(), options = {}) {
  const next = cloneLayoutSlots(slots);
  const side = paneSideValues.includes(options.side) ? options.side : paneSideLeft;
  const sideRole = paneRoleDefinition(paneRoleSide, side);
  const widthPercent = Number.isFinite(Number(options.widthPercent))
    ? clampSidePaneWidthPercent(options.widthPercent)
    : sidePaneDefaultWidthPercent;
  const requested = items.filter(item => isLayoutItem(item) && paneRoleAllowsItem(sideRole, item));
  const present = new Set(paneItems(next));
  const missing = requested.filter(item => !present.has(item));
  let targetSlot = sidePaneSlot(side, next);
  if (targetSlot) {
    if (missing.length) {
      const tabs = [...paneTabs(targetSlot, next), ...missing];
      next[targetSlot] = paneStateWithTabsForSlot(targetSlot, tabs, options.active || activeItemForSide(targetSlot, next) || tabs[0], next);
    }
    return compactLayoutSlots(next, {preservePlaceholderSlots: true});
  }
  if (!missing.length && !options.forceCreate) return next;
  const sideItems = options.forceCreate ? requested : missing;
  if (!sideItems.length) return next;
  const sideSlotName = side === paneSideLeft && !next.left ? 'left' : nextLayoutSlot(next);
  next[sideSlotName] = paneStateWithTabs(
    sideItems,
    options.active || sideItems[0],
    sideRole,
  );
  const existingTree = next[layoutTreeKey];
  if (existingTree) {
    next[layoutTreeKey] = side === paneSideLeft
      ? splitNode('row', leafNode(sideSlotName), existingTree, widthPercent)
      : splitNode('row', existingTree, leafNode(sideSlotName), 100 - widthPercent);
  } else {
    const fillerSlot = nextLayoutSlot(next);
    next[fillerSlot] = emptyPlaceholderPaneState();
    next[layoutTreeKey] = side === paneSideLeft
      ? splitNode('row', leafNode(sideSlotName), leafNode(fillerSlot), widthPercent)
      : splitNode('row', leafNode(fillerSlot), leafNode(sideSlotName), 100 - widthPercent);
  }
  return compactLayoutSlots(next, {preservePlaceholderSlots: true});
}

function layoutWithPreservedSidePanes(contentSlots, sourceSlots = layoutSlots) {
  let next = cloneLayoutSlots(contentSlots);
  for (const side of paneSideValues) {
    const sourceSlot = sidePaneSlot(side, sourceSlots);
    const tabs = sourceSlot ? paneTabs(sourceSlot, sourceSlots) : [];
    if (!tabs.length) continue;
    next = layoutWithSidePaneItems(next, tabs, {
      side,
      forceCreate: true,
      active: activeItemForSide(sourceSlot, sourceSlots),
      widthPercent: sidePaneWidthPercent(side, sourceSlots),
    });
  }
  return next;
}

function layoutWithDefaultLeftSidePane(slots = layoutSlots) {
  const finder = typeof finderItemId === 'string' ? finderItemId : fileExplorerItemId;
  return layoutWithSidePaneItems(slots, layoutFileSurfaceItems(), {
    side: paneSideLeft,
    forceCreate: true,
    active: finder,
  });
}

function layoutLeafSlots(node) {
  if (!node) return [];
  if (node.slot) return [node.slot];
  return (node.children || []).flatMap(layoutLeafSlots);
}

// a signature of the layout TREE SHAPE — topology + slot ids + split dirs/pcts — that
// EXCLUDES each pane's tabs order and active item (those live in the per-slot pane state, not the
// tree). Equal signatures mean a same-shape change (reorder / activate / move-within-or-between
// existing panes / replace-in-place / close-a-non-last tab) that needs no grid/topbar teardown.
function layoutShapeSignature(slots = layoutSlots) {
  const sig = node => {
    if (!node) return '';
    if (node.slot) return `S:${node.slot}`;
    return `${node.split}:${splitPercent(node.pct)}:[${(node.children || []).map(sig).join(',')}]`;
  };
  return sig(slots?.[layoutTreeKey]);
}

function layoutSlotKeys(slots = layoutSlots) {
  const treeSlots = layoutLeafSlots(slots?.[layoutTreeKey]);
  if (treeSlots.length) return treeSlots;
  return Object.keys(slots || {}).filter(key => key !== layoutTreeKey && paneHasLayoutContent(key, slots));
}

function cloneLayoutSlots(slots = layoutSlots) {
  return JSON.parse(JSON.stringify(slots || emptyLayoutSlots()));
}

function layoutSlotsSignature(slots = layoutSlots) {
  // Intentional empty peers are part of the rendered topology. Dropping them from the renderer
  // signature makes Dockview skip the load that creates a directional Move placeholder, after
  // which its unchanged old layout is adopted back over the requested split.
  return JSON.stringify(normalizeLayoutSlotsForViewport(cloneLayoutSlots(slots), {preservePlaceholderSlots: true}));
}

function layoutSlotsExactSignature(slots = layoutSlots) {
  return JSON.stringify(cloneLayoutSlots(slots));
}

function compactCurrentLayoutSlots(options = {}) {
  // A rendered placeholder is a user-requested disposable pane, not compaction debris. Preserve it
  // through the viewport normalization pass; the measured small-pane pruning that follows can still
  // remove a pane when the current viewport truly cannot fit it.
  const normalized = normalizeLayoutSlotsForViewport(layoutSlots, {preservePlaceholderSlots: true});
  // layoutSlotsSignature intentionally normalizes both inputs for renderer comparisons. That makes
  // it unable to detect a newly narrowed viewport: the old multi-pane layout is normalized before
  // comparison too. Responsive compaction instead compares the actual stored layout to the shared
  // viewport-normalized result.
  if (layoutSlotsExactSignature(normalized) === layoutSlotsExactSignature(layoutSlots)) return false;
  applyLayoutSlots(normalized, {
    focusSession: options.focusSession || focusedPanelItem || undefined,
    prune: false,
  });
  return true;
}

function nextLayoutSlot(slots = layoutSlots) {
  const used = new Set(Object.keys(slots || {}));
  let index = 1;
  while (used.has(`slot${index}`)) index += 1;
  return `slot${index}`;
}

function normalizeLayoutMode(value) {
  const text = String(value || '').trim();
  return legacyLayoutModeValues.includes(text) ? text : defaultLayoutMode;
}

function configuredDefaultLayoutMode() {
  return normalizeLayoutMode(initialSetting('general.default_layout', defaultLayoutMode));
}

function layoutModePaneCount(mode, items) {
  const count = Array.isArray(items) ? items.length : 0;
  if (!count) return 0;
  const normalized = normalizeLayoutMode(mode);
  if (normalized === 'single') return 1;
  if (normalized === 'split') return Math.min(2, count);
  if (normalized === 'grid') return Math.min(4, count);
  return count;
}

function layoutModeBaseSlots(mode) {
  if (mode === 'grid') return ['leftTop', 'rightTop', 'leftBottom', 'rightBottom'];
  if (mode === 'split') return ['left', 'right'];
  if (mode === 'wall') return ['left', 'right'];
  return ['left'];
}

function layoutModeSlotNames(mode, count, options = {}) {
  const reservedSlots = new Set(options.reservedSlots || []);
  if (options.finderSlot) reservedSlots.add(options.finderSlot);
  const used = {[layoutTreeKey]: null};
  for (const slot of reservedSlots) used[slot] = emptyPaneState();
  const slots = [];
  for (const slot of options.preferredSlots || []) {
    if (slots.length >= count) break;
    if (!slot || reservedSlots.has(slot) || used[slot]) continue;
    slots.push(slot);
    used[slot] = emptyPaneState();
  }
  for (const slot of layoutModeBaseSlots(normalizeLayoutMode(mode))) {
    if (slots.length >= count) break;
    if (reservedSlots.has(slot) || used[slot]) continue;
    slots.push(slot);
    used[slot] = emptyPaneState();
  }
  while (slots.length < count) {
    const slot = nextLayoutSlot(used);
    slots.push(slot);
    used[slot] = emptyPaneState();
  }
  return slots;
}

function partitionLayoutItems(items, count) {
  const groups = [];
  let start = 0;
  for (let index = 0; index < count; index += 1) {
    const remainingItems = items.length - start;
    const remainingGroups = count - index;
    const size = Math.ceil(remainingItems / remainingGroups);
    groups.push(items.slice(start, start + size));
    start += size;
  }
  return groups;
}

function rowTreeForSlots(slots) {
  return slots.map(leafNode).reduce((tree, leaf) => (tree ? splitNode('row', tree, leaf) : leaf), null);
}

function columnTreeForSlots(slots) {
  return slots.map(leafNode).reduce((tree, leaf) => (tree ? splitNode('column', tree, leaf) : leaf), null);
}

function gridTreeForSlots(slots) {
  if (slots.length <= 2) return rowTreeForSlots(slots);
  const left = columnTreeForSlots([slots[0], slots[2]].filter(Boolean));
  const right = columnTreeForSlots([slots[1], slots[3]].filter(Boolean));
  return right ? splitNode('row', left, right) : left;
}

function layoutModeTreeForSlots(mode, slots) {
  return normalizeLayoutMode(mode) === 'grid' ? gridTreeForSlots(slots) : rowTreeForSlots(slots);
}

function layoutSlotsForItems(items, mode, options = {}) {
  const selected = (Array.isArray(items) ? items : []).filter(item => isLayoutItem(item));
  if (!selected.length) return emptyPlaceholderLayoutSlots(options.emptySlot || 'left');
  const normalizedMode = normalizeLayoutMode(mode);
  const paneCount = layoutModePaneCount(normalizedMode, selected);
  const slots = layoutModeSlotNames(normalizedMode, paneCount, options);
  const groups = partitionLayoutItems(selected, slots.length);
  const active = selected.includes(options.active) ? options.active : selected[0];
  const next = emptyLayoutSlots();
  for (let index = 0; index < slots.length; index += 1) {
    const group = groups[index] || [];
    next[slots[index]] = paneStateWithTabs(group, group.includes(active) ? active : group[0]);
  }
  next[layoutTreeKey] = layoutModeTreeForSlots(normalizedMode, slots);
  return compactLayoutSlots(next);
}

function normalizePaneState(raw, seen, options = {}) {
  const state = emptyPaneState(raw);
  const items = Array.isArray(raw) ? raw : Array.isArray(raw?.tabs) ? raw.tabs : [];
  const preserveRemovedItems = new Set(options.preserveRemovedItems || []);
  let hadPreservedRemovedItem = false;
  for (const value of items) {
    if (preserveRemovedItems.has(String(value))) hadPreservedRemovedItem = true;
    const item = resolveLayoutItem(value);
    if (preserveRemovedItems.has(item)) hadPreservedRemovedItem = true;
    if (isLayoutItem(item) && !seen.has(item)) {
      state.tabs.push(item);
      seen.add(item);
    }
  }
  state.tabs = orderPaneTabs(state.tabs);
  const active = resolveLayoutItem(raw?.active);
  state.active = state.tabs.includes(active) ? active : state.tabs[0] || null;
  if (!state.tabs.length && !Array.isArray(raw) && raw?.placeholder === true) {
    state.placeholder = true;
    if (raw?.legacyPlaceholder === true) state.legacyPlaceholder = true;
  }
  if (!state.tabs.length && options.preserveRemovedSlots === true && hadPreservedRemovedItem) state.placeholder = true;
  return state;
}

function normalizeLayoutSlots(value, options = {}) {
  let normalized;
  if (!value || typeof value !== 'object') normalized = emptyPlaceholderLayoutSlots();
  else if (value[layoutTreeKey]) normalized = normalizeTreeLayout(value, options);
  else normalized = normalizeLegacyLayoutSlots(value, options);
  return normalized;
}

function repairRedundantLegacyPlaceholders(slots) {
  if (!slots?.[layoutTreeKey] || !sidePaneSlots(slots).length) return slots;
  const genericContentExists = layoutSlotKeys(slots).some(slot => (
    !slotIsSidePane(slot, slots) && paneTabs(slot, slots).length > 0
  ));
  if (!genericContentExists) return slots;
  const removed = new Set(layoutSlotKeys(slots).filter(slot => (
    !slotIsSidePane(slot, slots)
      && paneIsPlaceholder(slot, slots)
      && slots[slot]?.legacyPlaceholder === true
  )));
  if (!removed.size) return slots;
  const next = cloneLayoutSlots(slots);
  for (const slot of removed) delete next[slot];
  next[layoutTreeKey] = layoutTreeWithoutSlots(next[layoutTreeKey], removed);
  return next;
}

function migrateLegacyUntypedSidePane(slots, options = {}) {
  if (sidePaneSlots(slots).length) return slots;
  const legacyLeaves = legacyUntypedFileSurfaceHomeLeaves(slots);
  if (!legacyLeaves.length) return slots;
  const root = slots?.[layoutTreeKey];
  if (!root || root.split !== 'row' || !root.children?.length) return slots;
  const next = cloneLayoutSlots(slots);
  const targetSlot = legacyLeaves[0];
  const tabs = [];
  for (const slot of legacyLeaves) {
    for (const item of paneTabs(slot, slots)) if (!tabs.includes(item)) tabs.push(item);
  }
  const active = legacyLeaves.map(slot => activeItemForSide(slot, slots)).find(item => tabs.includes(item)) || tabs[0];
  next[targetSlot] = paneStateWithTabs(tabs, active, paneRoleDefinition(paneRoleSide, paneSideLeft));
  for (const slot of legacyLeaves.slice(1)) delete next[slot];
  next[layoutTreeKey] = splitNode('row', leafNode(targetSlot), root.children[1], root.pct);
  return options.compact === false ? next : compactLayoutSlots(next, {preservePlaceholderSlots: true});
}

function layoutTreeWithoutSlots(node, removedSlots) {
  if (!node) return null;
  if (node.slot) return removedSlots.has(node.slot) ? null : leafNode(node.slot);
  const children = (node.children || []).map(child => layoutTreeWithoutSlots(child, removedSlots)).filter(Boolean);
  if (!children.length) return null;
  if (children.length === 1) return children[0];
  return splitNode(node.split === 'column' ? 'column' : 'row', children[0], children[1], node.pct);
}

function clampSidePaneWidthPercent(value) {
  const maxPercent = sidePaneRoleDefinition.maxViewportFraction * 100;
  return Math.min(maxPercent, Math.max(minSplitPercent, Number(value) || sidePaneDefaultWidthPercent));
}

function layoutLeafWidthPercent(node, targetSlot, availablePercent = 100) {
  if (!node) return null;
  if (node.slot) return node.slot === targetSlot ? availablePercent : null;
  const direction = node.split === 'column' ? 'column' : 'row';
  const pct = splitPercent(node.pct);
  const childAvailable = direction === 'row'
    ? [availablePercent * pct / 100, availablePercent * (100 - pct) / 100]
    : [availablePercent, availablePercent];
  for (let index = 0; index < 2; index += 1) {
    const width = layoutLeafWidthPercent(node.children?.[index], targetSlot, childAvailable[index]);
    if (width !== null) return width;
  }
  return null;
}

function sidePaneWidthPercent(side, slots) {
  const slot = sidePaneSlot(side, slots);
  const root = slots?.[layoutTreeKey];
  if (!slot || !root) return sidePaneDefaultWidthPercent;
  return clampSidePaneWidthPercent(layoutLeafWidthPercent(root, slot) ?? sidePaneDefaultWidthPercent);
}

function sidePaneColumnTree(slotsForSide, originalTree = null) {
  const slotSet = new Set(slotsForSide);
  const removed = new Set(layoutLeafSlots(originalTree).filter(slot => !slotSet.has(slot)));
  const preserved = layoutTreeWithoutSlots(originalTree, removed);
  const onlyVertical = node => !node || node.slot || (
    node.split === 'column'
    && (node.children || []).every(onlyVertical)
  );
  if (preserved && onlyVertical(preserved) && layoutLeafSlots(preserved).length === slotsForSide.length) return preserved;
  return columnTreeForSlots(slotsForSide);
}

function nextAvailableLayoutSlot(slots, preferred = null) {
  if (preferred && preferred !== layoutTreeKey && !Object.hasOwn(slots, preferred)) return preferred;
  return nextLayoutSlot(slots);
}

function canonicalizeSidePaneLayout(slots, options = {}) {
  if (!slots?.[layoutTreeKey]) return slots;
  if (narrowSingleColumnMode()) {
    return narrowSingleColumnLayoutSlots(slots, {focusSession: options.focusSession});
  }
  if (options.allowSidePanes === false || sidePaneConstrainedMode()) {
    const generic = cloneLayoutSlots(slots);
    for (const slot of sidePaneSlots(generic)) {
      const tabs = paneTabs(slot, generic);
      generic[slot] = tabs.length
        ? paneStateWithTabs(tabs, activeItemForSide(slot, generic), paneRoleDefinition(paneRoleGeneric))
        : emptyPlaceholderPaneState(paneRoleDefinition(paneRoleGeneric));
    }
    return compactLayoutSlots(generic, {preservePlaceholderSlots: options.preservePlaceholderSlots === true});
  }

  const original = cloneLayoutSlots(slots);
  const originalSideSlots = sidePaneSlots(original);
  const sideGroups = {[paneSideLeft]: [], [paneSideRight]: []};
  const displacedGenericItems = [];
  const removedSlots = new Set(originalSideSlots);
  const next = emptyLayoutSlots();

  for (const slot of originalSideSlots) {
    const role = paneRoleForSlot(slot, original);
    const tabs = paneTabs(slot, original);
    const accepted = [];
    for (const item of tabs) {
      if (paneRoleAllowsItem(role, item)) {
        if (!sideGroups[role.side].some(group => group.tabs.includes(item))) accepted.push(item);
      } else if (!displacedGenericItems.includes(item)) {
        displacedGenericItems.push(item);
      }
    }
    if (accepted.length || paneIsPlaceholder(slot, original)) {
      sideGroups[role.side].push({
        slot,
        tabs: accepted,
        active: accepted.includes(activeItemForSide(slot, original)) ? activeItemForSide(slot, original) : accepted[0] || null,
        placeholder: !accepted.length,
      });
    }
  }

  for (const slot of layoutSlotKeys(original)) {
    if (originalSideSlots.includes(slot)) continue;
    const tabs = paneTabs(slot, original);
    const required = tabs.filter(item => panePlacementForItem(item) === panePlacementSideRequired);
    for (const item of required) {
      if (sideGroups[paneSideLeft].some(group => group.tabs.includes(item))) continue;
      if (!sideGroups[paneSideLeft].length) sideGroups[paneSideLeft].push({slot: null, tabs: [], active: null, placeholder: false});
      sideGroups[paneSideLeft][0].tabs.push(item);
      if (!sideGroups[paneSideLeft][0].active) sideGroups[paneSideLeft][0].active = item;
    }
    const genericTabs = tabs.filter(item => !required.includes(item));
    if (genericTabs.length) {
      next[slot] = paneStateWithTabs(genericTabs, activeItemForSide(slot, original), paneRoleDefinition(paneRoleGeneric));
    } else if (paneIsPlaceholder(slot, original)) {
      next[slot] = emptyPlaceholderPaneState();
    } else {
      removedSlots.add(slot);
    }
  }

  next[layoutTreeKey] = layoutTreeWithoutSlots(original[layoutTreeKey], removedSlots);
  let genericSlots = layoutLeafSlots(next[layoutTreeKey]);
  if (!genericSlots.length) {
    const fillerSlot = nextAvailableLayoutSlot(next, 'main');
    next[fillerSlot] = displacedGenericItems.length
      ? paneStateWithTabs(displacedGenericItems, displacedGenericItems[0], paneRoleDefinition(paneRoleGeneric))
      : emptyPlaceholderPaneState();
    next[layoutTreeKey] = leafNode(fillerSlot);
    genericSlots = [fillerSlot];
  } else if (displacedGenericItems.length) {
    const targetSlot = genericSlots.find(slot => !paneIsPlaceholder(slot, next)) || genericSlots[0];
    const tabs = [...paneTabs(targetSlot, next), ...displacedGenericItems.filter(item => !paneTabs(targetSlot, next).includes(item))];
    next[targetSlot] = paneStateWithTabs(tabs, activeItemForSide(targetSlot, next) || tabs[0], paneRoleDefinition(paneRoleGeneric));
  }

  const attachSide = side => {
    const groups = sideGroups[side];
    if (!groups.length) return null;
    const slotsForSide = [];
    for (const group of groups) {
      const preferred = group.slot || (side === paneSideLeft && !slotsForSide.length ? 'left' : null);
      const slot = nextAvailableLayoutSlot(next, preferred);
      next[slot] = group.placeholder
        ? emptyPlaceholderPaneState(paneRoleDefinition(paneRoleSide, side))
        : paneStateWithTabs(group.tabs, group.active || group.tabs[0], paneRoleDefinition(paneRoleSide, side));
      slotsForSide.push(slot);
    }
    return {slots: slotsForSide, tree: sidePaneColumnTree(slotsForSide, original[layoutTreeKey])};
  };
  const leftSide = attachSide(paneSideLeft);
  const rightSide = attachSide(paneSideRight);
  const contentTree = next[layoutTreeKey];
  const leftWidth = sidePaneWidthPercent(paneSideLeft, original);
  const rightWidth = sidePaneWidthPercent(paneSideRight, original);
  if (leftSide && rightSide) {
    const remainingWidth = Math.max(minSplitPercent, 100 - leftWidth);
    const rightRelativeWidth = Math.min(maxSplitPercent, Math.max(minSplitPercent, rightWidth * 100 / remainingWidth));
    const contentAndRight = splitNode('row', contentTree, rightSide.tree, 100 - rightRelativeWidth);
    next[layoutTreeKey] = splitNode('row', leftSide.tree, contentAndRight, leftWidth);
  } else if (leftSide) {
    next[layoutTreeKey] = splitNode('row', leftSide.tree, contentTree, leftWidth);
  } else if (rightSide) {
    next[layoutTreeKey] = splitNode('row', contentTree, rightSide.tree, 100 - rightWidth);
  }
  const hasSidePane = Boolean(leftSide || rightSide);
  return compactLayoutSlots(next, {
    preservePlaceholderSlots: options.preservePlaceholderSlots === true || hasSidePane,
    preserveMissingSidePane: hasSidePane,
  });
}

function normalizeTreeLayout(value, options = {}) {
  const next = emptyLayoutSlots();
  const seen = new Set();
  next[layoutTreeKey] = normalizeLayoutNode(value[layoutTreeKey], value, next, seen, options);
  const migrated = migrateLegacyUntypedSidePane(next, {compact: false});
  return canonicalizeSidePaneLayout(migrated, options);
}

function normalizeLayoutNode(node, value, next, seen, options = {}) {
  if (!node || typeof node !== 'object') return null;
  if (typeof node.slot === 'string') {
    next[node.slot] = normalizePaneState(value[node.slot], seen, options);
    return leafNode(node.slot);
  }
  const direction = node.split === 'column' ? 'column' : 'row';
  const children = (node.children || []).map(child => normalizeLayoutNode(child, value, next, seen, options)).filter(Boolean);
  if (children.length >= 2) return splitNode(direction, children[0], children[1], node.pct);
  return children[0] || null;
}

function normalizeLegacyLayoutSlots(value, options = {}) {
  const next = emptyLayoutSlots();
  const seen = new Set();
  for (const side of paneKeys) {
    next[side] = normalizePaneState(value[side], seen, options);
  }
  next[layoutTreeKey] = legacyLayoutTree(next);
  const migrated = migrateLegacyUntypedSidePane(next, {compact: false});
  return canonicalizeSidePaneLayout(migrated, options);
}

function legacyLayoutTree(slots) {
  const columns = basePaneKeys.map(column => legacyColumnTree(column, slots)).filter(Boolean);
  if (columns.length >= 2) return splitNode('row', columns[0], columns[1]);
  return columns[0] || null;
}

function legacyColumnTree(column, slots) {
  if (paneHasLayoutContent(column, slots)) return leafNode(column);
  const top = verticalSplitSlot(column, 'top');
  const bottom = verticalSplitSlot(column, 'bottom');
  const topNode = paneHasLayoutContent(top, slots) ? leafNode(top) : null;
  const bottomNode = paneHasLayoutContent(bottom, slots) ? leafNode(bottom) : null;
  if (topNode && bottomNode) return splitNode('column', topNode, bottomNode);
  return topNode || bottomNode;
}

function compactLayoutSlots(slots, options = {}) {
  const next = emptyLayoutSlots();
  for (const key of layoutSlotKeys(slots)) next[key] = paneStateForLayoutSlot(key, slots);
  const sideSlots = new Set(sidePaneSlots(slots));
  next[layoutTreeKey] = compactLayoutNode(slots[layoutTreeKey], next, {...options, sideSlots});
  const keys = layoutSlotKeys(next);
  if (keys.length && keys.every(key => paneIsPlaceholder(key, next))) return emptyPlaceholderLayoutSlots(keys[0] || 'left');
  return next[layoutTreeKey] ? next : emptyPlaceholderLayoutSlots();
}

function compactLayoutNode(node, slots, options = {}) {
  return compactLayoutNodeInfo(node, slots, options)?.node || null;
}

function compactLayoutNodeInfo(node, slots, options = {}) {
  if (!node) return null;
  if (node.slot) {
    if (!paneHasLayoutContent(node.slot, slots)) return null;
    const placeholderOnly = paneIsPlaceholder(node.slot, slots);
    const tabs = paneTabs(node.slot, slots);
    const containsSidePane = options.sideSlots?.has(node.slot) === true;
    return {
      node: leafNode(node.slot),
      containsSidePane,
      directSidePaneLeaf: containsSidePane,
      placeholderOnly,
    };
  }
  const direction = node.split === 'column' ? 'column' : 'row';
  const children = (node.children || []).map(child => compactLayoutNodeInfo(child, slots, options)).filter(Boolean);
  if (!children.length) return null;
  if (children.length === 1) return children[0];
  const hasDirectSidePaneLeaf = children.some(child => child.directSidePaneLeaf);
  // Most mutations prune a now-empty peer. Directional tab split and temporary Fill/Restore are
  // deliberately different: their empty peer is a user-visible placement target, not stale debris.
  const kept = options.preservePlaceholderSlots === true || (direction === 'row' && hasDirectSidePaneLeaf)
    ? children
    : children.filter(child => !child.placeholderOnly);
  const compacted = kept.length ? kept : [children[0]];
  if (compacted.length < 2) return compacted[0];
  const pct = splitPercentForCompactedLayoutNode(node.pct);
  const nextNode = splitNode(direction, compacted[0].node, compacted[1].node, pct);
  return {
    node: nextNode,
    containsSidePane: compacted.some(child => child.containsSidePane),
    directSidePaneLeaf: false,
    placeholderOnly: compacted.every(child => child.placeholderOnly),
  };
}

function splitPercentForCompactedLayoutNode(pct) {
  return splitPercent(pct);
}

function layoutNodeHasContent(node, slots = layoutSlots) {
  if (!node) return false;
  if (node.slot) return paneHasLayoutContent(node.slot, slots);
  return (node.children || []).some(child => layoutNodeHasContent(child, slots));
}

function layoutNodeContainsItem(node, item, slots = layoutSlots) {
  if (!node) return false;
  if (node.slot) return paneTabs(node.slot, slots).includes(item);
  return (node.children || []).some(child => layoutNodeContainsItem(child, item, slots));
}

function layoutHasHorizontalContentBeforeItem(node, item, slots = layoutSlots) {
  if (!node || node.slot) return false;
  const children = node.children || [];
  if (node.split === 'row') {
    let hasContentBefore = false;
    for (const child of children) {
      if (layoutNodeContainsItem(child, item, slots)) {
        return hasContentBefore || layoutHasHorizontalContentBeforeItem(child, item, slots);
      }
      if (layoutNodeHasContent(child, slots)) hasContentBefore = true;
    }
    return false;
  }
  return children.some(child => (
    layoutNodeContainsItem(child, item, slots)
    && layoutHasHorizontalContentBeforeItem(child, item, slots)
  ));
}

function fileExplorerNeedsLeftDock(slots = layoutSlots) {
  if (fileExplorerUsesNormalTabMovement()) return false;
  return layoutHasHorizontalContentBeforeItem(slots?.[layoutTreeKey], fileExplorerItemId, slots);
}

function normalizeFileExplorerDock(slots) {
  if (fileExplorerUsesNormalTabMovement()) return slots;
  let next = slots;
  const finderSlot = slotForItem(fileExplorerItemId, slots);
  const finderSharesPane = Boolean(finderSlot && paneTabs(finderSlot, slots).some(item => item !== fileExplorerItemId));
  if (tabletUsesDesktopLayout() && finderSharesPane) {
    // Rotating a compact tablet back to wide landscape restores the same dedicated Finder pane
    // that a laptop uses; otherwise its portrait tab would remain mixed into terminal tabs.
    next = layoutWithFileExplorerDockedLeft(slots);
  } else if (!itemInLayout(fileExplorerItemId, slots) && !fileExplorerClosedByUser() && paneItems(slots).length) {
    next = layoutWithFileExplorerDockedLeft(slots);
  } else if (fileExplorerNeedsLeftDock(slots)) {
    next = layoutWithFileExplorerDockedLeft(slots);
  }
  return layoutWithFileExplorerPeerPane(next);
}

function soleFileExplorerSlot(slots) {
  const keys = layoutSlotKeys(slots).filter(slot => paneHasLayoutContent(slot, slots));
  if (keys.length !== 1) return null;
  const slot = keys[0];
  const tabs = paneTabs(slot, slots);
  return tabs.length === 1 && tabs[0] === fileExplorerItemId ? slot : null;
}

function layoutWithFileExplorerPeerPane(slots) {
  if (fileExplorerUsesNormalTabMovement()) return slots;
  const finderSlot = soleFileExplorerSlot(slots);
  if (!finderSlot) return slots;
  const next = cloneLayoutSlots(slots);
  const peerSlot = fileExplorerPeerSlot(slots, finderSlot);
  next[peerSlot] = emptyPlaceholderPaneState();
  next[layoutTreeKey] = splitNode('row', leafNode(finderSlot), leafNode(peerSlot), sidePaneDefaultWidthPercent);
  return compactLayoutSlots(next);
}

function fileExplorerPeerSlot(slots, finderSlot) {
  const formerLeaf = layoutLeafSlots(slots?.[layoutTreeKey]).find(slot => slot !== finderSlot && !paneHasLayoutContent(slot, slots));
  if (formerLeaf) return formerLeaf;
  const dormantSlot = Object.keys(slots || {}).find(slot => slot !== layoutTreeKey && slot !== finderSlot && !paneHasLayoutContent(slot, slots));
  return dormantSlot || nextLayoutSlot(slots);
}

function layoutFromSessionList(values) {
  const seen = new Set();
  const items = [];
  for (const raw of values) {
    const item = resolveLayoutItem(raw);
    if (!isLayoutItem(item) || seen.has(item)) continue;
    items.push(item);
    seen.add(item);
  }
  const content = layoutSlotsForItems(items, configuredDefaultLayoutMode());
  if (!sidePaneConstrainedMode()) return layoutWithDefaultLeftSidePane(content);
  return layoutWithItems(content, [finderItemId], layoutLeafSlots(content[layoutTreeKey])[0]);
}

function layoutFromParam(raw, tabsRaw = '', options = {}) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (text.toLowerCase() === 'empty') return emptyPlaceholderLayoutSlots();
  if (text.startsWith(layoutTreeParamPrefix)) return treeLayoutFromParam(text.slice(layoutTreeParamPrefix.length), options);
  if (compactLayoutParamLooksLikeTree(text)) return compactTreeLayoutFromParam(text, tabsRaw, options);
  const namedSlotLayout = namedSlotLayoutFromParam(text, tabsRaw, options);
  if (namedSlotLayout) return namedSlotLayout;
  const sides = text.split(',');
  if (!sides.some(value => value.trim())) return null;
  const next = emptyLayoutSlots();
  const seen = new Set();
  for (let index = 0; index < basePaneKeys.length; index += 1) {
    const side = basePaneKeys[index];
    for (const value of (sides[index] || '').split('+')) {
      if (!value.trim()) continue;
      const item = resolveLayoutItem(value.trim());
      if (isLayoutItem(item) && !seen.has(item)) {
        if (!next[side]) next[side] = emptyPaneState();
        next[side].tabs.push(item);
        if (!next[side].active) next[side].active = item;
        seen.add(item);
      }
    }
  }
  next[layoutTreeKey] = legacyLayoutTree(next);
  return layoutHasRestorableContent(next) ? next : null;
}

function namedSlotLayoutFromParam(raw, tabsRaw, options = {}) {
  const tabStates = layoutTabStatesFromParam(tabsRaw);
  if (!tabStates.size) return null;
  const slotNames = String(raw || '')
    .split(',')
    .map(value => layoutSlotName(safeDecodeURIComponent(value.trim())))
    .filter(Boolean);
  if (!slotNames.length) return null;
  const next = emptyLayoutSlots();
  const leaves = [];
  const seen = new Set();
  for (const slot of slotNames) {
    if (seen.has(slot)) continue;
    seen.add(slot);
    const state = tabStates.get(slot);
    if (!state || !paneHasLayoutContent(slot, {[slot]: state})) continue;
    next[slot] = state;
    leaves.push(leafNode(slot));
  }
  if (!leaves.length) return null;
  next[layoutTreeKey] = leaves.reduce((tree, leaf) => (tree ? splitNode('row', tree, leaf) : leaf), null);
  const normalized = normalizeLayoutSlots(repairRedundantLegacyPlaceholders(next), options);
  return layoutHasRestorableContent(normalized) ? normalized : null;
}

function treeLayoutFromParam(raw, options = {}) {
  try {
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== 'object') return null;
    const tree = layoutTreeFromParamNode(payload.tree);
    const slots = payload.slots && typeof payload.slots === 'object' ? payload.slots : {};
    const next = emptyLayoutSlots();
    next[layoutTreeKey] = tree;
    for (const slot of layoutLeafSlots(tree)) {
      const rawState = slots[slot];
      const tabs = Array.isArray(rawState?.tabs) ? rawState.tabs : Array.isArray(rawState) ? rawState : [];
      const active = resolveLayoutItem(rawState?.active);
      next[slot] = rawState?.placeholder === true && !tabs.length
        ? emptyPlaceholderPaneState(rawState)
        : paneStateWithTabs(tabs.map(resolveLayoutItem), active, rawState);
    }
    const normalized = normalizeLayoutSlots(repairRedundantLegacyPlaceholders(next), options);
    return layoutHasRestorableContent(normalized) ? normalized : null;
  } catch (_) {
    return null;
  }
}

function compactLayoutParamLooksLikeTree(text) {
  return /^(row|col|column)(?:@\d+(?:\.\d+)?)?\(/.test(text);
}

function compactTreeLayoutFromParam(raw, tabsRaw, options = {}) {
  const parser = {text: String(raw || ''), index: 0};
  const tree = parseCompactLayoutNode(parser);
  skipCompactLayoutWhitespace(parser);
  if (!tree || parser.index !== parser.text.length) return null;
  const tabStates = layoutTabStatesFromParam(tabsRaw);
  const next = emptyLayoutSlots();
  next[layoutTreeKey] = tree;
  for (const slot of layoutLeafSlots(tree)) {
    next[slot] = tabStates.get(slot) || emptyPlaceholderPaneState();
  }
  const normalized = normalizeLayoutSlots(repairRedundantLegacyPlaceholders(next), options);
  return layoutHasRestorableContent(normalized) ? normalized : null;
}

function parseCompactLayoutNode(parser) {
  skipCompactLayoutWhitespace(parser);
  const name = readCompactLayoutToken(parser);
  if (!name) return null;
  const splitMatch = name.toLowerCase().match(/^(row|col|column)(?:@(\d+(?:\.\d+)?))?$/);
  skipCompactLayoutWhitespace(parser);
  if (splitMatch && parser.text[parser.index] === '(') {
    parser.index += 1;
    const children = [];
    while (parser.index < parser.text.length) {
      const child = parseCompactLayoutNode(parser);
      if (!child) return null;
      children.push(child);
      skipCompactLayoutWhitespace(parser);
      if (parser.text[parser.index] === ',') {
        parser.index += 1;
        continue;
      }
      if (parser.text[parser.index] === ')') {
        parser.index += 1;
        break;
      }
      return null;
    }
    if (children.length < 2) return children[0] || null;
    return splitNode(splitMatch[1] === 'row' ? 'row' : 'column', children[0], children[1], splitMatch[2]);
  }
  const slot = layoutSlotName(safeDecodeURIComponent(name));
  return slot ? leafNode(slot) : null;
}

function readCompactLayoutToken(parser) {
  const start = parser.index;
  while (parser.index < parser.text.length && !/[(),\s]/.test(parser.text[parser.index])) parser.index += 1;
  return parser.text.slice(start, parser.index);
}

function skipCompactLayoutWhitespace(parser) {
  while (/\s/.test(parser.text[parser.index] || '')) parser.index += 1;
}

function layoutTreeFromParamNode(node) {
  if (!node || typeof node !== 'object') return null;
  const slot = layoutSlotName(node.slot);
  if (slot) return leafNode(slot);
  const children = (node.children || []).map(layoutTreeFromParamNode).filter(Boolean);
  if (children.length >= 2) return splitNode(node.split === 'column' ? 'column' : 'row', children[0], children[1], node.pct);
  return children[0] || null;
}

function layoutSlotName(value) {
  const slot = String(value || '').trim();
  return slot && slot !== layoutTreeKey ? slot : null;
}

function layoutParamValue(slots) {
  const tree = slots?.[layoutTreeKey];
  if (tree) return compactLayoutTreeParam(tree);
  const keys = layoutSlotKeys(slots);
  if (!keys.length) return 'empty';
  return keys.map(side => paneTabs(side, slots).map(readableItemParam).join('+')).join(',');
}

function compactLayoutTreeParam(node) {
  if (!node) return '';
  if (node.slot) return readableParamComponent(node.slot);
  const name = node.split === 'column' ? 'col' : 'row';
  return `${name}@${splitPercentForDisplay(node.pct)}(${(node.children || []).map(compactLayoutTreeParam).filter(Boolean).join(',')})`;
}

function layoutTabsParamValue(slots) {
  const slotValues = [];
  for (const slot of layoutSlotKeys(slots)) {
    const role = paneRoleForSlot(slot, slots);
    const roleMarker = role.kind === paneRoleSide ? `${paneRoleParamPrefix}${role.side}` : '';
    if (paneIsPlaceholder(slot, slots)) {
      slotValues.push(`${readableParamComponent(slot)}:${[roleMarker, intentionalEmptyPaneParam].filter(Boolean).join(',')}`);
      continue;
    }
    const active = activeItemForSide(slot, slots);
    const tabs = paneTabs(slot, slots).map((item, index) => {
      const marker = item === active && index > 0 ? '*' : '';
      return `${readableItemParam(item)}${marker}`;
    });
    const values = [roleMarker, ...tabs].filter(Boolean);
    if (values.length) slotValues.push(`${readableParamComponent(slot)}:${values.join(',')}`);
  }
  return slotValues.join(';');
}

function layoutTabStatesFromParam(raw) {
  const result = new Map();
  for (const part of String(raw || '').split(';')) {
    if (!part.trim()) continue;
    const separator = part.indexOf(':');
    if (separator <= 0) continue;
    const slot = layoutSlotName(safeDecodeURIComponent(part.slice(0, separator)));
    if (!slot) continue;
    const tabs = [];
    let active = null;
    let placeholder = false;
    let legacyPlaceholder = false;
    let role = null;
    for (const rawItem of part.slice(separator + 1).split(',')) {
      let token = rawItem.trim();
      if (!token) continue;
      const activeToken = token.endsWith('*');
      if (activeToken) token = token.slice(0, -1);
      const decoded = safeDecodeURIComponent(token);
      if (decoded.startsWith(paneRoleParamPrefix)) {
        const side = decoded.slice(paneRoleParamPrefix.length);
        role = paneRoleDefinition(paneRoleSide, side);
        continue;
      }
      if (decoded === emptyPaneParam || decoded === intentionalEmptyPaneParam) {
        placeholder = true;
        if (decoded === emptyPaneParam) legacyPlaceholder = true;
        continue;
      }
      const item = resolveLayoutItem(decoded);
      if (isLayoutItem(item) && !tabs.includes(item)) {
        tabs.push(item);
        if (activeToken) active = item;
      }
    }
    result.set(slot, placeholder && !tabs.length
      ? emptyPlaceholderPaneState(role, {legacy: legacyPlaceholder})
      : paneStateWithTabs(tabs, active, role));
  }
  return result;
}

function readableItemParam(item) {
  // Protect canonical item percent escapes because URLSearchParams and the per-tab parser each decode once.
  return readableParamComponent(String(itemParam(item)).replaceAll('%', '%25'));
}

function readableParamComponent(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

// Legacy compatibility: old layout snapshots may still carry the merged-pane sub-tab marker. New
// yoagent/yosup URL tokens resolve directly to the standalone YO!Agent tab through TAB_TYPES.
function maybeAdoptYoagentDeepLink(params) {
  const raw = [params.get('tabs') || '', params.get('sessions') || '', params.get('active') || ''].join(',');
  const referencesYoagent = raw
    .split(/[,:|]/)
    .map(value => value.trim())
    .some(value => tabTypeForParam(value)?.key === 'yoagent');
  if (referencesYoagent) {
    infoPanelSubTab = 'yoagent';
    writeStoredInfoSubTab('yoagent');
  }
}

function maybeAdoptFileExplorerModeDeepLink(params) {
  const mode = fileExplorerModeFromUrlParam(params.get('finder'));
  if (!mode) return;
  fileExplorerMode = mode;
  writeStoredFileExplorerMode(fileExplorerMode);
}

function legacyFileSurfaceSelection(params) {
  const raw = [params?.get?.('layout') || '', params?.get?.('tabs') || '', params?.get?.('sessions') || ''].join(',');
  const hasLegacySurface = /(^|[,;:|])(?:__files__|files|changes|__changes__)(?=$|[,;:|])/.test(raw);
  if (!hasLegacySurface) return '';
  return fileExplorerItemForView(fileExplorerModeFromUrlParam(params?.get?.('finder')) || (/(^|[,;:|])(?:changes|__changes__)(?=$|[,;:|])/.test(raw) ? 'differ' : 'finder'));
}

function migrateLegacyFileSurfaceLayout(slots, params) {
  const selected = legacyFileSurfaceSelection(params);
  if (!selected) return slots;
  if (narrowSingleColumnMode()) return narrowSingleColumnLayoutSlots(slots, {focusSession: selected});
  const legacySlot = slotForItem(finderItemId, slots) || slotForItem(differItemId, slots) || slotForItem(tabberItemId, slots);
  if (!legacySlot) return layoutWithSidePaneItems(slots, fileSurfaceItems, {
    side: paneSideLeft,
    forceCreate: true,
    active: selected,
  });
  const next = cloneLayoutSlots(slots);
  const tabs = paneTabs(legacySlot, next);
  for (const item of fileSurfaceItems) if (!tabs.includes(item)) tabs.push(item);
  next[legacySlot] = paneStateWithTabsForSlot(legacySlot, tabs, selected, next);
  return next;
}

function layoutUrlStateFromParams(params) {
  const raw = params?.get?.('state') || '';
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function layoutUrlStringArray(values, limit = 1000) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const value of values) {
    const text = String(value || '').trim();
    if (!text) continue;
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function layoutUrlReplaceSet(target, values, limit = 1000) {
  if (!target?.clear) return;
  target.clear();
  for (const value of layoutUrlStringArray(values, limit)) target.add(value);
}

function layoutUrlSetSnapshot(set, limit = 1000) {
  return Array.from(set || []).map(item => String(item || '')).filter(Boolean).slice(0, limit).sort();
}

function layoutUrlFinderSeed() {
  const root = fileExplorerRoot || (typeof fileExplorerRootForOpen === 'function' ? fileExplorerRootForOpen() : '') || homePath || '/';
  return {
    root,
    rootMode: fileExplorerRootMode === 'fixed' ? 'fixed' : 'sync',
    session: typeof fileExplorerFinderTargetSession === 'function' ? fileExplorerFinderTargetSession() : '',
    differSession: typeof fileExplorerSessionFilesTargetSession === 'function' ? fileExplorerSessionFilesTargetSession() : '',
  };
}

function layoutUrlDiffRefsByRepoSnapshot() {
  const result = {};
  for (const [repo, refs] of Object.entries(diffRefsByRepo || {})) {
    const cleanRepo = String(repo || '').trim();
    if (!cleanRepo || !refs || typeof refs !== 'object') continue;
    result[cleanRepo] = {
      from: cleanDiffRef(refs.from, 'HEAD'),
      to: cleanDiffRef(refs.to, 'current'),
    };
  }
  return result;
}

function layoutUrlCleanDiffRefsByRepo(value) {
  const result = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [repo, refs] of Object.entries(value)) {
    const cleanRepo = String(repo || '').trim();
    if (!cleanRepo || !refs || typeof refs !== 'object') continue;
    result[cleanRepo] = {
      from: cleanDiffRef(refs.from, 'HEAD'),
      to: cleanDiffRef(refs.to, 'current'),
    };
  }
  return result;
}

function isPdfSidebarView(value) {
  return Number.isInteger(value) && value >= 1 && value <= 4;
}

function normalizedPdfViewport(value) {
  if (!value || !Number.isSafeInteger(value.page) || value.page < 1
      || !Number.isSafeInteger(value.activePage) || value.activePage < 1
      || !Number.isFinite(value.left) || Math.abs(value.left) > 1e6
      || !Number.isFinite(value.top) || Math.abs(value.top) > 1e6) return null;
  const zoom = typeof value.zoom === 'string' ? value.zoom : '';
  const scale = Number(zoom);
  if (!/^(auto|page-actual|page-fit|page-width|page-height)$/.test(zoom)
      && (!Number.isFinite(scale) || scale < 0.1 || scale > 10 || String(scale) !== zoom)) return null;
  const viewport = {page: value.page, activePage: value.activePage, left: Math.round(value.left), top: Math.round(value.top), zoom};
  if ([0, 90, 180, 270].includes(value.rotation)) viewport.rotation = value.rotation;
  if ([0, 1, 2, 3].includes(value.scrollMode)) viewport.scrollMode = value.scrollMode;
  if ([0, 1, 2].includes(value.spreadMode)) viewport.spreadMode = value.spreadMode;
  return viewport;
}

function pdfReloadLayoutUrl() {
  const url = new URL(location.href);
  // A reload can target the previous state snapshot while the URL timer finishes.
  url.searchParams.delete('state');
  return url.href;
}

function storePdfReloadViewport(item, viewport) {
  const saved = safeJsonParse(sessionStorageGet(pdfReloadViewportStorageKey), null);
  const url = viewport ? pdfReloadLayoutUrl() : saved?.url;
  const viewports = {...(saved && saved.url === url ? saved.viewports : {})};
  if (viewport) viewports[item] = viewport;
  else if (viewports[item]) delete viewports[item];
  else return;
  if (Object.keys(viewports).length) {
    sessionStorageSet(pdfReloadViewportStorageKey, JSON.stringify({url, viewports}));
  } else sessionStorageRemove(pdfReloadViewportStorageKey);
}

function forgetFileEditorViewState(item) {
  if (fileEditorViewState.get(item)?.pdfViewport) storePdfReloadViewport(item, null);
  fileEditorViewState.delete(item);
}

function applyPdfViewportAfterReload(state) {
  const raw = sessionStorageGet(pdfReloadViewportStorageKey);
  if (!raw) return;
  sessionStorageRemove(pdfReloadViewportStorageKey);
  if (globalThis.performance?.getEntriesByType?.('navigation')[0]?.type !== 'reload') return;
  const saved = safeJsonParse(raw, null);
  if (saved?.url !== pdfReloadLayoutUrl() || !Array.isArray(state?.editor?.modes)) return;
  for (const entry of state.editor.modes) {
    if (typeof entry?.path !== 'string') continue;
    const viewport = normalizedPdfViewport(saved.viewports?.[entry.item || fileEditorItemFor(entry.path)]);
    if (!viewport) continue;
    entry.pdfViewport = viewport;
    entry.pdfPage = viewport.activePage;
  }
}

function layoutUrlEditorModesSnapshot() {
  const modes = [];
  const seen = new Set();
  const addMode = (path, item = null, mode = '') => {
    const cleanPath = String(path || '').trim();
    const cleanItem = item && isFileEditorItem(item) ? item : '';
    const cleanMode = editorViewModes.has(mode) ? mode : editorViewModeFor(cleanPath, cleanItem || null);
    if (!cleanPath || !editorViewModes.has(cleanMode)) return;
    const key = `${cleanPath}\n${cleanItem || cleanPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    const entry = {path: cleanPath, item: cleanItem, mode: cleanMode};
    const itemKey = cleanItem || fileEditorItemFor(cleanPath);
    const state = fileEditorStateForItem(cleanPath, itemKey);
    const viewState = fileEditorViewState.get(itemKey);
    if (Number.isSafeInteger(viewState?.pdfPage) && viewState.pdfPage > 0) entry.pdfPage = viewState.pdfPage;
    if (isPdfSidebarView(viewState?.pdfSidebarView)) entry.pdfSidebarView = viewState.pdfSidebarView;
    if (typeof viewState?.pdfSidebarOpen === 'boolean') entry.pdfSidebarOpen = viewState.pdfSidebarOpen;
    const pdfViewport = normalizedPdfViewport(viewState?.pdfViewport);
    if (pdfViewport) entry.pdfViewport = pdfViewport;
    if (viewState) {
      entry.viewState = {
        top: Math.max(0, Math.round(Number(viewState.scrollTop || 0))),
        left: Math.max(0, Math.round(Number(viewState.scrollLeft || 0))),
        anchor: Math.max(0, Math.round(Number(viewState.anchor || 0))),
        head: Math.max(0, Math.round(Number(viewState.head ?? viewState.anchor ?? 0))),
        line: Math.max(0, Math.round(Number(viewState.line || 0))),
      };
    }
    if (cleanMode === 'diff') {
      const refs = diffRefParams(fileRepoForPath(cleanPath));
      entry.diffFromRef = cleanDiffRef(state?.diffPinnedFromRef || state?.diffFromRef || refs.from || 'HEAD', 'HEAD');
      entry.diffToRef = cleanDiffRef(state?.diffPinnedToRef || state?.diffToRef || refs.to || 'current', 'current');
      entry.diffExpandUnchanged = fileEditorDiffExpandUnchangedForItem(itemKey);
      if (state?.historicalComparisonKind) entry.historicalComparisonKind = state.historicalComparisonKind;
      if (state?.historical === true && gitDiffItemPath(state.closeReturnToItem)) entry.returnToItem = state.closeReturnToItem;
    }
    modes.push(entry);
  };
  for (const item of paneItems(layoutSlots)) {
    if (!isFileEditorItem(item)) continue;
    const path = fileItemPath(item);
    if (path) addMode(path, item, editorViewModeFor(path, item));
  }
  for (const [path, state] of fileState.entries()) {
    const viewModes = state?.viewMode instanceof Map ? state.viewMode : fileEditorViewModesForPath(path);
    for (const [key, mode] of viewModes.entries()) addMode(path, key === path ? '' : key, mode);
  }
  return modes;
}

function layoutUrlRememberEditorViewState(payload = {}, top = 0, left = 0) {
  const path = String(payload.path || '').trim();
  const item = String(payload.item || '').trim();
  const key = item && isFileEditorItem(item) ? item : (path ? fileEditorItemFor(path) : '');
  if (!key) return;
  const previous = fileEditorViewState.get(key) || {};
  fileEditorViewState.set(key, {
    ...previous,
    scrollTop: Math.max(0, Math.round(Number(top || 0))),
    scrollLeft: Math.max(0, Math.round(Number(left || 0))),
    anchor: Math.max(0, Math.round(Number(payload.anchor ?? previous.anchor ?? 0))),
    head: Math.max(0, Math.round(Number(payload.head ?? payload.anchor ?? previous.head ?? previous.anchor ?? 0))),
    line: Math.max(0, Math.round(Number(payload.line ?? previous.line ?? 0))),
    scrollSnapshot: previous.scrollSnapshot || null,
  });
}

function applyLayoutUrlEditorModeEntry(entry = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const path = String(entry.path || '').trim();
  const item = String(entry.item || '').trim();
  const mode = String(entry.mode || '').trim();
  if (!path || !editorViewModes.has(mode)) return null;
  const cleanItem = item && isFileEditorItem(item) ? item : '';
  if (cleanItem && !fileState.has(path) && typeof registerFileEditorLayoutItem === 'function') {
    registerFileEditorLayoutItem(path, {item: cleanItem});
  }
  const key = cleanItem || path;
  fileEditorViewModesForPath(path, true).set(key, mode);
  const pdfState = {};
  if (Number.isSafeInteger(entry.pdfPage) && entry.pdfPage > 0) pdfState.pdfPage = entry.pdfPage;
  if (isPdfSidebarView(entry.pdfSidebarView)) pdfState.pdfSidebarView = entry.pdfSidebarView;
  if (typeof entry.pdfSidebarOpen === 'boolean') pdfState.pdfSidebarOpen = entry.pdfSidebarOpen;
  const pdfViewport = normalizedPdfViewport(entry.pdfViewport);
  if (pdfViewport) pdfState.pdfViewport = pdfViewport;
  if (Object.keys(pdfState).length) {
    const viewKey = cleanItem || fileEditorItemFor(path);
    fileEditorViewState.set(viewKey, {...fileEditorViewState.get(viewKey), ...pdfState});
  }
  const viewState = entry.viewState && typeof entry.viewState === 'object' ? entry.viewState : null;
  if (viewState) {
    layoutUrlRememberEditorViewState({path, item: cleanItem, anchor: viewState.anchor, head: viewState.head, line: viewState.line}, viewState.top, viewState.left);
    const line = Math.floor(Number(viewState.line) || 0);
    if (line > 0 && typeof requestFileEditorLineTarget === 'function') requestFileEditorLineTarget(key, line);
  }
  if (mode === 'diff') {
    const state = fileEditorStateForItem(path, cleanItem || null, Boolean(cleanItem));
    if (state) {
      state.diffPinnedFromRef = cleanDiffRef(entry.diffFromRef || state.diffPinnedFromRef || state.diffFromRef || 'HEAD', 'HEAD');
      state.diffPinnedToRef = cleanDiffRef(entry.diffToRef || state.diffPinnedToRef || state.diffToRef || 'current', 'current');
      if (state.historical === true && ['parent', 'root-empty-tree', 'merge-first-parent'].includes(entry.historicalComparisonKind)) state.historicalComparisonKind = entry.historicalComparisonKind;
      if (state.historical === true && gitDiffItemPath(entry.returnToItem)) state.closeReturnToItem = entry.returnToItem;
    }
    if ('diffExpandUnchanged' in entry && cleanItem) fileEditorDiffExpandOverrides.set(cleanItem, entry.diffExpandUnchanged === true);
  }
  return {path, item: cleanItem, mode};
}

function layoutUrlFinderStateSnapshot() {
  return {
    ...layoutUrlFinderSeed(),
    showHidden: fileExplorerShowHidden === true,
    treeDateMode: fileExplorerTreeDateModeForView('finder'),
    treeSortMode: fileExplorerTreeSortModeForView('finder'),
    sessionFilesSortMode: fileExplorerTreeSortModeForView('differ'),
    viewSettings: fileExplorerViewSettings,
    diffRefFrom: cleanDiffRef(diffRefFrom, 'HEAD'),
    diffRefTo: cleanDiffRef(diffRefTo, 'current'),
    expanded: layoutUrlSetSnapshot(fileExplorerExpanded),
    syncUserExpansionState: typeof fileExplorerSyncTargetExpansionSnapshot === 'function' ? fileExplorerSyncTargetExpansionSnapshot() : [],
    selectedPaths: layoutUrlSetSnapshot(fileExplorerSelectedPaths),
    selectionAnchor: fileExplorerSelectionAnchor || '',
    selectionLead: fileExplorerSelectionLead || '',
    changesFolderCollapsed: layoutUrlSetSnapshot(changesFolderCollapsed),
    changesRepoCollapsed: layoutUrlSetSnapshot(changesRepoCollapsed),
    diffRefsByRepo: layoutUrlDiffRefsByRepoSnapshot(),
  };
}

function layoutUrlEditorStateSnapshot() {
  return {
    globalThemeMode: normalizeGlobalThemeMode(globalThemeMode),
    terminalThemeMode: normalizeTerminalThemeMode(terminalThemeMode),
    themeMode: normalizeEditorThemeMode(fileEditorThemeMode),
    previewDisplayMode: normalizeEditorPreviewDisplayMode(fileEditorPreviewDisplayMode),
    wrapEnabled: fileEditorWrapEnabled === true,
    lineNumbersEnabled: fileEditorLineNumbersEnabled === true,
    blameEnabled: fileEditorBlameEnabled === true,
    diffExpandUnchanged: diffExpandUnchanged === true,
    previewFontSize: clampEditorPreviewFontSize(editorPreviewFontSize),
    modes: layoutUrlEditorModesSnapshot(),
  };
}

function layoutUrlPreferencesStateSnapshot() {
  return {
    searchText: String(preferencesSearchText || '').slice(0, 2000),
    collapsedSections: layoutUrlSetSnapshot(collapsedPreferenceSections, 200),
    resetConfirmVisible: preferencesResetConfirmVisible === true,
  };
}

function layoutUrlFileSurfaceMode(element) {
  const panel = element?.closest?.('.file-explorer-panel');
  return fileExplorerModeFromUrlParam(fileExplorerViewForItem(panel?.dataset?.panelItem))
    || normalizeFileExplorerMode(fileExplorerMode);
}

function layoutUrlScrollTargetForElement(element) {
  if (!element?.closest) return null;
  const editorPanel = element.closest('.file-editor-panel');
  if (editorPanel?.dataset?.filePath) {
    const item = editorPanel.dataset.layoutItem || (typeof fileEditorPanelItem === 'function' ? fileEditorPanelItem(editorPanel) : '') || '';
    const path = editorPanel.dataset.filePath || '';
    const source = element.closest('.file-editor-preview-pane-panel') ? 'preview' : 'editor';
    const scroller = source === 'preview'
      ? editorPanel.querySelector('.file-editor-preview-pane-panel')
      : (editorPanel._cmView?.scrollDOM || element.closest('.cm-scroller'));
    if (scroller) return {target: `editor:${item || path}:${source}`, kind: 'editor', item, path, source, element: scroller, panel: editorPanel};
  }
  const finderScroller = element.closest('.file-explorer-tree-panel, .file-explorer-changes-panel');
  if (finderScroller) {
    const mode = layoutUrlFileSurfaceMode(finderScroller);
    return {target: `finder:${mode}`, kind: 'finder', mode, element: finderScroller};
  }
  const preferencesScroller = element.closest('.preferences-scroll');
  if (preferencesScroller) return {target: 'preferences', kind: 'preferences', element: preferencesScroller};
  const infoScroller = element.closest('#info-content');
  if (infoScroller) return {target: 'info', kind: 'info', element: infoScroller};
  const terminal = element.closest('.terminal[id^="term-"]');
  if (terminal) {
    const session = terminal.id.slice('term-'.length);
    const terminalItem = terminals.get(session);
    const viewport = terminal.querySelector('.xterm-viewport') || element;
    return {target: `terminal:${session}`, kind: 'terminal', session, element: viewport, term: terminalItem?.term || null};
  }
  return null;
}

function layoutUrlScrollPayloadForElement(element) {
  const descriptor = layoutUrlScrollTargetForElement(element);
  if (!descriptor?.target || !descriptor.element) return null;
  const payload = {
    target: descriptor.target,
    kind: descriptor.kind,
    top: Math.max(0, Math.round(Number(descriptor.element.scrollTop || 0))),
    left: Math.max(0, Math.round(Number(descriptor.element.scrollLeft || 0))),
  };
  if (descriptor.kind === 'editor') {
    payload.path = descriptor.path || '';
    payload.item = descriptor.item || '';
    payload.source = descriptor.source || 'editor';
    const view = descriptor.panel?._cmView || null;
    const selection = view?.state?.selection?.main;
    if (selection) {
      payload.anchor = Math.max(0, Number(selection.anchor || 0));
      payload.head = Math.max(0, Number(selection.head ?? selection.anchor ?? 0));
    }
    if (typeof fileEditorVisibleLineNumber === 'function') {
      const line = fileEditorVisibleLineNumber(view);
      if (line > 0) payload.line = line;
    }
  } else if (descriptor.kind === 'finder') {
    payload.mode = descriptor.mode || '';
  } else if (descriptor.kind === 'terminal') {
    payload.session = descriptor.session || '';
    const viewportY = Number(descriptor.term?.buffer?.active?.viewportY);
    if (Number.isFinite(viewportY)) payload.top = Math.max(0, Math.round(viewportY));
  }
  return payload;
}

function layoutUrlScrollStateSnapshot() {
  const selectors = [
    '.preferences-scroll',
    '#info-content',
    '.file-explorer-tree-panel',
    '.file-explorer-changes-panel',
    '.file-editor-preview-pane-panel',
    '.file-editor-codemirror-panel .cm-scroller',
    '.terminal[id^="term-"] .xterm-viewport',
  ];
  const byTarget = new Map();
  for (const selector of selectors) {
    for (const element of document.querySelectorAll(selector)) {
      const rect = element?.getBoundingClientRect?.();
      if (rect && rect.width <= 0 && rect.height <= 0) continue;
      const payload = layoutUrlScrollPayloadForElement(element);
      if (payload?.target) byTarget.set(payload.target, payload);
    }
  }
  return Array.from(byTarget.values()).slice(0, 100);
}

function layoutUrlScrollElementForPayload(payload = {}) {
  const target = String(payload.target || '');
  if (target.startsWith('editor:')) {
    const path = String(payload.path || '');
    const item = String(payload.item || '');
    const source = String(payload.source || 'editor') === 'preview' ? 'preview' : 'editor';
    const panels = Array.from(document.querySelectorAll('.file-editor-panel'));
    const panel = panels.find(candidate => item ? candidate.dataset?.layoutItem === item : path && candidate.dataset?.filePath === path);
    if (!panel) return null;
    const element = source === 'preview'
      ? panel.querySelector('.file-editor-preview-pane-panel')
      : (panel._cmView?.scrollDOM || panel.querySelector('.cm-scroller'));
    return element ? {kind: 'editor', element, panel} : null;
  }
  if (target.startsWith('finder:')) {
    const mode = String(payload.mode || target.slice('finder:'.length) || '');
    const selector = mode === 'diff' || mode === 'tabber' ? '.file-explorer-changes-panel' : '.file-explorer-tree-panel';
    const elements = Array.from(document.querySelectorAll(selector)).filter(node => layoutUrlFileSurfaceMode(node) === mode);
    const element = elements.find(node => node.offsetParent !== null) || elements[0];
    return element ? {kind: 'finder', element} : null;
  }
  if (target === 'preferences') {
    const element = Array.from(document.querySelectorAll('.preferences-scroll')).find(node => node.offsetParent !== null) || document.querySelector('.preferences-scroll');
    return element ? {kind: 'preferences', element} : null;
  }
  if (target === 'info') {
    const element = document.getElementById('info-content');
    return element ? {kind: 'info', element} : null;
  }
  if (target.startsWith('terminal:')) {
    const session = String(payload.session || target.slice('terminal:'.length) || '');
    const terminalItem = terminals.get(session);
    const element = terminalItem?.container?.querySelector?.('.xterm-viewport') || null;
    return terminalItem ? {kind: 'terminal', term: terminalItem.term, element} : null;
  }
  return null;
}

function applyLayoutUrlScrollSnapshot(scroll = [], deferredOwner = null) {
  if (!Array.isArray(scroll)) return;
  for (const payload of scroll.slice(0, 100)) {
    if (!payload || typeof payload !== 'object') continue;
    const top = Math.max(0, Math.round(Number(payload.top || 0)));
    const left = Math.max(0, Math.round(Number(payload.left || 0)));
    if (String(payload.kind || '') === 'editor' || String(payload.target || '').startsWith('editor:')) {
      layoutUrlRememberEditorViewState(payload, top, left);
    }
    const descriptor = layoutUrlScrollElementForPayload(payload);
    if (!descriptor) continue;
    if (descriptor.kind === 'terminal' && typeof descriptor.term?.scrollToLine === 'function') {
      descriptor.term.scrollToLine(top);
      continue;
    }
    if (deferredOwner) {
      writeDeferredElementScrollIfOwned(deferredOwner, descriptor.element, {top, left}, 'layout-url-scroll-restore');
    } else {
      writeOwnedElementScroll(descriptor.element, {top, left}, 'layout-url-scroll-restore');
    }
    if (descriptor.kind === 'editor') descriptor.panel?._cmView?.requestMeasure?.();
  }
}

function applyLayoutUrlFinderSeed(finder = {}) {
  if (!finder || typeof finder !== 'object') return;
  if ('mode' in finder) fileExplorerMode = normalizeFileExplorerMode(finder.mode);
  if ('rootMode' in finder) fileExplorerRootMode = finder.rootMode === 'fixed' ? 'fixed' : 'sync';
  if ('root' in finder) {
    const root = String(finder.root || '').trim();
    if (root) {
      const expandedRoot = normalizeDirectoryPath(expandUserPath(root));
      // macOS keeps an empty `/home` compatibility symlink. Older saved layouts can retain it
      // even though the server bootstrap identifies the real user home under `/Users`; migrate
      // that stale root before the first Finder request so reload cannot restore an empty tree.
      fileExplorerRoot = expandedRoot === '/home' && homePath && homePath !== '/home'
        ? normalizeDirectoryPath(homePath)
        : expandedRoot;
      layoutUrlState.finderRootKindUnverified = true;
    }
  }
  if ('session' in finder && isTmuxSession(String(finder.session || '').trim())) {
    setFileExplorerFinderSessionSelection(String(finder.session || '').trim());
    setExplicitPaneFocusItem(fileExplorerFinderSelectedSession, {allowInactive: true});
  }
  if ('differSession' in finder && isTmuxSession(String(finder.differSession || '').trim())) {
    fileExplorerChangesSelectedSession = String(finder.differSession || '').trim();
  }
  if ('showHidden' in finder) fileExplorerShowHidden = finder.showHidden === true;
  applyFileExplorerViewSettingsSeed(finder);
  if ('diffRefFrom' in finder) diffRefFrom = cleanDiffRef(finder.diffRefFrom, diffRefFrom || 'HEAD');
  if ('diffRefTo' in finder) diffRefTo = cleanDiffRef(finder.diffRefTo, diffRefTo || 'current');
  if ('diffRefsByRepo' in finder) diffRefsByRepo = layoutUrlCleanDiffRefsByRepo(finder.diffRefsByRepo);
  if ('expanded' in finder) layoutUrlReplaceSet(fileExplorerExpanded, finder.expanded);
  if ('syncUserExpansionState' in finder && typeof applyFileExplorerSyncUserExpansionState === 'function') {
    applyFileExplorerSyncUserExpansionState(finder.syncUserExpansionState);
  } else if (fileExplorerRootMode === 'sync' && Array.isArray(finder.expanded)) {
    applyFileExplorerSyncUserExpansionState([]);
  }
  if ('selectedPaths' in finder) layoutUrlReplaceSet(fileExplorerSelectedPaths, finder.selectedPaths);
  if ('selectionAnchor' in finder) fileExplorerSelectionAnchor = String(finder.selectionAnchor || '');
  if ('selectionLead' in finder) fileExplorerSelectionLead = String(finder.selectionLead || '');
  if ('changesFolderCollapsed' in finder) layoutUrlReplaceSet(changesFolderCollapsed, finder.changesFolderCollapsed);
  if ('changesRepoCollapsed' in finder) layoutUrlReplaceSet(changesRepoCollapsed, finder.changesRepoCollapsed);
}

function applyEditorStateFields(editor = {}, {applyModeEntry = null} = {}) {
  if (!editor || typeof editor !== 'object') return;
  if ('globalThemeMode' in editor) globalThemeMode = normalizeGlobalThemeMode(editor.globalThemeMode);
  if ('terminalThemeMode' in editor) terminalThemeMode = normalizeTerminalThemeMode(editor.terminalThemeMode);
  if ('themeMode' in editor) fileEditorThemeMode = normalizeEditorThemeMode(editor.themeMode);
  if ('previewDisplayMode' in editor) fileEditorPreviewDisplayMode = normalizeEditorPreviewDisplayMode(editor.previewDisplayMode);
  if ('wrapEnabled' in editor) fileEditorWrapEnabled = editor.wrapEnabled === true;
  if ('lineNumbersEnabled' in editor) fileEditorLineNumbersEnabled = editor.lineNumbersEnabled === true;
  if ('blameEnabled' in editor) fileEditorBlameEnabled = editor.blameEnabled === true;
  if ('diffExpandUnchanged' in editor) diffExpandUnchanged = editor.diffExpandUnchanged === true;
  if ('previewFontSize' in editor) editorPreviewFontSize = clampEditorPreviewFontSize(editor.previewFontSize);
  for (const entry of (Array.isArray(editor.modes) ? editor.modes : [])) applyModeEntry?.(entry);
}

function applyLayoutUrlPreferencesSeed(preferences = {}, options = {}) {
  if (!preferences || typeof preferences !== 'object') return;
  if ('searchText' in preferences) preferencesSearchText = String(preferences.searchText || '');
  if (Array.isArray(preferences.collapsedSections)) {
    const sections = options.includeLocalizedSections === true ? preferenceSections() : [];
    setCollapsedPreferenceSections(layoutUrlStringArray(preferences.collapsedSections, 200), {sections});
  }
  if ('resetConfirmVisible' in preferences) preferencesResetConfirmVisible = preferences.resetConfirmVisible === true;
}

function applyLayoutUrlStateSeed(state) {
  if (!state || typeof state !== 'object') return false;
  applyLayoutUrlFinderSeed(state.finder || {});
  applyEditorStateFields(state.editor || {}, {applyModeEntry: applyLayoutUrlEditorModeEntry});
  applyLayoutUrlGitDiffState(state.gitDiff);
  applyLayoutUrlPreferencesSeed(state.preferences || {});
  layoutUrlState.pending = state;
  layoutUrlState.applied = false;
  return true;
}

function maybeAdoptLayoutStateDeepLink(params) {
  const state = layoutUrlStateFromParams(params);
  applyPdfViewportAfterReload(state);
  if (!state) return;
  applyLayoutUrlStateSeed(state);
}

function restoreLayoutUrlTabHistory() {
  const visibleItems = new Set(paneItems(layoutSlots));
  const history = layoutUrlStringArray(layoutUrlState.pending?.tabHistory, 1000)
    .map(resolveLayoutItem)
    .filter(item => visibleItems.has(item));
  restoreTabActivationHistory(history);
}

function layoutUrlStateSnapshot() {
  const state = {v: 1};
  const visibleItems = new Set(paneItems(layoutSlots));
  const tabHistory = [...tabActivationOrder.entries()]
    .filter(([item]) => visibleItems.has(item))
    .sort((a, b) => b[1] - a[1])
    .map(([item]) => item);
  if (tabHistory.length) state.tabHistory = tabHistory;
  if (paneItems(layoutSlots).some(isFileExplorerItem)) state.finder = layoutUrlFinderStateSnapshot();
  const editor = layoutUrlEditorStateSnapshot();
  if (editor.modes.length) state.editor = editor;
  const gitDiff = layoutUrlGitDiffStateSnapshot();
  if (gitDiff.length) state.gitDiff = gitDiff;
  if (paneItems(layoutSlots).includes(prefsItemId)) state.preferences = layoutUrlPreferencesStateSnapshot();
  const scroll = layoutUrlScrollStateSnapshot();
  if (scroll.length) state.scroll = scroll;
  return Object.keys(state).length > 1 ? state : null;
}

function layoutUrlStateParamValue() {
  const state = layoutUrlStateSnapshot();
  if (!state) return '';
  try {
    return readableParamComponent(JSON.stringify(state));
  } catch (_) {
    return '';
  }
}

function applyPendingLayoutUrlState() {
  if (layoutUrlState.applied) return false;
  const state = layoutUrlState.pending;
  if (!state || typeof state !== 'object') {
    layoutUrlState.applied = true;
    return false;
  }
  applyLayoutUrlPreferencesSeed(state.preferences || {}, {includeLocalizedSections: true});
  if (Array.isArray(state.scroll)) {
    const scrollOwner = createPassiveDeferredElementScrollOwner(
      ...state.scroll.map(payload => layoutUrlScrollElementForPayload(payload)?.element).filter(Boolean),
    );
    applyLayoutUrlScrollSnapshot(state.scroll, scrollOwner);
    requestAnimationFrame(() => applyLayoutUrlScrollSnapshot(state.scroll, scrollOwner));
    setTimeout(() => applyLayoutUrlScrollSnapshot(state.scroll, scrollOwner), 0);
  }
  layoutUrlState.applied = true;
  return true;
}

function schedulePendingLayoutUrlStateApply() {
  if (!layoutUrlState.pending || layoutUrlState.applied) return;
  requestAnimationFrame(applyPendingLayoutUrlState);
  setTimeout(applyPendingLayoutUrlState, 0);
}

function scheduleLayoutUrlStateRefresh() {
  if (layoutUrlState.refreshTimer) return;
  const timer = setTimeout(() => {
    if (layoutUrlState.refreshTimer !== timer) return;
    layoutUrlState.refreshTimer = null;
    updateActiveSessionParam();
  }, 250);
  layoutUrlState.refreshTimer = timer;
}

function refreshLayoutUrlStateSoon() {
  scheduleLayoutUrlStateRefresh();
}

function mobileRecentTmuxItems() {
  const source = Array.isArray(bootstrap.recentSessions) && bootstrap.recentSessions.length
    ? bootstrap.recentSessions
    : visibleSessions;
  const items = [];
  for (const value of source) {
    const item = resolveLayoutItem(value);
    if (isTmuxSession(item) && !items.includes(item)) items.push(item);
    if (items.length >= mobileSinglePaneTabLimit) break;
  }
  return items;
}

function narrowFileSurfaceSelection(items, preferred = null) {
  const surfaces = items.filter(layoutIsFileSurfaceItem);
  if (!surfaces.length) return {items, selected: null};
  const selected = layoutIsFileSurfaceItem(preferred) ? preferred : surfaces[0];
  return {items: items.filter(item => !layoutIsFileSurfaceItem(item) || item === selected), selected};
}

function mobileSinglePaneLayoutSlots(slots = null, options = {}) {
  const requested = slots && typeof slots === 'object' ? paneItems(slots) : [];
  // A URL can restore several desktop panes into one phone pane. Its visible active tabs carry
  // the only durable selection signal at boot, so retain the final one instead of discarding it
  // and always selecting the first recent session.
  const restoredActive = requested.length ? activePaneItems(slots).at(-1) : null;
  const explicitFocus = resolveLayoutItem(options.focusSession);
  const preferred = explicitFocus || resolveLayoutItem(restoredActive);
  // Seed a fresh phone view from the three most-recent tmux sessions, but once it has a concrete
  // layout, treat that list as the user's selection. Otherwise closing a tab immediately adds it
  // back on the next one-column normalization.
  // A created or explicitly selected tab must win the three-tab phone budget. Without putting it
  // first, launching another terminal successfully creates tmux state but normalization retains
  // older tabs and makes the launch look like a no-op.
  const candidates = requested.length
    ? (explicitFocus ? [explicitFocus, ...requested] : requested)
    : [preferred, ...mobileRecentTmuxItems()];
  const tmuxItems = [];
  for (const item of candidates) {
    if (isTmuxSession(item) && !tmuxItems.includes(item)) tmuxItems.push(item);
    if (tmuxItems.length >= mobileSinglePaneTabLimit) break;
  }
  const supplementary = [];
  for (const item of candidates) {
    if (isLayoutItem(item) && !isTmuxSession(item) && !supplementary.includes(item)) supplementary.push(item);
  }
  const selected = narrowFileSurfaceSelection([...tmuxItems, ...supplementary], preferred);
  const active = selected.items.includes(preferred) ? preferred : selected.selected || selected.items[0] || null;
  return layoutSlotsForItems(selected.items, 'single', {active, emptySlot: 'left'});
}

function narrowSingleColumnLayoutSlots(slots = null, options = {}) {
  if (mobileSinglePaneMode()) return mobileSinglePaneLayoutSlots(slots, options);
  const requested = slots && typeof slots === 'object' ? paneItems(slots) : [];
  const preferred = resolveLayoutItem(options.focusSession);
  const visibleActive = activePaneItems(slots || layoutSlots);
  const active = [
    preferred,
    ...visibleActive.filter(item => !isFileExplorerItem(item)),
    ...visibleActive,
    ...requested,
  ]
    .find(item => requested.includes(item)) || requested[0] || null;
  const selected = narrowFileSurfaceSelection(requested, preferred || active);
  return layoutSlotsForItems(selected.items, 'single', {
    active: selected.items.includes(active) ? active : selected.selected || selected.items[0] || null,
    emptySlot: 'left',
  });
}

function normalizeLayoutSlotsForViewport(value, options = {}) {
  const singleColumn = narrowSingleColumnMode();
  const sideConstrained = sidePaneConstrainedMode();
  // Side-pane capacity controls the special narrow Finder/Differ/Tabber role, not whether the
  // viewport can hold ordinary Generic Pane splits. A portrait tablet can fit two generic panes
  // even when it cannot reserve the Side Pane's capped one-third column.
  let source = singleColumn
    ? narrowSingleColumnLayoutSlots(value, {focusSession: options.focusSession})
    : value;
  if (!sideConstrained && sidePaneLayoutWasConstrained && !layoutHasSidePane(paneSideLeft, source)) {
    const hasFileSurface = layoutFileSurfaceItems().some(item => itemInLayout(item, source));
    if (hasFileSurface) {
      source = canonicalizeSidePaneLayout(source, {...options, allowSidePanes: true});
      source = layoutWithDefaultLeftSidePane(source);
    }
  }
  sidePaneLayoutWasConstrained = sideConstrained;
  return normalTabberPaneLayout(normalizeLayoutSlots(source, {
    ...options,
    allowSidePanes: !sideConstrained,
    preserveMissingSidePane: sideConstrained || options.preserveMissingSidePane === true,
  }), options);
}

function rememberInitialConstrainedLayout(value) {
  sidePaneLayoutWasConstrained = true;
  return value;
}

function availableLayoutModes() {
  return narrowSingleColumnMode() ? ['single'] : layoutModeValues;
}

function initialLayoutSlots() {
  if (bootstrap.guestWorkspace) return layoutFromSessionList([tabberItemId]);
  const params = new URLSearchParams(location.search);
  maybeAdoptFileExplorerModeDeepLink(params);
  maybeAdoptLayoutStateDeepLink(params);
  maybeAdoptYoagentDeepLink(params);
  const layoutFromUrl = layoutFromParam(params.get('layout') || '', params.get('tabs') || '');
  if (layoutFromUrl) return normalizeLayoutSlotsForViewport(initialTabberLayoutSlots(migrateLegacyFileSurfaceLayout(layoutFromUrl, params), {preserveSurfaceSelection: paneItems(layoutFromUrl).some(isFileExplorerItem)}));
  if (mobileSinglePaneMode()) return rememberInitialConstrainedLayout(mobileSinglePaneLayoutSlots());
  const raw = params.get('sessions') || params.get('active') || '';
  const selected = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (!value) continue;
    const item = resolveLayoutItem(value);
    if (isLayoutItem(item) && !selected.includes(item)) selected.push(item);
  }
  if (selected.length) {
    const selectedLayout = initialTabberLayoutSlots(layoutFromSessionList(selected), {surfaceSelection: selected.find(isFileExplorerItem)});
    return narrowSingleColumnMode()
      ? rememberInitialConstrainedLayout(narrowSingleColumnLayoutSlots(selectedLayout))
      : normalizeLayoutSlotsForViewport(selectedLayout);
  }
  return defaultLayoutSlots();
}

function defaultLayoutSlots() {
  if (mobileSinglePaneMode()) return rememberInitialConstrainedLayout(mobileSinglePaneLayoutSlots());
  if (!statsOnlyBootEnabled() && typeof tabberIsAdvanced === 'function' && !tabberIsAdvanced()
      && typeof defaultNormalTabberLayoutSlots === 'function') {
    const normal = defaultNormalTabberLayoutSlots();
    return narrowSingleColumnMode()
      ? rememberInitialConstrainedLayout(narrowSingleColumnLayoutSlots(normal))
      : normalizeLayoutSlotsForViewport(normal);
  }
  const sorted = visibleSessions.slice().sort((left, right) => String(left).localeCompare(String(right)));
  const content = layoutSlotsForItems(sorted, configuredDefaultLayoutMode());
  const standard = sidePaneConstrainedMode()
    ? layoutWithItems(content, [finderItemId], layoutLeafSlots(content[layoutTreeKey])[0])
    : layoutWithDefaultLeftSidePane(content);
  return narrowSingleColumnMode()
    ? rememberInitialConstrainedLayout(narrowSingleColumnLayoutSlots(standard))
    : normalizeLayoutSlotsForViewport(standard);
}

function layoutWithItems(value, items, preferredSlot = null) {
  let next = normalizeLayoutSlots(value);
  const present = new Set(paneItems(next));
  const missing = items.filter(item => isLayoutItem(item) && !present.has(item));
  if (!missing.length) return next;
  const sideRequired = sidePaneConstrainedMode()
    ? []
    : missing.filter(item => panePlacementForItem(item) === panePlacementSideRequired);
  if (sideRequired.length) {
    next = layoutWithSidePaneItems(next, sideRequired, {side: paneSideLeft});
  }
  const ordinary = missing.filter(item => !sideRequired.includes(item));
  if (!ordinary.length) return next;
  const slotAllowsAll = slot => Boolean(slot && ordinary.every(item => paneRoleAllowsItemTransfer(item, null, slot, next, {
    allowRequiredInGeneric: sidePaneConstrainedMode(),
  })));
  let slot = preferredSlot && layoutSlotKeys(next).includes(preferredSlot) && slotAllowsAll(preferredSlot)
    ? preferredSlot
    : layoutSlotKeys(next).find(candidate => paneIsPlaceholder(candidate, next) && slotAllowsAll(candidate))
      || layoutSlotKeys(next).find(candidate => slotAllowsAll(candidate));
  if (!slot) {
    slot = nextAvailableLayoutSlot(next, next[layoutTreeKey] ? 'main' : 'left');
    next[layoutTreeKey] = next[layoutTreeKey]
      ? splitNode('row', next[layoutTreeKey], leafNode(slot), defaultSplitPercent)
      : leafNode(slot);
    next[slot] = emptyPlaceholderPaneState();
  }
  const tabs = [...paneTabs(slot, next), ...ordinary];
  const active = activeItemForSide(slot, next) || tabs.find(isTmuxSession) || tabs[0] || null;
  next[slot] = paneStateWithTabsForSlot(slot, tabs, active, next);
  return compactLayoutSlots(next);
}

function paneTabs(side, slots = layoutSlots) {
  const state = slots?.[side];
  if (Array.isArray(state)) return state;
  return Array.isArray(state?.tabs) ? state.tabs : [];
}

function paneIsPlaceholder(side, slots = layoutSlots) {
  const state = slots?.[side];
  return Boolean(!Array.isArray(state) && state?.placeholder === true && !paneTabs(side, slots).length);
}

function paneHasLayoutContent(side, slots = layoutSlots) {
  return paneTabs(side, slots).length > 0 || paneIsPlaceholder(side, slots);
}

function layoutHasRestorableContent(slots = layoutSlots) {
  return paneItems(slots).length > 0 || layoutSlotKeys(slots).some(slot => paneIsPlaceholder(slot, slots));
}

function paneStateForLayoutSlot(side, slots = layoutSlots) {
  return paneIsPlaceholder(side, slots)
    ? emptyPlaceholderPaneState(paneRoleForSlot(side, slots))
    : paneStateWithTabs(paneTabs(side, slots), activeItemForSide(side, slots), paneRoleForSlot(side, slots));
}

function slotColumn(slot) {
  if (String(slot).startsWith('right')) return 'right';
  return 'left';
}

function verticalSplitSlot(column, position) {
  return `${column}${position === 'top' ? 'Top' : 'Bottom'}`;
}

function activeItemForSide(side, slots = layoutSlots) {
  if (paneIsPlaceholder(side, slots)) return null;
  const stack = paneTabs(side, slots);
  const state = slots?.[side];
  const active = !Array.isArray(state) ? state?.active : null;
  return stack.includes(active) ? active : stack[0] || null;
}

function normalizePinnedTabItems(items = pinnedTabItems) {
  const result = [];
  for (const raw of items || []) {
    const item = String(raw || '').trim();
    if (item && isPinnableTab(item) && !result.includes(item)) result.push(item);
  }
  return result;
}

function isPinnableTab(item) {
  return isLayoutItem(item) && !isFileExplorerItem(item);
}

function tabIsPinned(item) {
  return pinnedTabItems.includes(item) && isPinnableTab(item);
}

function orderPaneTabs(tabs) {
  const unique = [];
  for (const item of tabs) {
    if (isLayoutItem(item) && !unique.includes(item)) unique.push(item);
  }
  return [
    ...unique.filter(tabIsPinned),
    ...unique.filter(item => !tabIsPinned(item)),
  ];
}

function paneStateWithTabs(tabs, active = null, role = null) {
  const ordered = orderPaneTabs(tabs);
  const selected = ordered.includes(active) ? active : mostRecentlyActivatedTab(ordered) || ordered[0] || null;
  return {tabs: ordered, active: selected, ...paneRoleStateFields(role)};
}

function paneStateWithTabsForSlot(slot, tabs, active = null, slots = layoutSlots) {
  return paneStateWithTabs(tabs, active, paneRoleForSlot(slot, slots));
}

function pinnedTabIconHtml(item) {
  if (!tabIsPinned(item)) return '';
  const label = t('tab.pinned');
  return `<span class="pane-tab-pin-icon" title="${esc(label)}" aria-label="${esc(label)}"></span>`;
}

function setPinnedTabItems(items) {
  pinnedTabItems = normalizePinnedTabItems(items);
  writeStoredPinnedTabs();
}

function setTabPinned(item, pinned) {
  const resolved = resolveLayoutItem(item);
  if (!isPinnableTab(resolved)) {
    showLayoutStatus(t('tab.pinUnavailable'));
    return false;
  }
  const nextPinned = pinnedTabItems.filter(tab => tab !== resolved);
  if (pinned) nextPinned.push(resolved);
  setPinnedTabItems(nextPinned);
  const next = cloneLayoutSlots(layoutSlots);
  for (const slot of layoutSlotKeys(next)) {
    next[slot] = paneStateWithTabsForSlot(slot, paneTabs(slot, next), activeItemForSide(slot, next), next);
  }
  applyLayoutSlots(next, {focusSession: resolved, prune: false, forceFull: dockviewLayoutActive()});
  refreshTabberPanels({reorder: true});
  const slot = slotForItem(resolved, layoutSlots);
  const pinnedInSlot = slot ? paneTabs(slot, layoutSlots).filter(tabIsPinned) : [];
  if (pinned && pinnedInSlot.length >= maxTabsPerPane()) {
    showTimedStatusNotice(pinnedPaneAtCapStatus(pinnedInSlot, maxTabsPerPane()));
    return true;
  }
  showLayoutStatus(pinned ? t('tab.pinnedStatus', {name: itemLabel(resolved)}) : t('tab.unpinnedStatus', {name: itemLabel(resolved)}));
  return true;
}

function toggleTabPinned(item) {
  const resolved = resolveLayoutItem(item);
  return setTabPinned(resolved, !tabIsPinned(resolved));
}

function toggleActiveTabPinned() {
  const item = currentActiveMenuItem();
  if (!item) return false;
  return toggleTabPinned(item);
}

function paneItems(slots = layoutSlots) {
  const result = [];
  for (const side of layoutSlotKeys(slots)) {
    for (const item of paneTabs(side, slots)) {
      if (!result.includes(item)) result.push(item);
    }
  }
  return result;
}

function activePaneItems(slots = layoutSlots) {
  const result = [];
  for (const side of layoutSlotKeys(slots)) {
    const item = activeItemForSide(side, slots);
    if (item && !result.includes(item)) result.push(item);
  }
  return result;
}

function itemInLayout(item, slots = layoutSlots) {
  return paneItems(slots).includes(item);
}

function itemIsActivePaneTab(item, slots = layoutSlots) {
  return activePaneItems(slots).includes(item);
}

function itemIsBackgroundPaneTab(item, slots = layoutSlots) {
  return itemInLayout(item, slots) && !itemIsActivePaneTab(item, slots);
}

function allTabItems() {
  return [...virtualTabItems(), ...openFileEditorItems(), ...visibleSessions];
}

function experimentalPaneItemAvailable(item) {
  return boolSetting('general.enable_experimental_features', false)
    || !['chat', 'yoagent', 'info'].includes(tabTypeForItem(item)?.key);
}

function sortTabItems(items) {
  return items
    .slice()
    .sort((left, right) => itemSortNumber(left) - itemSortNumber(right) || itemLabel(left).localeCompare(itemLabel(right)));
}

function backgroundTabItems(slots = layoutSlots) {
  const activeItems = new Set(activePaneItems(slots));
  return sortTabItems(paneItems(slots).filter(item => !activeItems.has(item)));
}

function sessionsFromSlots(slots) {
  const result = [];
  for (const side of layoutSlotKeys(slots)) {
    const session = activeItemForSide(side, slots);
    if (session && !result.includes(session)) result.push(session);
  }
  return result;
}

function sessionsFromLayout() {
  return sessionsFromSlots(layoutSlots);
}

function isInfoItem(item) {
  return tabTypeForItem(item)?.key === 'info';
}

function isVirtualItem(item) {
  return Boolean(tabTypeForItem(item));
}

function openFileEditorItems() {
  const items = [];
  if (sharedImageViewerPath && fileState.has(sharedImageViewerPath)) {
    items.push(imageViewerItemFor(sharedImageViewerPath));
  }
  for (const [path, state] of fileState.entries()) {
    normalizeFileStateRecord(state);
    for (const item of state.editorTabItems) items.push(item);
  }
  return items;
}

function newTmuxSessionLifecycleRecord(session, phase = 'stable', topologyEpoch = tmuxTopologyEpoch) {
  const name = String(session || '').trim();
  if (!name) return null;
  const previous = tmuxSessionLifecycleRecords.get(name);
  if (previous && previous.phase !== 'retired') retireTmuxSessionLifecycleRecord(previous);
  const record = {
    name,
    generation: ++tmuxSessionLifecycleGeneration,
    topologyEpoch: Number(topologyEpoch),
    phase,
    committed: phase === 'stable',
    pendingUntil: tmuxSessionLifecyclePendingPhases.has(phase) ? Date.now() + pendingTmuxSessionGraceMs : 0,
    requestLeases: new Set(),
    controllers: new Set(),
    lifecycleScopes: new Set(),
    sources: new Set(),
    timers: new Set(),
    consumerDetachments: 0,
  };
  tmuxSessionLifecycleRecords.set(name, record);
  return record;
}

function tmuxSessionLifecycleRecord(session, options = {}) {
  const name = String(session || '').trim();
  if (!name) return null;
  const existing = tmuxSessionLifecycleRecords.get(name);
  if (existing || options.create === false) return existing || null;
  return newTmuxSessionLifecycleRecord(name, options.phase || 'stable');
}

function tmuxSessionLifecycleToken(session) {
  const record = tmuxSessionLifecycleRecord(session);
  return record ? {name: record.name, generation: record.generation, topologyEpoch: record.topologyEpoch, record} : null;
}

function tmuxSessionLifecycleTokenIsCurrent(token, options = {}) {
  const record = token?.record;
  if (!record || tmuxSessionLifecycleRecords.get(record.name) !== record || record.generation !== token.generation) return false;
  if (options.allowBlocked === true) return record.phase !== 'retired';
  return !tmuxSessionLifecycleBlockedPhases.has(record.phase);
}

function tmuxSessionLifecycleAllowsTopologySession(session) {
  const record = tmuxSessionLifecycleRecord(session, {create: false});
  return !record || (!tmuxSessionLifecycleBlockedPhases.has(record.phase)
    && (!tmuxSessionLifecyclePendingPhases.has(record.phase) || record.committed === true));
}

function tmuxSessionLifecycleOwnSource(session, source) {
  const token = tmuxSessionLifecycleToken(session);
  if (!token || !source) return token;
  token.record.sources.add(source);
  source._tmuxSessionLifecycleToken = token;
  return token;
}

function tmuxSessionLifecycleOwnScope(token, scope) {
  if (token?.record && scope) token.record.lifecycleScopes.add(scope);
  return scope;
}

function tmuxSessionLifecycleReleaseScope(token, scope) {
  token?.record?.lifecycleScopes?.delete(scope);
}

function tmuxSessionLifecycleReleaseSource(token, source) {
  token?.record?.sources?.delete(source);
  if (source?._tmuxSessionLifecycleToken === token) delete source._tmuxSessionLifecycleToken;
}

function tmuxSessionLifecycleSourceIsCurrent(source) {
  return tmuxSessionLifecycleTokenIsCurrent(source?._tmuxSessionLifecycleToken);
}

function tmuxSessionLifecycleOwnTimer(token, timer) {
  if (token?.record && timer !== null && timer !== undefined) token.record.timers.add(timer);
  return timer;
}

function tmuxSessionLifecycleReleaseTimer(token, timer) {
  token?.record?.timers?.delete(timer);
}

function retireTmuxSessionLifecycleRecord(record) {
  if (!record || record.phase === 'retired') return false;
  record.phase = 'retired';
  record.pendingUntil = 0;
  const cleanup = createLifecycleScope();
  for (const [resources, dispose] of [
    [record.timers, timer => clearTimeout(timer)],
    [record.sources, source => source.close?.()],
    [record.lifecycleScopes, scope => scope.dispose?.('session-retired')],
    [record.controllers, controller => controller.abort?.(new DOMException('session generation retired', 'AbortError'))],
  ]) cleanup.replace(Symbol(), resources, owned => {
    // Scopes release their own sources and timers; inspect remaining groups only
    // after those upstream owners retire, so a handle is never closed twice.
    const group = createLifecycleScope();
    for (const resource of owned) group.replace(Symbol(), resource, dispose);
    owned.clear();
    group.dispose('session-retired');
  });
  cleanup.dispose('session-retired');
  return true;
}

function reconcileSupersededTmuxSessionLifecycleMutation(transaction) {
  if (!transaction) return false;
  transaction.state = 'superseded';
  if (transaction.newRecord) retireTmuxSessionLifecycleRecord(transaction.newRecord);
  const oldRecord = transaction.oldRecord;
  if (oldRecord && tmuxSessionLifecycleRecords.get(oldRecord.name) === oldRecord && oldRecord.phase !== 'retired') {
    oldRecord.phase = 'stable';
    oldRecord.pendingUntil = 0;
  }
  return true;
}

function beginTmuxSessionLifecycleMutation(kind, options = {}) {
  const mutationKind = String(kind || '');
  const session = String(options.session || '').trim();
  const newName = String(options.newName || '').trim();
  const transaction = {
    id: ++tmuxSessionMutationSerial,
    kind: mutationKind,
    topologyEpoch: ++tmuxTopologyEpoch,
    session,
    newName,
    state: 'active',
    oldRecord: null,
    newRecord: null,
    serverGeneration: Number(options.serverGeneration) || 0,
  };
  if (tmuxSessionMutationCurrent?.state === 'active') {
    reconcileSupersededTmuxSessionLifecycleMutation(tmuxSessionMutationCurrent);
  }
  tmuxSessionMutationCurrent = transaction;
  if (session && mutationKind !== 'create') {
    transaction.oldRecord = tmuxSessionLifecycleRecord(session);
    transaction.oldRecord.topologyEpoch = transaction.topologyEpoch;
    transaction.oldRecord.phase = mutationKind === 'rename' ? 'renaming-out' : 'killing';
    transaction.oldRecord.pendingUntil = 0;
  }
  if (mutationKind === 'create' && session) {
    transaction.newRecord = newTmuxSessionLifecycleRecord(session, 'creating', transaction.topologyEpoch);
    transaction.newRecord.serverGeneration = transaction.serverGeneration;
  } else if (mutationKind === 'rename' && newName) {
    transaction.newRecord = newTmuxSessionLifecycleRecord(newName, 'renaming-in', transaction.topologyEpoch);
  }
  return transaction;
}

async function withTmuxSessionCreationLease(create) {
  const previous = tmuxSessionCreationTail;
  let release;
  tmuxSessionCreationTail = new Promise(resolve => { release = resolve; });
  await previous;
  try {
    return await create();
  } finally {
    release();
  }
}

function tmuxSessionLifecycleMutationIsCurrent(transaction) {
  return Boolean(transaction && transaction.state === 'active' && tmuxSessionMutationCurrent === transaction);
}

function tmuxSessionLifecycleMutationLeasePromises(transaction) {
  return Array.from(transaction?.oldRecord?.requestLeases || [], lease => lease.settled);
}

async function waitForTmuxSessionLifecycleMutationLeases(transaction) {
  await Promise.allSettled(tmuxSessionLifecycleMutationLeasePromises(transaction));
  return tmuxSessionLifecycleMutationIsCurrent(transaction);
}

function commitTmuxSessionLifecycleMutation(transaction, options = {}) {
  if (!tmuxSessionLifecycleMutationIsCurrent(transaction)) return null;
  if (transaction.kind === 'create' && !transaction.newRecord) {
    const session = String(options.session || '').trim();
    transaction.newRecord = newTmuxSessionLifecycleRecord(session, 'creating', transaction.topologyEpoch);
  }
  if (transaction.kind === 'rename' && transaction.newRecord) {
    const committedName = String(options.newName || transaction.newRecord.name).trim();
    if (committedName && committedName !== transaction.newRecord.name) {
      retireTmuxSessionLifecycleRecord(transaction.newRecord);
      transaction.newRecord = newTmuxSessionLifecycleRecord(committedName, 'renaming-in', transaction.topologyEpoch);
    }
  }
  if (transaction.oldRecord) retireTmuxSessionLifecycleRecord(transaction.oldRecord);
  if (transaction.newRecord) transaction.newRecord.committed = true;
  transaction.state = 'committed';
  tmuxSessionMutationCurrent = null;
  return transaction.newRecord || transaction.oldRecord;
}

function rollbackTmuxSessionLifecycleMutation(transaction) {
  if (!tmuxSessionLifecycleMutationIsCurrent(transaction)) return false;
  if (transaction.newRecord) retireTmuxSessionLifecycleRecord(transaction.newRecord);
  if (transaction.oldRecord && tmuxSessionLifecycleRecords.get(transaction.oldRecord.name) === transaction.oldRecord) {
    transaction.oldRecord.phase = 'stable';
    transaction.oldRecord.topologyEpoch = transaction.topologyEpoch;
  }
  transaction.state = 'rolled-back';
  tmuxSessionMutationCurrent = null;
  return true;
}

function tmuxSessionLifecycleAcquireRequest(session) {
  const record = tmuxSessionLifecycleRecord(session);
  if (!record || tmuxSessionLifecycleBlockedPhases.has(record.phase)) return null;
  let settle;
  const lease = {
    token: tmuxSessionLifecycleToken(record.name),
    settled: new Promise(resolve => { settle = resolve; }),
    release() {
      if (!record.requestLeases.delete(lease)) return false;
      settle();
      return true;
    },
  };
  record.requestLeases.add(lease);
  return lease;
}

function tmuxSessionLifecycleSessionForRequest(input, options = {}) {
  const explicit = String(options.lifecycleSession || '').trim();
  if (explicit) return explicit;
  let parsed;
  try {
    parsed = new URL(String(input || ''), location.href);
  } catch (_) {
    return '';
  }
  const querySession = String(parsed.searchParams.get('session') || '').trim();
  if (querySession) return querySession;
  if (typeof options.body !== 'string' || !options.body.trim().startsWith('{')) return '';
  const payload = safeJsonParse(options.body, null);
  return String(payload?.session || '').trim();
}

function tmuxSessionLifecycleRequestLease(input, options = {}) {
  if (options.lifecycleBypass === true) return {session: '', lease: null, blocked: false};
  const session = tmuxSessionLifecycleSessionForRequest(input, options);
  if (!session) return {session: '', lease: null, blocked: false};
  const lease = tmuxSessionLifecycleAcquireRequest(session);
  return {session, lease, blocked: !lease};
}

function tmuxSessionLifecycleStaleRequestError(session) {
  const error = new DOMException(`session generation retired: ${session}`, 'AbortError');
  error.code = 'stale_session_generation';
  error.session = session;
  return error;
}

function pruneExpiredPendingTmuxSessions(now = Date.now()) {
  let changed = false;
  for (const record of tmuxSessionLifecycleRecords.values()) {
    if (!tmuxSessionLifecyclePendingPhases.has(record.phase)
        || Number(record.pendingUntil) > now) continue;
    record.phase = 'stable';
    record.pendingUntil = 0;
    changed = true;
  }
  return changed;
}

function pendingTmuxSessionNames() {
  pruneExpiredPendingTmuxSessions();
  return Array.from(tmuxSessionLifecycleRecords.values())
    .filter(record => tmuxSessionLifecyclePendingPhases.has(record.phase)
      && (record.phase !== 'creating' || record.committed === true))
    .map(record => record.name);
}

function isPendingTmuxSession(session) {
  const key = String(session || '').trim();
  if (!key) return false;
  pruneExpiredPendingTmuxSessions();
  return tmuxSessionLifecyclePendingPhases.has(tmuxSessionLifecycleRecords.get(key)?.phase);
}

function markPendingTmuxSession(session) {
  const key = String(session || '').trim();
  if (!key) return '';
  const record = tmuxSessionLifecycleRecord(key, {create: false});
  if (record && !tmuxSessionLifecycleBlockedPhases.has(record.phase)) {
    record.phase = record.phase === 'renaming-in' ? 'renaming-in' : 'creating';
    record.committed = true;
    record.pendingUntil = Date.now() + pendingTmuxSessionGraceMs;
  } else {
    const created = newTmuxSessionLifecycleRecord(key, 'creating');
    created.committed = true;
  }
  syncFileLayoutItems();
  return key;
}

function clearPendingTmuxSession(session) {
  const key = String(session || '').trim();
  const record = tmuxSessionLifecycleRecords.get(key);
  if (!key || !record || !tmuxSessionLifecyclePendingPhases.has(record.phase)) return false;
  record.phase = 'stable';
  record.pendingUntil = 0;
  syncFileLayoutItems();
  return true;
}

function clearConfirmedPendingTmuxSessions(nextSessions = []) {
  let changed = false;
  for (const session of nextSessions) {
    if (clearPendingTmuxSession(session)) changed = true;
  }
  return changed;
}

function sessionOrderIncludingPending(nextSessions = []) {
  const next = normalizedSessionOrder(nextSessions) || [];
  for (const session of pendingTmuxSessionNames()) {
    if (!next.includes(session)) next.push(session);
  }
  return next;
}

function computeLayoutItems() {
  const items = [];
  const normalTabberSessions = Array.isArray(tabberNormalSelections) ? tabberNormalSelections : [];
  for (const item of [...virtualTabItems(), ...openFileEditorItems(), ...sessions, ...pendingTmuxSessionNames(), ...tabberViewSessions.keys(), ...normalTabberSessions]) {
    if (!items.includes(item)) items.push(item);
  }
  return items;
}

function isTmuxSession(item) {
  const phase = tmuxSessionLifecycleRecords.get(item)?.phase;
  return sessions.includes(item) || tabberViewSessions.has(item) || tmuxSessionLifecyclePendingPhases.has(phase);
}

function isLayoutItem(item) {
  return layoutItems.includes(item);
}

const paneScrollContainerSelector = [
  '.preferences-scroll',
  '.terminal .xterm-viewport',
  '.transcript-preview',
  '.summary-preview',
  '.event-list',
  '.info-list',
  '.search-history-scroll',
  '.yoagent-chat-history',
  '.file-explorer-tree-panel',
  '.file-explorer-changes-panel',
  '.file-editor-raw-panel',
  '.file-editor-preview-pane',
  '.file-editor-preview-pane-panel',
  '.file-editor-image-panel',
  '.file-editor-diff-codemirror .cm-mergeView',
  '.file-editor-codemirror .cm-scroller',
  '.file-editor-codemirror-panel .cm-scroller',
].join(', ');

function paneScrollContainerHasLayout(element) {
  if (!element || typeof element.isConnected === 'boolean' && !element.isConnected) return false;
  if (typeof element.clientHeight === 'number' && element.clientHeight <= 0) return false;
  if (typeof element.clientWidth === 'number' && element.clientWidth <= 0) return false;
  return true;
}

function paneScrollContainers(panel) {
  if (!panel?.querySelectorAll) return [];
  return Array.from(panel.querySelectorAll(paneScrollContainerSelector));
}

function paneScrollContainerKey(element, index) {
  const id = element?.id || '';
  if (id) return `id:${id}`;
  const explicit = element?.dataset?.paneScrollKey || '';
  if (explicit) return `data:${explicit}`;
  const classes = Array.from(element?.classList || []).slice(0, 4).join('.');
  return `${String(element?.tagName || 'node').toLowerCase()}.${classes}:${index}`;
}

function capturePaneElementScrollState(panel) {
  const entries = [];
  paneScrollContainers(panel).forEach((element, index) => {
    if (!paneScrollContainerHasLayout(element)) return;
    entries.push({
      key: paneScrollContainerKey(element, index),
      scrollTop: Number(element.scrollTop || 0),
      scrollLeft: Number(element.scrollLeft || 0),
    });
  });
  return entries;
}

function restorePaneElementScrollState(panel, state) {
  const entries = Array.isArray(state?.scrollContainers) ? state.scrollContainers : [];
  if (!entries.length) return;
  const keys = new Set(entries.map(entry => entry.key));
  const current = new Map();
  paneScrollContainers(panel).forEach((element, index) => {
    const key = paneScrollContainerKey(element, index);
    if (keys.has(key)) current.set(key, element);
  });
  // Hidden sibling surfaces are not part of this restore and must not force layout snapshots.
  if (!current.size) return;
  const deferredOwner = createPassiveDeferredElementScrollOwner(...current.values());
  const restore = () => {
    for (const entry of entries) {
      const element = current.get(entry.key);
      if (!paneScrollContainerHasLayout(element)) continue;
      writeDeferredElementScrollIfOwned(deferredOwner, element, {
        top: Number(entry.scrollTop || 0),
        left: Number(entry.scrollLeft || 0),
      }, 'pane-view-state-restore');
    }
  };
  restore();
  requestAnimationFrame(restore);
  requestAnimationFrame(() => requestAnimationFrame(restore));
  setTimeout(restore, 0);
}

function capturePaneViewState(item, panel, options = {}) {
  if (!item || !panel) return false;
  const scrollContainers = Array.isArray(options.scrollContainers)
    ? options.scrollContainers
    : capturePaneElementScrollState(panel);
  if (scrollContainers.length) {
    paneViewState.set(item, {
      scrollContainers,
      capturedAt: Date.now(),
    });
  }
  if (isFileEditorItem(item) && typeof captureFileEditorPanelViewState === 'function') {
    captureFileEditorPanelViewState(item, panel);
  }
  return scrollContainers.length > 0 || fileEditorViewState.has(item);
}

function capturePaneViewStateForItemIfPresent(item) {
  const panel = panelNodes.get(item);
  if (!panel) return false;
  return capturePaneViewState(item, panel);
}

function schedulePaneViewStateCapture(item, panel) {
  if (!item || !panel) return;
  if (pendingPaneViewStateCaptures.has(item)) return;
  pendingPaneViewStateCaptures.add(item);
  requestAnimationFrame(() => {
    pendingPaneViewStateCaptures.delete(item);
    const currentPanel = panelNodes.get(item) || panel;
    const scrollContainers = capturePaneElementScrollState(currentPanel);
    const savedScrollContainers = paneViewState.get(item)?.scrollContainers || [];
    const unchanged = scrollContainers.length === savedScrollContainers.length
      && scrollContainers.every((entry, index) => {
        const saved = savedScrollContainers[index];
        return entry.key === saved?.key
          && entry.scrollTop === Number(saved.scrollTop || 0)
          && entry.scrollLeft === Number(saved.scrollLeft || 0);
      });
    // Restoring a saved scroll position emits a scroll event. Do not turn that programmatic write
    // into a second full editor-state capture; a real user scroll necessarily changes a coordinate.
    if (unchanged) return;
    capturePaneViewState(item, currentPanel, {scrollContainers});
    refreshLayoutUrlStateSoon();
  });
}

function restorePaneViewState(item, panel) {
  if (!item || !panel) return;
  restorePaneElementScrollState(panel, paneViewState.get(item));
  if (isFileEditorItem(item) && typeof restoreFileEditorPanelViewState === 'function') {
    restoreFileEditorPanelViewState(item, panel);
  }
}

function registerFileEditorLayoutItem(path, options = {}) {
  if (!path || !path.startsWith('/')) return null;
  const optionItem = options.item && fileItemPath(options.item) === path ? options.item : '';
  const item = optionItem || fileEditorItemFor(path);
  addFileEditorTabItem(path, item);
  if (isHistoricalFileEditorItem(item)) {
    ensureHistoricalFileState(item, {
      mtime: 0,
      kind: 'text',
      original: '',
      content: '',
      dirty: false,
      loading: true,
    });
    syncFileLayoutItems();
    return item;
  }
  if (fileState.get(path)?.kind) {
    syncFileLayoutItems();
    return item;
  }
  ensureFileState(path, {
      mtime: 0,
      kind: 'file',
      original: '',
      content: '',
      dirty: false,
      loading: true,
  });
  syncFileLayoutItems();
  return item;
}

function registerImageViewerLayoutItem(path) {
  if (!path || !path.startsWith('/')) return null;
  sharedImageViewerPath = path;
  if (!fileState.get(path)?.kind) {
    ensureFileState(path, {
      mtime: 0,
      kind: 'image',
      original: '',
      content: '',
      dirty: false,
      loading: true,
    });
  }
  syncFileLayoutItems();
  return imageViewerItemFor(path);
}

function registerDynamicVirtualLayoutItem(item) {
  const text = String(item || '');
  if (!tabTypeForItem(text)?.prefix) return null;
  dynamicVirtualLayoutItems.add(text);
  syncFileLayoutItems();
  return text;
}

function resolveLayoutItem(value) {
  const text = String(value || '');
  if (isLegacyYoCostItemParam(text)) {
    legacyYoCostMigrationRequested = true;
    return debugPaneItemId;
  }
  if (text === 'changes' || text === '__changes__') {
    fileExplorerMode = 'diff';
    writeStoredFileExplorerMode(fileExplorerMode);
    return differItemId;
  }
  const type = tabTypeForParam(text);
  if (type?.prefix === imageViewerItemPrefix) return registerImageViewerLayoutItem(text.slice(imageViewerItemPrefix.length)) || text;
  if (type?.prefix === chatMediaItemPrefix) return chatMediaUrlForItem(text) ? registerDynamicVirtualLayoutItem(text) : null;
  if (type?.prefix === gitDiffItemPrefix) return gitDiffItemPath(text) ? registerDynamicVirtualLayoutItem(text) : null;
  if (type?.key === 'file-editor') {
    const path = fileItemPath(text);
    return (path && registerFileEditorLayoutItem(path, {item: text})) || text;
  }
  if (type?.id) return type.id;
  if (tabberViewSessions.has(text)) return text;
  if (sessions.includes(text)) return text;
  const ordinal = Number(text);
  if (Number.isInteger(ordinal) && ordinal > 0) return sessionForLabel(String(ordinal));
  return text;
}

function itemLabel(item) {
  const type = tabTypeForItem(item);
  if (type?.label) return type.label(item);
  return sessionLabel(item);
}

function itemSortNumber(item) {
  const type = tabTypeForItem(item);
  if (type) return type.sortRank;
  const label = Number(sessionShortcutLabel(item));
  return Number.isFinite(label) ? label : Number.MAX_SAFE_INTEGER;
}

function itemParam(item) {
  const type = tabTypeForItem(item);
  if (type) return tabTypeParam(type, item);
  return String(item);
}

const stateDefs = {
  [STATE_KEY.needsApproval]: {hasShort: false, priority: 0, attention: true},
  'yolo-approval': {hasShort: true, priority: 0, attention: false},
  [STATE_KEY.needsInput]: {hasShort: false, priority: 1, attention: true},
  [STATE_KEY.blocked]: {hasShort: true, priority: 2, attention: true},
  disconnected: {hasShort: true, priority: 3, attention: true},
  'tests-running': {hasShort: true, priority: 4, attention: false},
  'ready-review': {hasShort: true, priority: 5, attention: false},
  [STATE_KEY.working]: {hasShort: false, priority: 6, attention: false},
  [STATE_KEY.idle]: {hasShort: false, priority: 7, attention: false},
  unavailable: {hasShort: true, priority: 7, attention: false},
  done: {hasShort: false, priority: 8, attention: false},
};
const ATTENTION_SCREEN_KEYS = new Set([STATE_KEY.approval, STATE_KEY.needsApproval, STATE_KEY.needsInput, STATE_KEY.blocked]);
const AGENT_WINDOW_ATTENTION_STATES = new Set([...ATTENTION_SCREEN_KEYS, STATE_KEY.interrupted]);
const AGENT_WINDOW_APPROVAL_STATES = new Set([STATE_KEY.approval, STATE_KEY.needsApproval]);

function stateReason(key, params = {}) {
  return t(`state.reason.${key}`, params);
}

function stateDef(key) {
  // #121: resolve the human label through t() on each access so a runtime language switch
  // re-localizes it (stateDefs is frozen at load). Compact badge text is localized too.
  const resolvedKey = stateDefs[key] ? key : STATE_KEY.idle;
  const base = stateDefs[resolvedKey];
  return {...base, label: t(`state.${resolvedKey}`), short: base.hasShort ? t(`state.short.${resolvedKey}`) : ''};
}

// Must match the server's own bound (`ATTENTION_ACK_KEY_MAX_LENGTH` in app.py) -- the server
// enforces this same limit in UTF-8 bytes on every key it receives, including this client-local
// fallback shape, and rejects the whole batch with 400 when every key in it is oversized.
const ATTENTION_ACK_KEY_MAX_BYTES = 512;

function attentionAcknowledgementUtf8ByteLength(text) {
  return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : String(text).length;
}

// A synchronous, dependency-free 64-bit-ish digest (two FNV-1a lanes). `crypto.subtle.digest` is
// async and this key must resolve in the same tick its caller already runs in; this is a local
// dedup identifier, not a security boundary, so a strong non-cryptographic hash is sufficient.
function attentionAcknowledgementSyncDigest(text) {
  let lane1 = 0x811c9dc5;
  let lane2 = 0x1000193;
  const value = String(text);
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    lane1 = Math.imul(lane1 ^ code, 0x01000193) >>> 0;
    lane2 = Math.imul(lane2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${lane1.toString(16).padStart(8, '0')}${lane2.toString(16).padStart(8, '0')}`;
}

function attentionAcknowledgementKey(parts = []) {
  const encoded = (Array.isArray(parts) ? parts : []).map(part => String(part || ''));
  const value = JSON.stringify(encoded);
  if (!encoded.length || attentionAcknowledgementUtf8ByteLength(value) <= ATTENTION_ACK_KEY_MAX_BYTES) return value;
  // Oversized: this is normally free-text prompt/question signature text, which has no length
  // cap of its own and is always appended last by every caller. Digest only that trailing part
  // -- deterministically, so the identical long value always collapses to the identical short
  // key (idempotent, not lossy-truncated, which would let two different long values that share a
  // prefix collide) -- and leave the leading structured parts (kind/session/window markers a
  // caller may parse back out via `attentionAcknowledgementKeySession`) untouched.
  const digested = encoded.slice();
  digested[digested.length - 1] = attentionAcknowledgementSyncDigest(encoded[encoded.length - 1]);
  const digestedValue = JSON.stringify(digested);
  if (attentionAcknowledgementUtf8ByteLength(digestedValue) <= ATTENTION_ACK_KEY_MAX_BYTES) return digestedValue;
  // Extremely defensive: more than one oversized part. Digest everything.
  return JSON.stringify(encoded.map(part => attentionAcknowledgementSyncDigest(part)));
}

function attentionAcknowledgementKeySession(key) {
  try {
    const parts = JSON.parse(String(key || ''));
    return Array.isArray(parts) && parts.length > 1 ? String(parts[1] || '') : '';
  } catch (_error) {
    return '';
  }
}

function attentionAcknowledgementRecord(key, create = false) {
  const value = String(key || '');
  if (!value) return null;
  let record = attentionAcknowledgementRecords.get(value) || null;
  if (!record && create) {
    record = {recordedAt: null, timer: null, pending: false, rejected: false};
    attentionAcknowledgementRecords.set(value, record);
  }
  return record;
}

function pruneAttentionAcknowledgementRecords() {
  while (attentionAcknowledgementRecords.size > attentionAcknowledgementRecordLimit) {
    let removed = false;
    for (const [key, record] of attentionAcknowledgementRecords) {
      if (record?.timer !== null || record?.pending === true) continue;
      attentionAcknowledgementRecords.delete(key);
      removed = true;
      break;
    }
    if (!removed) break;
  }
}

function releaseIdleAttentionAcknowledgementRecord(key, record = attentionAcknowledgementRecord(key)) {
  // A permanently-rejected record must survive release: it is the only thing stopping the next
  // idle-record sweep from immediately forgetting that this exact key was already told no, which
  // would let the retry loop it exists to prevent start right back up. It still leaves through the
  // ordinary bounded size eviction in `pruneAttentionAcknowledgementRecords`, same as every other
  // record -- this is not a second unbounded container, just a longer-lived entry in the one owner.
  if (!record || record.recordedAt !== null || record.timer !== null || record.pending === true || record.rejected === true) return false;
  attentionAcknowledgementRecords.delete(String(key || ''));
  return true;
}

function clearSessionAttentionAcknowledgementRecords(session) {
  const value = String(session || '');
  if (!value) return;
  for (const [key, record] of attentionAcknowledgementRecords) {
    if (attentionAcknowledgementKeySession(key) !== value) continue;
    if (record?.timer !== null) clearTimeout(record.timer);
    attentionAcknowledgementRecords.delete(key);
  }
}

function attentionAcknowledgementKeysFromPayload(payload = {}) {
  const keys = payload?.attention_acks?.keys;
  return Array.isArray(keys) ? keys.map(key => String(key || '')).filter(Boolean) : [];
}

function attentionAcknowledgementKeyIsGeneratedWindowKey(key) {
  // The server adds a per-window generation to every generated agent-window key. That generation
  // changes before a genuinely later prompt can reuse a key, so a delayed pre-ack snapshot must
  // not resurrect a red/yellow marker that the shared ledger has already acknowledged.
  const value = String(key || '');
  return value.startsWith('go:attention:') || value.startsWith('go:cooldown:') || (value.startsWith('["agent-window",') && value.split(',').length >= 7);
}

function attentionAcknowledgementKeyIsRecorded(key, payload = null) {
  const value = String(key || '');
  if (!value) return false;
  const record = attentionAcknowledgementRecord(value);
  // Legacy/fallback keys have no server-owned generation, so an explicit later false may re-arm
  // them. Generated keys do have one; keeping their shared ledger record prevents a stale cached
  // auto-status response from re-adding the ball after the user has clicked or typed in its pane.
  const explicitlyUnacknowledged = payload?.attention_acknowledged === false || payload?.cooldown_acknowledged === false;
  if (explicitlyUnacknowledged && record?.pending !== true && !attentionAcknowledgementKeyIsGeneratedWindowKey(value)) return false;
  if (record?.pending === true) return true;
  if (record && record.recordedAt !== null) return true;
  if (payload && attentionAcknowledgementKeysFromPayload(payload).includes(value)) return true;
  return false;
}

function recordAttentionAcknowledgementKey(key) {
  const value = String(key || '');
  if (!value) return false;
  const record = attentionAcknowledgementRecord(value, true);
  record.recordedAt = Date.now();
  attentionAcknowledgementRecords.delete(value);
  attentionAcknowledgementRecords.set(value, record);
  pruneAttentionAcknowledgementRecords();
  return true;
}

function applyAttentionAcknowledgementResponse(payload = {}) {
  const keys = Array.isArray(payload?.acknowledged) ? payload.acknowledged.map(key => String(key || '')).filter(Boolean) : [];
  for (const key of keys) recordAttentionAcknowledgementKey(key);
  dismissNotificationsForLifecycleKeys(keys.map(attentionNotificationLifecycleKey));
  const changedSessions = new Set();
  for (const [session, current] of autoApproveStates) {
    if (!current || typeof current !== 'object') continue;
    const next = {...current};
    let changed = false;
    if (keys.includes(String(next.prompt_attention_key || next.prompt?.attention_key || '')) && next.prompt_attention_acknowledged !== true) {
      next.prompt_attention_acknowledged = true;
      if (next.prompt && typeof next.prompt === 'object') next.prompt = {...next.prompt, attention_acknowledged: true};
      changed = true;
    }
    if (Array.isArray(next.agent_windows)) {
      next.agent_windows = next.agent_windows.map(agent => {
        if (!agent || typeof agent !== 'object') return agent;
        if (keys.includes(String(agent.attention_key || '')) && agent.attention_acknowledged !== true) {
          changed = true;
          return {...agent, attention_acknowledged: true};
        }
        if (keys.includes(String(agent.cooldown_attention_key || '')) && agent.cooldown_acknowledged !== true) {
          changed = true;
          return {...agent, cooldown_acknowledged: true};
        }
        return agent;
      });
    }
    if (changed) {
      autoApproveStates.set(session, next);
      changedSessions.add(session);
    }
  }
  if (payload?.auto_approve && typeof applyAutoApprovePayload === 'function') {
    applyAutoApprovePayload(payload.auto_approve);
  } else {
    for (const session of changedSessions) refreshTrackedSessionChrome(session);
    if (!changedSessions.size) return false;
    updateTopbarActivityStatus();
    syncTerminalAttentionHighlights();
  }
  return true;
}

async function submitAttentionAcknowledgementKeys(keys) {
  try {
    const payload = await apiFetchJson('/api/attention-ack', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({keys}),
    });
    const acknowledged = (Array.isArray(payload?.acknowledged) ? payload.acknowledged : [])
      .map(key => String(key || ''))
      .filter(key => attentionAcknowledgementRecord(key)?.pending === true);
    applyAttentionAcknowledgementResponse({...payload, acknowledged});
  } catch (error) {
    console.warn('attention acknowledgement failed', error);
    // A 400 means the server permanently refused this exact key (malformed/oversized), not a
    // transient failure -- resubmitting it forever would only reproduce the same 400 forever.
    // Mark it on the SAME bounded record every other acknowledgement field lives on (never a
    // second parallel container -- see the "parallel acknowledgement containers cannot return"
    // guard in layout_restore.test.js); this is a backstop, not a substitute for keeping keys
    // valid in the first place (see `attentionAcknowledgementKey`'s own bounding).
    if (Number(error?.status) === 400) {
      for (const key of keys) attentionAcknowledgementRecord(key, true).rejected = true;
    }
  } finally {
    for (const key of keys) {
      const record = attentionAcknowledgementRecord(key);
      if (!record) continue;
      record.pending = false;
      releaseIdleAttentionAcknowledgementRecord(key, record);
    }
    pruneAttentionAcknowledgementRecords();
  }
}

function postAttentionAcknowledgementKeys(keys, options = {}) {
  const unique = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).map(key => String(key || '')).filter(Boolean)));
  if (!unique.length) return false;
  if (options.localOnly === true || typeof apiFetchJson !== 'function') {
    applyAttentionAcknowledgementResponse({acknowledged: unique});
    return true;
  }
  const pending = unique.filter(key => attentionAcknowledgementRecord(key)?.pending !== true
    && attentionAcknowledgementRecord(key)?.rejected !== true
    && !attentionAcknowledgementKeyIsRecorded(key));
  if (!pending.length) return true;
  for (const key of pending) attentionAcknowledgementRecord(key, true).pending = true;
  pruneAttentionAcknowledgementRecords();
  submitAttentionAcknowledgementKeys(pending);
  return true;
}

function acknowledgeAttentionKeys(keys, options = {}) {
  const unique = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).map(key => String(key || '')).filter(Boolean)));
  if (!unique.length) return false;
  const delayMs = Math.max(0, Number(options.delayMs) || 0);
  if (delayMs > 0) {
    for (const key of unique) {
      const record = attentionAcknowledgementRecord(key, true);
      if (record.timer !== null) continue;
      const timer = setTimeout(() => {
        const current = attentionAcknowledgementRecord(key);
        if (!current || current.timer !== timer) return;
        current.timer = null;
        postAttentionAcknowledgementKeys([key], {...options, delayMs: 0});
        releaseIdleAttentionAcknowledgementRecord(key, current);
      }, delayMs);
      record.timer = timer;
    }
    pruneAttentionAcknowledgementRecords();
    return true;
  }
  return postAttentionAcknowledgementKeys(unique, options);
}

function promptAttentionClearKey(session, signature, payload = null) {
  return String(payload?.prompt_attention_key || payload?.prompt?.attention_key || '') || attentionAcknowledgementKey(['prompt', session, signature]);
}

function promptAttentionPayloadSignature(payload = {}) {
  const prompt = payload?.prompt || {};
  const screen = payload?.screen || {};
  if (prompt.visible === true) {
    return String(prompt.signature || prompt.hash || prompt.question_text || prompt.text || prompt.command || '');
  }
  if (ATTENTION_SCREEN_KEYS.has(String(screen.key || ''))) {
    return String(screen.signature || screen.hash || screen.question_text || screen.text || screen.key || '');
  }
  return '';
}

function promptAttentionIsCleared(session, signature, payload = null) {
  return Boolean(signature) && attentionAcknowledgementKeyIsRecorded(promptAttentionClearKey(session, signature, payload), payload);
}

function promptAttentionExtra(session, payload = {}) {
  const signature = promptAttentionPayloadSignature(payload);
  const clearKey = promptAttentionClearKey(session, signature, payload);
  const cleared = promptAttentionIsCleared(session, signature, payload);
  return {
    session,
    promptSignature: signature,
    promptAttentionKey: clearKey,
    promptAttentionCleared: cleared,
    attention: !cleared,
    showBadge: !cleared,
  };
}

function clearPromptAttentionForSession(session, options = {}) {
  const payload = autoApproveStates.get(session) || {};
  const signature = promptAttentionPayloadSignature(payload);
  if (!signature) return false;
  const key = promptAttentionClearKey(session, signature, payload);
  const event = sessionPromptAttentionEvent(session, payload);
  if (!event || event.item?.acknowledged === true || event.item?.acknowledging === true) return false;
  if (String(event.agent?.attention_kind || '').toLowerCase() === 'question' && options.questionPromptSubmitted !== true) return false;
  showAgentWindowAcknowledgementVisual(event.options.transitionKey, {...options, acknowledgementKey: key, session, visualState: event.item.state});
  return acknowledgeAttentionKeys([key], options);
}

function terminalDisconnected(session) {
  if (!activeSessions.includes(session)) return false;
  const item = terminals.get(session);
  if (!item) return false;
  return item.socket?.readyState === WebSocket.CLOSED || item.socket?.readyState === WebSocket.CLOSING;
}

function sessionChromeFacts(session, info = sessionMetadataForLayoutItem(session), payload = null) {
  const auto = payload || autoApproveStates.get(tabberViewDescriptorForSession(session)?.sourceSession || session) || {};
  const screen = auto.screen || {};
  let connection = null;
  if (terminalDisconnected(session) || (!info && terminals.has(session))) {
    connection = stateValue('disconnected', stateReason('terminalConnectionClosed'));
  } else if (screen.key === 'disconnected') {
    connection = stateValue('disconnected', screen.text && screen.text !== 'failed to capture pane'
      ? screen.text : stateReason('terminalScreenUnavailable'));
  }
  // Only live pane commands establish a test run; terminal titles can be arbitrary task names.
  const paneCommandText = (Array.isArray(info?.panes) ? info.panes : [])
    .map(pane => `${pane.command || ''} ${pane.current_command || ''}`).join(' ').toLowerCase();
  const tests = /pytest|cargo test|npm test|pnpm test|yarn test|vitest|jest|ctest|go test|python3 -m pytest|python -m pytest|ruff|mypy|pre-commit/.test(paneCommandText)
    ? stateValue('tests-running', stateReason('testsActive')) : null;
  const pr = displayPullRequest(info);
  const prStatus = pullRequestStatusLabel(pr).toLowerCase();
  const repository = pr?.number && !pr.draft && prStatus !== 'closed' && prStatus !== 'merged' && pullRequestCiState(pr) === 'passing'
    ? stateValue('ready-review', stateReason('prChecksPassing')) : null;
  return {connection, tests, repository};
}

function sessionAgentWindowStateForSummary(agentWindowSummary) {
  const agentWindowTone = agentWindowStatusToneForItem(agentWindowSummary?.item);
  if (agentWindowTone === 'attention') {
    const agent = agentWindowSummary.agent;
    const stateKey = AGENT_WINDOW_APPROVAL_STATES.has(String(agent?.state || '')) ? STATE_KEY.needsApproval : STATE_KEY.needsInput;
    const windowLabel = String(agent?.window_label || agent?.window || agent?.kind || '').trim();
    const reasonText = String(agent?.screen_text || '').trim() || (stateKey === STATE_KEY.needsApproval ? stateReason('approvalPromptVisible') : stateReason('agentWaitingInput'));
    return stateValue(stateKey, agent?.bootstrapReason || (windowLabel ? `${windowLabel}: ${reasonText}` : reasonText), {
      agentWindowState: 'attention',
      attentionAgent: agent,
      attentionAgentItem: agentWindowSummary.item,
    });
  }
  if (agentWindowTone === 'blocked') {
    const agent = agentWindowSummary.agent;
    const windowLabel = String(agent?.window_label || agent?.window || agent?.kind || '').trim();
    const reasonText = String(agent?.screen_text || agent?.error || '').trim() || stateReason('agentErrorBlocker');
    return stateValue(STATE_KEY.blocked, windowLabel ? `${windowLabel}: ${reasonText}` : reasonText, {
      agentWindowState: STATE_KEY.blocked,
      blockedAgent: agent,
      blockedAgentItem: agentWindowSummary.item,
    });
  }
  if (agentWindowTone === 'unavailable') {
    return stateValue('unavailable', t('common.notAvailable'), {agentWindowState: 'unavailable'});
  }
  if (agentWindowTone === STATE_KEY.working) return stateValue(STATE_KEY.working, stateReason('agentWorking'));
  if (agentWindowTone === 'cooldown') return stateValue('cooldown', stateReason('agentCooldown'), {agentWindowState: 'cooldown'});
  const completed = agentWindowSummary?.agents.find(agent => agent.state === 'done');
  if (completed) return stateValue('done', completed.bootstrapReason || stateReason('agentComplete'));
  return null;
}

function sessionState(session, info = sessionMetadataForLayoutItem(session)) {
  if (!isTmuxSession(session)) return {key: STATE_KEY.idle, ...stateDef(STATE_KEY.idle), reason: t('state.notTmux')};
  const chromeFacts = sessionChromeFacts(session, info);
  const summary = sessionAgentWindowStatusSummary(session, info);
  const state = chromeFacts.connection || sessionAgentWindowStateForSummary(summary)
    || chromeFacts.tests || chromeFacts.repository || stateValue(STATE_KEY.idle, stateReason('noActiveAgent'));
  return {...state, chromeFacts};
}

function stateValue(key, reason, extra = {}) {
  const def = stateDef(key);
  return {key, ...def, reason, ...extra};
}

function autoApproveEnabledHere(payload) {
  return payload?.enabled === true;
}

function autoApproveEnabledElsewhere(payload) {
  return payload?.enabled_elsewhere === true || (payload?.locked === true && payload?.enabled !== true);
}

function autoApproveEnabledForSession(payload) {
  return autoApproveEnabledHere(payload) || autoApproveEnabledElsewhere(payload);
}

function autoApproveScreenIsWorking(payload) {
  return typeof sessionAgentWindowScreenIsWorking === 'function'
    ? sessionAgentWindowScreenIsWorking(payload)
    : String(payload?.screen?.key || '') === STATE_KEY.working;
}

function sessionHasWorkingAgentWindow(session, payload = autoApproveStates.get(session), info = transcriptMetadataState.payload.sessions?.[session]) {
  return typeof sessionAgentWindowHasWorkingSignal === 'function'
    ? sessionAgentWindowHasWorkingSignal(session, info, payload)
    : false;
}

function sessionYoloIsWorking(session, payload = autoApproveStates.get(session)) {
  // The shared model resolves both live window rows and the screen-capture proxy before any UI
  // surface asks whether this session is working.
  return sessionHasWorkingAgentWindow(session, payload);
}

function yoloWorkingSessions() {
  return sessions.filter(session => sessionYoloIsWorking(session));
}

function runningAgentCount(counts = globalActivityCounts()) {
  return Math.max(0, Number(counts?.running || 0));
}

function autoApprovePayloadCountsInTopbar(session, payload = autoApproveStates.get(session) || {}) {
  if (payload?.prompt?.visible === true) return true;
  const key = String(payload?.screen?.key || '');
  if (key && key !== STATE_KEY.idle) return true;
  if (autoApproveEnabledForSession(payload)) return true;
  const info = transcriptMetadataState.payload.sessions?.[session];
  return typeof sessionAgentWindowStatusPayloads === 'function' && sessionAgentWindowStatusPayloads(session, info, payload).length > 0;
}

function sessionCountsAsRunning(session, stateKey = '') {
  if (sessionYoloIsWorking(session)) return true;
  return ['tests-running', 'yolo-approval'].includes(String(stateKey || ''));
}

function documentTitleNowMs() {
  const testNow = Number(window.__yomuxDocumentTitleNowMs);
  return Number.isFinite(testNow) ? testNow : Date.now();
}

function documentTitleIdleMinutes(now) {
  if (documentTitleIdleSinceMs === null) return 0;
  const elapsedMs = Math.max(0, now - documentTitleIdleSinceMs);
  return elapsedMs >= documentTitleIdleThresholdMs ? Math.max(2, Math.floor(elapsedMs / 60000)) : 0;
}

function browserFaviconBadgeCount(counts = globalActivityCounts()) {
  const running = Math.max(0, Number(counts?.running || 0));
  return Math.floor(running);
}

function browserFaviconBadgeLabel(count) {
  const value = Math.max(0, Math.floor(Number(count) || 0));
  return value > 99 ? '99+' : String(value);
}

function tmuxSignalWindows() {
  return Array.isArray(tmuxSignalState?.windows) ? tmuxSignalState.windows : [];
}

const tmuxSignalAgentCommands = new Set(['claude', 'codex']);

function tmuxSignalAuthoritativeAgentKind(pane) {
  const session = tmuxSignalPaneSession(pane);
  const target = tmuxSignalPaneTarget(pane);
  if (!session || !target) return '';
  const info = transcriptMetadataState.payload.sessions?.[session] || null;
  const rows = typeof sessionAgentWindowStatusPayloads === 'function'
    ? sessionAgentWindowStatusPayloads(session, info, autoApproveStates.get(session))
    : autoApproveStates.get(session)?.agent_windows;
  if (!Array.isArray(rows)) return '';
  const matches = rows.filter(row => (
    agentWindowKind(row?.kind) === 'opencode'
      && String(row?.pane_target || row?.pane || '').trim() === target
  ));
  return matches.length === 1 ? 'opencode' : '';
}

function tmuxSignalWindowSession(windowRecord) {
  return String(windowRecord?.session || windowRecord?.session_name || '').trim();
}

function tmuxSignalWindowKey(windowRecord) {
  const key = String(windowRecord?.key || '').trim();
  if (key) return key;
  const session = tmuxSignalWindowSession(windowRecord);
  const index = String(windowRecord?.window_index ?? windowRecord?.window ?? '').trim();
  return session && index ? `${session}:${index}` : '';
}

function tmuxSignalWindowActivityTs(windowRecord) {
  const value = Number(windowRecord?.activity_ts ?? windowRecord?.window_activity ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function tmuxSignalWindowIsRecentlyActive(windowRecord, nowMs = documentTitleNowMs()) {
  const activityTs = tmuxSignalWindowActivityTs(windowRecord);
  if (activityTs <= 0) return false;
  return Math.max(0, nowMs - activityTs * 1000) <= tmuxSignalActivityWindowMs;
}

function tmuxSignalPanes() {
  return tmuxSignalWindows().flatMap(windowRecord => {
    const panes = Array.isArray(windowRecord?.panes) ? windowRecord.panes : [];
    return panes.map(pane => ({...pane, _tmux_window: windowRecord}));
  });
}

function tmuxSignalPaneCommand(pane) {
  return String(pane?.agent || pane?.current_command || pane?.pane_current_command || '').trim().toLowerCase();
}

function tmuxSignalPaneCommandIsAgent(pane) {
  return tmuxSignalAgentCommands.has(tmuxSignalPaneCommand(pane));
}

function tmuxSignalPaneIsAgent(pane) {
  return tmuxSignalPaneCommandIsAgent(pane) || Boolean(tmuxSignalAuthoritativeAgentKind(pane));
}

function tmuxSignalWindowAgentPanes(windowRecord) {
  const panes = Array.isArray(windowRecord?.panes) ? windowRecord.panes : [];
  return panes.filter(tmuxSignalPaneIsAgent);
}

function tmuxSignalWindowHasAgentPane(windowRecord) {
  return tmuxSignalWindowAgentPanes(windowRecord).length > 0;
}

function tmuxSignalPaneTarget(pane) {
  return String(pane?.target || pane?.pane_id || '').trim();
}

function tmuxSignalPaneSession(pane) {
  return String(pane?.session || pane?._tmux_window?.session || '').trim();
}

function tmuxSignalPaneWindowKey(pane) {
  const key = String(pane?.window_key || '').trim();
  if (key) return key;
  const windowKey = tmuxSignalWindowKey(pane?._tmux_window);
  if (windowKey) return windowKey;
  const session = tmuxSignalPaneSession(pane);
  const index = String(pane?.window_index ?? '').trim();
  return session && index ? `${session}:${index}` : '';
}

function tmuxSignalWindowForPane(pane) {
  if (pane?._tmux_window) return pane._tmux_window;
  const key = tmuxSignalPaneWindowKey(pane);
  return tmuxSignalWindows().find(windowRecord => tmuxSignalWindowKey(windowRecord) === key) || null;
}

function tmuxSignalWindowsForSession(session) {
  const sessionText = String(session || '').trim();
  if (!sessionText) return [];
  return tmuxSignalWindows().filter(windowRecord => tmuxSignalWindowSession(windowRecord) === sessionText);
}

function tmuxSignalSnapshotAuthoritativeForSession(session) {
  const sessionText = String(session || '').trim();
  if (!sessionText || tmuxSignalState?.ok !== true || !Array.isArray(tmuxSignalState.windows)) return false;
  return tmuxSignalWindowsForSession(sessionText).length > 0;
}

function tmuxSignalWindowForSessionIndex(session, windowIndex) {
  const sessionText = String(session || '').trim();
  const windowText = String(windowIndex ?? '').trim();
  if (!sessionText || !windowText) return null;
  return tmuxSignalWindowsForSession(sessionText).find(windowRecord => String(windowRecord?.window_index ?? '').trim() === windowText) || null;
}

function tmuxSignalSessionActivityTs(session) {
  const sessionText = String(session || '').trim();
  if (!sessionText) return 0;
  const sessionRecord = tmuxSignalState?.sessions?.[sessionText];
  const sessionTs = Number(sessionRecord?.activity_ts || 0);
  const windowTs = tmuxSignalWindowsForSession(sessionText).reduce((max, windowRecord) => Math.max(max, tmuxSignalWindowActivityTs(windowRecord)), 0);
  return Math.max(Number.isFinite(sessionTs) ? sessionTs : 0, windowTs);
}

function tmuxSignalActivePaneForSession(session) {
  const windows = tmuxSignalWindowsForSession(session);
  const override = typeof tmuxWindowActiveIndexOverride === 'function' ? tmuxWindowActiveIndexOverride(session) : undefined;
  const overrideWindow = override !== undefined && override !== '__pending__' ? tmuxSignalWindowForSessionIndex(session, override) : null;
  const windowRecord = overrideWindow || windows.find(item => item?.active === true) || windows[0] || null;
  const panes = Array.isArray(windowRecord?.panes) ? windowRecord.panes : [];
  return panes.find(pane => pane?.active === true) || panes[0] || null;
}

function tmuxSignalPanePathForSession(session) {
  const path = String(tmuxSignalActivePaneForSession(session)?.current_path || '').trim();
  return path ? normalizeDirectoryPath(path) : '';
}

// An alternate-screen pane (for example Claude, vim, less, or htop) has no tmux scrollback
// (history_size stays 0), so routing its wheel into tmux copy-mode is a dead end. The live tmux
// alternate_on signal, rather than an app-name guess, is authoritative; callers use it to keep
// xterm input with the app. Mouse tracking is checked separately because alternate screen alone
// does not prove that an app owns wheel reports.
function sessionPaneIsAlternateScreen(session) {
  return tmuxSignalActivePaneForSession(session)?.alternate_on === true;
}

function tmuxSignalPaneForTarget(target) {
  const value = String(target || '').trim();
  if (!value) return null;
  return tmuxSignalPanes().find(pane => value === tmuxSignalPaneTarget(pane) || value === String(pane?.pane_id || '').trim()) || null;
}

function tmuxSignalAgentPanesForSession(session) {
  const sessionText = String(session || '').trim();
  if (!sessionText) return [];
  return tmuxSignalPanes().filter(pane => tmuxSignalPaneSession(pane) === sessionText && tmuxSignalPaneIsAgent(pane));
}

function tmuxSignalPaneModeLabels(pane) {
  const labels = [];
  if (pane?.in_mode === true || String(pane?.mode || '').trim()) labels.push(String(pane?.mode || 'copy-mode'));
  if (pane?.input_off === true) labels.push(t('common.readOnly'));
  if (pane?.synchronized === true) labels.push(t('tmux.mode.sync'));
  return labels;
}

function tmuxSignalWindowClientNames(windowRecord) {
  const details = Array.isArray(windowRecord?.active_client_details) ? windowRecord.active_client_details : [];
  const names = details.map(client => String(client?.name || client?.client_name || '').trim()).filter(Boolean);
  if (names.length) return names;
  return String(windowRecord?.active_clients_list || '').replace(/,/g, ' ').split(/\s+/).map(item => item.trim()).filter(Boolean);
}

function tmuxSignalWindowPresenceText(windowRecord) {
  const count = Math.max(0, Math.round(Number(windowRecord?.active_clients ?? tmuxSignalWindowClientNames(windowRecord).length) || 0));
  if (count <= 0) return '';
  return tPlural('tmux.viewer', count);
}

function tmuxSignalDeadText(pane) {
  if (pane?.dead !== true) return '';
  const status = pane?.dead_status;
  const signal = pane?.dead_signal;
  if (status !== null && status !== undefined && status !== '') return stateReason('tmuxAgentExitedStatus', {status});
  if (signal !== null && signal !== undefined && signal !== '') return stateReason('tmuxAgentExitedSignal', {signal});
  return stateReason('tmuxAgentExited');
}

function tmuxSignalPaneTitle(pane) {
  return String(pane?.title || pane?.pane_title || '').trim();
}

function tmuxSignalPaneActionRequired(pane) {
  return /\[\s*[!.]\s*\]\s*action required/i.test(tmuxSignalPaneTitle(pane));
}

function browserFaviconRoundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

// Favicon background AND the "Y" follow the user's Active color preference + theme (no
// hardcoded hex): the background is --active-accent and the "Y" is its theme-aware contrast
// color --active-accent-text (dark glyph on light accents like green/yellow/white, light
// glyph on dark accents like blue/purple). Both flip with the active_color choice and the
// dark/light theme — and the favicon repaints on either change because applyActiveColor()
// (called on active-color change AND on every theme switch) forces a refresh. Falls back to
// the legacy lime background / dark glyph if the vars aren't ready (e.g. before CSS loads).
function browserFaviconAccentColors() {
  const fallbackBg = '#99d441';
  const fallbackText = '#111111';
  try {
    const root = document.documentElement;
    if (!root || typeof getComputedStyle !== 'function') return {bg: fallbackBg, text: fallbackText};
    const cs = getComputedStyle(root);
    const bg = (cs.getPropertyValue('--active-accent') || '').trim();
    const text = (cs.getPropertyValue('--active-accent-text') || '').trim();
    return {bg: bg || fallbackBg, text: text || fallbackText};
  } catch (_) {
    return {bg: fallbackBg, text: fallbackText};
  }
}

function renderBrowserAppIconDataUrl(options = {}) {
  const logicalSize = 64;
  const size = Math.max(logicalSize, Math.round(Number(options.size) || logicalSize));
  const showBadge = options.showBadge === true;
  const count = Math.max(0, Math.floor(Number(options.count) || 0));
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx || typeof canvas.toDataURL !== 'function') return '';

  const faviconAccent = browserFaviconAccentColors();
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.scale(size / logicalSize, size / logicalSize);
  browserFaviconRoundedRect(ctx, 2, 2, 60, 60, 10);
  ctx.fillStyle = faviconAccent.bg;
  ctx.fill();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillStyle = faviconAccent.text;
  ctx.font = '900 86px Arial, sans-serif';
  ctx.save();
  ctx.translate(showBadge ? 25 : 32, 39);
  ctx.scale(1.22, 1);
  ctx.fillText('Y', 0, 0);
  ctx.restore();

  if (showBadge) {
    const label = browserFaviconBadgeLabel(count);
    ctx.textAlign = 'right';
    ctx.font = label.length > 2 ? '900 24px Arial, sans-serif' : label.length > 1 ? '900 32px Arial, sans-serif' : '900 42px Arial, sans-serif';
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#f9fafb';
    ctx.strokeText(label, 62, 50);
    ctx.fillStyle = count > 0 ? '#d92d20' : '#374151';
    ctx.fillText(label, 62, 50);
  }
  ctx.restore();
  return canvas.toDataURL('image/png');
}

function renderBrowserFaviconDataUrl(count) {
  return renderBrowserAppIconDataUrl({count, showBadge: true});
}

let browserFaviconLastBadge = null;

function browserFaviconLink() {
  const existing = document.querySelector?.('link[rel~="icon"][data-yomux-favicon]')
    || document.querySelector?.('link[rel~="icon"]');
  if (existing) {
    existing.dataset.yomuxFavicon = '1';
    existing.type = 'image/png';
    return existing;
  }
  const link = document.createElement('link');
  link.rel = 'icon';
  link.type = 'image/png';
  link.dataset.yomuxFavicon = '1';
  (document.head || document.documentElement || document.body)?.appendChild(link);
  return link;
}

function updateBrowserFavicon(options = {}) {
  const count = browserFaviconBadgeCount(options.counts);
  // Include the accent in the dedupe signature so a theme/active-color change re-renders
  // on the next refresh tick even when the badge count is unchanged.
  const accent = browserFaviconAccentColors();
  const signature = `${count}|${accent.bg}|${accent.text}`;
  if (!options.force && browserFaviconLastBadge === signature) return false;
  const dataUrl = renderBrowserFaviconDataUrl(count);
  if (!dataUrl) return false;
  const link = browserFaviconLink();
  if (!link) return false;
  link.href = dataUrl;
  browserFaviconLastBadge = signature;
  return true;
}

function updateDocumentTitle() {
  const counts = globalActivityCounts();
  updateBrowserFavicon({counts});
  if (bootstrap.guestWorkspace) return;
  const count = runningAgentCount(counts);
  if (count > 0) {
    documentTitleIdleSinceMs = null;
    document.title = t('document.title.running', {count});
    return;
  }
  const now = documentTitleNowMs();
  if (documentTitleIdleSinceMs === null) documentTitleIdleSinceMs = now;
  const idleMinutes = documentTitleIdleMinutes(now);
  document.title = idleMinutes
    ? t('document.title.idleFor', {minutes: idleMinutes})
    : t('document.title.idle');
}

// Cross-session YOLO screen-state rollup for the always-visible top-bar status line. It intentionally
// ignores "YOLO enabled" and broad session heuristics; idle enabled sessions must count as 0 working/attention/blocked.
function globalActivityCounts() {
  return globalActivityCountsFromAgentWindows();
}

function globalActivityCountSessions() {
  const ordered = tabberOrderedSessions();
  const signalSessions = tmuxSignalWindows().map(tmuxSignalWindowSession);
  const admitted = new Set([...ordered, ...signalSessions]);
  const seen = new Set();
  const result = [];
  for (const value of [...ordered, ...autoApproveStates.keys(), ...signalSessions]) {
    const session = String(value || '').trim();
    if (!session || seen.has(session) || (!admitted.has(session) && !isTmuxSession(session))) continue;
    if (tabberViewDescriptorForSession(session)) continue;
    seen.add(session);
    result.push(session);
  }
  return result;
}

function globalActivityCountsFromAgentWindows() {
  if (
    typeof sessionAgentWindowStatusPayloads !== 'function'
    || typeof agentWindowActivityIconForStatusItem !== 'function'
    || typeof agentWindowActivityOptionsForStatus !== 'function'
    || typeof agentWindowKind !== 'function'
  ) return null;
  let running = 0;
  let ask = 0;
  let blocked = 0;
  let unavailable = 0;
  let total = 0;
  for (const session of globalActivityCountSessions()) {
    const info = transcriptMetadataState.payload.sessions?.[session] || {};
    const autoPayload = autoApproveStates.get(session) || {};
    const rows = sessionAgentWindowStatusPayloads(session, info, autoPayload);
    const seen = new Set();
    for (const agent of rows) {
      if (!agentWindowKind(agent?.kind)) continue;
      const physicalKey = agentWindowPhysicalKey(agent, info);
      if (physicalKey && seen.has(physicalKey)) continue;
      if (physicalKey) seen.add(physicalKey);
      const itemOptions = agentWindowActivityOptionsForStatus(agent, session, {scheduleRefresh: false});
      const item = agentWindowActivityIconForStatusItem(agent, agent.kind, session, itemOptions);
      total += 1;
      const classification = typeof agentWindowStatusClassification === 'function'
        ? agentWindowStatusClassification(item)
        : {activity: 'idle'};
      if (classification.activity === STATE_KEY.working) running += 1;
      else if (classification.activity === 'ask') ask += 1;
      else if (classification.activity === 'blocked') blocked += 1;
      else if (classification.activity === 'unavailable') unavailable += 1;
    }
  }
  const attention = ask + blocked;
  return {running, ask, blocked, unavailable, attention, idle: Math.max(0, total - running - attention - unavailable), total};
}

function globalActivityStatusLineHtml(counts = globalActivityCounts()) {
  if (!counts.total) return '';
  // Keep the compact control to its established three status tones. An unavailable row is not
  // user attention: it has no actionable status ball and must not turn a healthy working row red.
  const attentionCount = Number(counts.ask) || 0;
  const parts = [];
  parts.push(topbarActivityCountBallHtml(counts.running, STATE_KEY.working, 'topbar-activity-working'));
  parts.push(topbarActivityCountBallHtml(attentionCount, 'attention', 'topbar-activity-ask'));
  parts.push(topbarActivityCountBallHtml(counts.blocked, 'cooldown', 'topbar-activity-blocked'));
  parts.push(`<span class="${esc(statusIndicatorInlineClasses('', 'topbar-activity-idle'))}">${esc(t('topbar.activity.idle', {count: counts.idle}))}</span>`);
  return parts.join('<span class="topbar-activity-sep" aria-hidden="true">·</span>');
}

function topbarActivityUsesMobileCountBalls() {
  return typeof topbarPackingHasStep === 'function' && topbarPackingHasStep('compact-activity');
}

// The activity rail is useful before phone-only Menus mode: compact balls keep their status
// visible while leaving the menu row and its Cmd-P launcher room to shrink naturally.
function topbarActivityUsesActionsRail() {
  return topbarActivityUsesMobileCountBalls();
}

function syncTopbarActionCapacity() {
  return typeof syncTopbarPacking === 'function' ? syncTopbarPacking() : [];
}

function scheduleTopbarActionCapacity() {
  if (typeof scheduleTopbarPacking === 'function') scheduleTopbarPacking();
}

function syncTopbarActivityPlacement() {
  const activity = document.getElementById('topbarActivity');
  const normalHost = document.querySelector('.topbar-right-tools');
  const actions = document.querySelector('.actions');
  if (!activity || !normalHost || !actions) return false;
  if (topbarActivityUsesActionsRail()) {
    if (activity.parentElement !== actions || activity !== actions.firstElementChild) actions.prepend(activity);
    scheduleTopbarActionCapacity();
    return true;
  }
  if (activity.parentElement !== normalHost) normalHost.append(activity);
  scheduleTopbarActionCapacity();
  return true;
}

function topbarActivityVisibleCount(counts = {}) {
  return Math.max(0, Number(counts.running) || 0)
    + Math.max(0, Number(counts.ask) || 0)
    + Math.max(0, Number(counts.blocked) || 0)
    + Math.max(0, Number(counts.unavailable) || 0);
}

function topbarActivityCountBallHtml(count, tone, extraClass = '') {
  const activityToneClass = typeof agentWindowActivityToneWrapperClass === 'function' ? agentWindowActivityToneWrapperClass(tone) : '';
  const dotHtml = agentWindowStatusDotHtmlForTone(tone, {surface: 'topbar', pulse: false});
  return `
    <span class="${esc(statusIndicatorInlineClasses('', 'topbar-activity-count', extraClass, count ? 'active' : ''))}">
      <span class="topbar-activity-count-number">${esc(String(count))}</span>
      <span class="${esc(['agent-window-activity', 'agent-window-activity--status-only', activityToneClass, 'topbar-activity-ball'].join(' '))}" aria-hidden="true">
        ${dotHtml}
      </span>
    </span>
  `;
}

function createTopbarActivityStatus() {
  return makeButton({
    id: 'topbarActivity',
    className: 'topbar-activity topbar-status-surface',
    title: t('topbar.activity.title'),
    ariaLabel: t('topbar.activity.aria'),
    onClick: () => openTabberActivityOverview(),
  });
}

function updateTopbarActivityStatus() {
  const node = document.getElementById('topbarActivity');
  if (!node) return;
  const counts = globalActivityCounts();
  const html = globalActivityStatusLineHtml(counts);
  node.innerHTML = html;
  const mobileCountBalls = topbarActivityUsesMobileCountBalls();
  node.hidden = !html || (mobileCountBalls && !topbarActivityVisibleCount(counts));
  node.classList.toggle('topbar-activity--mobile-count-balls', mobileCountBalls);
  node.classList.toggle('has-attention', counts.attention > 0);
  syncTopbarActivityPlacement();
  scheduleTopbarActionCapacity();
  if (typeof scheduleAgentWindowActivityAnimationSync === 'function') scheduleAgentWindowActivityAnimationSync(node);
}

const attentionAnimationDelayProperty = '--attention-animation-delay';
let attentionAnimationClockDurationMs = 0;

function attentionAnimationDurationMs(durationMs = agentStatusPulsePeriodMs) {
  const duration = Math.max(1, Number(durationMs) || Number(agentStatusPulsePeriodMs) || 1);
  return duration;
}

function statusPulseAnimationEnabled() {
  return typeof globalThis !== 'undefined' && globalThis.yomuxEnableBroadStatusPulse === true;
}

function attentionAnimationPhaseMs(now = Date.now(), durationMs = agentStatusPulsePeriodMs) {
  const duration = attentionAnimationDurationMs(durationMs);
  return ((Number(now) || 0) % duration + duration) % duration;
}

function attentionAnimationDelay(now = Date.now(), durationMs = agentStatusPulsePeriodMs) {
  const duration = attentionAnimationDurationMs(durationMs);
  return `${-((now % duration) / 1000).toFixed(3)}s`;
}

function attentionAnimationClockDelay(now = Date.now(), durationMs = agentStatusPulsePeriodMs) {
  const duration = attentionAnimationDurationMs(durationMs);
  const current = document?.documentElement?.style?.getPropertyValue?.(attentionAnimationDelayProperty)?.trim();
  return current && attentionAnimationClockDurationMs === duration ? current : setAttentionAnimationClockDelay(now, duration);
}

function attentionAnimationStyle(now = Date.now(), durationMs = agentStatusPulsePeriodMs, property = attentionAnimationDelayProperty) {
  // This style is stamped into newly rendered status markup. Derive it from the current wall-clock
  // phase instead of copying the root's older delay: renderers can replace a ball without going
  // through the explicit animation synchronizer, and reusing that old delay restarts its pulse.
  const value = attentionAnimationDelay(now, durationMs);
  return `${property}: ${value}`;
}

function setAttentionAnimationClockDelay(now = Date.now(), durationMs = agentStatusPulsePeriodMs) {
  const duration = attentionAnimationDurationMs(durationMs);
  const delay = attentionAnimationDelay(now, duration);
  document?.documentElement?.style?.setProperty?.(attentionAnimationDelayProperty, delay);
  attentionAnimationClockDurationMs = duration;
  return delay;
}

function syncAttentionAnimation(node, active) {
  if (!node?.style) return;
  const enabled = active === true && statusPulseAnimationEnabled();
  node.classList?.toggle?.('attention-pulse', enabled);
  node.classList?.toggle?.('heartbeat-pulse', enabled);
  if (enabled) {
    attentionAnimationClockDelay();
  }
  node.style.removeProperty(attentionAnimationDelayProperty);
}

function statusIndicatorClassItems(...classes) {
  const items = [];
  classes.forEach(item => {
    if (Array.isArray(item)) items.push(...statusIndicatorClassItems(...item));
    else if (item) items.push(item);
  });
  return items;
}

function statusIndicatorClasses(...classes) {
  return ['status-indicator', ...statusIndicatorClassItems(...classes)].join(' ');
}

function statusIndicatorToneClasses(tone, options = {}) {
  const pulseEnabled = options.pulse !== false && statusPulseAnimationEnabled();
  if (tone === 'positive') return ['status-indicator--positive'];
  if (tone === STATE_KEY.working) return ['status-indicator--working', pulseEnabled ? 'heartbeat-pulse' : ''];
  if (tone === 'cooldown') return ['status-indicator--cooldown', pulseEnabled ? 'heartbeat-pulse' : '', pulseEnabled ? 'attention-pulse' : ''];
  if (tone === 'attention') return ['status-indicator--attention', pulseEnabled ? 'heartbeat-pulse' : '', pulseEnabled ? 'attention-pulse' : ''];
  if (tone === 'blocked') return ['status-indicator--blocked', pulseEnabled ? 'heartbeat-pulse' : '', pulseEnabled ? 'attention-pulse' : ''];
  if (tone === 'unavailable') return ['status-indicator--blocked'];
  if (tone === 'active') return ['status-indicator--active'];
  if (tone === 'settled') return ['status-indicator--settled'];
  if (tone === STATE_KEY.idle) return ['status-indicator--idle'];
  return [];
}

function statusIndicatorToneStyle(tone, options = {}) {
  return options.pulse !== false && statusPulseAnimationEnabled() && [STATE_KEY.working, 'active', 'attention', 'blocked', 'cooldown'].includes(String(tone || '')) ? ` style="${attentionAnimationStyle()}"` : '';
}

function statusIndicatorExtractOptions(classes) {
  const last = classes.length ? classes[classes.length - 1] : null;
  if (!last || typeof last !== 'object' || Array.isArray(last)) return {};
  if (!Object.prototype.hasOwnProperty.call(last, 'pulse') && !Object.prototype.hasOwnProperty.call(last, 'modifierPosition')) return {};
  classes.pop();
  return last;
}

function statusIndicatorModifiedClasses(modifier, tone, classes, options = {}) {
  const items = statusIndicatorClassItems(classes);
  const toneClasses = statusIndicatorToneClasses(tone, options);
  if (options.modifierPosition === 'after-all') return statusIndicatorClasses(items, toneClasses, modifier);
  if (!items.length) return statusIndicatorClasses(modifier, toneClasses);
  return statusIndicatorClasses(items[0], modifier, items.slice(1), toneClasses);
}

function statusIndicatorTextClasses(tone, ...classes) {
  const options = statusIndicatorExtractOptions(classes);
  return statusIndicatorModifiedClasses('status-indicator--text', tone, classes, options);
}

function statusIndicatorLabelClasses(tone, ...classes) {
  const options = statusIndicatorExtractOptions(classes);
  return statusIndicatorModifiedClasses('status-indicator--label', tone, classes, options);
}

function statusIndicatorDotClasses(tone, ...classes) {
  const options = statusIndicatorExtractOptions(classes);
  return statusIndicatorModifiedClasses('status-indicator--dot', tone, classes, options);
}

function statusIndicatorInlineClasses(tone, ...classes) {
  const options = statusIndicatorExtractOptions(classes);
  return statusIndicatorModifiedClasses('status-indicator--inline', tone, classes, {...options, modifierPosition: 'after-all'});
}

function statusIndicatorLabelHtml(text, tone, ...classes) {
  const value = String(text || '').trim();
  if (!value) return '';
  const options = statusIndicatorExtractOptions(classes);
  const style = statusIndicatorToneStyle(tone, options);
  const optionArgs = Object.keys(options).length ? [options] : [];
  return `<span class="${esc(statusIndicatorLabelClasses(tone, ...classes, ...optionArgs))}"${style}>${esc(value)}</span>`;
}

function stateBadgeHtml(key, short, title, options = {}) {
  const classes = ['badge-base', 'session-state-badge'];
  if (options.tabSymbol !== false) classes.push('tab-symbol');
  if (options.extraClass) classes.push(options.extraClass);
  classes.push(`session-state-${key}`);
  const attention = stateDef(key).attention;
  const tone = attention ? 'attention' : '';
  if (attention) classes.push('session-state-reminder');
  const style = statusIndicatorToneStyle(tone);
  const clearable = options.clearable === true && options.session && options.promptSignature;
  const attrs = clearable
    ? ` role="button" tabindex="0" data-prompt-attention-clear="1" data-session="${esc(options.session)}" data-prompt-signature="${esc(options.promptSignature)}" aria-label="${esc(t('state.clearAsk'))}"`
    : '';
  return `<span class="${esc(statusIndicatorTextClasses(tone, classes))}"${style} title="${esc(title)}"${attrs}>${esc(short)}</span>`;
}

function sessionStateHtml(state, options = {}) {
  // 'ready-review' is dropped — the dedicated #NNNN / CI / Approved PR chips already convey
  // "PR ready", so the standalone "PR" state pill is redundant on the tab.
  if (state?.promptAttentionCleared) return '';
  if (options.leadingTab === true && sessionTabStateMarkerShort(state)) return '';
  if ([STATE_KEY.needsApproval, STATE_KEY.needsInput].includes(state?.key)) return '';
  if (!state || [STATE_KEY.idle, STATE_KEY.working, 'done', 'cooldown'].includes(state.key) || (!state.showBadge && ['tests-running', 'disconnected', 'yolo-approval', 'ready-review'].includes(state.key))) return '';
  return stateBadgeHtml(state.key, state.short || stateDef(state.key).short, `${state.label}: ${state.reason}`, {
    clearable: [STATE_KEY.needsApproval, STATE_KEY.needsInput].includes(state.key) && Boolean(state.promptSignature),
    session: state.session,
    promptSignature: state.promptSignature,
  });
}

function sessionTabStateMarkerShort(state) {
  if (!state || state.promptAttentionCleared) return '';
  return ({
    [STATE_KEY.blocked]: 'BLK',
    disconnected: 'OFF',
    'tests-running': 'TEST',
    'yolo-approval': 'YOLO?',
  })[state.key] || '';
}

function sessionTabStateMarkerHtml(state) {
  const short = sessionTabStateMarkerShort(state);
  if (!short) return '';
  const title = `${state.label || stateDef(state.key).label}: ${state.reason || ''}`.trim();
  return stateBadgeHtml(state.key, short, title, {
    tabSymbol: false,
    extraClass: 'session-tab-state-marker',
  });
}

function inactiveTabItems() {
  const inPane = new Set(paneItems());
  return sortTabItems(allTabItems().filter(item => !inPane.has(item)));
}

function readNotificationDelivery() {
  const stored = safeJsonParse(storageGet(notificationDeliveryStorageKey, ''), null);
  if (!stored || typeof stored !== 'object') return {...notificationDeliveryDefaults};
  return {inApp: stored.inApp !== false, system: stored.system === true};
}

function notificationDeliveryEnabled(channel) {
  if (channel === 'inApp') return notificationDelivery.inApp === true;
  if (channel === 'system') return notificationDelivery.system === true;
  return notificationDelivery.inApp === true || notificationDelivery.system === true;
}

function notificationSystemPermission() {
  return 'Notification' in window ? Notification.permission : 'unsupported';
}

function notificationDeliveryDescriptors() {
  const permission = notificationSystemPermission();
  const permissionLabel = t(`notify.permission.${permission}`);
  return [
    {
      channel: 'inApp',
      label: t('notify.delivery.inApp.label'),
      help: t('notify.delivery.inApp.help'),
      className: 'notification-delivery-in-app',
      disabled: false,
    },
    {
      channel: 'system',
      label: t('notify.delivery.system.label', {platform: isMacPlatform() ? 'macOS' : 'PC'}),
      help: t('notify.delivery.system.help', {permission: permissionLabel}),
      className: 'notification-delivery-system',
      disabled: permission === 'unsupported',
    },
  ];
}

function notificationDeliveryItems() {
  return notificationDeliveryDescriptors().map(descriptor => menuCommand(
    descriptor.label,
    () => setNotificationDelivery(descriptor.channel, !notificationDeliveryEnabled(descriptor.channel)),
    {
      checked: notificationDeliveryEnabled(descriptor.channel),
      keepOpen: true,
      renderMenu: false,
      className: descriptor.className,
      detail: descriptor.help,
      disabled: descriptor.disabled,
    },
  ));
}

let notificationDeliveryPopover = null;

function closeNotificationDeliveryPopover() {
  if (!notificationDeliveryPopover) return;
  notificationDeliveryPopover.hidden = true;
  notifyToggle?.setAttribute('aria-expanded', 'false');
}

function openNotificationDeliveryPopover() {
  if (!notifyToggle) return;
  if (!notificationDeliveryPopover) {
    notificationDeliveryPopover = document.createElement('div');
    notificationDeliveryPopover.className = 'app-menu-popover notification-delivery-popover';
    notificationDeliveryPopover.hidden = true;
    notificationDeliveryPopover.setAttribute('role', 'menu');
    document.body.appendChild(notificationDeliveryPopover);
    document.addEventListener('pointerdown', event => {
      if (!notificationDeliveryPopover.hidden && !notificationDeliveryPopover.contains(event.target) && event.target !== notifyToggle) closeNotificationDeliveryPopover();
    });
  }
  notificationDeliveryPopover.replaceChildren(...notificationDeliveryItems().map(createAppMenuItem));
  notificationDeliveryPopover.hidden = false;
  const rect = notifyToggle.getBoundingClientRect();
  const width = notificationDeliveryPopover.getBoundingClientRect().width;
  notificationDeliveryPopover.style.top = `${rect.bottom + 4}px`;
  notificationDeliveryPopover.style.left = `${Math.max(8, rect.right - width)}px`;
  notifyToggle.setAttribute('aria-expanded', 'true');
}

function renderNotifyToggle() {
  if (!notifyToggle) return;
  const label = t('pref.section.notifications');
  syncPressedButton(notifyToggle, notificationDeliveryEnabled(), {labelOn: label, labelOff: label});
  notifyToggle.title = t('notify.delivery.summary', {
    inApp: t(notificationDeliveryEnabled('inApp') ? 'notify.state.on' : 'state.off'),
    system: t(notificationDeliveryEnabled('system') ? 'notify.state.on' : 'state.off'),
  });
  notifyToggle.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    if (notificationDeliveryPopover && !notificationDeliveryPopover.hidden) closeNotificationDeliveryPopover();
    else openNotificationDeliveryPopover();
  };
  if (notificationDeliveryPopover && !notificationDeliveryPopover.hidden) openNotificationDeliveryPopover();
}

function refreshNotificationDeliveryMenuChecks() {
  for (const [className, channel] of [['notification-delivery-in-app', 'inApp'], ['notification-delivery-system', 'system']]) {
    for (const node of document.querySelectorAll(`.${className}`)) {
      const checked = notificationDeliveryEnabled(channel);
      node.dataset.checked = checked ? 'true' : 'false';
      node.setAttribute('aria-checked', checked ? 'true' : 'false');
    }
  }
}

async function setNotificationDelivery(channel, enabled) {
  let system = notificationDelivery.system === true;
  if (channel === 'system') {
    system = enabled === true;
    if (system && notificationSystemPermission() === 'default') system = await Notification.requestPermission() === 'granted';
    if (system && notificationSystemPermission() !== 'granted') system = false;
  }
  notificationDelivery = {inApp: channel === 'inApp' ? enabled === true : notificationDelivery.inApp === true, system};
  storageSet(notificationDeliveryStorageKey, JSON.stringify(notificationDelivery));
  renderNotifyToggle();
  refreshNotificationDeliveryMenuChecks();
  if (typeof syncClientEventDemand === 'function') syncClientEventDemand({immediate: true});
  if (notificationDeliveryEnabled(channel)) sendTestNotification({[channel]: true});
}

function loadNotificationDelivery() {
  notificationDelivery = readNotificationDelivery();
  renderNotifyToggle();
}

function logOut() {
  window.location.href = '/logout';
}

function appMenuUiIcon(kind, active = false) {
  return `<span class="app-menu-ui-icon app-menu-ui-icon-${esc(kind)} ${active ? 'active' : ''}" aria-hidden="true"></span>`;
}

function tabTypeIconHtml(item, options = {}) {
  if (options.menu !== true) return '';
  const type = tabTypeForItem(item);
  const icon = typeof type?.icon === 'function' ? type.icon(item) : type?.icon;
  return icon ? appMenuUiIcon(icon) : '';
}

function projectReadmePath() {
  const root = String(repoRoot || '').replace(/\/+$/, '');
  return root ? `${root}/README.md` : '';
}

async function openProjectReadme() {
  const path = projectReadmePath();
  if (!path) {
    statusErr(localizedHtml('status.readmePathUnavailable'));
    return;
  }
  // open the README as rendered markdown by default (the user can switch to edit via the
  // mode control); README.md is markdown so editorPreviewModeAvailable is true.
  await openFileInEditor(path, 'README.md', {viewMode: 'preview'});
}

function keyboardShortcutCatalog() {
  return [
    {section: t('shortcuts.section.app'), items: [
      {label: t('common.commandPalette'), keys: appShortcutText('P', {shift: true})},
      {label: t('shortcuts.fileQuickOpen'), keys: appShortcutText('P')},
      {label: t('shortcuts.openYoagentRight'), keys: appShortcutText('B', {alt: true})},
      {label: t('shortcuts.toggleFinder', {name: fileSurfaceGroupLabel()}), keys: appShortcutText('B')},
      {label: t('shortcuts.openPreferences'), keys: appShortcutText(',')},
      {label: t('common.keyboardShortcuts'), keys: '?'},
      {label: t('shortcuts.closeMenu'), keys: 'Esc'},
    ]},
    {section: t('shortcuts.section.terminal'), items: [
      {label: t('shortcuts.copyVisibleTerminalSelection'), keys: appShortcutText('C')},
      {label: t('common.copyTmuxSelection'), keys: appShortcutText('C', {alt: true})},
      {label: t('shortcuts.switchTmuxWindow'), keys: `${metaShortcutText('←')} / ${metaShortcutText('→')}`},
      {label: t('shortcuts.pageTmuxScrollback'), keys: `${appShortcutText('↑')} / ${appShortcutText('↓')}`},
      {label: t('shortcuts.terminalScrollHelp'), keys: 'Fn+↑ / Fn+↓'},
      {label: t('shortcuts.exitTmuxCopyMode'), keys: 'Esc'},
    ]},
    {section: t('shortcuts.section.editor'), items: [
      {label: t('shortcuts.saveEditor'), keys: appShortcutText('S')},
      {label: t('common.find'), keys: appShortcutText('F')},
      {label: t('common.replace'), keys: appShortcutText('H')},
      {label: t('shortcuts.goToLine'), keys: appShortcutText('G')},
      {label: t('shortcuts.toggleComment'), keys: appShortcutText('/')},
      {label: t('shortcuts.indentOutdent'), keys: 'Tab / Shift+Tab'},
      {label: t('shortcuts.undoRedo'), keys: `${appShortcutText('Z')} / ${appShortcutText('Z', {shift: true})}`},
      {label: t('shortcuts.editorNav'), keys: `${appShortcutText('[', {alt: true})} / ${appShortcutText(']', {alt: true})}`},
    ]},
    {section: 'Markdown formatting', items: markdownFormatCommands.filter(command => command.key).map(command => ({label: command.label, keys: markdownFormatShortcut(command)}))},
    {section: t('common.diff'), items: [
      {label: t('shortcuts.undoChunk'), keys: appShortcutText('Z')},
      {label: t('shortcuts.redoChunk'), keys: appShortcutText('Z', {shift: true})},
    ]},
    {section: t('shortcuts.section.tabsPanes'), items: [
      {label: t('shortcuts.pinTab'), keys: t('shortcuts.keys.pinTab', {k: appShortcutText('K', {shift: true})})},
      {label: t('shortcuts.closeTab'), keys: t('shortcuts.keys.closeTab', {w: appShortcutText('W'), bs: `${appShortcutText('Backspace')} / ${appShortcutText('Delete')}`})},
      {label: t('shortcuts.moveTab'), keys: t('shortcuts.keys.dragTab')},
      {label: t('common.sessionActions'), keys: t('shortcuts.keys.rightClick')},
    ]},
    {section: fileSurfaceGroupLabel(), items: [
      {label: t('shortcuts.finderDiffer.moveSelection'), keys: '↑ / ↓ / Home / End'},
      {label: t('shortcuts.finderDiffer.extendSelection'), keys: 'Shift+↑ / ↓ / Home / End'},
      {label: t('shortcuts.finderDiffer.expandCollapseFolders'), keys: '→ / ←'},
      {label: t('shortcuts.finderDiffer.renameSelectedFile'), keys: 'Return'},
      {label: t('shortcuts.finderDiffer.openSelected'), keys: appShortcutText('↓')},
      {label: t('shortcuts.finderDiffer.openEnclosingFolder'), keys: appShortcutText('↑')},
      {label: t('shortcuts.finderDiffer.quickPreview'), keys: 'Space'},
      {label: t('shortcuts.finderDiffer.selectAllRows'), keys: appShortcutText('A')},
      {label: t('shortcuts.finderDiffer.deleteSelectedRows'), keys: isMacPlatform() ? `${appShortcutText('Backspace')} / ${appShortcutText('Delete')}` : 'Delete'},
    ]},
    {section: t('shortcuts.section.menus'), items: [
      {label: t('shortcuts.menus.move'), keys: '↑ / ↓'},
      {label: t('shortcuts.menus.openSubmenu'), keys: '← / →'},
      {label: t('shortcuts.menus.runFocused'), keys: 'Enter / Space'},
      {label: t('shortcuts.menus.openSplit'), keys: appShortcutText('Enter')},
      {label: t('shortcuts.menus.close'), keys: 'Esc'},
      {label: t('shortcuts.menus.chooseNumbered'), keys: '1-9'},
    ]},
  ];
}

function keyboardLegendStatusSample(kind, text = '●', options = {}) {
  if (agentWindowVisibleTone(kind)) {
    const subwindow = options.glyph === true;
    const dotHtml = agentWindowStatusDotHtmlForTone(kind, {
      surface: subwindow ? 'subwindow' : 'legend',
      pulse: options.pulse === true,
      icon: text,
    });
    if (!subwindow) return dotHtml;
    const toneClass = agentWindowActivityToneWrapperClass(kind);
    return `<span class="tmux-window-button keyboard-legend-status-glyph" aria-hidden="true"><span class="${esc(['agent-window-activity', 'agent-window-activity--status-only', 'agent-window-activity--subwindow', toneClass].join(' '))}">${dotHtml}</span></span>`;
  }
  if (kind === 'idle') return `<span class="status-indicator status-indicator--dot status-indicator--idle">${esc(text)}</span>`;
  return `<span class="keyboard-legend-swatch keyboard-legend-swatch-${esc(kind)}" aria-hidden="true"></span>`;
}

function keyboardLegendCatalog() {
  const yoMarker = esc(t('brand.marker'));
  return [
    {section: t('legend.section.agentStatus'), items: [
      {sampleHtml: keyboardLegendStatusSample('working', '●', {glyph: true}), label: t('legend.shape.working.label'), detail: t('legend.shape.working.detail')},
      {sampleHtml: keyboardLegendStatusSample('cooldown', '●', {glyph: true}), label: t('legend.shape.cooldown.label'), detail: t('legend.shape.cooldown.detail')},
      {sampleHtml: keyboardLegendStatusSample('attention', '●', {glyph: true}), label: AGENT_WINDOW_ASK_LABEL, detail: t('legend.shape.attention.detail')},
      {sampleHtml: keyboardLegendStatusSample('unavailable', '●', {glyph: true}), label: t('legend.shape.unavailable.label'), detail: t('legend.shape.unavailable.detail')},
    ]},
    {section: t('legend.section.colors'), items: [
      {sampleHtml: keyboardLegendStatusSample('blue'), label: t('pref.appearance.editor_cursor_color.blue'), detail: t('legend.color.blue.detail')},
      {sampleHtml: keyboardLegendStatusSample('green'), label: t('legend.color.green.label'), detail: t('legend.color.green.detail')},
      {sampleHtml: keyboardLegendStatusSample('yellow'), label: t('legend.color.yellow.label'), detail: t('legend.color.yellow.detail')},
      {sampleHtml: keyboardLegendStatusSample('red'), label: t('legend.color.red.label'), detail: t('legend.color.red.detail')},
      {sampleHtml: keyboardLegendStatusSample('merged'), label: t('legend.color.purple.label'), detail: t('legend.color.purple.detail')},
      {sampleHtml: keyboardLegendStatusSample('closed'), label: t('legend.color.gray.label'), detail: t('legend.color.gray.detail')},
      {sampleHtml: `<span class="keyboard-legend-meta keyboard-legend-meta-branch">${esc(t('info.field.gitBranch'))}</span>`, label: t('legend.color.metadata.label'), detail: t('legend.color.metadata.detail')},
    ]},
    {section: t('legend.section.icons'), items: [
      {sampleHtml: appMenuUiIcon('branch-info'), label: infoTabLabel(), detail: t('legend.icon.info.detail')},
      {sampleHtml: appMenuUiIcon('robot'), label: yoagentTabLabel(), detail: t('legend.icon.yoagent.detail')},
      {sampleHtml: appMenuUiIcon('gear'), label: t('legend.icon.gear.label'), detail: t('legend.icon.gear.detail')},
      {sampleHtml: appMenuUiIcon('tab-meta'), label: t('legend.icon.tabMetadata.label'), detail: t('legend.icon.tabMetadata.detail')},
      {sampleHtml: '<span class="pane-tab-pin-icon keyboard-legend-pin" aria-hidden="true"></span>', label: t('legend.icon.pin.label'), detail: t('legend.icon.pin.detail')},
    ]},
    {section: t('legend.section.yo'), items: [
      {sampleHtml: `<span class="session-yolo-marker inactive">${yoMarker}</span>`, label: t('legend.yo.inactive.label'), detail: t('legend.yo.inactive.detail')},
      {sampleHtml: `<span class="session-yolo-marker active">${yoMarker}</span>`, label: t('legend.yo.active.label'), detail: t('legend.yo.active.detail')},
      {sampleHtml: `<span class="session-yolo-marker active working">${yoMarker}</span><span class="status-indicator status-indicator--dot status-indicator--working" aria-hidden="true">●</span>`, label: t('legend.yo.working.label'), detail: t('legend.yo.working.detail')},
      {sampleHtml: `<span class="session-yolo-marker locked">${yoMarker}</span>`, label: t('legend.yo.locked.label'), detail: t('legend.yo.locked.detail')},
    ]},
  ];
}

function keyboardHelpSectionHtml(section, className = '') {
  const extraClass = className ? ` ${className}` : '';
  return `
    <section class="keyboard-shortcuts-section${extraClass}">
      <h3>${esc(section.section)}</h3>
      <div class="keyboard-shortcuts-list">
        ${section.items.map(item => `
          <div class="keyboard-shortcut-row">
            <span>${esc(item.label)}</span>
            <kbd>${esc(item.keys)}</kbd>
          </div>`).join('')}
      </div>
    </section>`;
}

function keyboardLegendSectionHtml(section) {
  return `
    <section class="keyboard-shortcuts-section keyboard-legends-section">
      <h3>${esc(section.section)}</h3>
      <div class="keyboard-shortcuts-list keyboard-legends-list">
        ${section.items.map(item => `
          <div class="keyboard-legend-row">
            <span class="keyboard-legend-sample">${item.sampleHtml || ''}</span>
            <span class="keyboard-legend-text">
              <span class="keyboard-legend-label">${esc(item.label)}</span>
              <span class="keyboard-legend-detail">${esc(item.detail)}</span>
            </span>
          </div>`).join('')}
      </div>
    </section>`;
}

function keyboardShortcutsSectionWeight(section, isLegend = false) {
  const itemWeight = isLegend ? 1.35 : 1;
  return 1 + (Array.isArray(section?.items) ? section.items.length * itemWeight : 0);
}

function keyboardShortcutsHtml() {
  const sections = [
    ...keyboardShortcutCatalog().map(section => ({
      html: keyboardHelpSectionHtml(section),
      weight: keyboardShortcutsSectionWeight(section, false),
    })),
    ...keyboardLegendCatalog().map(section => ({
      html: keyboardLegendSectionHtml(section),
      weight: keyboardShortcutsSectionWeight(section, true),
    })),
  ];
  const columns = Array.from({length: 4}, () => ({html: [], weight: 0}));
  for (const section of sections) {
    const column = columns.reduce((best, current) => current.weight < best.weight ? current : best);
    column.html.push(section.html);
    column.weight += section.weight;
  }
  return columns.map(column => `
    <div class="keyboard-shortcuts-column">
      ${column.html.join('')}
    </div>`).join('');
}

function ensureKeyboardShortcutsOverlay() {
  if (keyboardShortcutsNode) return keyboardShortcutsNode;
  const node = document.createElement('div');
  node.className = 'app-modal-overlay keyboard-shortcuts-overlay';
  node.hidden = true;
  node.innerHTML = `
    <div class="keyboard-shortcuts-dialog" role="dialog" aria-modal="true" aria-label="${esc(t('common.keyboardShortcuts'))}">
      <div class="keyboard-shortcuts-head">
        <h2>${esc(t('common.keyboardShortcuts'))}</h2>
        <button type="button" class="keyboard-shortcuts-close" aria-label="${esc(t('shortcuts.close'))}">×</button>
      </div>
      <div class="keyboard-shortcuts-body"></div>
    </div>`;
  node.addEventListener('mousedown', event => {
    if (event.target === node) closeKeyboardShortcutsOverlay();
  });
  node.querySelector('.keyboard-shortcuts-close')?.addEventListener('click', closeKeyboardShortcutsOverlay);
  appOverlayRootElement().appendChild(node);
  keyboardShortcutsNode = node;
  return node;
}

function renderKeyboardShortcutsOverlay(node = keyboardShortcutsNode) {
  if (!node) return false;
  const dialog = node.querySelector('.keyboard-shortcuts-dialog');
  const heading = node.querySelector('.keyboard-shortcuts-head h2');
  const close = node.querySelector('.keyboard-shortcuts-close');
  const body = node.querySelector('.keyboard-shortcuts-body');
  if (dialog) dialog.setAttribute('aria-label', t('common.keyboardShortcuts'));
  if (heading) heading.textContent = t('common.keyboardShortcuts');
  if (close) close.setAttribute('aria-label', t('shortcuts.close'));
  if (body) body.innerHTML = keyboardShortcutsHtml();
  return true;
}

function relocalizeKeyboardShortcutsOverlay() {
  return renderKeyboardShortcutsOverlay(keyboardShortcutsNode);
}

function openKeyboardShortcutsOverlay() {
  const node = ensureKeyboardShortcutsOverlay();
  closeAppMenus();
  closeCommandPalette();
  renderKeyboardShortcutsOverlay(node);
  node.hidden = false;
  node.classList.add(CLS.open);
  node.querySelector('.keyboard-shortcuts-close')?.focus?.({preventScroll: true});
}

function closeKeyboardShortcutsOverlay() {
  if (!keyboardShortcutsNode) return;
  keyboardShortcutsNode.hidden = true;
  keyboardShortcutsNode.classList.remove(CLS.open);
}

function commandPaletteAllTabItems() {
  return Array.from(new Set([...activePaneItems(), ...backgroundTabItems(), ...inactiveTabItems()]));
}

const commandPaletteFileTabValidationInflight = new Set();

function commandPaletteFilePathKnownMissing(path) {
  const normalized = normalizeDirectoryPath(path || '');
  const state = normalized ? fileStateFor(normalized) : null;
  return Boolean(state?.externalMissing === true && state?.dirty !== true);
}

function commandPaletteFilePathValidationDue(path, now = Date.now()) {
  const state = fileStateFor(path);
  if (state?.externalMissing !== true) return true;
  const checkedAt = Math.max(0, Number(state.externalMissingCheckedAt) || 0);
  return now - checkedAt >= commandPaletteMissingPathRetryMs;
}

function commandPaletteValidateFileTabPaths(items = commandPaletteAllTabItems()) {
  if (typeof fetchFilePathInfo !== 'function') return;
  for (const item of items) {
    const path = fileItemPath(item);
    const normalized = normalizeDirectoryPath(path || '');
    if (!normalized || commandPaletteFileTabValidationInflight.has(normalized) || !commandPaletteFilePathValidationDue(normalized)) continue;
    commandPaletteFileTabValidationInflight.add(normalized);
    // Fence this validation's "missing" outcome against newer per-path state: a stale/late validation
    // (kind-mismatch or exact-path 404) that completes after a newer valid render landed must not
    // overwrite it. Same generation fence shared with the reload/poll/media producers.
    const generation = openFileContentGeneration.get(normalized) || 0;
    fetchFilePathInfo(normalized, {user: true})
      .then(async info => {
        if (info?.kind === 'file') {
          await recoverOpenFileAfterMissing(normalized, info);
        } else if (info?.kind) {
          if (openFileContentGenerationIsCurrent(normalized, generation)) markOpenFileMissing(normalized);
        }
      })
      .catch(error => {
        if (Number(error?.status) === 404 && openFileContentGenerationIsCurrent(normalized, generation)) {
          markOpenFileMissing(normalized);
          if (commandPaletteState.node && !commandPaletteState.node.hidden) renderCommandPaletteResults();
        }
      })
      .finally(() => {
        commandPaletteFileTabValidationInflight.delete(normalized);
      });
  }
}

function commandPaletteVisibleTabItems({validate = true} = {}) {
  const items = commandPaletteAllTabItems();
  if (validate) commandPaletteValidateFileTabPaths(items);
  return items.filter(experimentalPaneItemAvailable).filter(item => {
    const path = fileItemPath(item);
    return !path || !commandPaletteFilePathKnownMissing(path);
  });
}

function commandPaletteCommandTargetsMissingFile(item) {
  const targetPath = fileItemPath(item?.targetItem || '');
  return Boolean(targetPath && commandPaletteFilePathKnownMissing(targetPath));
}

function flattenMenuCommands(items, prefix = []) {
  const result = [];
  for (const item of items || []) {
    if (item.type === 'submenu') {
      result.push(...flattenMenuCommands(item.items, [...prefix, item.label]));
    } else if (item.type === 'command-pair') {
      result.push(...flattenMenuCommands([item.primary, item.secondary], prefix));
    } else if (item.type === 'command-row') {
      result.push(...flattenMenuCommands(item.items, prefix));
    } else if (item.type === 'command' && item.action && !item.disabled) {
      result.push({
        group: t('palette.group.menu'),
        label: [...prefix, item.label].join(' / '),
        detail: item.detail || '',
        key: `menu:${[...prefix, item.label].join('/')}`,
        targetItem: item.targetItem || '',
        keybinding: item.keybinding || commandPaletteKeybinding([...prefix, item.label].join(' / '), item.detail || ''),
        run: item.action,
      });
    }
  }
  return result;
}

function commandPaletteKeybinding(label, detail = '') {
  const text = `${label} ${detail}`;
  if (/command palette/i.test(text)) return appShortcutText('P', {shift: true});
  if (/open file/i.test(text)) return appShortcutText('P');
  if (/toggle .*file explorer|toggle .*finder/i.test(text)) return appShortcutText('B');
  if (/preferences/i.test(text)) return appShortcutText(',');
  if (/keyboard shortcuts/i.test(text)) return '?';
  if (/close menu|dialog/i.test(text)) return 'Esc';
  return /\b(?:Ctrl|Cmd|Shift|Esc|Alt)[^,;]*/.exec(detail)?.[0] || '';
}

// a short localized label for an editor/preview view mode, shown as a chip on a deduped row.
function commandPaletteViewModeLabel(mode) {
  if (mode === 'preview' || mode === 'split') return editorModeLabel(mode);
  if (mode === 'diff') return t('common.diff');
  return t('editor.mode.textEdit');
}

function commandPaletteNumericTime(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number <= 0) return 0;
  if (number > 1e15) return number / 1e9;
  if (number > 1e11) return number / 1000;
  return number;
}

function commandPalettePaneMtime(item) {
  if (!isTmuxSession(item)) return 0;
  const info = sessionTranscriptInfo(item).info || {};
  return commandPaletteNumericTime(
    info.last_activity_ts || info.transcript_mtime || info.updated_ts || info.rolling_updated_ts || info.mtime || 0
  );
}

function commandPaletteCommandItems() {
  // Group FILE items by path and emit ONE row per file; non-file tabs (sessions, Finder/Info/Prefs)
  // stay one row each.
  const tabRow = (item, extra = {}) => ({
    group: t('common.tabsLabel'),
    category: 'pane',
    label: itemLabel(item),
    detail: commandPaletteTabDetail(item),
    key: `tab:${item}`,
    targetItem: item,
    mtime: commandPalettePaneMtime(item),
    searchFields: tabSearchFields(item),
    keybinding: 'Enter',
    run: () => {
      if (isFileExplorerItem(item)) return selectSession(item, {userInitiated: true});
      return activateTabInExistingPane(item, {preferFocused: true, userInitiated: true});
    },
    ...extra,
  });
  const fileGroups = new Map();   // path -> [items], in discovery order
  const tabItems = [];
  const allTabItems = commandPaletteVisibleTabItems();
  for (const item of allTabItems) {
    const path = fileItemPath(item);
    if (!path) { tabItems.push(tabRow(item)); continue; }
    if (!fileGroups.has(path)) fileGroups.set(path, []);
    fileGroups.get(path).push(item);
  }
  for (const [path, items] of fileGroups) {
    if (items.length === 1) { tabItems.push(tabRow(items[0])); continue; }
    const editorItem = items[0];
    // Each chip is clickable to jump to that exact view — carry the mode + the layout item.
    const viewModes = [];
    const seenModes = new Set();
    for (const it of items) {
      const mode = editorViewModeFor(path, it);
      if (seenModes.has(mode)) continue;
      seenModes.add(mode);
      viewModes.push({mode, label: commandPaletteViewModeLabel(mode), item: String(it)});
    }
    tabItems.push(tabRow(editorItem, {key: `file:${path}`, viewModes}));
  }
  const menuItems = commandPaletteMenuCommandItems(allTabItems);
  const settingItems = preferenceSections().flatMap(section => section.items.map(item => ({
    group: t('palette.group.settings'),
    category: 'setting',
    label: `${section.title} / ${item.label}`,
    detail: item.help || item.path,
    key: `setting:${item.path}`,
    keybinding: 'Enter',
    run: () => {
      preferencesSearchText = item.label;
      collapsedPreferenceSections.delete(section.id);
      writeStoredCollapsedPreferenceSections();
      selectSession(prefsItemId);
      requestAnimationFrame(() => {
        renderPreferencesPanels({force: true});
        const control = document.querySelector(`[data-setting-path="${cssEscape(item.path)}"]`);
        control?.focus?.({preventScroll: false});
        control?.scrollIntoView?.({block: 'center', inline: 'nearest'});
      });
    },
  })));
  // A command palette row must name one thing the user can navigate to or
  // execute.  Per-file terminal actions repeat the active file once for every
  // verb and make a filename lookup look like duplicate search hits; keep
  // those actions in the file context menu instead.
  return [...tabItems, ...menuItems, ...settingItems];
}

function commandPaletteMenuCommandItems(tabItems = commandPaletteVisibleTabItems(), {includeTabs = true} = {}) {
  const tabItemIds = new Set(tabItems);
  return appMenuTree({includeTabs})
    .flatMap(menu => flattenMenuCommands(menu.items, [menu.label]))
    .filter(item => !commandPaletteCommandTargetsMissingFile(item))
    .filter(item => !(item.targetItem && isVirtualItem(item.targetItem) && tabItemIds.has(item.targetItem)))
    .map(item => ({...item, category: 'command'}));
}

function commandPaletteDropActionPath() {
  const activeItem = currentActiveMenuItem();
  const activeItemPath = isFileEditorItem(activeItem) ? fileItemPath(activeItem) : '';
  if (activeItemPath) return activeItemPath;
  if (activeFile) return activeFile;
  if (fileExplorerSelectionLead) return fileExplorerSelectionLead;
  return '';
}

function commandPaletteDropActionKind(path) {
  const row = path ? document.querySelector?.(`.file-tree-row[data-path="${cssEscape(path)}"]`) : null;
  return row?.dataset?.kind === 'dir' ? 'dir' : 'file';
}

function commandPaletteDropActionSession() {
  const target = currentSessionActionTarget();
  if (isTmuxSession(target)) return target;
  if (isTmuxSession(focusedTerminal)) return focusedTerminal;
  return activeSessions.find(item => isTmuxSession(item)) || '';
}

function commandPaletteDropActionItems() {
  const path = commandPaletteDropActionPath();
  if (!path) return [];
  if (commandPaletteFilePathKnownMissing(path)) return [];
  const kind = commandPaletteDropActionKind(path);
  const paths = [path];
  const category = fileDropCategory(path, kind);
  const session = commandPaletteDropActionSession();
  const agentKind = session ? sessionAgentKind(session) : '';
  return dropActionsFor(category, agentKind, paths.length, {pathInserted: false, includeShellForAgents: true})
    .map(action => {
      const needsTerminal = action.kind !== 'server';
      const label = dropActionDisplayLabel(action);
      return {
        group: t('palette.group.fileActions'),
        category: 'command',
        label,
        detail: compactHomePath(path),
        key: `drop-action:${action.id}:${path}`,
        keybinding: 'Enter',
        disabled: needsTerminal && !session,
        searchFields: [t('palette.group.fileActions'), label, path, compactHomePath(path)],
        run: () => runDropAction(action, dropActionContext(action, paths, category, agentKind, {session, kind, pathInserted: false})),
      };
    });
}

function fileQuickOpenRootForFile(path) {
  const normalized = normalizeDirectoryPath(path || '');
  if (!normalized || normalized === '/') return '';
  const rawGitRoot = fileState.get(normalized)?.gitRoot || '';
  const gitRoot = rawGitRoot ? normalizeDirectoryPath(rawGitRoot) : '';
  if (gitRoot && pathIsInsideDirectory(normalized, gitRoot)) return gitRoot;
  return dirnameOf(normalized);
}

function fileQuickOpenPathAliasSegment(query) {
  const text = String(query || '').trim();
  if (!text || text.startsWith('/') || text.startsWith('~')) return '';
  const slash = text.indexOf('/');
  return slash > 0 ? text.slice(0, slash) : '';
}

function fileQuickOpenRootMatchesPathAlias(root, query) {
  const alias = fuzzyCanonicalPrefixText(fileQuickOpenPathAliasSegment(query));
  if (alias.length < 2) return false;
  return fuzzyCanonicalPrefixText(basenameOf(root)).startsWith(alias);
}

function fileQuickOpenDoitNeedle(query = commandPaletteSearchQuery()) {
  const needle = String(fileQuickOpenSearchText(query) || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return needle.startsWith('doit') && needle.length >= 4 ? needle : '';
}

function fileQuickOpenRepoFamilyBase() {
  return normalizeDirectoryPath(fileQuickOpenState.root || repoRoot || '');
}

function fileQuickOpenRepoFamilyPrefix() {
  const name = basenameOf(fileQuickOpenRepoFamilyBase());
  return String(name || '').replace(/[._-]dev\d*$/i, '');
}

function fileQuickOpenPathInRepoFamily(path) {
  const base = fileQuickOpenRepoFamilyBase();
  const parent = dirnameOf(base);
  const prefix = fileQuickOpenRepoFamilyPrefix();
  const normalized = normalizeDirectoryPath(path || '');
  if (!parent || !prefix || !normalized || !pathIsInsideDirectory(normalized, parent)) return false;
  const top = childPathParts(parent, normalized)[0] || '';
  return top === prefix || top.startsWith(`${prefix}.`) || top.startsWith(`${prefix}-`);
}

function fileQuickOpenDoitCandidateAllowed(file, query = commandPaletteSearchQuery()) {
  const needle = fileQuickOpenDoitNeedle(query);
  if (!needle) return true;
  const path = String(file?.path || '');
  const name = String(file?.name || basenameOf(path));
  const stem = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;
  const nameText = name.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const stemText = stem.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const relativePath = String(file?.relative_path || name);
  const slashPathMatch = String(query || '').includes('/') && fileQuickOpenPathTokenMatches(relativePath, query);
  if (!(stemText.startsWith(needle) || nameText.startsWith(needle) || stemText.includes(needle) || nameText.includes(needle) || slashPathMatch)) return false;
  return fileQuickOpenPathInRepoFamily(path);
}

function fileQuickOpenExtraRootsForSearchQuery(query) {
  const familyRoot = fileQuickOpenDoitNeedle(query) ? dirnameOf(fileQuickOpenRepoFamilyBase()) : '';
  const aliasRoots = [repoRoot, fileQuickOpenRootForFile(activeFile)]
    .map(normalizeDirectoryPath)
    .filter(root => root && root !== '/' && fileQuickOpenRootMatchesPathAlias(root, query));
  return compactNestedPaths([...aliasRoots, familyRoot]
    .map(normalizeDirectoryPath)
    .filter(root => root && root !== '/'));
}

function fileQuickOpenRootForSearch() {
  const activeItem = currentActiveMenuItem();
  const activePath = isFileEditorItem(activeItem) ? fileItemPath(activeItem) : '';
  const activeFileRoot = fileQuickOpenRootForFile(activePath);
  if (activeFileRoot) return activeFileRoot;
  const target = currentSessionActionTarget();
  const gitRoot = isTmuxSession(target) ? sessionTranscriptInfo(target).gitRoot : '';
  if (gitRoot) return normalizeDirectoryPath(gitRoot);
  const activeTmux = activeTmuxDirectoryPath(target);
  if (activeTmux) return activeTmux;
  const fallbackFileRoot = fileQuickOpenRootForFile(activeFile);
  if (fallbackFileRoot) return fallbackFileRoot;
  if (fileExplorerRoot) return fileExplorerRoot;
  return repoRoot || homePath || '/';
}

function fileQuickOpenRootsForSearch(root = fileQuickOpenState.root || fileQuickOpenRootForSearch(), query = commandPaletteSearchQuery()) {
  return fileExplorerIndexedSearchRoots(root, fileQuickOpenExtraRootsForSearchQuery(query));
}

function fileQuickOpenScopeLabel(root = fileQuickOpenState.root || fileQuickOpenRootForSearch()) {
  const roots = fileQuickOpenRootsForSearch(root);
  if (roots.length <= 1) return compactHomePath(roots[0] || root || '/');
  return tPlural('palette.scope.indexedRoot', roots.length - 1, {path: compactHomePath(roots[0])});
}

function fileQuickOpenQueryParts(query = commandPaletteState.query) {
  const raw = String(query || '').trim();
  const match = raw.match(/^(.*?)(?::(\d+))?$/);
  return {
    query: (match?.[1] || '').trim(),
    line: match?.[2] ? Math.max(1, Number(match[2])) : null,
    commandMode: raw.startsWith('>'),
    symbolMode: raw.startsWith('@'),
  };
}

function fileQuickOpenSearchText(query = commandPaletteState.query) {
  return fileQuickOpenQueryParts(query).query.replace(/[:.]+$/g, '').trim();
}

function fileQuickOpenPathQuery(query = commandPaletteState.query) {
  const text = fileQuickOpenQueryParts(query).query;
  if (!text.startsWith('/') && !text.startsWith('~')) return {active: false, directory: '', filter: ''};
  if (text === '~') return {active: true, directory: '~', filter: ''};
  if (text.endsWith('/')) return {active: true, directory: text || '/', filter: ''};
  const slash = text.lastIndexOf('/');
  if (text.startsWith('~/') && slash <= 1) return {active: true, directory: '~', filter: text.slice(2)};
  if (slash <= 0) return {active: true, directory: '/', filter: text.slice(1)};
  return {active: true, directory: text.slice(0, slash) || '/', filter: text.slice(slash + 1)};
}

function fileQuickOpenPathDirectory(pathQuery) {
  return normalizeDirectoryPath(expandUserPath(pathQuery?.directory || '/'));
}

function fileQuickOpenPathEntries(entries, directory) {
  return (Array.isArray(entries) ? entries : [])
    .filter(entry => entry?.kind === 'file' || entry?.kind === 'dir')
    .map(entry => ({
      ...entry,
      path: entry.path || joinDirectoryPath(directory, entry.name || ''),
      relative_path: entry.relative_path || entry.name || '',
    }));
}

function joinDirectoryPath(directory, name) {
  if (!directory || directory === '/') return `/${name}`;
  if (directory === '~') return `~/${name}`;
  return `${directory.replace(/\/+$/, '')}/${name}`;
}

function descendFileQuickOpenDirectory(path) {
  const directory = normalizeDirectoryPath(path);
  commandPaletteState.query = `${directory}${directory.endsWith('/') ? '' : '/'}`;
  commandPaletteState.index = 0;
  const input = commandPaletteState.node?.querySelector?.('.command-palette-input');
  if (input) input.value = commandPaletteState.query;
  renderCommandPaletteResults();
  refreshFileQuickOpenCandidates(commandPaletteState.query);
}

function revealOpenFileLineSoon(path, line) {
  if (!line) return;
  requestAnimationFrame(() => {
    for (const panel of fileEditorPanelsForPath(path)) {
      if (scrollFileEditorPanelToSourceLine(panel, 'editor', line)) break;
    }
  });
}

function fileQuickOpenTargetSlot() {
  const requested = String(commandPaletteState.targetSlot || '');
  if (requested && layoutSlotKeys().includes(requested)) return requested;
  return focusedActivationSlot();
}

async function openFileQuickOpenPath(path, options = {}) {
  const label = basenameOf(path);
  let openedItem = null;
  if (options.split === true) {
    const targetSlot = largestPaneSlotForFileEditor();
    const splitBaseSlot = targetSlot || slotForSession(currentActiveMenuItem()) || largestPaneSlot();
    openedItem = await openFileInEditor(path, {name: label}, splitBaseSlot
      ? {targetSlot: splitBaseSlot, targetZone: targetSlot ? 'middle' : 'right', forceNewTab: true, userInitiated: true}
      : {forceNewTab: true, userInitiated: true});
  } else {
    const targetSlot = fileQuickOpenTargetSlot();
    openedItem = await openFileInEditor(path, {name: label}, targetSlot
      ? {targetSlot, userInitiated: true}
      : {userInitiated: true});
  }
  focusQuickOpenedFile(openedItem);
  revealOpenFileLineSoon(path, options.line || null);
}

function focusQuickOpenedFile(item) {
  if (!item) return;
  focusPanel(item, {userInitiated: true});
  renderPaneTabStrips();
  requestAnimationFrame(() => focusPanel(item, {userInitiated: true}));
}

function cursorStyleFileReference(path, options = {}) {
  const fullPath = String(path || '');
  if (!fullPath || options.kind === 'dir') return null;
  if (previewMediaKindForPath(fullPath) === 'image') {
    const index = Math.max(1, Math.floor(Number(options.imageIndex || 1)));
    return {label: `[Image #${index}]`, detail: shellQuote(fullPath)};
  }
  return null;
}

function fileQuickOpenItem(path, options = {}) {
  const label = basenameOf(path);
  const isDir = options.kind === 'dir';
  const cursorReference = cursorStyleFileReference(path, options);
  const detail = cursorReference?.detail || compactHomePath(path);
  return {
    group: options.group || t('palette.group.files'),
    category: 'file',
    label: cursorReference?.label || (isDir ? `${label}/` : label),
    detail,
    key: `file:${path}`,
    path,
    mtime: commandPaletteNumericTime(options.mtime || options.mtimeNs || 0),
    iconText: isDir ? disclosureTriangleCollapsedGlyph : fileIconFor(label),
    keybinding: isDir ? 'Enter' : `${appShortcutText('Enter')} ${editorModeLabel('split')}`,
    searchFields: [label, path, detail, options.relativePath || '', cursorReference?.label || ''],
    sortBonus: Number(options.sortBonus || 0),
    quickOpenHistory: options.quickOpenHistory === true,
    staleSearchQuery: String(options.staleSearchQuery || ''),
    staleSearchItem: options.staleSearchItem === true,
    disabled: options.staleSearchItem === true,
    run: () => isDir ? descendFileQuickOpenDirectory(path) : openFileQuickOpenPath(path, {line: fileQuickOpenQueryParts().line}),
    splitRun: isDir ? null : () => openFileQuickOpenPath(path, {line: fileQuickOpenQueryParts().line, split: true}),
  };
}

function rememberQuickOpenFile(path) {
  const normalized = normalizeDirectoryPath(path || '');
  if (!normalized || normalized === '/') return;
  const index = quickOpenFileHistory.indexOf(normalized);
  if (index >= 0) quickOpenFileHistory.splice(index, 1);
  quickOpenFileHistory.unshift(normalized);
  quickOpenFileOpenedAt.set(normalized, Date.now() / 1000);
  if (quickOpenFileHistory.length > quickOpenFileHistoryLimit) quickOpenFileHistory.length = quickOpenFileHistoryLimit;
  for (const rememberedPath of quickOpenFileOpenedAt.keys()) {
    if (!quickOpenFileHistory.includes(rememberedPath)) quickOpenFileOpenedAt.delete(rememberedPath);
  }
}

function quickOpenFileHistoryItems() {
  return quickOpenFileHistory
    .filter(path => !commandPaletteFilePathKnownMissing(path))
    .map((path, index) => fileQuickOpenItem(path, {
      group: t('palette.group.recent'),
      sortBonus: quickOpenFileHistoryLimit - index,
      mtime: quickOpenFileOpenedAt.get(path) || 0,
      quickOpenHistory: true,
    }));
}

function quickOpenRecentOpenedAtText(timestamp) {
  return localizedDateTimeFormat(timestamp, {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
}

function quickOpenOpenTabPaths() {
  return new Set(Array.from(fileState.keys()).filter(path => !commandPaletteFilePathKnownMissing(path)));
}

function quickOpenWorkingDirectory() {
  const target = currentSessionActionTarget();
  return target && isTmuxSession(target) && Boolean(visibleAgentClient(sessionAgentKind(target)))
    ? activeTmuxDirectoryPath(target)
    : '';
}

function recentFileQuickOpenItems() {
  return Array.from(fileState.keys()).reverse()
    .filter(path => !commandPaletteFilePathKnownMissing(path))
    .map((path, index) => fileQuickOpenItem(path, {
      group: t('palette.group.recent'),
      mtime: fileState.get(path)?.mtime || 0,
      sortBonus: 120 - index,
    }));
}

function fileQuickOpenExactPathItem() {
  const pathQuery = fileQuickOpenPathQuery();
  if (!pathQuery.active || !pathQuery.filter) return null;
  const path = normalizeDirectoryPath(joinDirectoryPath(pathQuery.directory || '/', pathQuery.filter));
  const name = basenameOf(path);
  if (!name || !fileExtensionOf(name)) return null;
  return {
    ...fileQuickOpenItem(path, {group: t('palette.group.files')}),
    label: t(previewMediaKindForPath(path) === 'image' ? 'palette.openImage' : 'palette.openFile', {name}),
    detail: compactHomePath(path),
    key: `exact-file:${path}`,
    keybinding: appShortcutText('Enter'),
    pinTop: true,
    searchFields: [name, path],
  };
}

// C15 follow-up: while a directory PATH is typed in cmd-P, offer "Open <dir> in Finder" as the pinned
// top row, so Enter (the default highlight) opens that directory in the Finder/File Explorer — while
// arrowing down to a listed entry opens a file or descends into a subfolder. The target is the directory
// the input points at: the listed dir, or its `filter` subfolder when the typed name is an exact subdir.
function fileQuickOpenOpenFolderItem() {
  const pathQuery = fileQuickOpenPathQuery();
  if (!pathQuery.active) return null;
  let target = normalizeDirectoryPath(pathQuery.directory);
  if (pathQuery.filter) {
    const filter = String(pathQuery.filter).toLowerCase();
    const match = fileQuickOpenState.candidates.find(entry => entry.staleSearchItem !== true && entry.kind === 'dir' && String(entry.name || '').toLowerCase() === filter);
    if (match?.path) target = match.path;
  }
  if (!target) return null;
  return {
    group: t('palette.group.files'),
    label: t('palette.openFolder', {name: fileExplorerLabel()}),
    detail: compactHomePath(target),
    key: `open-folder:${target}`,
    iconText: disclosureTriangleCollapsedGlyph,
    keybinding: appShortcutText('Enter'),
    pinTop: true,
    searchFields: [t('palette.openFolder', {name: fileExplorerLabel()}), target],
    run: async () => { await openFileExplorerPane(); await openFileExplorerAt(target); },
  };
}

function fileQuickOpenExternalIndexedMatchAllowed(file, query = commandPaletteSearchQuery()) {
  const text = String(query || '').trim();
  if (!text || text.includes('/') || text.startsWith('~')) return true;
  const path = String(file?.path || '');
  const basename = String(file?.name || basenameOf(path));
  const stem = basename.includes('.') ? basename.slice(0, basename.lastIndexOf('.')) : basename;
  const relativeSegments = String(file?.relative_path || '').split('/').filter(Boolean);
  // External roots can be very long (for example an iCloud container path). Let the fuzzy matcher
  // work within a filename or one relative-path segment, but never assemble one apparent match from
  // isolated characters spread across unrelated directories and the indexed-root prefix.
  return [basename, stem, ...relativeSegments]
    .some(value => Number.isFinite(fuzzySubsequenceScore(text, value)));
}

function fileQuickOpenItems() {
  const seen = new Set();
  const items = [];
  let imageIndex = 0;
  const add = item => {
    const path = item.searchFields?.[1] || item.detail || item.label;
    if (!path || seen.has(path)) return;
    seen.add(path);
    items.push(item);
  };
  const exactPath = fileQuickOpenExactPathItem();
  if (exactPath) add(exactPath);
  const openFolder = fileQuickOpenOpenFolderItem();
  if (openFolder) items.push(openFolder);
  recentFileQuickOpenItems().forEach(add);
  quickOpenFileHistoryItems().forEach(add);
  for (const file of dedupeFileSearchResults(fileQuickOpenState.candidates)) {
    const path = file.path || '';
    if (!path) continue;
    if (!fileQuickOpenDoitCandidateAllowed(file)) continue;
    // Only an entry that ACTUALLY came from an indexed-root search carries an indexed_root; path-mode
    // listing entries have none. Guard the empty case — normalizeStoredFileExplorerIndexedDir('') returns
    // '/' (empty -> root), which used to mislabel every path-mode directory row as "Indexed /".
    const indexedRoot = file.indexed_root ? normalizeStoredFileExplorerIndexedDir(file.indexed_root) : '';
    const baseRoot = normalizeStoredFileExplorerIndexedDir(fileQuickOpenState.root || '');
    const externalIndexed = Boolean(indexedRoot && indexedRoot !== baseRoot);
    if (externalIndexed && !fileQuickOpenExternalIndexedMatchAllowed(file)) continue;
    const isImage = (file.kind || 'file') !== 'dir' && previewMediaKindForPath(path) === 'image';
    if (isImage) imageIndex += 1;
    add(fileQuickOpenItem(path, {
      group: externalIndexed ? t('common.indexedPath', {path: compactHomePath(indexedRoot)}) : t('palette.group.files'),
      relativePath: file.relative_path || file.name || '',
      kind: file.kind || 'file',
      staleSearchQuery: file.staleSearchQuery || '',
      staleSearchItem: file.staleSearchItem === true,
      imageIndex,
      mtime: file.mtime || 0,
      mtimeNs: file.mtime_ns || 0,
      sortBonus: (externalIndexed ? -250 : 250) + (file.uploaded === true ? -500 : 0),
    }));
  }
  if (fileQuickOpenState.error) {
    const errorText = userMessageText(fileQuickOpenState.error, t('common.searchFailed'));
    items.push({
      group: t('palette.group.files'),
      label: t('common.searchFailed'),
      detail: errorText,
      searchFields: [t('common.searchFailed'), errorText],
      disabled: true,
      run: null,
    });
  }
  if (fileQuickOpenState.loading) {
    items.push({
      group: t('palette.group.files'),
      label: t('palette.searchingFiles'),
      detail: compactHomePath(fileQuickOpenState.root),
      loading: true,
      searchFields: ['searching'],
      disabled: true,
      run: null,
    });
  }
  return items.map(item => ({...item, category: 'file'}));
}

function fileQuickOpenEmptyItems() {
  return quickOpenFileHistoryItems().map(item => ({
    ...item,
    detail: `${item.detail} · ${quickOpenRecentOpenedAtText(item.mtime)}`,
    searchFields: [...item.searchFields, quickOpenRecentOpenedAtText(item.mtime)],
  }));
}

function commandPaletteFilePath(item) {
  return item?.path || item?.searchFields?.[1] || fileItemPath(item?.targetItem || '') || item?.detail || item?.label || '';
}

function commandPaletteMergedItems() {
  const openTabPaths = new Set(commandPaletteVisibleTabItems().map(fileItemPath).filter(Boolean));
  const dedupedFileItems = fileQuickOpenItems().filter(item => !openTabPaths.has(commandPaletteFilePath(item)));
  return [...dedupedFileItems, ...commandPaletteCommandItems()];
}

function fileQuickOpenCommandItems() {
  return [...fileQuickOpenItems(), ...commandPaletteMenuCommandItems(commandPaletteVisibleTabItems({validate: false}), {includeTabs: false})];
}

function commandPaletteCandidateItems(mode = commandPaletteMode, rawQuery = commandPaletteState.query) {
  const parts = fileQuickOpenQueryParts(rawQuery);
  if (parts.commandMode) return commandPaletteCommandItems();                          // `>` = actions only
  if (parts.symbolMode || fileQuickOpenPathQuery(rawQuery).active) return fileQuickOpenItems(); // `@` / path = files only
  if (mode === 'files' && !String(rawQuery || '').trim()) {
    if (!fileQuickOpenState.error && !fileQuickOpenState.loading && !fileQuickOpenState.indexWarming) return fileQuickOpenEmptyItems();
    return fileQuickOpenItems();
  }
  if (mode === 'files') return fileQuickOpenCommandItems();
  if (!commandPaletteSearchQuery(rawQuery, mode)) return commandPaletteCommandItems();
  // S2: a file that is already an open tab shows ONCE — as the deduped Tabs row
  // which carries both edit + preview chips.
  return commandPaletteMergedItems();
}

function commandPaletteItems() {
  return commandPaletteCandidateItems(commandPaletteMode, commandPaletteState.query);
}

function commandPaletteRankItems(items, query, options = {}) {
  const ranked = (items || [])
    .map((item, sortIndex) => {
      let score = item.staleSearchItem === true
        ? Number.NEGATIVE_INFINITY
        : commandPaletteItemScore(item, query, options);
      // Keep the last answer visible while a replacement query is in flight. It is explicitly
      // demoted and remains non-selectable only if the normal result list has current matches.
      if (!Number.isFinite(score) && item.staleSearchQuery && (fileQuickOpenState.loading || fileQuickOpenState.retainedSearchQuery)) {
        const staleScore = commandPaletteItemScore(
          {...item, staleSearchItem: false, staleSearchQuery: ''},
          item.staleSearchQuery,
          options,
        );
        if (Number.isFinite(staleScore)) score = staleScore - 1e6;
      }
      return {...item, score, sortIndex, disabled: item.staleSearchItem === true || item.disabled === true};
    })
    .filter(item => Number.isFinite(item.score))
    .sort((left, right) => query
      ? right.score - left.score || left.group.localeCompare(right.group) || left.label.localeCompare(right.label)
      : right.score - left.score || left.sortIndex - right.sortIndex);
  return commandPaletteMixFirstScreenResults(ranked, query, options);
}

function commandPaletteMixDomains(options = {}) {
  const surface = commandPaletteSurface(options);
  if (surface === 'files') return {primary: 'file', secondary: ['pane', 'command', 'setting']};
  if (surface === 'command') return {primary: 'pane', secondary: ['command', 'setting', 'file']};
  return null;
}

function commandPaletteMixFirstScreenResults(ranked, query, options = {}) {
  if (!String(query || '').trim()) return ranked;
  const domains = commandPaletteMixDomains(options);
  if (!domains) return ranked;
  const windowSize = Math.max(0, Number(searchRankWeights.mixWindow || 0));
  const maxSecondary = Math.max(0, Number(searchRankWeights.mixSecondarySlots || 0));
  if (!windowSize || !maxSecondary) return ranked;
  const hasPrimary = ranked.slice(0, windowSize).some(item => commandPaletteItemDomain(item) === domains.primary);
  const secondaryDomains = Array.isArray(domains.secondary) ? domains.secondary : [domains.secondary].filter(Boolean);
  const rowsByDomain = new Map(secondaryDomains.map(domain => [domain, ranked
    .map((item, index) => ({item, index}))
    .filter(row => commandPaletteItemDomain(row.item) === domain)]));
  const secondaryCandidates = [];
  const selectedItems = new Set();
  while (secondaryCandidates.length < maxSecondary) {
    let added = false;
    for (const domain of secondaryDomains) {
      const row = (rowsByDomain.get(domain) || []).find(candidate => !selectedItems.has(candidate.item));
      if (!row) continue;
      secondaryCandidates.push(row);
      selectedItems.add(row.item);
      added = true;
      if (secondaryCandidates.length >= maxSecondary) break;
    }
    if (!added) break;
  }
  if (!hasPrimary || !secondaryCandidates.length) return ranked;
  const selected = [];
  for (const [secondaryIndex, row] of secondaryCandidates.entries()) {
    const target = Math.min(
      windowSize - 1,
      searchRankWeights.mixFirstSecondaryIndex + secondaryIndex * searchRankWeights.mixSecondaryStep
    );
    if (row.index > target) selected.push({item: row.item, target});
  }
  if (!selected.length) return ranked;
  const selectedForMove = new Set(selected.map(row => row.item));
  const result = ranked.filter(item => !selectedForMove.has(item));
  for (const row of selected) {
    result.splice(Math.min(row.target, result.length), 0, row.item);
  }
  return result;
}

function commandPaletteMatches(item, query) {
  return Number.isFinite(commandPaletteItemScore(item, query));
}

function commandPaletteSurface(options = {}) {
  return options.surface === 'files' || options.surface === 'command' ? options.surface : commandPaletteMode;
}

function commandPaletteItemDomain(item) {
  if (item?.category === 'file') return 'file';
  if (item?.category === 'pane') return 'pane';
  if (item?.category === 'setting') return 'setting';
  return 'command';
}

function commandPaletteDomainPrior(item, options = {}) {
  const surface = commandPaletteSurface(options);
  const domain = commandPaletteItemDomain(item);
  return searchRankWeights.domainPrior[surface]?.[domain] || 0;
}

function commandPaletteNowSeconds(options = {}) {
  const explicit = Number(options.nowSeconds);
  return Number.isFinite(explicit) && explicit > 0 ? explicit : Date.now() / 1000;
}

function commandPaletteItemMtime(item) {
  return commandPaletteNumericTime(item?.mtime || item?.mtime_ns || 0);
}

function commandPaletteRecencyBonus(item, options = {}) {
  const timestamp = commandPaletteItemMtime(item);
  if (!timestamp) return 0;
  const age = Math.max(0, commandPaletteNowSeconds(options) - timestamp);
  return searchRankWeights.recencyCap * Math.pow(0.5, age / searchRankWeights.recencyHalfLifeSeconds);
}

function commandPaletteMatchQuality(item, query) {
  const text = String(query || '').trim();
  const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  const label = String(item?.category === 'file' ? (item.searchFields?.[0] || item.label) : item?.label || '');
  const canonicalQuery = fuzzyCanonicalPrefixText(text);
  if (canonicalQuery && fuzzyCanonicalPrefixText(label) === canonicalQuery) return 5;
  const searchFields = Array.isArray(item?.searchFields) ? item.searchFields : [label, item?.detail, item?.group];
  const prefixFields = item?.category === 'file' ? [label] : [label, ...searchFields];
  const wordsByField = prefixFields.map(value => String(value || '').toLowerCase().match(/[a-z0-9]+/g) || []);
  const inOrder = wordsByField.some(words => {
    let nextWord = 0;
    return tokens.every(token => {
      const index = words.findIndex((word, candidate) => candidate >= nextWord && word.startsWith(token));
      if (index < 0) return false;
      nextWord = index + 1;
      return true;
    });
  });
  if (inOrder) return 4;
  const anyOrder = wordsByField.some(words => {
    const unusedWords = new Set(words.map((_word, index) => index));
    return tokens.every(token => {
      const index = [...unusedWords].find(candidate => words[candidate].startsWith(token));
      if (index === undefined) return false;
      unusedWords.delete(index);
      return true;
    });
  });
  if (anyOrder) return 3;
  if ([label, ...searchFields].some(value => String(value || '').toLowerCase().includes(text.toLowerCase()))) return 2;
  return 1;
}

function commandPaletteCompletedWordQueryMatch(item, query) {
  const text = String(query || '');
  if (item?.category !== 'command' || !/\s$/.test(text)) return false;
  const tokens = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length !== 1) return false;
  const words = String(item.label || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  return words.includes(tokens[0]);
}

// A clearer label match must outrank existing file, recency, and domain bonuses; ties keep their prior score.
const commandPaletteMatchQualityStride = 1e12;

function commandPaletteFocusedRepoRoots(options = {}) {
  if (Array.isArray(options.focusedRepoRoots)) {
    return options.focusedRepoRoots.map(normalizeDirectoryPath).filter(Boolean);
  }
  const focused = currentSessionActionTarget() || focusedPanelItem || focusedTerminal;
  const info = isTmuxSession(focused) ? sessionTranscriptInfo(focused) : null;
  const roots = [
    info?.gitRoot || '',
    focusedRepoRootForSync(info?.selectedPath || info?.gitCwd || '', sessionFilesRepoRoots()),
  ].map(normalizeDirectoryPath).filter(Boolean);
  return Array.from(new Set(roots));
}

function commandPaletteRepoAffinityBonus(item, options = {}) {
  if (item?.category !== 'file') return 0;
  const path = normalizeDirectoryPath(commandPaletteFilePath(item));
  if (!path) return 0;
  return commandPaletteFocusedRepoRoots(options).some(root => pathIsInsideDirectory(path, root))
    ? searchRankWeights.repoAffinity
    : 0;
}

function commandPaletteItemScore(item, query, options = {}) {
  if (item.disabled) return 0;
  if (item.staleSearchItem === true) return Number.NEGATIVE_INFINITY;
  // C15 follow-up: the path-mode "Open this folder in Finder" row always sorts to the top (and survives
  // any filter text) so it is the default Enter action while a directory path is typed.
  if (item.pinTop) return 1e15;
  const path = normalizeDirectoryPath(commandPaletteFilePath(item));
  const openTabBonus = item?.category === 'file' && quickOpenOpenTabPaths().has(path) ? 1000000 : 0;
  const historyBonus = item?.category === 'file' && quickOpenFileHistory.includes(path) ? 500000 : 0;
  const workingPath = quickOpenWorkingDirectory();
  const workingPathBonus = item?.category === 'file' && workingPath && pathIsInsideDirectory(path, workingPath) ? 100000 : 0;
  const bonus = openTabBonus + historyBonus + workingPathBonus
    + commandPaletteDomainPrior(item, options)
    + Number(item.sortBonus || 0)
    + commandPaletteRecentBonus(item)
    + commandPalettePaneExactIdentifierBonus(item, query)
    + commandPalettePaneNameContiguousBonus(item, query, options)
    + commandPaletteFinderAliasBonus(item, query, options)
    + commandPaletteFileNameBonus(item, query)
    + commandPaletteRecencyBonus(item, options)
    + commandPaletteRepoAffinityBonus(item, options);
  if (!String(query || '').trim()) return bonus;
  const base = fuzzySearchScore(query, item.searchFields || [item.label, item.detail, item.group]);
  if (!Number.isFinite(base) && commandPaletteFilePathQueryFallback(item, query)) {
    return searchRankWeights.fileNameSubsequence + bonus;
  }
  if (Number.isFinite(base) && commandPaletteCompletedWordQueryMatch(item, query)) {
    return commandPaletteMatchQualityStride * 5 + bonus;
  }
  return Number.isFinite(base) ? commandPaletteMatchQuality(item, query) * commandPaletteMatchQualityStride + base + bonus : base;
}

function commandPaletteFilePathQueryFallback(item, query) {
  if (item?.category !== 'file') return false;
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.some(token => token.includes('/'))) return false;
  const relativePath = String(item.relative_path || item.path || '');
  const fields = item.searchFields || [item.label, item.detail, item.group];
  return tokens.every(token => token.includes('/')
    ? fileQuickOpenPathTokenMatches(relativePath, token)
    : fields.some(value => Number.isFinite(fuzzySubsequenceScore(token, value))));
}

function commandPalettePaneNameContiguousBonus(item, query, options = {}) {
  if (commandPaletteItemDomain(item) !== 'pane') return 0;
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const label = String(item.label || '').toLowerCase();
  if (!tokens.length || !label || !tokens.every(token => label.includes(token))) return 0;
  const surface = commandPaletteSurface(options);
  return searchRankWeights.paneNameContiguous[surface] || 0;
}

function commandPaletteIdentifierKey(value) {
  return String(value || '').trim().toUpperCase().replace(/^PR[\s#-]*/, '').replace(/^#/, '').replace(/[^A-Z0-9]+/g, '');
}

function commandPaletteIdentifierField(value) {
  return /^(?:#?\d{3,}|PR[\s#-]*\d{3,}|[A-Z][A-Z0-9]+-\d+)$/i.test(String(value || '').trim());
}

function commandPalettePaneExactIdentifierBonus(item, query) {
  if (commandPaletteItemDomain(item) !== 'pane') return 0;
  const needle = commandPaletteIdentifierKey(query);
  if (!needle) return 0;
  return (item.searchFields || []).some(field => commandPaletteIdentifierField(field) && commandPaletteIdentifierKey(field) === needle)
    ? searchRankWeights.paneExactIdentifier
    : 0;
}

function commandPaletteFileNameBonus(item, query) {
  if (item?.category !== 'file') return 0;
  const tokens = String(query || '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  const filename = String(item.searchFields?.[0] || item.label || '');
  const canonicalName = fuzzyCanonicalPrefixText(filename);
  if (!canonicalName) return 0;
  let bonus = 0;
  for (const token of tokens) {
    const canonicalToken = fuzzyCanonicalPrefixText(token);
    if (!canonicalToken) continue;
    if (canonicalName === canonicalToken) bonus += searchRankWeights.fileNameExact;
    else if (canonicalName.startsWith(canonicalToken)) bonus += searchRankWeights.fileNamePrefix;
    else if (canonicalName.includes(canonicalToken)) bonus += searchRankWeights.fileNameContains;
    else if (Number.isFinite(fuzzySubsequenceScore(token, filename))) bonus += searchRankWeights.fileNameSubsequence;
  }
  return bonus;
}

function commandPaletteFinderAliasBonus(item, query, options = {}) {
  if (item?.targetItem !== fileExplorerItemId) return 0;
  const text = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (text.length < 3) return 0;
  const aliases = [t('palette.group.files'), fileExplorerLabel(), 'file', 'files', 'finder', 'file explorer']
    .map(alias => String(alias || '').trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean);
  if (!aliases.some(alias => alias === text || alias.startsWith(text))) return 0;
  return commandPaletteSurface(options) === 'files'
    ? searchRankWeights.finderAliasFilesMode
    : searchRankWeights.finderAlias;
}

function commandPaletteRecentBonus(item) {
  const key = item.key || `${item.group}:${item.label}`;
  const sequence = commandPaletteRecentKeys.get(key);
  return sequence ? searchRankWeights.recentSelectionBase + sequence : 0;
}

function rememberCommandPaletteItem(item) {
  if (!item || item.disabled) return;
  const key = item.key || `${item.group}:${item.label}`;
  setLimitedMapEntry(commandPaletteRecentKeys, key, ++commandPaletteRecentSequence, commandPaletteRecentKeyLimit);
}

function commandPaletteEffectiveMode() {
  return commandPaletteMode === 'files' && !fileQuickOpenQueryParts().commandMode ? 'files' : 'command';
}

function commandPaletteSearchQuery(query = commandPaletteState.query, mode = commandPaletteMode) {
  if (mode !== 'files') return String(query || '').trim();
  const parts = fileQuickOpenQueryParts(query);
  if (parts.commandMode) return String(query || '').replace(/^>\s*/, '').trim();
  if (parts.symbolMode) return String(query || '').replace(/^@\s*/, '').trim();
  const pathQuery = fileQuickOpenPathQuery(query);
  if (pathQuery.active) return pathQuery.filter;
  return fileQuickOpenSearchText(query);
}

function fileQuickOpenCandidateQueryIdentity(query, root) {
  const pathQuery = fileQuickOpenPathQuery(query);
  if (pathQuery.active) return `path:${pathQuery.directory || '/'}\n${pathQuery.filter}`;
  return `search:${String(root || '')}\n${commandPaletteSearchQuery(query)}`;
}

function commandPalettePlaceholder() {
  // Identical for Cmd-P and Cmd-Shift-P — they differ only in result ordering, not in labels.
  const q = commandPaletteState.query.trim();
  if (q.startsWith('>')) return t('palette.placeholderCommand');
  if (q.startsWith('@')) return t('palette.symbolUnavailable');
  return t('palette.placeholderWithFiles');
}

function commandPaletteLabel() {
  // Identical aria label for both entry points.
  return t('palette.quickOpen');
}

// The one Quick Open freshness sentence, from the one derivation. Empty when every answering root
// vouched for its snapshot.
function commandPaletteFreshnessText() {
  return fileIndexFreshnessMessage(fileQuickOpenState.freshness);
}

function commandPaletteEmptyText() {
  if (fileQuickOpenState.loading) return t('search.searching');
  if (fileQuickOpenState.indexWarming) return t('finder.index.indexing');
  if (commandPaletteState.query.trim().startsWith('@')) return t('palette.symbolUnavailable');
  // "No matches" from a snapshot nobody is updating is a false negative. Say why instead.
  return commandPaletteFreshnessText() || t('palette.noMatches');
}

function commandPaletteStatusText() {
  return [fileQuickOpenState.loading ? t('palette.searchingFiles') : '', commandPaletteFreshnessText()]
    .filter(Boolean)
    .join(' ');
}

function commandPaletteLoadingTextHtml(text) {
  return textWithMovingEllipsisHtml(text, 'command-palette-loading-dots');
}

function commandPaletteStatusHtml() {
  const parts = [];
  if (fileQuickOpenState.loading) parts.push(commandPaletteLoadingTextHtml(t('palette.searchingFiles')));
  // Stale results stay visible and usable below; this line only tells the user what they are looking at.
  const freshness = commandPaletteFreshnessText();
  if (freshness) parts.push(`<span class="command-palette-freshness">${esc(freshness)}</span>`);
  return parts.join('');
}

function commandPaletteResultsHtml(items, query) {
  return items.map((item, index) => `
    <button type="button" class="command-palette-row${index === commandPaletteState.index ? ' active' : ''}" data-command-index="${index}" role="option" aria-selected="${index === commandPaletteState.index ? 'true' : 'false'}"${item.disabled ? ' disabled' : ''}>
      <span class="command-palette-group" title="${esc(item.group)}">${esc(item.group)}</span>
      <span class="command-palette-main"><span class="command-palette-title">${item.iconText ? `<span class="command-palette-file-icon" aria-hidden="true">${esc(item.iconText)}</span>` : ''}<span class="command-palette-label">${commandPaletteItemLabelHtml(item, query)}</span>${(item.viewModes && item.viewModes.length) ? `<span class="command-palette-views">${item.viewModes.map(v => `<span class="chip-base command-palette-view-chip" role="button" tabindex="-1" data-view-item="${esc(v.item)}" data-view-mode="${esc(v.mode)}" title="${esc(t('palette.openView', {view: v.label}))}">${esc(v.label)}</span>`).join('')}</span>` : ''}</span><span class="command-palette-detail">${fuzzyHighlightHtml(query, item.detail || '')}</span></span>
      <span class="command-palette-keybinding">${esc(item.keybinding || '')}</span>
    </button>`).join('');
}

function commandPaletteItemLabelHtml(item, query) {
  if (item?.loading === true) return commandPaletteLoadingTextHtml(item.label);
  return fuzzyHighlightHtml(query, item.label);
}

function ensureCommandPalette() {
  if (commandPaletteState.node) return commandPaletteState.node;
  const node = document.createElement('div');
  node.className = 'app-modal-overlay command-palette';
  node.hidden = true;
  node.innerHTML = `
    <div class="command-palette-dialog" role="dialog" aria-modal="true" aria-label="${esc(t('common.commandPalette'))}">
      <input type="search" class="command-palette-input" placeholder="${esc(t('palette.placeholder'))}" aria-label="${esc(t('palette.placeholder'))}">
      <div class="command-palette-status" aria-live="polite" hidden></div>
      <div class="command-palette-results" role="listbox"></div>
    </div>`;
  node.addEventListener('mousedown', event => {
    if (event.target === node) closeCommandPalette();
  });
  const input = node.querySelector('.command-palette-input');
  input.addEventListener('input', () => {
    commandPaletteState.query = input.value || '';
    commandPaletteState.index = 0;
    // Retire the previous query before repainting or waiting through the debounce interval. The
    // requestId remains the correctness fence, while AbortController stops irrelevant network work.
    abortFileQuickOpenSearch();
    fileQuickOpenState.candidates = [];
    fileQuickOpenState.retainedSearchQuery = '';
    renderCommandPaletteResults();
    // Both entry points fetch files on type so a typed query can blend files into either ordering.
    scheduleFileQuickOpenSearch();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeCommandPalette();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      commandPaletteState.index = commandPaletteState.items.length ? (commandPaletteState.index + 1) % commandPaletteState.items.length : 0;
      renderCommandPaletteResults();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      commandPaletteState.index = commandPaletteState.items.length ? (commandPaletteState.index - 1 + commandPaletteState.items.length) % commandPaletteState.items.length : 0;
      renderCommandPaletteResults();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      invokeCommandPaletteSelection(event);
    }
  });
  node.querySelector('.command-palette-results').addEventListener('click', event => {
    // follow-up: a click on a view chip jumps to THAT view (edit/preview/diff) and closes the
    // palette, instead of the row's default (focus the editor view).
    const chip = event.target.closest('[data-view-item]');
    if (chip && node.contains(chip)) {
      const viewItem = chip.dataset.viewItem;
      closeCommandPalette();
      if (viewItem) selectSession(viewItem, {userInitiated: true});
      return;
    }
    const row = event.target.closest('[data-command-index]');
    if (!row || !node.contains(row)) return;
    commandPaletteState.index = Number(row.dataset.commandIndex || 0);
    invokeCommandPaletteSelection();
  });
  appOverlayRootElement().appendChild(node);
  commandPaletteState.node = node;
  return node;
}

function renderCommandPaletteResults(options = {}) {
  const node = ensureCommandPalette();
  const dialog = node.querySelector('.command-palette-dialog');
  const input = node.querySelector('.command-palette-input');
  const status = node.querySelector('.command-palette-status');
  const results = node.querySelector('.command-palette-results');
  const query = commandPaletteSearchQuery();
  const rankingQuery = /\s$/.test(String(commandPaletteState.query || '')) ? `${query} ` : query;
  const preserveScroll = options.preserveScroll === true;
  const scrollTop = results?.scrollTop || 0;
  dialog?.setAttribute('aria-label', commandPaletteLabel());
  if (input) {
    input.placeholder = commandPalettePlaceholder();
    input.setAttribute('aria-label', commandPaletteLabel());
    input.setAttribute('aria-busy', fileQuickOpenState.loading ? 'true' : 'false');
  }
  if (status) {
    const text = commandPaletteStatusText();
    const html = commandPaletteStatusHtml();
    status.hidden = !html;
    status.setAttribute('aria-label', text);
    // Not colour-only: the aria-live region carries the same sentence a sighted user reads, and the
    // stale marker is a class, never a bare colour swap.
    status.classList.toggle('stale', Boolean(commandPaletteFreshnessText()));
    status.innerHTML = html;
  }
  commandPaletteState.items = commandPaletteRankItems(commandPaletteItems(), rankingQuery).slice(0, fileQuickOpenResultLimit);
  commandPaletteState.index = Math.min(commandPaletteState.index, Math.max(0, commandPaletteState.items.length - 1));
  if (!commandPaletteState.items.length) {
    results.innerHTML = `<div class="command-palette-empty">${esc(commandPaletteEmptyText())}</div>`;
    return;
  }
  results.innerHTML = commandPaletteResultsHtml(commandPaletteState.items, query);
  if (preserveScroll) results.scrollTop = scrollTop;
  else results.querySelector('.command-palette-row.active')?.scrollIntoView?.({block: 'nearest'});
}

function openCommandPalette(options = {}) {
  const node = ensureCommandPalette();
  closeAppMenus();
  abortFileQuickOpenSearch();
  commandPaletteMode = options.mode === 'files' ? 'files' : 'command';
  commandPaletteState.targetSlot = String(options.targetSlot || '');
  commandPaletteState.query = '';
  commandPaletteState.index = 0;
  node.hidden = false;
  syncFileIndexStatusPollInterval();
  node.classList.add(CLS.open);
  const input = node.querySelector('.command-palette-input');
  input.value = '';
  // Reset file-search state for BOTH entry points so a typed query can blend files in either mode.
  fileQuickOpenState.root = fileQuickOpenRootForSearch();
  fileQuickOpenState.candidates = [];
  fileQuickOpenState.loading = false;
  fileQuickOpenState.freshness = null;
  fileQuickOpenState.error = '';
  // An empty Cmd-P is a local recent-files view, not a search. The first non-empty keystroke
  // starts the indexed/path search through the input handler.
  renderCommandPaletteResults();
  input.focus({preventScroll: true});
}

function openFileQuickOpen() {
  openCommandPalette({mode: 'files'});
}

function closeCommandPalette() {
  if (!commandPaletteState.node) return;
  commandPaletteState.node.hidden = true;
  commandPaletteState.node.classList.remove(CLS.open);
  if (fileQuickOpenState.debounce) clearTimeout(fileQuickOpenState.debounce);
  fileQuickOpenState.debounce = null;
  abortFileQuickOpenSearch();
  syncFileIndexStatusPollInterval();
  syncServerWatchRoots({immediate: true});
}

function focusCommandPaletteTarget(item) {
  const target = item?.targetItem;
  if (!isLayoutItem(target)) return;
  focusPanel(target, {userInitiated: true});
  renderPaneTabStrips();
  requestAnimationFrame(() => focusPanel(target, {userInitiated: true}));
}

async function invokeCommandPaletteSelection(event = null) {
  const item = commandPaletteState.items[commandPaletteState.index];
  if (!item || item.disabled) return;
  rememberCommandPaletteItem(item);
  closeCommandPalette();
  const action = appModifier(event) && item.splitRun ? item.splitRun : item.run;
  await Promise.resolve(action?.());
  focusCommandPaletteTarget(item);
}

function scheduleFileQuickOpenSearch(options = {}) {
  if (fileQuickOpenState.debounce) clearTimeout(fileQuickOpenState.debounce);
  const run = () => {
    fileQuickOpenState.debounce = null;
    const q = commandPaletteState.query.trim();
    if (!q.startsWith('>') && !q.startsWith('@')) refreshFileQuickOpenCandidates(commandPaletteState.query);
  };
  if (options.immediate) run();
  else fileQuickOpenState.debounce = setTimeout(run, fileQuickOpenDebounceMs);
}

function abortFileQuickOpenSearch() {
  if (fileQuickOpenState.abortController) {
    try { fileQuickOpenState.abortController.abort(); } catch (_) {}
  }
  fileQuickOpenState.abortController = null;
  fileQuickOpenState.requestId += 1;
  fileQuickOpenState.loading = false;
  fileQuickOpenState.indexWarming = false;
  fileQuickOpenState.freshness = null;
  fileQuickOpenState.candidateQueryIdentity = '';
  // Retire every cursor: bumping requestId already fences a late delta response, and clearing the map
  // guarantees a search_progress signal after close/reopen cannot pump a stream against a dead palette.
  resetFileQuickOpenDeltaCursors('');
}

function fileQuickOpenRetainedCandidates(candidates, query) {
  const retainedQuery = String(query || '');
  if (!retainedQuery) return [];
  return (Array.isArray(candidates) ? candidates : []).map(file => ({
    ...file,
    staleSearchQuery: retainedQuery,
    staleSearchItem: true,
  }));
}

// Fold the same path or resolved realpath from overlapping roots; name and size do not prove identity.
function dedupeFileSearchResults(files) {
  const seen = new Set();
  const out = [];
  for (const file of Array.isArray(files) ? files : []) {
    const path = file?.path || '';
    if (!path) continue;
    const keys = [`p:${path}`, `r:${file.realpath || path}`];
    if (keys.some(key => seen.has(key))) continue;
    keys.forEach(key => seen.add(key));
    out.push(file);
  }
  return out;
}

function fileQuickOpenSearchPayloadResult(payload, searchRoot) {
  return {
    root: normalizeStoredFileExplorerIndexedDir(payload?.root || payload?.root_realpath || searchRoot) || searchRoot,
    searchRoot,
    files: Array.isArray(payload?.files) ? payload.files : [],
    // The opaque baseline cursor the client seeds incremental delta reads with (null when nothing is
    // committed yet — the client re-baselines from the next snapshot once the crawl publishes layer 1),
    // and the canonical realpath whose digest correlates a path-free search_progress signal to this root.
    cursor: payload?.initial_cursor ?? payload?.cursor ?? null,
    realpath: String(payload?.root_realpath || payload?.root || searchRoot),
    // This is deliberately data-driven. The UI must not turn an explicit in-progress
    // backend response into a completed empty search just because it has no rows yet.
    indexWarming: fileIndexSearchIsWarming(payload),
    // Same rule for the opposite failure: a snapshot served without a live producer must not read as
    // a current answer. One derivation, shared with the Finder index badge.
    freshness: fileIndexFreshnessFromPayload(payload),
    generation: payload?.generation ?? null,
    workerIncarnation: payload?.worker_incarnation ?? null,
    coverage: payload?.index_coverage ?? payload?.progressive_coverage ?? null,
  };
}

// Quick Open blends rows from several roots into one list, so the user cannot tell which row came
// from which snapshot. Report the worst freshness any answering root returned: orphaned before
// stale, then the oldest snapshot.
function fileQuickOpenWorstFreshness(records) {
  const stale = (Array.isArray(records) ? records : []).filter(record => record?.stale === true || record?.partial === true);
  const rank = record => (record.state === 'orphaned' ? 3 : record.stale === true ? 2 : 1);
  return stale
    .slice()
    .sort((left, right) => (rank(right) - rank(left))
      || ((right.ageSeconds === null ? -1 : right.ageSeconds) - (left.ageSeconds === null ? -1 : left.ageSeconds)))[0] || null;
}

// The indexed-search endpoint is an SSE response. Keep framing state between network reads because a
// browser can split an event anywhere, including in the middle of a UTF-8-decoded line or JSON value.
// The server currently sends one JSON object per event, but standard SSE data-line joining keeps this
// parser correct if a future payload is wrapped across multiple data lines.
function createFileQuickOpenSseParser(onEvent) {
  let buffer = '';
  let eventName = '';
  let dataLines = [];

  const dispatch = () => {
    if (!dataLines.length) {
      eventName = '';
      return;
    }
    const data = dataLines.join('\n');
    const payload = JSON.parse(data);
    onEvent(eventName || 'message', payload);
    eventName = '';
    dataLines = [];
  };

  const processLine = line => {
    if (!line) {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const separator = line.indexOf(':');
    const field = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  };

  return {
    feed(text) {
      buffer += String(text || '');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        processLine(line);
      }
    },
    finish() {
      if (buffer) processLine(buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer);
      buffer = '';
      dispatch();
    },
  };
}

function fileQuickOpenSseStreamOptions(fetchOptions) {
  return {
    ...fetchOptions,
    headers: {...(fetchOptions?.headers || {}), Accept: 'text/event-stream'},
  };
}

function fileQuickOpenPathTokenMatches(relativePath, token) {
  const path = String(relativePath || '').toLowerCase();
  const needle = String(token || '').toLowerCase().replace(/^\/+/, '');
  if (!needle) return path.includes('/');
  if (path.includes(needle)) return true;
  const separator = needle.indexOf('/');
  const doitNeedle = fileQuickOpenDoitNeedle(token);
  const segments = path.split('/').filter(Boolean);
  if (doitNeedle && segments.at(-1)?.replace(/[^a-z0-9]+/g, '').includes(doitNeedle)) return true;
  if (separator < 0 || needle.indexOf('/', separator + 1) >= 0) return false;
  const left = needle.slice(0, separator);
  const right = needle.slice(separator + 1);
  const segmentMatches = (term, segment) => segment.includes(term) || Number.isFinite(fuzzySubsequenceScore(term, segment));
  if (!left) return segments.some(segment => segmentMatches(right, segment));
  if (!right) return segments.slice(0, -1).some(segment => segmentMatches(left, segment));
  return segments.some((segment, index) => segments.some((other, otherIndex) => index !== otherIndex
    && ((segmentMatches(left, segment) && segmentMatches(right, other))
      || (segmentMatches(right, segment) && segmentMatches(left, other)))));
}

function applyFileQuickOpenSearchChunk(requestId, searchRoot, files) {
  if (requestId !== fileQuickOpenState.requestId) return false;
  const normalizedRoot = normalizeStoredFileExplorerIndexedDir(searchRoot) || String(searchRoot || '');
  const changes = (Array.isArray(files) ? files : [])
    .filter(file => {
      if (!file || typeof file !== 'object') return false;
      if (!pathIsInsideDirectory(normalizeDirectoryPath(file.path || ''), normalizedRoot)) return false;
      const query = commandPaletteSearchQuery();
      const basename = String(file.name || basenameOf(file.path || ''));
      const stem = basename.includes('.') ? basename.slice(0, basename.lastIndexOf('.')) : basename;
      const relativePath = String(file.relative_path || '');
      const segments = relativePath.split('/').filter(Boolean);
      const fields = [basename, stem, ...segments];
      const tokens = String(query || '').trim().split(/\s+/).filter(Boolean);
      return tokens.every(token => token.includes('/')
        ? fileQuickOpenPathTokenMatches(relativePath, token)
        : fields.some(value => Number.isFinite(fuzzySubsequenceScore(token, value))));
    })
    .map(file => ({...file, operation: 'upsert'}));
  if (!changes.length) return true;
  fileQuickOpenState.candidates = mergeFileQuickOpenChanges(
    fileQuickOpenState.candidates,
    changes,
    normalizedRoot,
  );
  fileQuickOpenState.indexWarming = false;
  renderCommandPaletteResults({preserveScroll: true});
  return true;
}

function quickOpenStreamResultSummary(payload) {
  return {
    indexWarming: fileIndexSearchIsWarming(payload),
    freshness: fileIndexFreshnessFromPayload(payload),
    cursor: payload?.cursor ?? null,
    generation: payload?.generation ?? null,
    workerIncarnation: payload?.worker_incarnation ?? null,
    coverage: payload?.index_coverage ?? payload?.progressive_coverage ?? null,
    terminal: payload?.terminal === true,
  };
}

function fileQuickOpenSearchQueryString(searchRoot, query) {
  // Both routes search the same nested scope, including while the tab's index
  // settings are still catching up with the server's configured roots.
  return `root=${encodeURIComponent(searchRoot)}&query=${encodeURIComponent(query)}`
    + `&limit=${fileQuickOpenResultLimit}&recursive=true`;
}

async function consumeFileQuickOpenSearchStream(searchRoot, query, requestId, fetchOptions) {
  const url = `/api/fs/search-stream?${fileQuickOpenSearchQueryString(searchRoot, query)}`;
  const response = await apiFetch(url, fileQuickOpenSseStreamOptions(fetchOptions), {recordDebug: true});
  if (!response.ok) {
    const error = new Error(response.statusText || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    return {legacyPayload: await response.json()};
  }
  const decoder = new TextDecoder();
  const files = [];
  let streamRoot = searchRoot;
  let streamError = null;
  let streamSummary = {};
  let cancelled = false;
  const cancelReader = () => {
    cancelled = true;
    Promise.resolve(reader.cancel?.()).catch(() => {});
  };
  fetchOptions?.signal?.addEventListener?.('abort', cancelReader, {once: true});
  const parser = createFileQuickOpenSseParser((event, payload) => {
    if (requestId !== fileQuickOpenState.requestId) return;
    if (event === 'start') {
      streamRoot = String(payload?.root || searchRoot);
    } else if (event === 'chunk') {
      const chunk = Array.isArray(payload?.files) ? payload.files : [];
      files.push(...chunk);
      applyFileQuickOpenSearchChunk(requestId, streamRoot, chunk);
      streamSummary = quickOpenStreamResultSummary(payload);
    } else if (event === 'error') {
      streamError = new Error(String(payload?.error || payload?.reason || 'indexed search stream failed'));
    } else if (event === 'done') {
      const summary = payload?.summary && typeof payload.summary === 'object' ? payload.summary : payload;
      streamSummary = quickOpenStreamResultSummary({...summary, terminal: payload?.terminal === true});
    }
  });

  try {
    while (true) {
      const result = await reader.read();
      if (cancelled) return {stale: true, root: streamRoot, files: []};
      if (requestId !== fileQuickOpenState.requestId) {
        cancelReader();
        return {stale: true, root: streamRoot, files: []};
      }
      if (result.done) break;
      parser.feed(decoder.decode(result.value, {stream: true}));
    }
    parser.feed(decoder.decode());
    parser.finish();
    if (streamError) throw streamError;
    return {ok: true, stream: true, root: streamRoot, searchRoot, files, ...streamSummary};
  } finally {
    fetchOptions?.signal?.removeEventListener?.('abort', cancelReader);
    await retireStreamReader(reader);
  }
}

async function fileQuickOpenSearchRootResult(searchRoot, query, requestId, fetchOptions) {
  const normalizedRoot = normalizeStoredFileExplorerIndexedDir(searchRoot);
  if (normalizedRoot && fileExplorerDirectoryIsIndexed(normalizedRoot)) {
    const result = await consumeFileQuickOpenSearchStream(searchRoot, query, requestId, fetchOptions);
    if (!result.legacyPayload) return result;
    return {ok: true, ...fileQuickOpenSearchPayloadResult(result.legacyPayload, searchRoot)};
  }
  const payload = await apiFetchJson(
    `/api/fs/search?${fileQuickOpenSearchQueryString(searchRoot, query)}`,
    fetchOptions,
  );
  return {ok: true, ...fileQuickOpenSearchPayloadResult(payload, searchRoot)};
}

async function fetchQuickOpenPathDirectory(directory, prefix, fetchOptions) {
  let entries;
  if (prefix) {
    const params = new URLSearchParams({path: directory, name_query: prefix});
    const payload = await apiFetchJson(`/api/fs/fast/list?${params.toString()}`, fetchOptions);
    entries = Array.isArray(payload?.entries) ? payload.entries : [];
    entries = filterFileExplorerDeletedPathTombstones(directory, entries);
  } else {
    entries = await fetchDirectory(directory, {user: true, enrich: false});
  }
  if (entries !== null) return entries;
  const error = new Error(currentFileExplorerListError(directory) || t('common.searchFailed'));
  error.status = 404;
  throw error;
}

async function refreshFileQuickOpenCandidates(query = '') {
  const pathQuery = fileQuickOpenPathQuery(query);
  // Path mode temporarily stores its containing directory in `root`. Ordinary searches must always
  // recompute the workspace root, or a later query after `/tmp/...` will search only `/tmp`.
  const root = pathQuery.active ? (fileQuickOpenState.root || fileQuickOpenRootForSearch()) : fileQuickOpenRootForSearch();
  if (!root) return;
  const searchQuery = commandPaletteSearchQuery(query);
  const progressAtStart = new Map(fileQuickOpenState.searchProgressSequences);
  const incarnationsAtStart = new Map(fileQuickOpenState.searchProgressIncarnations);
  const candidateQueryIdentity = fileQuickOpenCandidateQueryIdentity(query, root);
  const previousCandidateQueryIdentity = fileQuickOpenState.candidateQueryIdentity;
  const previousSearchQuery = fileQuickOpenState.activeSearchQuery;
  const previousCandidates = fileQuickOpenState.candidates;
  const retainedCandidates = fileQuickOpenRetainedCandidates(previousCandidates, previousSearchQuery);
  abortFileQuickOpenSearch();
  fileQuickOpenState.candidateQueryIdentity = candidateQueryIdentity;
  fileQuickOpenState.activeSearchQuery = searchQuery;
  const requestId = ++fileQuickOpenState.requestId;
  fileQuickOpenState.abortController = typeof AbortController === 'function' ? new AbortController() : null;
  const fetchOptions = fileQuickOpenState.abortController ? {signal: fileQuickOpenState.abortController.signal} : {};
  fileQuickOpenState.loading = true;
  fileQuickOpenState.indexWarming = false;
  fileQuickOpenState.freshness = null;
  // Keep the previous answer visible while a changed query is waiting on the backend. It is marked
  // with the query that produced it so ranking can demote it without treating it as a current hit.
  if (candidateQueryIdentity !== previousCandidateQueryIdentity) {
    fileQuickOpenState.candidates = retainedCandidates;
    fileQuickOpenState.retainedSearchQuery = previousSearchQuery;
  }
  // A new snapshot supersedes every prior cursor: a delta response for the old requestId can no longer
  // mutate this palette, and the roots/query it belonged to may have changed entirely.
  resetFileQuickOpenDeltaCursors(searchQuery);
  renderCommandPaletteResults();
  try {
    if (pathQuery.active) {
      // Browse an empty path from the shared directory cache; once a filename prefix exists, ask
      // the server to match it across the full directory so a large listing cannot hide the target.
      const directory = fileQuickOpenPathDirectory(pathQuery);
      const entries = await fetchQuickOpenPathDirectory(directory, pathQuery.filter, fetchOptions);
      if (requestId !== fileQuickOpenState.requestId) return;
      fileQuickOpenState.root = directory;
      fileQuickOpenState.candidates = fileQuickOpenPathEntries(entries, directory);
      fileQuickOpenState.retainedSearchQuery = '';
    } else {
      const searchRoots = fileQuickOpenRootsForSearch(root, commandPaletteSearchQuery(query));
      const results = await Promise.all(searchRoots.map(async searchRoot => {
        try {
          return await fileQuickOpenSearchRootResult(searchRoot, commandPaletteSearchQuery(query), requestId, fetchOptions);
        } catch (error) {
          return {ok: false, root: searchRoot, error};
        }
      }));
      if (requestId !== fileQuickOpenState.requestId) return;
      const successful = results.filter(result => result.ok);
      if (!successful.length) {
        const firstError = results.find(result => result.error)?.error;
        if (firstError) throw firstError;
        const fallback = t('common.searchFailed');
        fileQuickOpenState.error = userMessageSnapshot('', {key: 'common.searchFailed', params: {}, fallback});
        return;
      }
      fileQuickOpenState.root = root;
      fileQuickOpenState.candidates = dedupeFileSearchResults(
        successful.flatMap(result => result.files.map(file => ({...file, indexed_root: result.root}))),
      );
      fileQuickOpenState.retainedSearchQuery = '';
      // A new or externally indexed root can take a moment to publish its first durable snapshot.
      // The backend explicitly marks that response as warming; it is not a completed empty search.
      fileQuickOpenState.indexWarming = fileQuickOpenState.candidates.length === 0 && successful.some(result => result.indexWarming);
      // Stale rows stay in the list. What changes is that the palette now says they are stale.
      fileQuickOpenState.freshness = fileQuickOpenWorstFreshness(successful.map(result => result.freshness));
      // The terminal stream summary and direct responses share the same cursor reconciliation.
      const cursorResults = successful.filter(result => result.cursor !== undefined);
      seedFileQuickOpenDeltaCursors(cursorResults, requestId, progressAtStart, incarnationsAtStart);
    }
    fileQuickOpenState.error = '';
  } catch (error) {
    if (requestId !== fileQuickOpenState.requestId) return;
    if (error?.name === 'AbortError') return;
    fileQuickOpenState.candidates = [];
    fileQuickOpenState.indexWarming = false;
    fileQuickOpenState.freshness = null;
    fileQuickOpenState.error = userMessageSnapshot(error, {
      key: 'common.searchFailed',
      params: {},
      fallback: t('common.searchFailed'),
    });
  } finally {
    if (requestId === fileQuickOpenState.requestId) {
      if (fileQuickOpenState.deltaRoots.size === 0) fileQuickOpenState.abortController = null;
      fileQuickOpenState.loading = false;
      renderCommandPaletteResults();
    }
  }
}

// One bounded delta page reads at most this many committed matches per root, matching the server's
// per-response cap (tools/filesystem/search.py). It also bounds the blended candidate array so a
// long crawl cannot grow it without limit.
const fileQuickOpenResultLimit = 500;
// A single search_progress signal can fan out to at most this many delta pages per root, so a large
// backlog drains across a few signals instead of one unbounded loop inside a push handler.
const fileQuickOpenDeltaPagesPerSignal = 8;

// Clear every cursor: a new query/root supersedes them, and delta responses for the retired requestId
// must no longer mutate the palette. `deltaQuery` records the search text the surviving cursors serve.
function resetFileQuickOpenDeltaCursors(query = '') {
  fileQuickOpenState.deltaRoots = new Map();
  fileQuickOpenState.deltaQuery = String(query || '');
}

// After a snapshot settles, register one incremental-read cursor per answering root. `cursor` is the
// opaque baseline (null until the root commits its first rows); `scopeId` is the opaque digest a
// path-free search_progress signal carries, so a signal correlates to the exact root it names.
function fileSearchWorkerIncarnationIsOlder(candidate, current) {
  // The Go worker uses PID-start_nanoseconds. Compare the timestamp as decimal text so a retained
  // event cannot replace a newer worker, without rounding nanoseconds through JavaScript Number.
  const candidateTime = String(candidate || '').match(/^\d+-(\d+)$/)?.[1];
  const currentTime = String(current || '').match(/^\d+-(\d+)$/)?.[1];
  if (!candidateTime || !currentTime) return false;
  return candidateTime.length < currentTime.length
    || (candidateTime.length === currentTime.length && candidateTime < currentTime);
}

function seedFileQuickOpenDeltaCursors(results, requestId, progressAtStart = new Map(fileQuickOpenState.searchProgressSequences), incarnationsAtStart = new Map(fileQuickOpenState.searchProgressIncarnations)) {
  const deltaRoots = new Map();
  for (const result of Array.isArray(results) ? results : []) {
    const searchRoot = result.searchRoot || result.root;
    if (!searchRoot) continue;
    const normalizedRoot = normalizeStoredFileExplorerIndexedDir(result.root) || String(result.root || '');
    deltaRoots.set(normalizedRoot, {
      searchRoot,
      normalizedRoot,
      cursor: result.cursor === '0' ? null : result.cursor ?? null,
      generation: Number(result.generation) || 0,
      workerIncarnation: String(result.workerIncarnation || ''),
      freshness: result.freshness,
      indexWarming: result.indexWarming === true,
      realpath: String(result.realpath || result.root || searchRoot),
      scopeId: fileSearchScopeId(result.realpath || result.root || searchRoot),
      more: false,
      fetching: false,
      requestId,
    });
  }
  fileQuickOpenState.deltaRoots = deltaRoots;
  syncServerWatchRoots({immediate: true});
  let workerIncarnationMismatch = false;
  for (const deltaRoot of deltaRoots.values()) {
    const publishedIncarnation = fileQuickOpenState.searchProgressIncarnations.get(deltaRoot.scopeId) || '';
    if (publishedIncarnation && deltaRoot.workerIncarnation && publishedIncarnation !== deltaRoot.workerIncarnation) {
      // Retained events may describe the previous server's worker. A fresh response supersedes
      // events already present when its search started; only a concurrent worker change needs repair.
      if (fileSearchWorkerIncarnationIsOlder(publishedIncarnation, deltaRoot.workerIncarnation)
        || publishedIncarnation === incarnationsAtStart.get(deltaRoot.scopeId)) {
        fileQuickOpenState.searchProgressIncarnations.set(deltaRoot.scopeId, deltaRoot.workerIncarnation);
        fileQuickOpenState.searchProgressGenerations.set(deltaRoot.scopeId, deltaRoot.generation);
        fileQuickOpenState.reconciledProgressGenerations.delete(deltaRoot.scopeId);
        continue;
      }
      workerIncarnationMismatch = true;
      continue;
    }
    const failureDuringSearch = (fileQuickOpenState.searchProgressSequences.get(deltaRoot.scopeId) || 0) > (progressAtStart.get(deltaRoot.scopeId) || 0);
    if (failureDuringSearch && deltaRoot.cursor === null && deltaRoot.freshness?.stale !== true) {
      requeryOpenFileQuickOpenForIndexChange({force: true});
      continue;
    }
    const publishedGeneration = fileQuickOpenState.searchProgressGenerations.get(deltaRoot.scopeId) || 0;
    const reconciledGeneration = fileQuickOpenState.reconciledProgressGenerations.get(deltaRoot.scopeId) || 0;
    if ((publishedGeneration > deltaRoot.generation && publishedGeneration > reconciledGeneration)
      || (failureDuringSearch && deltaRoot.freshness?.stale !== true)) {
      pumpFileQuickOpenDeltasForRoot(deltaRoot.normalizedRoot)
        .catch(error => console.warn('quick-open initial cursor reconciliation failed', error));
    }
  }
  if (workerIncarnationMismatch) requeryOpenFileQuickOpenForIndexChange({force: true});
}

// Fold true duplicates the way the snapshot read does, then keep only the best `limit` rows by the ONE
// shared palette score. Ranked here solely to bound the array a delta stream keeps appending to; the
// render path re-ranks for display, so a late high-rank upsert can still move above earlier rows.
function rankAndPruneFileQuickOpenCandidates(candidates, query, limit = fileQuickOpenResultLimit) {
  const deduped = dedupeFileSearchResults(candidates);
  if (deduped.length <= limit) return deduped;
  const scoreOf = file => commandPaletteItemScore(
    fileQuickOpenItem(file.path || '', {
      kind: file.kind || 'file',
      relativePath: file.relative_path || file.name || '',
      sortBonus: file.uploaded === true ? -500 : 0,
    }),
    query,
    {surface: 'files'},
  );
  return deduped
    .map((file, index) => ({file, index, score: scoreOf(file)}))
    .sort((left, right) => (right.score - left.score) || (left.index - right.index))
    .slice(0, limit)
    .map(entry => entry.file);
}

// Apply one root's committed delta page to the blended candidate set: an `upsert` replaces (or adds)
// the row for its path, a `delete` removes it. Cross-root isolation is inherent — every path is
// absolute and each change is stamped with the root that produced it, so one root's delete can never
// drop another root's row. Returns the deduped, bounded candidate array.
function mergeFileQuickOpenChanges(candidates, changes, indexedRoot) {
  const byPath = new Map();
  const order = [];
  for (const file of Array.isArray(candidates) ? candidates : []) {
    const path = file?.path || '';
    if (!path) continue;
    if (!byPath.has(path)) order.push(path);
    byPath.set(path, file);
  }
  for (const change of Array.isArray(changes) ? changes : []) {
    const path = String(change?.path || '');
    if (!path) continue;
    const operation = String(change?.operation || 'upsert');
    if (operation === 'delete') {
      if (byPath.delete(path)) {
        const at = order.indexOf(path);
        if (at >= 0) order.splice(at, 1);
      }
      continue;
    }
    if (!byPath.has(path)) order.push(path);
    byPath.set(path, {
      name: change.name || basenameOf(path),
      path,
      relative_path: change.relative_path || change.name || '',
      kind: change.kind || 'file',
      size: change.size,
      mtime: change.mtime,
      realpath: change.realpath || path,
      uploaded: change.uploaded === true,
      indexed_root: indexedRoot,
    });
  }
  return order.map(path => byPath.get(path)).filter(Boolean);
}

// Ingest one delta HTTP payload for `normalizedRoot`. A response for a superseded requestId is dropped
// (a stale query can never mutate a newer palette). A rebase_required verdict is reported to the
// caller for the one explicit snapshot-repair path; otherwise the changes merge in, dedupe, rerank
// once, prune to the limit, and the root's cursor + `more` advance. Returns the delta status.
function ingestFileQuickOpenDeltaPayload(normalizedRoot, requestId, payload) {
  if (requestId !== fileQuickOpenState.requestId) return {applied: false, stale: true};
  const deltaRoot = fileQuickOpenState.deltaRoots.get(normalizedRoot);
  if (!deltaRoot || deltaRoot.requestId !== requestId) return {applied: false, stale: true};
  if (payload?.rebase_required) {
    deltaRoot.more = false;
    return {applied: false, rebase: true, reason: String(payload.reason || '')};
  }
  const hasSummary = payload?.index_state || payload?.index_coverage || payload?.freshness;
  if (hasSummary) {
    deltaRoot.freshness = fileIndexFreshnessFromPayload(payload);
    deltaRoot.indexWarming = fileIndexSearchIsWarming(payload);
    fileQuickOpenState.freshness = fileQuickOpenWorstFreshness(Array.from(fileQuickOpenState.deltaRoots.values(), root => root.freshness));
    fileQuickOpenState.indexWarming = fileQuickOpenState.candidates.length === 0
      && Array.from(fileQuickOpenState.deltaRoots.values()).some(root => root.indexWarming);
  }
  const changes = Array.isArray(payload?.changes) ? payload.changes : [];
  deltaRoot.cursor = payload?.cursor ?? deltaRoot.cursor;
  deltaRoot.more = payload?.more === true;
  if (changes.length) {
    fileQuickOpenState.candidates = rankAndPruneFileQuickOpenCandidates(
      mergeFileQuickOpenChanges(fileQuickOpenState.candidates, changes, deltaRoot.normalizedRoot),
      fileQuickOpenState.deltaQuery,
    );
    // A delta that lands rows clears the transient "Indexing…" state: the palette now has committed
    // matches, so it must not keep claiming an empty warming index.
    if (fileQuickOpenState.candidates.length) fileQuickOpenState.indexWarming = false;
  }
  if (changes.length || hasSummary) renderCommandPaletteResults();
  return {applied: true, more: deltaRoot.more, changed: changes.length};
}

// Incremental delta streaming is live only while a files-mode palette is open on a real search query;
// a signal that arrives after close/reopen or in command mode must pump nothing.
function fileQuickOpenDeltasActive() {
  if (!commandPaletteState.node || commandPaletteState.node.hidden) return false;
  if (commandPaletteEffectiveMode() !== 'files') return false;
  return Boolean(commandPaletteSearchQuery(commandPaletteState.query));
}

// Read ONE bounded committed-delta page for a root through the same authenticated /api/fs/search
// endpoint, appending `&cursor=`. The active query controller is also passed here so a replacement
// query stops an irrelevant delta request; requestId remains the independent stale-result fence.
async function fetchFileQuickOpenDeltaPage(deltaRoot) {
  const requestId = deltaRoot.requestId;
  const query = fileQuickOpenState.deltaQuery;
  const recursive = fileExplorerDirectoryIsIndexed(deltaRoot.normalizedRoot) ? '&recursive=1' : '';
  const url = `/api/batch/search?root=${encodeURIComponent(deltaRoot.searchRoot)}`
    + `&query=${encodeURIComponent(query)}&limit=${fileQuickOpenResultLimit}${recursive}`
    + `&cursor=${encodeURIComponent(deltaRoot.cursor)}`;
  const controller = fileQuickOpenState.abortController;
  const payload = await apiFetchJson(url, controller ? {signal: controller.signal} : {});
  return ingestFileQuickOpenDeltaPayload(deltaRoot.normalizedRoot, requestId, payload);
}

// Drain a root's committed backlog after a progress signal: one in-flight request per root
// (`fetching`), bounded pages per signal, looping while the server says `more`. A root with no
// baseline cursor yet (its first layer just published) or a `rebase_required` verdict falls back to
// the ONE explicit full-snapshot repair path rather than a second incremental path.
async function pumpFileQuickOpenDeltasForRoot(normalizedRoot) {
  const deltaRoot = fileQuickOpenState.deltaRoots.get(normalizedRoot);
  if (!deltaRoot || deltaRoot.fetching) return;
  if (!fileQuickOpenDeltasActive()) return;
  if (deltaRoot.cursor === null || deltaRoot.cursor === undefined) {
    const publishedGeneration = fileQuickOpenState.searchProgressGenerations.get(deltaRoot.scopeId) || 0;
    const reconciledGeneration = fileQuickOpenState.reconciledProgressGenerations.get(deltaRoot.scopeId) || 0;
    if (publishedGeneration <= deltaRoot.generation || publishedGeneration <= reconciledGeneration) return;
    fileQuickOpenState.reconciledProgressGenerations.set(deltaRoot.scopeId, publishedGeneration);
    requeryOpenFileQuickOpenForIndexChange({force: true});
    return;
  }
  const publishedGeneration = fileQuickOpenState.searchProgressGenerations.get(deltaRoot.scopeId) || 0;
  const reconciledGeneration = fileQuickOpenState.reconciledProgressGenerations.get(deltaRoot.scopeId) || 0;
  if (publishedGeneration > reconciledGeneration) {
    fileQuickOpenState.reconciledProgressGenerations.set(deltaRoot.scopeId, publishedGeneration);
  }
  deltaRoot.fetching = true;
  try {
    for (let page = 0; page < fileQuickOpenDeltaPagesPerSignal; page += 1) {
      const current = fileQuickOpenState.deltaRoots.get(normalizedRoot);
      if (!current || current.requestId !== deltaRoot.requestId) return;
      if (!fileQuickOpenDeltasActive()) return;
      let status;
      try {
        status = await fetchFileQuickOpenDeltaPage(current);
      } catch (error) {
        console.warn('quick-open delta read failed', error);
        return;
      }
      if (status.stale) return;
      if (status.rebase) {
        requeryOpenFileQuickOpenForIndexChange({force: true});
        return;
      }
      if (!status.more) return;
    }
  } finally {
    const current = fileQuickOpenState.deltaRoots.get(normalizedRoot);
    if (current) current.fetching = false;
  }
}

// The search_progress bus handler: a path-free {scope_id, generation, revision, coverage} frame. Pump
// deltas only for the root whose opaque digest the frame names — a signal for any other root (or a
// closed palette) does nothing, so one client's crawl never re-queries another root's palette.
function handleFileSearchProgressSignal(payload) {
  const scopeId = String(payload?.scope_id || '');
  if (!scopeId) return;
  const workerIncarnation = String(payload?.worker_incarnation || '');
  const previousIncarnation = fileQuickOpenState.searchProgressIncarnations.get(scopeId) || '';
  if (fileSearchWorkerIncarnationIsOlder(workerIncarnation, previousIncarnation)
    || Array.from(fileQuickOpenState.deltaRoots.values()).some(deltaRoot => deltaRoot.scopeId === scopeId
      && fileSearchWorkerIncarnationIsOlder(workerIncarnation, deltaRoot.workerIncarnation))) return;
  if (payload?.index_state === 'error' || payload?.stale === true) {
    fileQuickOpenState.searchProgressSequences.set(scopeId, (fileQuickOpenState.searchProgressSequences.get(scopeId) || 0) + 1);
  }
  const generation = Number(payload?.generation ?? payload?.revision) || 0;
  const rootIncarnationChanged = workerIncarnation && Array.from(fileQuickOpenState.deltaRoots.values())
    .some(deltaRoot => deltaRoot.scopeId === scopeId && deltaRoot.workerIncarnation && deltaRoot.workerIncarnation !== workerIncarnation);
  if (workerIncarnation) fileQuickOpenState.searchProgressIncarnations.set(scopeId, workerIncarnation);
  if (workerIncarnation && (rootIncarnationChanged || (previousIncarnation && previousIncarnation !== workerIncarnation))) {
    fileQuickOpenState.reconciledProgressGenerations.delete(scopeId);
    fileQuickOpenState.searchProgressGenerations.set(scopeId, generation);
    for (const deltaRoot of fileQuickOpenState.deltaRoots.values()) {
      if (deltaRoot.scopeId === scopeId) deltaRoot.workerIncarnation = workerIncarnation;
    }
    if (fileQuickOpenDeltasActive()) requeryOpenFileQuickOpenForIndexChange({force: true});
    return;
  }
  const previousGeneration = fileQuickOpenState.searchProgressGenerations.get(scopeId);
  if (previousGeneration !== undefined && generation < previousGeneration) {
    // A non-persistent worker starts its generation counter over after a restart. Drop the old
    // reconciliation watermark so an open warming cursor can recover from the new worker's first
    // publication instead of treating the lower generation as an already-seen event.
    fileQuickOpenState.reconciledProgressGenerations.delete(scopeId);
    fileQuickOpenState.searchProgressGenerations.set(scopeId, generation);
  } else if (generation > (previousGeneration || 0)) {
    fileQuickOpenState.searchProgressGenerations.set(scopeId, generation);
  }
  if (!fileQuickOpenDeltasActive()) return;
  for (const deltaRoot of fileQuickOpenState.deltaRoots.values()) {
    if (deltaRoot.scopeId !== scopeId) continue;
    if ((payload?.index_state === 'error' || payload?.stale === true) && deltaRoot.cursor === null) {
      requeryOpenFileQuickOpenForIndexChange({force: true});
      continue;
    }
    pumpFileQuickOpenDeltasForRoot(deltaRoot.normalizedRoot)
      .catch(error => console.warn('quick-open delta pump failed', error));
  }
}

// The ONE explicit repair path for Quick Open: a full snapshot re-query that re-baselines every cursor.
// The incremental delta stream (steps 6-7) handles the ordinary crawl-advance case; this fires only for
// the cases a cursor cannot bridge — a `rebase_required` verdict, a root that has no committed baseline
// yet, or an authoritative background-refresh completion that rebuilt the index underneath the palette.
// Guarded to the open files-mode palette with a live search query. It yields to an in-flight search
// unless `force` (an authoritative completion event) is set, so a signal cannot abort a search
// mid-flight into a stuck spinner.
function requeryOpenFileQuickOpenForIndexChange({force = false} = {}) {
  if (!commandPaletteState.node || commandPaletteState.node.hidden) return;
  if (commandPaletteEffectiveMode() !== 'files') return;
  if (!commandPaletteSearchQuery(commandPaletteState.query)) return;
  if (!force && fileQuickOpenState.loading) return;
  refreshFileQuickOpenCandidates(commandPaletteState.query)
    .catch(error => console.warn('quick-open index-change refresh failed', error));
}

function shouldNotifyTransitionKey(key) {
  const defaultTransitions = [STATE_KEY.needsInput, STATE_KEY.needsApproval, STATE_KEY.blocked];
  const configured = initialSetting('notifications.notify_transitions', defaultTransitions);
  const transitions = Array.isArray(configured) ? configured : defaultTransitions;
  return transitions.includes(key);
}

function shouldNotifyState(state) {
  return shouldNotifyTransitionKey(state.key);
}

function notificationLifecycleKeys(values) {
  const source = Array.isArray(values) ? values : [values];
  return new Set(source.map(value => String(value || '').trim()).filter(Boolean));
}

function attentionNotificationLifecycleKey(key) {
  const value = String(key || '').trim();
  return value ? `attention:${value}` : '';
}

function agentTransitionNotificationLifecycleKey(session, key) {
  const target = String(session || '').trim();
  const value = String(key || '').trim();
  return target && value ? `agent-transition:${target}:${value}` : '';
}

function workingAgentTransitionNotificationCoalesceKey(session) {
  const target = String(session || '').trim();
  return target ? `agent-transition:${target}` : '';
}

function notificationLifecycleKeysIntersect(left, right) {
  for (const key of left || []) {
    if (right.has(key)) return true;
  }
  return false;
}

function dismissNotificationsForLifecycleKeys(keys) {
  const requested = notificationLifecycleKeys(keys);
  if (!requested.size) return 0;
  let dismissed = 0;
  for (const [id, record] of [...toastRecords.entries()]) {
    if (!notificationLifecycleKeysIntersect(record.lifecycleKeys, requested)) continue;
    removeAttentionAlert(id);
    dismissed += 1;
  }
  for (const notifications of browserNotificationsByTarget.values()) {
    for (const notification of [...notifications]) {
      if (!notificationLifecycleKeysIntersect(browserNotificationLifecycleKeys.get(notification), requested)) continue;
      notification.close?.();
      dismissed += 1;
    }
  }
  return dismissed;
}

function sendBrowserNotification(title, options = {}) {
  const targetItem = String(options.targetItem || options.session || '').trim();
  if (targetItem && notificationTargetIsFocused(targetItem)) return null;
  const {onClick, session, targetItem: _targetItem, url, lifecycleKeys, ...notificationOptions} = options;
  const icon = notificationOptions.icon === undefined
    ? renderBrowserAppIconDataUrl({size: 192, showBadge: false})
    : '';
  const notification = new Notification(title, icon ? {icon, ...notificationOptions} : notificationOptions);
  browserNotificationLifecycleKeys.set(notification, notificationLifecycleKeys(lifecycleKeys));
  if (targetItem) {
    if (!browserNotificationsByTarget.has(targetItem)) browserNotificationsByTarget.set(targetItem, new Set());
    browserNotificationsByTarget.get(targetItem).add(notification);
    notification.onclose = () => {
      const notifications = browserNotificationsByTarget.get(targetItem);
      notifications?.delete(notification);
      if (!notifications?.size) browserNotificationsByTarget.delete(targetItem);
    };
  }
  notification.onclick = () => {
    window.focus();
    notification.close?.();
    if (typeof onClick === 'function') onClick();
    else if (session) selectSession(session, {userInitiated: true});
    // a watched-PR notification opens the PR (no session to focus); safe blank-target open.
    else if (url) {
      try { window.open(url, '_blank', 'noopener,noreferrer'); } catch (_) {}
    }
  };
  return notification;
}

function setToastCountdown(node, durationMs) {
  if (!node) return;
  if (!Number.isFinite(durationMs)) {
    node.style.removeProperty('--toast-countdown-duration');
    return;
  }
  node.style.setProperty('--toast-countdown-duration', `${Math.max(1, durationMs)}ms`);
}

// This is the sole product-policy owner for transient notifications.  Producers supply content
// and an optional target/action; they do not decide whether an event is pane-local, global, OS
// deliverable, suppressible, or coalesced.  That separation keeps a new notification from quietly
// becoming a third routing model.
const notificationEventDefinitions = Object.freeze({
  sessionAttention: Object.freeze({scope: 'global', target: 'session', system: true, suppressFocused: true, priority: 'attention', coalesce: true}),
  agentAttention: Object.freeze({scope: 'global', target: 'session', system: true, suppressFocused: true, priority: 'attention', coalesce: true, persistent: true}),
  agentDone: Object.freeze({scope: 'global', target: 'session', system: true, suppressFocused: true, priority: 'done', coalesce: true}),
  terminalConnection: Object.freeze({scope: 'global', target: 'session', system: false, suppressFocused: true, priority: 'connection', coalesce: true}),
  chatMessage: Object.freeze({scope: 'global', target: 'chat', system: true, suppressFocused: true, priority: 'message', coalesce: true}),
  yoagentJob: Object.freeze({scope: 'global', target: 'session', system: true, suppressFocused: true, priority: 'job', coalesce: true}),
  watchedPullRequest: Object.freeze({scope: 'global', system: true, priority: 'pullRequest', coalesce: true}),
  update: Object.freeze({scope: 'global', system: false, priority: 'update', coalesce: true, refreshOnChange: true}),
  indexCoverage: Object.freeze({scope: 'global', system: false, priority: 'warning', coalesce: true, dismissOnly: true}),
  statsResolution: Object.freeze({scope: 'global', system: false, priority: 'warning', coalesce: true}),
  startupTip: Object.freeze({scope: 'global', system: false, priority: 'tip', coalesce: true}),
  notificationTest: Object.freeze({scope: 'global', system: true, priority: 'test', coalesce: true}),
  commandNotice: Object.freeze({scope: 'global', system: false, priority: 'operation', coalesce: true}),
  runtimeCompatibility: Object.freeze({scope: 'global', system: false, priority: 'warning', coalesce: true}),
  // Uploads retain their stacked file-result renderer, but that renderer is still dispatched
  // through this policy row so its pane scope cannot become a second routing decision.
  uploadResult: Object.freeze({scope: 'pane', target: 'session', system: false, priority: 'operation', deliver: ({target, payload}) => deliverUploadResultNotification(target, payload.uploadPayload, payload.inserted === true)}),
  fileTransfer: Object.freeze({scope: 'pane', target: 'operation', system: false, priority: 'operation'}),
  fileOpen: Object.freeze({scope: 'pane', target: 'finder', system: false, priority: 'operation'}),
  yoloRules: Object.freeze({scope: 'pane', target: 'preferences', system: false, priority: 'operation'}),
  previewOpen: Object.freeze({scope: 'pane', target: 'operation', system: false, priority: 'operation'}),
});

function notificationEventDefinition(type) {
  return notificationEventDefinitions[type] || null;
}

function notificationEventTarget(definition, payload = {}) {
  if (definition?.target === 'chat') return chatItemId;
  if (definition?.target === 'finder') return fileExplorerItemId;
  if (definition?.target === 'preferences') return prefsItemId;
  return String(payload.targetItem || payload.session || payload.item || '').trim();
}

function notificationEventContainer(definition, target) {
  return definition?.scope === 'pane' ? displayToastContainer(target) : attentionAlerts;
}

function notificationEventKey(type, definition, target, payload = {}) {
  if (payload.coalesceKey) return String(payload.coalesceKey);
  if (definition?.coalesce !== true) return '';
  return `${type}:${target || String(payload.key || '')}`;
}

function dismissCoalescedToast(key, retainedNode = null) {
  if (!key) return;
  for (const [id, record] of toastRecords.entries()) {
    if (record.node !== retainedNode && (record.coalesceKeys?.has(key) || record.node?.dataset?.toastCoalesceKey === key)) removeAttentionAlert(id);
  }
}

function emitNotification(type, payload = {}) {
  const definition = notificationEventDefinition(type);
  if (!definition) throw new Error(`unknown notification event: ${type}`);
  const target = notificationEventTarget(definition, payload);
  const key = notificationEventKey(type, definition, target, payload);
  if (definition.deliver) return {inApp: definition.deliver({target, payload}), system: null, suppressed: false};
  const targetItem = definition.suppressFocused === true ? target : '';
  if (targetItem && notificationTargetIsFocused(targetItem)) {
    dismissNotificationsForTarget(targetItem);
    return {inApp: null, system: null, suppressed: true};
  }
  let inApp = null;
  if (payload.inApp !== false && notificationDeliveryEnabled('inApp')) {
    inApp = showToast(payload.title || '', payload.lines || payload.body || '', {
      container: notificationEventContainer(definition, target),
      targetItem,
      notificationTarget: target,
      coalesceKey: key,
      refreshOnChange: definition.refreshOnChange === true,
      onClick: payload.onClick,
      onClose: payload.onClose,
      actions: payload.actions,
      className: payload.className,
      countdownMs: definition.persistent === true ? (payload.countdownMs || 4 * 60 * 60 * 1000) : payload.countdownMs,
      persistent: definition.dismissOnly === true || payload.persistent === true,
      lifecycleKeys: payload.lifecycleKeys,
    });
    if (inApp) {
      inApp.dataset.toastEvent = type;
      inApp.dataset.toastPriority = definition.priority;
      if (target) inApp.dataset.toastTargetItem = target;
      if (key) inApp.dataset.toastCoalesceKey = key;
    }
  }
  let system = null;
  if (definition.system === true && payload.system !== false && notificationDeliveryEnabled('system') && 'Notification' in window && Notification.permission === 'granted') {
    system = sendBrowserNotification(payload.systemTitle || payload.title || '', {
      body: payload.systemBody || payload.body || toastTextLines(payload.lines || '').join('\n'),
      tag: payload.systemTag || key || `${type}:${Date.now()}`,
      renotify: payload.renotify === true,
      targetItem,
      session: payload.session,
      onClick: payload.onClick,
      url: payload.url,
      lifecycleKeys: payload.lifecycleKeys,
    });
  }
  return {inApp, system, suppressed: false};
}

// Upload and attention/status messages share this renderer. Keep visual differences out of call sites.
function ensureToastShell(node, options = {}) {
  let bodyNode = node.querySelector('.toast-body');
  if (!bodyNode) {
    node.innerHTML = `
      <div class="toast-header">
        <div class="toast-title"></div>
        <div class="toast-control-row">
          <button type="button" class="toast-keep" data-toast-keep aria-label="${esc(options.keepLabel || t('toast.keepAlert'))}">${esc(t('toast.keep'))}</button>
          <button type="button" class="toast-close" data-toast-close aria-label="${esc(options.closeLabel || t('toast.closeAlert'))}">X</button>
        </div>
      </div>
      <div class="toast-body"></div>
      <div class="toast-actions"></div>`;
    bodyNode = node.querySelector('.toast-body');
  }
  const titleNode = node.querySelector('.toast-title');
  if (titleNode) titleNode.textContent = options.title || '';
  const actionsNode = node.querySelector('.toast-actions');
  if (actionsNode) {
    actionsNode.replaceChildren(...(options.actions || []));
    actionsNode.hidden = !actionsNode.children.length;
  }
  const closeButton = node.querySelector('[data-toast-close]');
  if (closeButton) {
    closeButton.onclick = event => {
      event.stopPropagation();
      options.onClose?.();
    };
  }
  const keepButton = node.querySelector('[data-toast-keep]');
  if (keepButton) {
    keepButton.onclick = event => {
      event.stopPropagation();
      node.classList.add('kept');
      keepButton.hidden = true;
      options.onKeep?.();
    };
  }
  return bodyNode;
}

function renderToastLines(bodyNode, lines, options = {}) {
  bodyNode.replaceChildren();
  for (const item of summarizeToastLines(lines, options)) {
    const lineText = typeof item === 'object' && item !== null ? item.text : item;
    const countdownMs = typeof item === 'object' && item !== null ? item.countdownMs : options.countdownMs;
    const line = document.createElement('div');
    line.className = 'toast-line';
    setToastCountdown(line, countdownMs || toastDurationMs);
    if (typeof item?.render === 'function') item.render(line);
    else line.textContent = lineText;
    bodyNode.appendChild(line);
  }
}

function normalizeToastLine(item, options = {}) {
  const objectItem = typeof item === 'object' && item !== null;
  const text = objectItem ? item.text : item;
  return {
    text: normalizedToastText(text),
    countdownMs: objectItem ? (item.countdownMs ?? options.countdownMs) : options.countdownMs,
    render: objectItem && typeof item.render === 'function' ? item.render : null,
  };
}

function normalizedToastText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function summarizeToastLines(lines, options = {}) {
  const normalized = (Array.isArray(lines) ? lines : toastTextLines(lines)).map(item => normalizeToastLine(item, options));
  if (normalized.length <= toastMaxLines) return normalized;
  const visible = normalized.slice(0, toastMaxLines - 1);
  const hidden = normalized.slice(toastMaxLines - 1);
  const countdownValues = hidden.map(item => item.countdownMs).filter(Number.isFinite);
  visible.push({
    text: t('common.more', {count: hidden.length}),
    countdownMs: countdownValues.length ? Math.max(...countdownValues) : options.countdownMs,
  });
  return visible;
}

function toastTextLines(text) {
  const lines = String(text || '').split('\n').map(line => line.trim()).filter(Boolean);
  return lines.length ? lines : [''];
}

function clearToastRemovalTimer(id) {
  const record = toastRecords.get(id);
  if (!record?.timer) return;
  clearTimeout(record.timer);
  record.timer = null;
}

function scheduleToastRemoval(id, node, remainingMs) {
  const delay = Math.max(1, Number(remainingMs) || 1);
  let record = toastRecords.get(id);
  if (!record) {
    record = {node, timer: null};
    toastRecords.set(id, record);
  } else {
    record.node = node;
  }
  clearToastRemovalTimer(id);
  node.dataset.toastRemainingMs = String(delay);
  node.dataset.toastRemovalStartedAt = String(Date.now());
  record.timer = window.setTimeout(() => removeAttentionAlert(id), delay);
}

function pauseToastRemoval(id, node, reason) {
  if (!node || node.classList.contains('kept')) return;
  node.dataset[`toastPause${reason}`] = 'true';
  if (node.classList.contains('toast-countdown-paused')) return;
  const remainingMs = Number(node.dataset.toastRemainingMs);
  const startedAt = Number(node.dataset.toastRemovalStartedAt);
  const elapsedMs = Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : 0;
  node.dataset.toastRemainingMs = String(Math.max(1, (Number.isFinite(remainingMs) ? remainingMs : toastDurationMs) - elapsedMs));
  clearToastRemovalTimer(id);
  node.classList.add('toast-countdown-paused');
}

function resumeToastRemoval(id, node, reason) {
  if (!node || node.classList.contains('kept')) return;
  delete node.dataset[`toastPause${reason}`];
  if (node.dataset.toastPausePointer || node.dataset.toastPauseFocus || !node.classList.contains('toast-countdown-paused')) return;
  node.classList.remove('toast-countdown-paused');
  scheduleToastRemoval(id, node, Number(node.dataset.toastRemainingMs));
}

// Measure the top row's chrome instead of assuming a single tab row. Header resize
// observation keeps wrapped tabs and editor controls clear while a notice remains visible.
function updateNotificationStackGeometry() {
  if (!attentionAlerts?.children?.length) {
    attentionAlerts?._headerResizeObserver?.disconnect();
    if (attentionAlerts) attentionAlerts._observedHeaders = [];
    return;
  }
  const stack = attentionAlerts.getBoundingClientRect();
  const groups = Array.from(document.querySelectorAll('.dv-groupview'))
    .filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  const top = Math.min(...groups.map(node => node.getBoundingClientRect().top));
  const headers = [topbar];
  for (const group of groups) {
    const rect = group.getBoundingClientRect();
    if (rect.top > top + 1 || rect.right <= stack.left || rect.left >= stack.right) continue;
    headers.push(...group.querySelectorAll('.dv-tabs-and-actions-container, .panel-head, .pane-info-bar, .file-editor-toolbars'));
  }
  let bottom = topbar?.getBoundingClientRect().bottom || 0;
  for (const header of headers) {
    const rect = header?.getBoundingClientRect();
    if (rect?.width > 0 && rect.height > 0) bottom = Math.max(bottom, rect.bottom);
  }
  attentionAlerts.style.setProperty('--notification-stack-top', `${Math.ceil(bottom) + 12}px`);
  if (typeof ResizeObserver === 'function') {
    const observer = attentionAlerts._headerResizeObserver ||= new ResizeObserver(updateNotificationStackGeometry);
    const previous = attentionAlerts._observedHeaders || [];
    const next = headers.filter(Boolean);
    for (const header of previous) if (!next.includes(header)) observer.unobserve(header);
    for (const header of next) if (!previous.includes(header)) observer.observe(header);
    attentionAlerts._observedHeaders = next;
  }
}

function showToast(title, lines, options = {}) {
  const targetItem = String(options.targetItem || '').trim();
  if (targetItem && notificationTargetIsFocused(targetItem)) {
    dismissNotificationsForTarget(targetItem);
    return null;
  }
  const container = options.container || attentionAlerts;
  if (!container) return null;
  const toastLines = Array.isArray(lines) ? lines : (lines && typeof lines === 'object' ? [lines] : toastTextLines(lines));
  // Passive notices describe the same failure even when producers use different keys or whitespace.
  // Keep their original card, countdown, Keep choice, and focused control instead of flashing a replacement.
  const contentKey = !options.onClick && !options.onClose && !options.actions?.length && !toastLines.some(line => typeof line?.render === 'function')
    ? JSON.stringify([options.notificationTarget || targetItem, normalizedToastText(title),
      summarizeToastLines(toastLines, options).map(line => line.text)])
    : '';
  const recentContent = contentKey
    ? (toastRecentContentByContainer.get(container) || new Map())
    : null;
  if (contentKey && !toastRecentContentByContainer.has(container)) toastRecentContentByContainer.set(container, recentContent);
  const now = Date.now();
  if (recentContent) {
    for (const [key, lastSeenAt] of recentContent) {
      if (now - lastSeenAt > toastRecentContentWindowMs) recentContent.delete(key);
    }
  }
  for (const record of toastRecords.values()) {
    if (!contentKey || record.contentKey !== contentKey || record.node?.parentNode !== container) continue;
    setLimitedMapEntry(recentContent, contentKey, now, toastRecentContentLimit);
    if (options.coalesceKey) setLimitedMapEntry(record.coalesceKeys, options.coalesceKey, true, toastCoalesceKeyLimit);
    record.lifecycleKeys = new Set([...notificationLifecycleKeys([...record.lifecycleKeys, ...notificationLifecycleKeys(options.lifecycleKeys)])].slice(-toastCoalesceKeyLimit));
    dismissCoalescedToast(options.coalesceKey, record.node);
    return record.node;
  }
  const replacesChangedContent = options.refreshOnChange === true && options.coalesceKey
    && [...toastRecords.values()].some(record => record.node?.parentNode === container
      && record.coalesceKeys?.has(options.coalesceKey) && record.contentKey !== contentKey);
  if (recentContent?.has(contentKey) && !replacesChangedContent) {
    setLimitedMapEntry(recentContent, contentKey, now, toastRecentContentLimit);
    return null;
  }
  dismissCoalescedToast(options.coalesceKey);
  const id = ++attentionAlertSequence;
  const node = document.createElement('div');
  node.className = options.className || 'attention-alert toast';
  node.dataset.alertId = String(id);
  toastRecords.set(id, {node, timer: null, contentKey, coalesceKeys: new Map(options.coalesceKey ? [[options.coalesceKey, true]] : []),
    lifecycleKeys: notificationLifecycleKeys(options.lifecycleKeys)});
  if (contentKey) setLimitedMapEntry(recentContent, contentKey, now, toastRecentContentLimit);
  if (options.persistent === true) {
    node.dataset.toastPersistent = 'true';
    node.classList.add('kept');
  }
  if (targetItem) node.dataset.toastTargetItem = targetItem;
  const bodyNode = ensureToastShell(node, {
    title,
    closeLabel: options.closeLabel,
    keepLabel: options.keepLabel,
    actions: options.actions,
    onKeep: () => {
      clearToastRemovalTimer(id);
      options.onKeep?.();
    },
    onClose: () => {
      options.onClose?.();
      removeAttentionAlert(id);
    },
  });
  renderToastLines(bodyNode, toastLines, {
    countdownMs: options.persistent === true ? Infinity : (options.countdownMs || toastDurationMs),
  });
  if (options.persistent === true) {
    const keepButton = node.querySelector('[data-toast-keep]');
    if (keepButton) keepButton.hidden = true;
  }
  node.addEventListener('click', event => {
    if (event.target.closest('[data-toast-close], .toast-actions')) return;
    options.onClick?.();
  });
  node.addEventListener('pointerenter', () => pauseToastRemoval(id, node, 'Pointer'));
  node.addEventListener('pointerleave', () => resumeToastRemoval(id, node, 'Pointer'));
  node.addEventListener('focusin', () => pauseToastRemoval(id, node, 'Focus'));
  node.addEventListener('focusout', event => {
    if (!node.contains(event.relatedTarget)) resumeToastRemoval(id, node, 'Focus');
  });
  container.appendChild(node);
  if (container === attentionAlerts) updateNotificationStackGeometry();
  while (container.children.length > 5) {
    const first = Array.from(container.children).find(child => child.dataset.toastPersistent !== 'true');
    if (!first) break;
    removeAttentionAlert(Number(first.dataset.alertId || 0));
  }
  // remove the toast when its countdown bar finishes — honor options.countdownMs (the
  // reconnect toast animates over that, not the fixed toastDurationMs) so the bar and removal align.
  if (options.persistent !== true) scheduleToastRemoval(id, node, options.countdownMs || toastDurationMs);
  return node;
}

function startupHelperCatalog() {
  return [
    {title: t('startupHelper.tip.dragFiles.title'), lines: [t('startupHelper.tip.dragFiles.body')]},
    {title: t('startupHelper.tip.imageDrag.title'), lines: [t('startupHelper.tip.imageDrag.body')]},
    {title: t('startupHelper.tip.yoagentQuestions.title'), lines: [t('startupHelper.tip.yoagentQuestions.body')]},
    {title: t('startupHelper.tip.yoloAutoApprove.title'), lines: [t('startupHelper.tip.yoloAutoApprove.body')]},
    {title: t('startupHelper.tip.yoloRules.title'), lines: [t('startupHelper.tip.yoloRules.body')]},
    {title: t('startupHelper.tip.diffView.title'), lines: [t('startupHelper.tip.diffView.body')]},
    {title: t('startupHelper.tip.finderSync.title'), lines: [t('startupHelper.tip.finderSync.body')]},
    {title: t('startupHelper.tip.finderReload.title'), lines: [t('startupHelper.tip.finderReload.body')]},
    {title: t('startupHelper.tip.editorDiff.title'), lines: [t('startupHelper.tip.editorDiff.body')]},
    {title: t('startupHelper.tip.notifications.title'), lines: [t('startupHelper.tip.notifications.body')]},
    {title: t('startupHelper.tip.watchedPrs.title'), lines: [t('startupHelper.tip.watchedPrs.body')]},
    {title: t('startupHelper.tip.quickOpen.title'), lines: [t('startupHelper.tip.quickOpen.body')]},
    {title: t('startupHelper.tip.markdownPreview.title'), lines: [t('startupHelper.tip.markdownPreview.body')]},
    {title: t('common.rsyncLargeFiles'), lines: [t('startupHelper.tip.largeUpload.body')]},
  ];
}

function readStartupHelperIndex(count) {
  const parsed = Number(storageGet(startupHelperIndexStorageKey, '0'));
  if (!Number.isFinite(parsed) || count <= 0) return 0;
  return Math.max(0, Math.floor(parsed)) % count;
}

function writeStartupHelperIndex(index) {
  storageSet(startupHelperIndexStorageKey, Math.max(0, Math.floor(Number(index) || 0)));
}

function startupHelperWrappedIndex(index, count) {
  if (!Number.isFinite(Number(index)) || count <= 0) return 0;
  return ((Math.floor(Number(index)) % count) + count) % count;
}

function startupHelperNavigationGroup(index, total, showRelativeTip) {
  const group = document.createElement('span');
  group.className = 'startup-helper-nav';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', t('startupHelper.navigation'));
  group.append(
    makeButton({
      label: '<',
      className: 'startup-helper-nav-button',
      title: t('startupHelper.action.previous'),
      ariaLabel: t('startupHelper.action.previous'),
      onClick: event => {
        event.stopPropagation();
        showRelativeTip(-1);
      },
    }),
    makeButton({
      label: '>',
      className: 'startup-helper-nav-button',
      title: t('startupHelper.action.next'),
      ariaLabel: t('startupHelper.action.next'),
      onClick: event => {
        event.stopPropagation();
        showRelativeTip(1);
      },
    }),
  );
  return group;
}

function startupHelperPromptAction(title) {
  const text = String(title || '').trim();
  if (!text) return t('startupHelper.defaultAction');
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function startupHelperPromptTitle(index, total, tip) {
  return t('startupHelper.titleTemplate', {
    index: index + 1,
    total,
    action: startupHelperPromptAction(tip?.title),
  });
}

function closeStartupHelperToast(node) {
  removeAttentionAlert(Number(node?.dataset?.alertId || 0));
}

function showStartupHelperTip(options = {}) {
  if (readOnlyMode || !startupHelpersEnabled) return null;
  const tips = startupHelperCatalog();
  if (!tips.length) return null;
  const index = readStartupHelperIndex(tips.length);
  const tip = tips[index];
  writeStartupHelperIndex((index + 1) % tips.length);
  let node = null;
  const showRelativeTip = delta => {
    closeStartupHelperToast(node);
    writeStartupHelperIndex(startupHelperWrappedIndex(index + delta, tips.length));
    showStartupHelperTip({manual: true});
  };
  const navAction = startupHelperNavigationGroup(index, tips.length, showRelativeTip);
  const offAction = makeButton({
    label: t('startupHelper.action.offForever'),
    onClick: event => {
      event.stopPropagation();
      startupHelpersEnabled = false;
      closeStartupHelperToast(node);
      saveSettingsPatch(settingPatch('general.startup_tips', false))
        .then(() => { showLayoutStatus(t('startupHelper.status.disabled')); })
        .catch(error => { statusErr(localizedHtml('status.settingsSaveFailed', {error: userMessageText(error, t('common.requestFailed'))})); refreshSettings({force: true}); });
    },
  });
  node = emitNotification('startupTip', {
    title: startupHelperPromptTitle(index, tips.length, tip), lines: tip.lines,
    className: 'attention-alert toast startup-helper-toast',
    actions: [navAction, offAction],
    countdownMs: 45000,
    coalesceKey: 'startup-tip',
  }).inApp;
  if (node) node.dataset.toastKind = 'startup-helper';
  return node;
}

function scheduleStartupHelperTip() {
  if (readOnlyMode || !startupHelpersEnabled) return;
  if (location.protocol === 'file:') return;
  window.setTimeout(() => {
    showStartupHelperTip();
  }, 1400);
}

function displayToastContainer(session) {
  const sessionContainer = session ? document.getElementById(`panel-toasts-${session}`) : null;
  if (sessionContainer && sessionContainer.isConnected !== false) return sessionContainer;
  const candidates = [focusedPanelItem, ...activeSessions];
  for (const item of candidates) {
    const node = item ? document.getElementById(`panel-toasts-${item}`) : null;
    if (node && node.isConnected !== false) return node;
  }
  return document.querySelector('.panel-toast-stack') || attentionAlerts;
}

function notificationTargetIsFocused(item) {
  const target = String(item || '').trim();
  if (!target || document.visibilityState !== 'visible' || !itemIsActivePaneTab(target)) return false;
  // A status render can briefly blur xterm even though the user remains on this pane. The shared
  // logical active item survives that DOM churn, so notifications about the pane being viewed are
  // already acknowledged and must not appear inside that same pane.
  return focusedPanelItem === target || focusedTerminal === target;
}

function compactNotificationTitle(scope, message, options = {}) {
  const suffix = String(message || '').trim();
  const label = String(scope || '').trim();
  const product = t('app.documentTitle');
  if (options.inApp === true) return suffix || label;
  if (!label) return suffix ? `${product} ${suffix}` : product;
  return suffix ? `${product}[${label}] ${suffix}` : `${product}[${label}]`;
}

function sessionNotificationScope(session) {
  const label = sessionLabel(session);
  const desc = sessionTabDescription(session, transcriptMetadataState.payload.sessions?.[session]);
  return desc ? `${label} ${desc}` : label;
}

function sessionNotificationTitle(session, state, options = {}) {
  return compactNotificationTitle(sessionNotificationScope(session), state?.label || '', options);
}

function hostNotificationTitle(message, options = {}) {
  return compactNotificationTitle(serverHostname, message, options);
}

function attentionToastAgent(session, state) {
  const agent = state?.attentionAgent;
  if (agentWindowIsAttentionState(agent?.state)) {
    return {agent, item: state?.attentionAgentItem || null};
  }
  const info = transcriptMetadataState.payload.sessions?.[session];
  const summary = typeof sessionAgentWindowStatusSummary === 'function'
    ? sessionAgentWindowStatusSummary(session, info, autoApproveStates.get(session))
    : null;
  return agentWindowIsAttentionState(summary?.agent?.state) ? summary : null;
}

function attentionToastReason(state, agent) {
  const reason = String(state?.reason || '').trim();
  const label = String(agent?.window_label || agent?.window || '').trim();
  const prefix = label ? `${label}:` : '';
  return prefix && reason.startsWith(prefix) ? reason.slice(prefix.length).trim() : reason;
}

function attentionToastTitle(session, state) {
  const attention = attentionToastAgent(session, state);
  const agent = attention?.agent;
  const windowLabel = String(agent?.window_label || agent?.window || '').trim();
  return windowLabel ? `[${sessionLabel(session)}] ${windowLabel}: ${state?.label || ''}` : sessionNotificationTitle(session, state, {inApp: true});
}

async function focusAgentToastTarget(session, agent) {
  await selectSession(session, {userInitiated: true});
  const windowIndex = agentWindowIndex(agent);
  if (windowIndex === null) return;
  activateTmuxWindowFromUserAction(session, windowIndex, t('terminal.window.title', {name: windowIndex}));
}

function agentToastTargetLine(session, agent, options = {}) {
  const reason = String(options.reason || '').trim();
  if (!agent || typeof tmuxWindowButtonHtml !== 'function' || typeof tmuxPaneTabTokenHtml !== 'function') return reason;
  const visibleName = String(agent.window_label || agentWindowCanonicalLabel(agent.window_index ?? agent.window, agent.kind, agent.kind)).trim();
  if (!visibleName) return reason;
  return {
    text: reason,
    render: line => {
      line.classList.add('toast-line--attention');
      const marker = document.createElement('span');
      marker.className = 'attention-toast-controls';
      const info = transcriptMetadataState.payload.sessions?.[session];
      const auto = autoApproveStates.get(session)?.enabled === true;
      const status = options.state || sessionState(session, info);
      const tabHtml = tmuxPaneTabTokenHtml(session, {
        tag: 'span',
        action: false,
        active: true,
        info,
        state: status,
        auto,
        classes: ['attention-toast-session-tab'],
      });
      const windowHtml = tmuxWindowButtonHtml({
        tag: 'span',
        visibleName,
        showNumberLabel: false,
        active: true,
        ariaPressed: false,
        attrs: ['role="img"'],
        classes: ['attention-toast-agent-button'],
        agentStatus: agent,
        agentKey: agent.kind,
        session,
        activityAnimate: false,
        activityIconHtml: agentWindowActivityIconHtml(agent.kind, agent.state, agentWindowIdleSeconds(agent), {
          ...agentWindowActivityOptionsForStatus(agent, session),
          item: options.item || undefined,
          animate: false,
          statusBeforeAgent: true,
        }),
      });
      marker.innerHTML = `${tabHtml}${windowHtml}`;
      const text = document.createElement('span');
      text.className = 'attention-toast-reason';
      text.textContent = reason;
      line.append(marker, text);
    },
  };
}

function attentionToastLine(session, state) {
  const attention = attentionToastAgent(session, state);
  return agentToastTargetLine(session, attention?.agent, {
    reason: attentionToastReason(state, attention?.agent),
    item: attention?.item,
  });
}

function workingAgentTransitionNotificationTarget(agentKey, tone, options = {}) {
  const kind = typeof agentWindowKind === 'function' ? agentWindowKind(agentKey) : String(agentKey || '').trim().toLowerCase();
  const state = tone === 'attention' ? STATE_KEY.needsInput : STATE_KEY.idle;
  return {
    ...options,
    kind,
    state,
    window_index: options.window_index ?? options.windowIndex ?? options.window,
    window_label: options.window_label || options.windowLabel || '',
  };
}

function showAttentionAlert(session, state) {
  const node = emitNotification('sessionAttention', {
    session,
    title: attentionToastTitle(session, state),
    lines: attentionToastLine(session, state),
    body: state.reason || state.label || '',
    systemTitle: sessionNotificationTitle(session, state),
    systemTag: `yomux:session:${session}:state:${stateSignature(state)}`,
    coalesceKey: `session-attention:${session}`,
    system: false,
    onClick: () => {
      dismissSessionToasts(session);
      void focusAgentToastTarget(session, attentionToastAgent(session, state)?.agent);
    },
  }).inApp;
  if (node) {
    node.dataset.toastSession = session;
    node.dataset.toastKind = 'attention';
  }
}

function dismissNotificationsForTarget(item, options = {}) {
  const target = String(item || '').trim();
  if (!target) return;
  const kind = String(options.kind || '');
  for (const [id, record] of toastRecords.entries()) {
    const node = record.node;
    if (node.dataset.toastTargetItem !== target && node.dataset.toastSession !== target) continue;
    if (!kind || node.dataset.toastKind === kind) removeAttentionAlert(id);
  }
  const notifications = browserNotificationsByTarget.get(target);
  if (notifications) {
    for (const notification of [...notifications]) notification.close?.();
    browserNotificationsByTarget.delete(target);
  }
}

// Opening a notification's target is an acknowledgement, not merely a visual dismissal.  Producers
// own their durable cursor/state update; this shared hook keeps every route into that target aligned.
function acknowledgeNotificationTarget(item) {
  if (String(item || '').trim() === chatItemId && typeof chatAcknowledge === 'function') {
    void chatAcknowledge();
  }
}

function dismissSessionToasts(session, options = {}) {
  dismissNotificationsForTarget(session, options);
}

function dismissAttentionAlertsForSession(session) {
  dismissSessionToasts(session, {kind: 'attention'});
}

function attentionAlreadyVisible(session) {
  return notificationTargetIsFocused(session);
}

function removeAttentionAlert(id) {
  const node = toastRecords.get(id)?.node || null;
  clearToastRemovalTimer(id);
  node?.remove();
  toastRecords.delete(id);
  if (!attentionAlerts?.children?.length) updateNotificationStackGeometry();
}

function sendTestNotification(options = {}) {
  const inApp = options.inApp === true || (options.inApp === undefined && notificationDeliveryEnabled('inApp'));
  const system = options.system === true || (options.system === undefined && notificationDeliveryEnabled('system'));
  try {
    emitNotification('notificationTest', {
      title: hostNotificationTitle(t('notify.testToastTitle'), {inApp: true}),
      body: t('notify.testBody'), systemTitle: t('notify.testTitle', {host: serverHostname}),
      systemBody: t('notify.browserTestBody'), coalesceKey: 'notification-test', inApp, system,
    });
    postEvent(null, 'notification_test_sent', 'notification test sent', {hostname: serverHostname});
  } catch (error) {
    statusErr(localizedHtml('status.notificationFailed', {error}));
    postEvent(null, 'notification_error', `notification test failed: ${error}`, {hostname: serverHostname});
  }
}

function eventMessageForState(session, state) {
  return `${sessionLabel(session)} ${state.label}: ${state.reason}`;
}

function stateSignature(state) {
  return `${state.key}:${state.reason || ''}`;
}

function trackSessionStateChanges(sessionNames = sessions) {
  const pendingItems = [];
  for (const session of sessionNames.filter(isTmuxSession)) {
    const state = sessionState(session, transcriptMetadataState.payload.sessions?.[session]);
    const record = sessionStatusRecord(session, true);
    const previous = record?.state || null;
    const signature = stateSignature(state);
    record.pendingEventStateChanges ||= [];
    record.state = {key: state.key, reason: state.reason, signature};
    if (stateTrackingReady && previous != null && previous.signature !== signature) {
      record.pendingEventStateChanges.push({
        event: {
          session,
          type: 'state_changed',
          message: eventMessageForState(session, state),
          details: {
            from: previous.key,
            from_reason: previous.reason,
            to: state.key,
            reason: state.reason,
          },
        },
        inFlight: false,
      });
    }
    for (const pending of record.pendingEventStateChanges) {
      if (pending.inFlight) continue;
      pending.inFlight = true;
      pendingItems.push({record, pending});
    }
  }
  stateTrackingReady = true;
  if (!pendingItems.length) return Promise.resolve(false);
  return postEventBatch(pendingItems.map(item => item.pending.event)).then(accepted => {
    for (const {record, pending} of pendingItems) {
      const index = record.pendingEventStateChanges.indexOf(pending);
      if (index < 0) continue;
      if (accepted.has(pending.event)) record.pendingEventStateChanges.splice(index, 1);
      else pending.inFlight = false;
    }
    return pendingItems.every(({pending}) => accepted.has(pending.event));
  });
}

const workingAgentTransitionNotificationDescriptors = Object.freeze({
  attention: Object.freeze({settingPath: 'notifications.notify_working_attention', defaultEnabled: true, copyKey: 'attention'}),
  cooldown: Object.freeze({settingPath: 'notifications.notify_working_done', defaultEnabled: false, copyKey: 'done'}),
});
const workingAgentTransitionNotificationConfirmMs = 5000;

function workingAgentTransitionNotificationDescriptor(tone) {
  return workingAgentTransitionNotificationDescriptors[tone] || null;
}

function workingAgentTransitionNotificationEnabled(tone) {
  const descriptor = workingAgentTransitionNotificationDescriptor(tone);
  return descriptor ? boolSetting(descriptor.settingPath, descriptor.defaultEnabled) : false;
}

function workingAgentTransitionNotificationPendingMap(session, create = false) {
  return sessionStatusRecord(session, create)?.workingAgentTransitionNotificationPending || null;
}

function clearWorkingAgentTransitionNotificationPending(session, key) {
  const pendingMap = workingAgentTransitionNotificationPendingMap(session);
  const pending = pendingMap?.get(key);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingMap.delete(key);
  return true;
}

function clearWorkingAgentTransitionNotificationSession(session) {
  const record = sessionStatusRecord(session);
  if (!record) return;
  for (const pending of record.workingAgentTransitionNotificationPending.values()) clearTimeout(pending.timer);
  record.workingAgentTransitionNotificationPending.clear();
  record.workingAgentNotificationTones.clear();
}

function confirmWorkingAgentTransitionNotification(key, pending) {
  const session = pending.session;
  const record = sessionStatusRecord(session);
  if (record?.workingAgentTransitionNotificationPending.get(key) !== pending) return false;
  record.workingAgentTransitionNotificationPending.delete(key);
  if (record.workingAgentNotificationTones.get(key) !== pending.tone) return false;
  return maybeNotifyWorkingAgentTransition(pending.session, pending.kind, pending.tone, pending.options);
}

function scheduleWorkingAgentTransitionNotification(session, kind, key, tone, options = {}) {
  const pendingMap = workingAgentTransitionNotificationPendingMap(session, true);
  if (!pendingMap) return false;
  if (!workingAgentTransitionNotificationEnabled(tone) || !notificationDeliveryEnabled()) {
    clearWorkingAgentTransitionNotificationPending(session, key);
    return false;
  }
  const existing = pendingMap.get(key);
  if (existing?.tone === tone) return false;
  clearWorkingAgentTransitionNotificationPending(session, key);
  const pending = {session, kind, tone, options: {...options}, timer: 0};
  pending.timer = setTimeout(
    () => confirmWorkingAgentTransitionNotification(key, pending),
    workingAgentTransitionNotificationConfirmMs,
  );
  pendingMap.set(key, pending);
  return true;
}

function rekeyWorkingAgentTransitionNotificationSession(replacements) {
  for (const [oldSession, newSession] of replacements) {
    const record = sessionStatusRecord(oldSession);
    if (!record) continue;
    for (const pending of record.workingAgentTransitionNotificationPending.values()) pending.session = newSession;
  }
}

function maybeNotifyWorkingAgentTransition(session, agentKey, tone, options = {}) {
  const descriptor = workingAgentTransitionNotificationDescriptor(tone);
  if (!session || !descriptor || !workingAgentTransitionNotificationEnabled(tone) || !notificationDeliveryEnabled()) return false;
  const marker = tone === 'attention'
    ? String(options.attentionKey || options.attentionSignature || '').trim()
    : String(options.stoppedAt || '').trim();
  if (!marker) return false;
  const target = workingAgentTransitionNotificationTarget(agentKey, tone, options);
  const targetKey = typeof agentWindowActivityTransitionKey === 'function'
    ? agentWindowActivityTransitionKey(agentKey, {...target, session: ''})
    : `${target.window_index ?? target.window ?? ''}:${agentKey}`;
  const key = `agent-window-transition:${targetKey}:${tone}:${marker}`;
  const coalesceKey = workingAgentTransitionNotificationCoalesceKey(session);
  const now = Date.now();
  if (notificationTargetIsFocused(session)) {
    recordSessionNotificationSent(session, key, now);
    dismissNotificationsForTarget(session);
    postEvent(session, 'agent_window_transition_notification_suppressed_visible', 'Notification suppressed because the session is visible', {agent: target.kind, tone});
    return false;
  }
  const throttleMs = Math.max(0, numberSetting('notifications.throttle_seconds', 60)) * 1000;
  const lastSent = sessionNotificationLastSentAt(session, key);
  if (now - lastSent < throttleMs) return false;
  recordSessionNotificationSent(session, key, now);
  const kind = typeof agentWindowKind === 'function' ? agentWindowKind(agentKey) : '';
  const agent = kind ? agentLabel(kind) : t('common.agentLabel');
  const title = t(`notify.working.${descriptor.copyKey}.title`);
  const body = t(`notify.working.${descriptor.copyKey}.body`, {agent, session: sessionLabel(session)});
  if (notificationDeliveryEnabled('inApp')) {
    const lifecycleKeys = [
      attentionNotificationLifecycleKey(options.acknowledgementKey),
      agentTransitionNotificationLifecycleKey(session, options.transitionKey),
    ];
    const node = emitNotification(tone === 'attention' ? 'agentAttention' : 'agentDone', {
      session, title, lines: agentToastTargetLine(session, target, {reason: body}), body,
      systemTitle: title, systemTag: `yomux:${coalesceKey}`, renotify: true,
      coalesceKey,
      lifecycleKeys,
      onClick: () => {
        dismissSessionToasts(session);
        void focusAgentToastTarget(session, target);
      },
      system: false,
    }).inApp;
    if (node) {
      node.dataset.toastSession = session;
      node.dataset.toastKind = 'working-agent-transition';
    }
  }
  postEvent(session, 'agent_window_transition_notification', body, {agent: kind, tone});
  if (!notificationDeliveryEnabled('system') || !('Notification' in window) || Notification.permission !== 'granted') return true;
  try {
    emitNotification(tone === 'attention' ? 'agentAttention' : 'agentDone', {
      session, title, body, systemTitle: title, systemTag: `yomux:${coalesceKey}`, renotify: true, inApp: false,
      lifecycleKeys: [
        attentionNotificationLifecycleKey(options.acknowledgementKey),
        agentTransitionNotificationLifecycleKey(session, options.transitionKey),
      ],
    });
    postEvent(session, 'notification_sent', body, {agent: kind, tone});
  } catch (error) {
    postEvent(session, 'notification_error', `notification failed: ${error}`, {agent: kind, tone});
  }
  return true;
}

function workingAgentNotificationTone(agent) {
  const state = String(agent?.state || '').trim();
  if (typeof agentWindowIsWorkingState === 'function' && agentWindowIsWorkingState(state)) return STATE_KEY.working;
  if (typeof agentWindowIsAttentionState === 'function' && agentWindowIsAttentionState(state)) return 'attention';
  const stoppedAt = Number(agent?.working_stopped_ts || agent?.workingStoppedTs || 0);
  return Number.isFinite(stoppedAt) && stoppedAt > 0 ? 'cooldown' : '';
}

function workingAgentFinishedRecently(agent, nowSeconds = Date.now() / 1000) {
  const stoppedAt = Number(agent?.working_stopped_ts || agent?.workingStoppedTs || 0);
  if (!Number.isFinite(stoppedAt) || stoppedAt <= 0) return false;
  const freshnessSeconds = Math.max(1, Number(workflowTransitionGlowSeconds) || 0);
  return nowSeconds >= stoppedAt && nowSeconds - stoppedAt <= freshnessSeconds;
}

function workingAgentTransitionSnapshot(session, agent) {
  const kind = typeof agentWindowKind === 'function' ? agentWindowKind(agent?.kind) : '';
  if (!session || !kind || typeof agentWindowActivityTransitionKey !== 'function') return null;
  const options = typeof agentWindowActivityOptionsForStatus === 'function'
    ? agentWindowActivityOptionsForStatus(agent, session, {scheduleRefresh: false})
    : {...agent, session};
  const key = agentWindowActivityTransitionKey(kind, {...options, session: ''});
  if (!key) return null;
  const tone = workingAgentNotificationTone(agent);
  const toneMap = sessionStatusRecord(session, true)?.workingAgentNotificationTones;
  return {agent, kind, options, key, tone, previousTone: toneMap?.get(key) || ''};
}

// Notifications are driven by one authoritative auto-approve payload, never by a surface renderer.
// A hidden tab, a rebuilt Info Bar, or a late popover must not change whether a live green->red/yellow
// transition notifies the user. Both exit tones share one confirmation timer so detector flicker and
// auto-approve turnarounds return to working without producing a false popup.
function reconcileWorkingAgentTransitionNotifications(session, payload = {}) {
  if (!session || typeof agentWindowActivityTransitionKey !== 'function') return 0;
  const record = sessionStatusRecord(session, true);
  const toneMap = record?.workingAgentNotificationTones;
  const pendingMap = record?.workingAgentTransitionNotificationPending;
  if (!toneMap || !pendingMap) return 0;
  const rows = typeof sessionAgentWindowStatusPayloads === 'function'
    ? sessionAgentWindowStatusPayloads(session, transcriptMetadataState.payload.sessions?.[session], payload)
    : typeof agentWindowPayloadRows === 'function'
      ? agentWindowPayloadRows(payload.agent_windows)
      : [];
  const nextKeys = new Set();
  let notified = 0;
  for (const agent of rows) {
    const transition = workingAgentTransitionSnapshot(session, agent);
    if (!transition) continue;
    const {kind, options, key, tone, previousTone} = transition;
    nextKeys.add(key);
    if (tone === STATE_KEY.working) {
      dismissNotificationsForLifecycleKeys([agentTransitionNotificationLifecycleKey(session, key)]);
    }
    const shouldNotify = (previousTone === STATE_KEY.working && (tone === 'attention' || tone === 'cooldown'))
      // `working_stopped_ts` is written by the server only after it observes working->idle. Use that
      // durable transition proof when a browser refresh missed its transient green snapshot.
      || (tone === 'cooldown' && previousTone === '' && workingAgentFinishedRecently(agent));
    if (shouldNotify) {
      const acknowledgementKey = typeof agentWindowActivityAcknowledgementKey === 'function'
        ? agentWindowActivityAcknowledgementKey(
            kind,
            tone === 'attention' ? agent.state : 'cooldown',
            options,
            tone === 'attention' ? (options.attention_signature || options.screen_text) : Number(options.working_stopped_ts || 0),
          )
        : '';
      notified += Number(scheduleWorkingAgentTransitionNotification(session, kind, key, tone, {
        ...agent,
        ...options,
        acknowledgementKey,
        attentionKey: acknowledgementKey,
        transitionKey: key,
        attentionSignature: options.attention_signature || options.screen_text,
        stoppedAt: Number(options.working_stopped_ts || 0),
      }));
    } else if (pendingMap.get(key)?.tone !== tone) {
      clearWorkingAgentTransitionNotificationPending(session, key);
    }
    toneMap.set(key, tone);
  }
  for (const key of toneMap.keys()) {
    if (nextKeys.has(key)) continue;
    toneMap.delete(key);
    clearWorkingAgentTransitionNotificationPending(session, key);
  }
  return notified;
}

// a stable snapshot of the watched-PR status dimensions we diff for notifications.
function watchedPrStatusSnapshot(pr) {
  return {
    merged: pullRequestIsMerged(pr),
    ci: pullRequestCiState(pr),
    review: pullRequestReviewDecision(pr),
  };
}

// Pure transition detector: which notifiable transitions fired between two status snapshots. Merged
// (→ merged), CI flipped into failing, review decision changed. No previous snapshot → no transition
// (first sighting only records a baseline, so a load with already-merged/failing PRs does not storm).
function watchedPrTransitionKeys(prev, next) {
  const keys = [];
  if (!prev || !next) return keys;
  if (!prev.merged && next.merged) keys.push('pr-merged');
  if (prev.ci !== 'failing' && next.ci === 'failing') keys.push('pr-ci-failing');
  if (prev.review !== next.review && next.review) keys.push('pr-review');
  return keys;
}

// Diff each watched PR's new status against the last-seen one and notify on a transition.
function notifyWatchedPrTransitions(prs) {
  for (const pr of Array.isArray(prs) ? prs : []) {
    const ref = String(pr?.ref || (pr?.number ? `#${pr.number}` : ''));
    if (!ref) continue;
    const next = watchedPrStatusSnapshot(pr);
    const record = watchedPrRecord(ref, true);
    const prev = record.lastStatus;
    record.lastStatus = next;
    for (const key of watchedPrTransitionKeys(prev, next)) {
      let message;
      if (key === 'pr-merged') message = t('notify.pr.merged', {ref});
      else if (key === 'pr-ci-failing') message = t('notify.pr.ciFailing', {ref});
      else message = t('notify.pr.review', {ref, decision: pullRequestApprovalLabel(next.review) || next.review});
      maybeNotifyWatchedPr(ref, key, message, pr.url);
    }
  }
}

// Fire a watched-PR transition through the shared notification channel: an in-page toast (clicks open
// the PR) + a browser Notification, gated by notificationsEnabled + notify_transitions, deduped and
// throttled by notifications.throttle_seconds via the bounded watched-PR record owner.
function maybeNotifyWatchedPr(ref, key, message, url) {
  if (!notificationDeliveryEnabled()) return;
  if (!shouldNotifyTransitionKey(key)) return;
  const signature = `watched-pr:${ref}:${key}`;
  const now = Date.now();
  const throttleMs = Math.max(0, (Number(initialSetting('notifications.throttle_seconds', 60)) || 0) * 1000);
  const record = watchedPrRecord(ref, true);
  const lastSent = record.notificationLastSent.get(key) || 0;
  if (now - lastSent < throttleMs) return;
  setLimitedMapEntry(record.notificationLastSent, key, now, notificationLastSentLimit);
  if (notificationDeliveryEnabled('inApp')) emitNotification('watchedPullRequest', {title: message, lines: [ref], body: ref, url, coalesceKey: signature, onClick: () => { try { window.open(url, '_blank', 'noopener,noreferrer'); } catch (_) {} }, system: false});
  postEvent(null, 'watched_pr_alert', message, {ref, transition: key});
  if (!notificationDeliveryEnabled('system') || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    emitNotification('watchedPullRequest', {title: message, body: ref, systemTitle: hostNotificationTitle(message), systemTag: signature, renotify: true, url, inApp: false});
    postEvent(null, 'watched_pr_notification', message, {ref, transition: key});
  } catch (error) {
    postEvent(null, 'watched_pr_notification_error', `notification failed: ${error}`, {ref, transition: key});
  }
}

function updateTopbarMetrics() {
  if (!topbar) return;
  const height = Math.ceil(topbar.getBoundingClientRect().height || 38);
  document.documentElement?.style?.setProperty('--topbar-height', `${height}px`);
  updateNotificationStackGeometry();
  scheduleTopbarActionCapacity();
}

function scheduleTopbarMetricsUpdate() {
  requestAnimationFrame(updateTopbarMetrics);
}

function bindTopbarMetrics() {
  updateTopbarMetrics();
  if (topbarResizeObserver || !topbar || !window.ResizeObserver) return;
  topbarResizeObserver = new ResizeObserver(updateTopbarMetrics);
  topbarResizeObserver.observe(topbar);
}

function flushScheduledTabStripOverflowChecks() {
  const strips = Array.from(tabStripOverflowCheckSet);
  tabStripOverflowCheckSet.clear();
  tabStripOverflowCheckFrame = null;
  for (const strip of strips) {
    if (!strip?.isConnected) continue;
    strip.classList.toggle('tabs-overflowing', strip.scrollWidth > strip.clientWidth + 1);
  }
}

function scheduleTabStripOverflowCheck(strip) {
  if (!strip) return;
  if (strip === sessionButtons || strip.classList?.contains('pane-tabs')) {
    strip.classList.remove('tabs-overflowing');
    scheduleTopbarMetricsUpdate();
    return;
  }
  strip.classList.remove('tabs-overflowing');
  tabStripOverflowCheckSet.add(strip);
  if (tabStripOverflowCheckFrame) return;
  tabStripOverflowCheckFrame = requestAnimationFrame(flushScheduledTabStripOverflowChecks);
}

function scheduleAllTabStripOverflowChecks() {
  scheduleTabStripOverflowCheck(sessionButtons);
  for (const strip of document.querySelectorAll('.pane-tabs')) {
    scheduleTabStripOverflowCheck(strip);
  }
}

function normalizedSessionOrder(nextSessions) {
  if (!Array.isArray(nextSessions)) return null;
  const next = [];
  for (const session of nextSessions) {
    if (typeof session === 'string' && session && !next.includes(session)) next.push(session);
  }
  return next;
}

function setSessionOrder(next) {
  const authoritative = normalizedSessionOrder(next) || [];
  sessions = sessionOrderIncludingPending(authoritative);
  visibleSessions = sessions.slice(0, maxSessionTabs);
  syncFileLayoutItems();
}

function updateSessionList(nextSessions, options = {}) {
  const next = normalizedSessionOrder(nextSessions);
  if (!next) return false;
  pruneExpiredPendingTmuxSessions();
  if (options.clearConfirmedPending === true) clearConfirmedPendingTmuxSessions(next);
  const effectiveNext = sessionOrderIncludingPending(next);
  if (typeof reconcileTabberViewSessionsForRoster === 'function') reconcileTabberViewSessionsForRoster(effectiveNext);
  const changed = effectiveNext.length !== sessions.length || effectiveNext.some((session, index) => session !== sessions[index]);
  if (!changed) {
    syncFileLayoutItems();
    return false;
  }
  const removedSessions = visibleSessions.filter(session => !effectiveNext.includes(session));
  setSessionOrder(effectiveNext);
  layoutSlots = normalizeLayoutSlotsForViewport(layoutSlots, {
    preserveRemovedItems: removedSessions,
    preserveRemovedSlots: true,
  });
  reconcileEditorNav();
  activeSessions = sessionsFromLayout();
  clearFocusForInactiveLayout();
  updateActiveSessionParam();
  return true;
}

function applyLayoutSlots(nextSlots, options = {}) {
  nextSlots = normalTabberPaneLayout(nextSlots, options);
  const previousSlots = cloneLayoutSlots(layoutSlots);
  const previousActive = activeSessions.slice(), previousItems = new Set(paneItems(layoutSlots));
  const completionGeneration = Number(options.completionGeneration || runtimeState.layoutMutationSnapshot().pending) || 0;
  runtimeState.consumePendingLayoutMutation(completionGeneration);
  // A later layout mutation means the saved Fill workspace snapshot is no longer a valid restore
  // target. The fill/restore transaction explicitly opts out while it applies its own snapshot.
  if (options.preserveFilledWorkspaceLayout !== true) filledWorkspaceLayout = null;
  // detect a same-shape change (reorder/activate/move/replace) so we can skip the full
  // topbar + grid teardown. Compute the shape signature before and after the slot reassignment.
  const prevShape = layoutShapeSignature(layoutSlots);
  const activeOnlyActivation = options.activeOnlyActivation === true
    && dockviewLayoutActiveOnlySignature(nextSlots) === dockviewLayoutActiveOnlySignature(layoutSlots);
  nextSlots = activeOnlyActivation ? cloneLayoutSlots(nextSlots) : normalizeLayoutSlotsForViewport(nextSlots, {
    focusSession: options.focusSession,
    preserveMissingSidePane: options.preserveMissingSidePane === true,
    preservePlaceholderSlots: options.preservePlaceholderSlots === true,
  });
  const removalFocus = reconcileEditorNav(options.previousFocus, [], nextSlots);
  if (removalFocus) {
    options = {...options, focusSession: removalFocus, userInitiated: false};
    if (!itemInLayout(removalFocus, nextSlots) && !tabberIsAdvanced() && !tabberSidebarSinglePane) {
      storeTabberNormalSelections([removalFocus], {syncLayout: false});
      nextSlots = normalTabberLayoutSlotsForSelections([removalFocus], removalFocus, nextSlots);
    }
  }
  layoutSlots = nextSlots;
  cleanupRemovedDynamicLayoutItems(previousItems, new Set(paneItems(layoutSlots)));
  adoptNormalTabberLayoutSelections();
  activeSessions = sessionsFromLayout();
  clearFocusForInactiveLayout();
  updateActiveSessionParam();
  if (options.userInitiated === true && isTmuxSession(options.focusSession) && activeSessions.includes(options.focusSession)) {
    // Mount reconciliation paints focus once, after both layout and terminal ownership are final.
    setFocusedTerminal(options.focusSession, {
      userInitiated: true, syncFinder: false, updateChrome: false,
      acknowledgeAgentWindow: false, acknowledgePromptAttention: false,
    });
  }
  requestLayoutRender({
    previousActive,
    prevShape,
    nextShape: layoutShapeSignature(layoutSlots),
    options: {
      prune: options.prune,
      sessionButtons: options.sessionButtons,
      deferDockviewLoad: options.deferDockviewLoad,
      deferDockviewLoadAfterPaint: options.deferDockviewLoadAfterPaint,
      previousSlots,
      tabberNormalSelection: options.tabberNormalSelection === true,
      completionGeneration,
    },
    reason: 'applyLayoutSlots',
    forceFull: options.forceFull === true,
  });
  if (!dockviewLayoutActive()) {
    for (const session of activeSessions.filter(isTmuxSession)) ensureTerminalRunning(session);
  }
  // do NOT re-poll the server on a pure client-side layout change. refreshTranscripts()
  // fires 3..(3+N) network round-trips and a second full render wave gated behind their latency —
  // the bulk of the "moving a tab takes several seconds" delay. Freshness is already covered by the
  // metadata interval (50_editor_settings_runtime.js), and the session-changing mutations
  // (create/rename/kill, 70_layout_actions.js) call refreshTranscripts() at their own sites.
  const statsActivated = typeof jsDebugStatsLayoutItemsVisible === 'function'
    && !jsDebugStatsLayoutItemsVisible(previousActive)
    && jsDebugStatsLayoutItemsVisible(activeSessions);
  if (typeof syncJsDebugStatsPolling === 'function') syncJsDebugStatsPolling({pollNow: statsActivated});
  if (options.message) {
    if (options.messageKind === 'advisory') showTimedStatusNotice(options.message);
    else showLayoutStatus(options.message, options.messageKind || '');
  }
  if (options.tabberNormalSelection !== true && autoFocusCanFollowCursor() && options.focusSession && activeSessions.includes(options.focusSession)) {
    const focusGeneration = tabSwitchHighlightGeneration;
    setTimeout(() => {
      if (focusGeneration === tabSwitchHighlightGeneration && autoFocusCanFollowCursor()
          && activeSessions.includes(options.focusSession)
          && focusedPanelItem === options.focusSession) focusPanel(options.focusSession);
    }, 80);
  } else if (!options.message) {
    resetLayoutStatusSurface();
    updateStatus();
  }
  if (clientPushCanSupplyData() && typeof syncServerWatchRoots === 'function') syncServerWatchRoots();
  const previousFiles = new Set(previousActive.filter(isFileEditorItem).map(fileItemPath));
  const shownFiles = new Set(activeSessions.filter(item => previousItems.has(item) && isFileEditorItem(item)).map(fileItemPath));
  const reopenedFiles = [...shownFiles].filter(path => !previousFiles.has(path) && fileState.get(path)?.kind === 'text');
  if (reopenedFiles.length) void refreshOpenFilesIfChanged({paths: reopenedFiles, fresh: true, activated: true});
}

function cleanupRemovedDynamicLayoutItems(previousItems, nextItems) {
  if (!tabberIsAdvanced()) {
    syncFileLayoutItems();
    return;
  }
  for (const item of previousItems || []) {
    if (nextItems?.has(item) || gitDiffItemPath(item)) continue;
    retireDynamicLayoutItem(item);
  }
  syncFileLayoutItems();
}

function retireDynamicLayoutItem(item) {
  if (!dynamicVirtualLayoutItems.delete(item)) return false;
  if (panelNodes.has(item)) removePanelForItem(item);
  else tabTypeForItem(item)?.cleanup?.(item, null);
  paneViewState.delete(item);
  tabLastActivatedAt.delete(item);
  tabActivationOrder.delete(item);
  return true;
}

function layoutRenderRequest(request = {}) {
  return {
    previousActive: Array.isArray(request.previousActive) ? request.previousActive.slice() : [],
    prevShape: String(request.prevShape || ''),
    nextShape: String(request.nextShape || ''),
    options: request.options || {},
    reason: request.reason || '',
    forceFull: request.forceFull === true,
  };
}

function layoutCompletionGeneration(...values) {
  return values.reduce((highest, value) => {
    const generation = Number(value);
    return Number.isSafeInteger(generation) && generation > highest ? generation : highest;
  }, 0);
}

function completeLayoutMutationGeneration(value) {
  const generation = Number(value);
  const accepted = runtimeState.completeLayoutMutation(generation);
  const detail = {
    generation: Number.isSafeInteger(generation) ? generation : 0,
    accepted,
    reason: accepted ? 'completed' : Number.isSafeInteger(generation) ? 'already_settled' : 'invalid_generation',
  };
  window.dispatchEvent(new CustomEvent('yomux:layout-mutation-complete', {detail}));
  return detail;
}

const layoutMutationCompletionDeadlineMs = 5000;

function layoutMutationCompletionError(generation, reason) {
  const error = new Error(`layout mutation ${generation} was not completed: ${reason}`);
  error.name = 'LayoutMutationCompletionError';
  error.code = 'layout_mutation_not_completed';
  error.generation = generation;
  error.reason = reason;
  return error;
}

function waitForLayoutMutationCompletion(value, options = {}) {
  const generation = Number(value);
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    return Promise.reject(layoutMutationCompletionError(generation, 'invalid_generation'));
  }
  if (runtimeState.layoutMutationCompletedGeneration >= generation) {
    return Promise.resolve(generation);
  }
  let complete = null;
  const completion = new Promise((resolve, reject) => {
    complete = event => {
      if (Number(event?.detail?.generation || 0) < generation) return;
      if (event?.detail?.accepted === false && Number(event.detail.generation) === generation) {
        reject(layoutMutationCompletionError(generation, String(event.detail.reason || 'refused')));
        return;
      }
      resolve(generation);
    };
    window.addEventListener('yomux:layout-mutation-complete', complete);
  });
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || layoutMutationCompletionDeadlineMs);
  return promiseWithDeadline(completion, timeoutMs, `layout mutation ${generation}`).finally(() => {
    if (complete) window.removeEventListener('yomux:layout-mutation-complete', complete);
  });
}

function beginLayoutMutationCompletion(state = null) {
  if (Number.isSafeInteger(state?.completionGeneration) && state.completionGeneration > 0) {
    return state.completionGeneration;
  }
  const generation = runtimeState.beginLayoutMutation();
  if (state) state.completionGeneration = generation;
  return generation;
}

function mergePendingLayoutRender(current, next) {
  if (!current) return next;
  const options = {...current.options, ...next.options};
  if (current.options.previousSlots) options.previousSlots = current.options.previousSlots;
  if (next.options.message) options.message = next.options.message;
  if (next.options.messageKind) options.messageKind = next.options.messageKind;
  const completionGeneration = layoutCompletionGeneration(
    current.options.completionGeneration,
    next.options.completionGeneration,
  );
  if (completionGeneration > 0) options.completionGeneration = completionGeneration;
  else delete options.completionGeneration;
  return layoutRenderRequest({
    previousActive: current.previousActive,
    prevShape: current.prevShape,
    nextShape: next.nextShape || current.nextShape,
    options,
    reason: [current.reason, next.reason].filter(Boolean).join('+'),
    forceFull: current.forceFull || next.forceFull,
  });
}

function layoutRenderCanUseCheap(request) {
  return !request.forceFull
    && request.options.tabberNormalSelection !== true
    && request.prevShape === request.nextShape
    && (grid.querySelector('.drop-slot[data-slot]') || dockviewLayoutActive());
}

function performLayoutRender(request = {}) {
  const renderRequest = layoutRenderRequest(request);
  const previousActive = renderRequest.previousActive;
  if (layoutRenderCanUseCheap(renderRequest)) {
    // Cheap path: the tree shape is unchanged. Swap only the slots whose active item changed and
    // reconcile the (already keyed) tab strips — no innerHTML='', no topbar rebuild.
    syncActivePanelsInPlace(previousActive);
    // Dockview's in-place sync already refreshes its tab renderers and mounted panels. Running the
    // generic strip pass again repeats that same work during every active-tab adoption.
    if (!dockviewLayoutActive()) {
      renderPaneTabStrips();
      syncPanelVisibility(previousActive);
      renderAutoApproveButtons();
    }
    finishEditorNavFocus();
    completeLayoutMutationGeneration(renderRequest.options.completionGeneration);
    return;
  }
  if (renderRequest.options.sessionButtons !== false) renderSessionButtons();
  renderPanels(previousActive, {
    prune: renderRequest.options.prune,
    deferDockviewLoad: renderRequest.options.deferDockviewLoad,
    deferDockviewLoadAfterPaint: renderRequest.options.deferDockviewLoadAfterPaint,
    previousSlots: renderRequest.options.previousSlots,
    tabberNormalSelection: renderRequest.options.tabberNormalSelection === true,
    completionGeneration: renderRequest.options.completionGeneration,
  });
}

function requestLayoutRender(request = {}) {
  const renderRequest = layoutRenderRequest(request);
  if (dragState.item != null || pendingLayoutRenderFrame) {
    pendingLayoutRender = mergePendingLayoutRender(pendingLayoutRender, renderRequest);
    return;
  }
  performLayoutRender(renderRequest);
}

function flushPendingLayoutRender(reason = 'drag-flush') {
  if (!pendingLayoutRender || pendingLayoutRenderFrame) return;
  const flush = () => {
    pendingLayoutRenderFrame = 0;
    const renderRequest = pendingLayoutRender;
    pendingLayoutRender = null;
    if (renderRequest) requestLayoutRender({...renderRequest, reason});
  };
  if (typeof requestAnimationFrame !== 'function') {
    flush();
    return;
  }
  pendingLayoutRenderFrame = requestAnimationFrame(flush);
}

function updateActiveSessionParam() {
  if (bootstrap.guestWorkspace) return updateShareWorkspaceURL();
  const params = new URLSearchParams(location.search);
  params.delete('active');
  params.delete('sessions');
  params.delete('layout');
  params.delete('tabs');
  params.delete('finder');
  params.delete('state');
  const queryParts = [];
  const inactiveItems = inactiveTabItems();
  if (activeSessions.length || inactiveItems.length) {
    if (activeSessions.length) {
      queryParts.push(`sessions=${activeSessions.map(readableItemParam).join(',')}`);
    }
    queryParts.push(`layout=${layoutParamValue(layoutSlots)}`);
    const tabs = layoutTabsParamValue(layoutSlots);
    if (tabs) queryParts.push(`tabs=${tabs}`);
    const state = layoutUrlStateParamValue();
    if (state) queryParts.push(`state=${state}`);
  }
  const remaining = params.toString();
  if (remaining) queryParts.push(remaining);
  const query = queryParts.join('&');
  const nextUrl = `${location.pathname}${query ? `?${query}` : ''}${location.hash}`;
  history.replaceState(null, '', nextUrl);
  return nextUrl;
}

function syncInitialLayoutUrl() {
  migrateTabberRelativeDates();
  schedulePendingLayoutUrlStateApply();
  restoreLayoutUrlTabHistory();
  updateActiveSessionParam();
}
