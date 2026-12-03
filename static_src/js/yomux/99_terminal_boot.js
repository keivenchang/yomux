const tmuxStatusModes = new Map();

// Mobile terminal apps conventionally supplement, rather than replace, the OS keyboard with a
// movable smart-key palette. Keep its state per session and pass every byte through the normal
// xterm transport so shares, tmux-window tracking, attention acknowledgement, and metrics stay unified.
const terminalMobileAccessoryStates = new Map();
const terminalMobileAccessoryKeyPresses = new Map();
const terminalMobileAccessorySuppressedClicks = new Map();
const terminalMobileAccessoryPaneObservers = new Map();
const terminalMobileAccessoryModifierTapTimes = new Map();
let terminalMobileAccessoryResizeInstalled = false;
let terminalMobileAccessorySurfaceObserver = null;
// Clipboard reads must start while a touch still has browser user activation.  The shared
// terminal context menu opens after the long-press delay, when Safari may reject a new read.
// Keep only availability (never clipboard contents) so that menu can truthfully offer Paste.
const terminalClipboardProbeTtlMs = 10_000;
let terminalClipboardProbe = {available: false, expiresAt: 0, promise: null};

function terminalClipboardPasteAvailable() {
  return terminalClipboardProbe.available === true && Date.now() < terminalClipboardProbe.expiresAt;
}

function primeTerminalClipboardAvailability() {
  if (terminalClipboardProbe.promise) return terminalClipboardProbe.promise;
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard) return Promise.resolve(false);
  const probe = (async () => {
    if (typeof clipboard.read === 'function') {
      try {
        const items = await clipboard.read();
        return (items || []).some(item => (item.types || []).some(type => String(type).startsWith('image/') || type === 'text/plain'));
      } catch (_) {
        // Some Safari builds expose read() but grant text-only readText() permission instead.
      }
    }
    if (typeof clipboard.readText === 'function') {
      try {
        return Boolean(await clipboard.readText());
      } catch (_) {
        // A denied probe simply omits Paste from this long-press menu.
      }
    }
    return false;
  })()
    .then(available => {
      terminalClipboardProbe = {available, expiresAt: Date.now() + terminalClipboardProbeTtlMs, promise: null};
      return available;
    });
  terminalClipboardProbe = {...terminalClipboardProbe, promise: probe};
  return probe;
}

const terminalMobileAccessoryKeyDefs = Object.freeze([
  {action: 'escape', label: 'Esc', ariaLabel: 'Esc', data: '\x1b'},
  {action: 'ctrl', label: 'Ctrl', ariaLabel: 'Ctrl', modifier: 'ctrl'},
  {action: 'alt', macLabel: '⌥', pcLabel: 'Alt', macAriaLabel: 'Option / Alt', pcAriaLabel: 'Alt', modifier: 'alt'},
  {action: 'shift', label: 'Shift', ariaLabel: 'Shift', modifier: 'shift'},
  {action: 'cmd', macLabel: '⌘', pcLabel: '⊞', macAriaLabel: 'Command / Meta', pcAriaLabel: 'Windows / Super / Meta', modifier: 'cmd'},
  {action: 'interrupt', label: '^C', ariaLabel: 'Ctrl-C', data: '\x03', className: 'mobile-terminal-key--interrupt'},
  {action: 'tmux-prefix', label: '^B', ariaLabel: 'Ctrl-B (tmux prefix)', data: '\x02'},
  {action: 'tab', label: 'Tab', ariaLabel: 'Tab', data: '\t'},
  {action: 'copy', macLabel: '⌘C', pcLabel: 'Ctrl+C', ariaLabelKey: 'common.copy', macAriaLabelSuffix: 'Command-C', pcAriaLabelSuffix: 'Ctrl-C'},
  {action: 'command-v', macLabel: '⌘V', pcLabel: 'Ctrl+V', macAriaLabel: 'Command-V', pcAriaLabel: 'Ctrl-V'},
  {action: 'tmux-scroll-up', label: 'Pg↑', ariaLabel: 'Scroll tmux up'},
  {action: 'tmux-scroll-down', label: 'Pg↓', ariaLabel: 'Scroll tmux down'},
  {action: 'upload', label: '↑', ariaLabelKey: 'pref.section.uploads'},
  {action: 'backspace', label: '⌫', ariaLabel: 'Backspace', data: '\x7f'},
  {action: 'arrow-left', label: '←', ariaLabel: 'Left arrow'},
  {action: 'arrow-down', label: '↓', ariaLabel: 'Down arrow'},
  {action: 'arrow-up', label: '↑', ariaLabel: 'Up arrow'},
  {action: 'arrow-right', label: '→', ariaLabel: 'Right arrow'},
  {action: 'enter', label: '↵', ariaLabel: 'Enter', data: '\r'},
  {action: 'more', label: '⋯', ariaLabel: 'More keys', more: true},
]);
const terminalMobileAccessoryMoreKeyDefs = Object.freeze([
  // These mirror browser/app actions that a phone has no physical Command key for. They are
  // actions rather than terminal bytes: Cmd-P opens quick-open; Paste stays visible in the first row.
  {action: 'command-p', macLabel: '⌘P', pcLabel: 'Ctrl+P', macAriaLabel: 'Command-P', pcAriaLabel: 'Ctrl-P'},
  {action: 'home', label: 'Home', ariaLabel: 'Home'},
  {action: 'end', label: 'End', ariaLabel: 'End'},
  {action: 'delete', label: 'Del', ariaLabel: 'Delete', data: '\x1b[3~'},
  {action: 'shift-tab', label: '⇧↹', ariaLabel: 'Shift-Tab', data: '\x1b[Z'},
  {action: 'ctrl-d', label: '^D', ariaLabel: 'Ctrl-D', data: '\x04'},
  {action: 'ctrl-z', label: '^Z', ariaLabel: 'Ctrl-Z', data: '\x1a'},
  {action: 'ctrl-l', label: '^L', ariaLabel: 'Ctrl-L', data: '\x0c'},
  {action: 'ctrl-r', label: '^R', ariaLabel: 'Ctrl-R', data: '\x12'},
]);
const terminalMobileAccessoryMoreActions = Object.freeze(['command-p', 'home', 'end', 'delete', 'shift-tab', 'ctrl-d', 'ctrl-z', 'ctrl-l', 'ctrl-r']);
const terminalMobileAccessoryModifierActions = Object.freeze(['ctrl', 'alt', 'shift', 'cmd']);
const terminalMobileAccessoryModifierDoubleTapMs = 450;
// Keep one visible definition for every first-page key. The primary row stays compact while
// Backspace uses its existing terminal-byte definition; Alt/Cmd get a reachable horizontal row.
const terminalMobileAccessoryPrimaryActions = terminalRuntimeFacade('mobile-accessory-actions').primary;
// Esc renders alone in the top-left corner. Tab, Shift, and Ctrl fill the left utility column;
// Ctrl anchors the bottom row before Alt/Cmd, and Copy/Paste stack beside the navigation grid.
const terminalMobileAccessoryCornerAction = 'escape';
const terminalMobileAccessorySideActions = terminalRuntimeFacade('mobile-accessory-actions').side;
// The surrounding command keys form one compact five-column navigation pad: clipboard controls
// live on the left, direct tmux scrolling on the right, and arrows retain their physical D-pad.
const terminalMobileAccessoryDpadActions = terminalRuntimeFacade('mobile-accessory-actions').dpad;
const htmlEditorMobileKeys = Object.freeze({
  escape: 'Escape', tab: 'Tab', backspace: 'Backspace', delete: 'Delete',
  'arrow-left': 'ArrowLeft', 'arrow-right': 'ArrowRight', 'arrow-up': 'ArrowUp', 'arrow-down': 'ArrowDown',
  enter: 'Enter', home: 'Home', end: 'End',
});

function terminalMobileAccessoryState(session, options = {}) {
  const key = String(session || '');
  if (!key) return null;
  let state = terminalMobileAccessoryStates.get(key) || null;
  if (!state && options.create === true) {
    state = {
      ctrl: false,
      alt: false,
      shift: false,
      cmd: false,
      ctrlLocked: false,
      altLocked: false,
      shiftLocked: false,
      cmdLocked: false,
      more: false,
      open: false,
      palettePlacement: null,
      x: null,
      y: null,
      palettePress: null,
      launcherPress: null,
      suppressLauncherClick: false,
    };
    terminalMobileAccessoryStates.set(key, state);
  }
  return state;
}

function terminalMobileAccessoryEnabled() {
  return browserUsesCoarsePointer();
}

function terminalMobileAccessoryCursorData(session, action) {
  const suffix = {home: 'H', end: 'F', 'arrow-up': 'A', 'arrow-down': 'B', 'arrow-right': 'C', 'arrow-left': 'D'}[action];
  if (!suffix) return '';
  // xterm exposes the active cursor-key mode. Respect it so a TUI receives the same sequence as a
  // physical arrow key instead of assuming shell/readline's normal CSI mode.
  return terminals.get(session)?.term?.modes?.applicationCursorKeys === true ? `\x1bO${suffix}` : `\x1b[${suffix}`;
}

function terminalMobileAccessoryData(session, action) {
  const definition = terminalMobileAccessoryDefinition(action);
  if (!definition) return '';
  return definition.data || terminalMobileAccessoryCursorData(session, action);
}

function terminalMobileAccessoryButtonHtml(session, definition, state, extraClass = '') {
  const active = definition.modifier ? state?.[definition.modifier] === true : false;
  const locked = definition.modifier ? state?.[terminalMobileAccessoryModifierLockedKey(definition.modifier)] === true : false;
  // Copy reads local terminal selection only, so it stays available in read-only mode;
  // every other palette key can change the terminal and keeps the existing write gate.
  const disabled = readOnlyMode && definition.action !== 'copy' ? ' disabled' : '';
  const expanded = definition.more ? ` aria-expanded="${state?.more === true ? 'true' : 'false'}"` : '';
  const macPlatform = isMacPlatform();
  const label = definition.labelKey ? t(definition.labelKey) : (macPlatform ? definition.macLabel : definition.pcLabel) || definition.label;
  const ariaLabelSuffix = macPlatform ? definition.macAriaLabelSuffix : definition.pcAriaLabelSuffix;
  const ariaLabel = `${definition.ariaLabelKey ? t(definition.ariaLabelKey) : (macPlatform ? definition.macAriaLabel : definition.pcAriaLabel) || definition.ariaLabel}${ariaLabelSuffix ? ` (${ariaLabelSuffix})` : ''}`;
  return `<button type="button" class="mobile-terminal-key${definition.className ? ` ${definition.className}` : ''}${active ? ' active' : ''}${locked ? ' locked' : ''}${extraClass ? ` ${extraClass}` : ''}" data-terminal-mobile-key="${esc(definition.action)}" data-terminal-mobile-session="${esc(session)}" aria-label="${esc(ariaLabel)}"${definition.modifier ? ` aria-pressed="${active ? 'true' : 'false'}"` : ''}${expanded}${disabled}>${esc(label)}</button>`;
}

function terminalMobileAccessoryDefinition(action) {
  return [...terminalMobileAccessoryKeyDefs, ...terminalMobileAccessoryMoreKeyDefs].find(item => item.action === action) || null;
}

function terminalMobileAccessoryLauncherPosition(state) {
  const x = Number.isFinite(state?.x) ? Math.max(0, Math.round(state.x)) : null;
  const y = Number.isFinite(state?.y) ? Math.max(0, Math.round(state.y)) : null;
  return {
    positionedInline: x !== null,
    positionedBlock: y !== null,
    insetInlineStart: x === null ? '' : `${x}px`,
    insetInlineEnd: x === null ? '' : 'auto',
    insetBlockStart: y === null ? '' : `${y}px`,
    insetBlockEnd: y === null ? '' : 'auto',
    transform: y === null ? '' : 'none',
  };
}

function terminalMobileAccessoryPositionStyle(state) {
  const position = terminalMobileAccessoryLauncherPosition(state);
  if (!position.positionedInline && !position.positionedBlock) return '';
  return ` style="${position.positionedInline ? `inset-inline-start:${position.insetInlineStart};inset-inline-end:${position.insetInlineEnd};` : ''}${position.positionedBlock ? `inset-block-start:${position.insetBlockStart};inset-block-end:${position.insetBlockEnd};transform:${position.transform};` : ''}"`;
}

function terminalMobileAccessoryClamp(value, min, max) {
  return Math.max(min, Math.min(Math.max(min, max), value));
}

function terminalMobileAccessoryClampStateToPane(state, launcher, pane) {
  if (!state || !launcher || !pane || (!Number.isFinite(state.x) && !Number.isFinite(state.y))) return false;
  const paneRect = pane.getBoundingClientRect?.();
  const paneWidth = Math.max(0, Number(paneRect?.width) || pane.clientWidth || 0);
  const paneHeight = Math.max(0, Number(paneRect?.height) || pane.clientHeight || 0);
  const launcherRect = launcher.getBoundingClientRect?.();
  const launcherWidth = Math.max(0, Number(launcherRect?.width) || launcher.offsetWidth || 0);
  const launcherHeight = Math.max(0, Number(launcherRect?.height) || launcher.offsetHeight || 0);
  // Hidden/transitioning Dockview panes can briefly report zero size. Preserve the last good
  // offset instead of collapsing a deliberately moved launcher to 0,0 during that transient.
  if (paneWidth <= 0 || paneHeight <= 0 || launcherWidth <= 0 || launcherHeight <= 0) return false;
  let changed = false;
  if (Number.isFinite(state.x)) {
    const x = terminalMobileAccessoryClamp(state.x, 0, paneWidth - launcherWidth);
    if (x !== state.x) {
      state.x = x;
      changed = true;
    }
  }
  if (Number.isFinite(state.y)) {
    const y = terminalMobileAccessoryClamp(state.y, 0, paneHeight - launcherHeight);
    if (y !== state.y) {
      state.y = y;
      changed = true;
    }
  }
  return changed;
}

function terminalMobileAccessoryObservePane(session, pane) {
  const key = String(session || '');
  if (!key) return;
  const existing = terminalMobileAccessoryPaneObservers.get(key);
  if (existing?.pane === pane) return;
  existing?.observer?.disconnect?.();
  terminalMobileAccessoryPaneObservers.delete(key);
  if (!pane || typeof ResizeObserver !== 'function') return;
  const observer = new ResizeObserver(() => {
    if (!terminalMobileAccessoryState(key)) return;
    syncTerminalMobileAccessoryState(key);
  });
  observer.observe(pane);
  terminalMobileAccessoryPaneObservers.set(key, {pane, observer});
}

function terminalMobileAccessoryMoved(state) {
  return Number.isFinite(state?.x) || Number.isFinite(state?.y);
}

function terminalMobileAccessoryModifierLockedKey(modifier) {
  return `${modifier}Locked`;
}

function terminalMobileAccessoryModifierTapKey(session, modifier) {
  return `${String(session || '')}:${modifier}`;
}

function terminalMobileAccessoryModifierActive(state) {
  return terminalMobileAccessoryModifierActions.some(modifier => state?.[modifier] === true);
}

function terminalMobileAccessoryClearModifiers(state, options = {}) {
  if (!state) return false;
  const includeLocked = options.includeLocked === true;
  const session = String(options.session || '');
  let changed = false;
  for (const modifier of terminalMobileAccessoryModifierActions) {
    const lockedKey = terminalMobileAccessoryModifierLockedKey(modifier);
    if ((includeLocked || state[lockedKey] !== true) && state[modifier] === true) {
      state[modifier] = false;
      if (session) terminalMobileAccessoryModifierTapTimes.delete(terminalMobileAccessoryModifierTapKey(session, modifier));
      changed = true;
    }
    if (includeLocked && state[lockedKey] === true) {
      state[lockedKey] = false;
      if (session) terminalMobileAccessoryModifierTapTimes.delete(terminalMobileAccessoryModifierTapKey(session, modifier));
      changed = true;
    }
  }
  return changed;
}

function toggleTerminalMobileAccessoryModifier(session, modifier) {
  const key = String(session || '');
  const state = terminalMobileAccessoryState(key, {create: true});
  if (!state || !terminalMobileAccessoryModifierActions.includes(modifier)) return false;
  const tapKey = terminalMobileAccessoryModifierTapKey(key, modifier);
  const lockedKey = terminalMobileAccessoryModifierLockedKey(modifier);
  const now = Date.now();
  const lastTap = Number(terminalMobileAccessoryModifierTapTimes.get(tapKey)) || 0;
  if (state[lockedKey] === true) {
    state[modifier] = false;
    state[lockedKey] = false;
    terminalMobileAccessoryModifierTapTimes.delete(tapKey);
  } else if (state[modifier] === true && now - lastTap <= terminalMobileAccessoryModifierDoubleTapMs) {
    state[modifier] = true;
    state[lockedKey] = true;
    terminalMobileAccessoryModifierTapTimes.delete(tapKey);
  } else {
    state[modifier] = !state[modifier];
    if (state[modifier] === true) terminalMobileAccessoryModifierTapTimes.set(tapKey, now);
    else terminalMobileAccessoryModifierTapTimes.delete(tapKey);
  }
  syncTerminalMobileAccessoryState(key);
  return state[modifier] === true;
}

function terminalMobileAccessoryPalettePlacement(state, paneRect, launcherRect, barSize) {
  const gap = 8;
  const paneLeft = Number.isFinite(paneRect?.left) ? paneRect.left : 0;
  const paneTop = Number.isFinite(paneRect?.top) ? paneRect.top : 0;
  const paneWidth = Math.max(0, Number(paneRect?.width) || 0);
  const paneHeight = Math.max(0, Number(paneRect?.height) || 0);
  const width = Math.min(Math.max(0, Number(barSize?.width) || 0), paneWidth);
  const height = Math.min(Math.max(0, Number(barSize?.height) || 0), paneHeight);
  const left = (Number.isFinite(launcherRect?.left) ? launcherRect.left : 0) - paneLeft;
  const top = (Number.isFinite(launcherRect?.top) ? launcherRect.top : 0) - paneTop;
  const launcherWidth = Math.max(0, Number(launcherRect?.width) || 0);
  const launcherHeight = Math.max(0, Number(launcherRect?.height) || 0);
  const right = left + launcherWidth;
  const bottom = top + launcherHeight;
  const above = top;
  const below = paneHeight - bottom;
  const leftRoom = left;
  const rightRoom = paneWidth - right;
  const previous = state?.palettePlacement || null;
  const moved = terminalMobileAccessoryMoved(state);
  let side = previous?.side || 'above';
  if (!previous) {
    if (!moved && above >= height + gap) {
      side = 'above';
    } else if (top <= height + gap && below >= Math.min(height, paneHeight) - gap) {
      side = 'below';
    } else if (moved && rightRoom <= gap * 2 && leftRoom >= width + gap) {
      side = 'left';
    } else if (moved && leftRoom <= gap * 2 && rightRoom >= width + gap) {
      side = 'right';
    } else if (below <= gap * 2 && above >= height + gap) {
      side = 'above';
    } else {
      const candidates = [
        {side: 'above', room: above, fits: above >= height + gap},
        {side: 'below', room: below, fits: below >= height + gap},
        {side: 'left', room: leftRoom, fits: leftRoom >= width + gap},
        {side: 'right', room: rightRoom, fits: rightRoom >= width + gap},
      ];
      const fit = candidates.filter(item => item.fits).sort((a, b) => b.room - a.room)[0];
      side = fit?.side || candidates.sort((a, b) => b.room - a.room)[0]?.side || 'above';
    }
  }
  // The launcher disappears when the palette opens, so replace it at the same pane-facing corner
  // instead of leaving a visually detached gap. Preserve that exact corner across page-size changes.
  const inlineEdge = previous?.inlineEdge || ((left + right) / 2 >= paneWidth / 2 ? 'end' : 'start');
  const blockEdge = previous?.blockEdge || ((top + bottom) / 2 >= paneHeight / 2 ? 'end' : 'start');
  // Coordinates are surface-local: one session can have more than one rendered pane during a
  // Dockview/replay transition, so caching the first surface's pixel anchor misplaces later copies.
  const anchorX = inlineEdge === 'end' ? right : left;
  const anchorY = blockEdge === 'end' ? bottom : top;
  const x = inlineEdge === 'end' ? anchorX - width : anchorX;
  const y = blockEdge === 'end' ? anchorY - height : anchorY;
  const placement = {
    side,
    x: Math.round(terminalMobileAccessoryClamp(x, 0, paneWidth - width)),
    y: Math.round(terminalMobileAccessoryClamp(y, 0, paneHeight - height)),
  };
  if (state) {
    state.palettePlacement = {
      side,
      inlineEdge,
      blockEdge,
    };
  }
  return placement;
}

function terminalMobileAccessoryLauncherDragPosition(press, event) {
  const dx = event.clientX - press.startClientX;
  const dy = event.clientY - press.startClientY;
  return {
    x: terminalMobileAccessoryClamp(press.startX + dx, 0, press.paneWidth - press.launcherWidth),
    y: terminalMobileAccessoryClamp(press.startY + dy, 0, press.paneHeight - press.launcherHeight),
  };
}

function terminalMobileAccessoryHtml(session) {
  const editor = isFileEditorItem(session);
  if ((!editor && !isTmuxSession(session)) || !terminalMobileAccessoryEnabled()) return '';
  const state = terminalMobileAccessoryState(session, {create: true});
  const key = action => terminalMobileAccessoryButtonHtml(session, terminalMobileAccessoryDefinition(action), state, `mobile-terminal-key--${action}`);
  const primaryKeys = (editor ? ['backspace', 'more'] : terminalMobileAccessoryPrimaryActions).map(key).join('');
  const cornerKey = key(terminalMobileAccessoryCornerAction);
  const sideKeys = (editor ? ['tab', 'shift'] : terminalMobileAccessorySideActions).map(key).join('');
  const moreKeys = (editor ? ['home', 'end', 'delete'] : terminalMobileAccessoryMoreActions).map(key).join('');
  const navigationKeys = editor ? terminalMobileAccessoryDpadActions.filter(action =>
    htmlEditorMobileKeys[action] || action === 'copy' || action === 'command-v') : terminalMobileAccessoryDpadActions;
  const interruptKey = editor ? '' : key('interrupt');
  const commandKey = editor ? '' : key('cmd');
  const moreKey = key('more');
  return `<button type="button" class="mobile-terminal-key-launcher" data-terminal-mobile-accessory="${esc(session)}" data-terminal-mobile-toggle="${esc(session)}" aria-label="${esc(t('common.keyboardShortcuts'))}" aria-expanded="${state.open ? 'true' : 'false'}"${state.open ? ' hidden' : ''}${terminalMobileAccessoryPositionStyle(state)}>⌨</button>
    <div class="mobile-terminal-keybar" data-terminal-mobile-keybar="${esc(session)}" role="toolbar" aria-label="${esc(t('common.keyboardShortcuts'))}"${state.open ? '' : ' hidden'}>
      <div class="mobile-terminal-key-grabber" role="button" aria-label="Drag keyboard"></div>
      <button type="button" class="mobile-terminal-key mobile-terminal-key--close" data-terminal-mobile-close="${esc(session)}" aria-label="${esc(t('shortcuts.close'))}">×</button>
      <div class="mobile-terminal-key-content" data-terminal-mobile-page="primary"${state.more ? ' hidden' : ''}>
        ${cornerKey}
        <div class="mobile-terminal-key-side">${sideKeys}</div>
        <div class="mobile-terminal-keyrow-shell"><div class="mobile-terminal-keyrow mobile-terminal-keyrow--primary">${primaryKeys}</div></div>
        <div class="mobile-terminal-key-dpad">
          ${navigationKeys.map(key).join('')}
          ${commandKey}
          ${interruptKey}
        </div>
      </div>
      <div class="mobile-terminal-key-content mobile-terminal-key-content--more" data-terminal-mobile-page="more"${state.more ? '' : ' hidden'}>
        ${moreKeys}
        ${moreKey}
        ${interruptKey}
      </div>
    </div>`;
}

function terminalMobileAccessorySurfaces(session) {
  const key = cssEscape(session);
  return {
    bars: [...document.querySelectorAll(`[data-terminal-mobile-keybar="${key}"]`)],
    launchers: [...document.querySelectorAll(`[data-terminal-mobile-toggle="${key}"]`)],
  };
}

function terminalMobileAccessoryPane(element) {
  return element?.closest?.('.tab-pane, .file-editor-panel') || null;
}

function syncTerminalMobileAccessoryState(session) {
  const state = terminalMobileAccessoryState(session);
  const {bars, launchers} = terminalMobileAccessorySurfaces(session);
  if (!state || (!bars.length && !launchers.length)) return false;
  const open = state.open === true;
  // Placement still derives from launcher geometry. Reveal every copy only during this synchronous
  // measurement; the final pass returns all rendered surfaces to one XOR visibility state.
  for (const launcher of launchers) launcher.hidden = false;
  for (const bar of bars) {
    const pane = terminalMobileAccessoryPane(bar);
    const launcher = launchers.find(item => terminalMobileAccessoryPane(item) === pane) || launchers[0] || null;
    terminalMobileAccessoryObservePane(session, pane);
    if (launcher && pane) terminalMobileAccessoryClampStateToPane(state, launcher, pane);
    for (const modifier of terminalMobileAccessoryModifierActions) {
      for (const button of bar.querySelectorAll(`[data-terminal-mobile-key="${modifier}"]`)) {
        const active = state[modifier] === true;
        const locked = state[terminalMobileAccessoryModifierLockedKey(modifier)] === true;
        button.classList.toggle(CLS.active, active);
        button.classList.toggle('locked', locked);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }
    for (const page of bar.querySelectorAll('[data-terminal-mobile-page]')) {
      page.hidden = page.dataset.terminalMobilePage === 'more' ? !state.more : state.more;
    }
    for (const button of bar.querySelectorAll('[data-terminal-mobile-key="more"]')) {
      button.setAttribute('aria-expanded', state.more ? 'true' : 'false');
    }
    bar.classList.toggle('mobile-terminal-keybar--more', state.more === true);
    bar.hidden = !open;
    const positionedInline = Number.isFinite(state.x);
    const positionedBlock = Number.isFinite(state.y);
    if (open && launcher) {
      const paneRect = pane?.getBoundingClientRect?.();
      const launcherRect = launcher.getBoundingClientRect();
      if (paneRect) {
        const placement = terminalMobileAccessoryPalettePlacement(state, paneRect, launcherRect, {width: bar.offsetWidth, height: bar.offsetHeight});
        bar.style.insetInlineStart = `${placement.x}px`;
        bar.style.insetInlineEnd = 'auto';
        bar.style.insetBlockStart = `${placement.y}px`;
        bar.style.insetBlockEnd = 'auto';
        bar.style.transform = 'none';
        bar.dataset.terminalMobilePlacement = placement.side;
      }
    } else {
      bar.style.insetInlineStart = positionedInline ? `${Math.max(0, Math.round(state.x))}px` : '';
      bar.style.insetInlineEnd = positionedInline ? 'auto' : '';
      bar.style.insetBlockStart = positionedBlock ? `${Math.max(0, Math.round(state.y))}px` : '';
      bar.style.insetBlockEnd = positionedBlock ? 'auto' : '';
      bar.style.transform = positionedBlock ? 'none' : '';
      delete bar.dataset.terminalMobilePlacement;
    }
  }
  for (const launcher of launchers) {
    launcher.setAttribute('aria-expanded', open ? 'true' : 'false');
    launcher.setAttribute('aria-label', t('common.keyboardShortcuts'));
    launcher.textContent = '⌨';
    const position = terminalMobileAccessoryLauncherPosition(state);
    launcher.style.insetInlineStart = position.insetInlineStart;
    launcher.style.insetInlineEnd = position.insetInlineEnd;
    launcher.style.insetBlockStart = position.insetBlockStart;
    launcher.style.insetBlockEnd = position.insetBlockEnd;
    launcher.style.transform = position.transform;
    launcher.hidden = open;
  }
  if (!isFileEditorItem(session)) scheduleFit(session);
  return true;
}

function toggleTerminalMobileAccessoryState(session, key) {
  const state = terminalMobileAccessoryState(session, {create: true});
  if (!state || ![...terminalMobileAccessoryModifierActions, 'more', 'open'].includes(key)) return false;
  if (terminalMobileAccessoryModifierActions.includes(key)) return toggleTerminalMobileAccessoryModifier(session, key);
  if (key === 'open') {
    if (state.open === true) return true;
    state.palettePlacement = null;
    state.more = false;
    state.open = true;
    if (isFileEditorItem(session)) focusHtmlEditorMobileAccessory(session);
  } else {
    state[key] = !state[key];
  }
  syncTerminalMobileAccessoryState(session);
  return state[key];
}

function dismissTerminalMobileAccessory(session) {
  const state = terminalMobileAccessoryState(session);
  if (!state || state.open !== true) return false;
  state.open = false;
  state.more = false;
  terminalMobileAccessoryClearModifiers(state, {includeLocked: true, session});
  state.launcherPress = null;
  syncTerminalMobileAccessoryState(session);
  return true;
}

function installTerminalMobileAccessoryResizeSync() {
  if (terminalMobileAccessoryResizeInstalled) return;
  terminalMobileAccessoryResizeInstalled = true;
  window.addEventListener('resize', () => {
    for (const session of terminalMobileAccessoryStates.keys()) {
      syncTerminalMobileAccessoryState(session);
    }
  }, {passive: true});
}

function installTerminalMobileAccessorySurfaceSync() {
  if (terminalMobileAccessorySurfaceObserver || typeof MutationObserver !== 'function' || !document.body) return;
  terminalMobileAccessorySurfaceObserver = new MutationObserver(records => {
    const observedSessions = new Set();
    const collect = node => {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
      const surfaces = node.matches?.('[data-terminal-mobile-toggle], [data-terminal-mobile-keybar]')
        ? [node]
        : [];
      surfaces.push(...(node.querySelectorAll?.('[data-terminal-mobile-toggle], [data-terminal-mobile-keybar]') || []));
      for (const surface of surfaces) {
        const session = String(surface.dataset?.terminalMobileToggle || surface.dataset?.terminalMobileKeybar || '');
        if (session && terminalMobileAccessoryState(session)) observedSessions.add(session);
      }
    };
    for (const record of records) {
      for (const node of record.addedNodes || []) collect(node);
    }
    for (const session of observedSessions) syncTerminalMobileAccessoryState(session);
  });
  terminalMobileAccessorySurfaceObserver.observe(document.body, {childList: true, subtree: true});
}

const terminalMobileAccessoryLongPressMs = 450;
const terminalMobileAccessoryDragThresholdPx = 6;
const terminalMobileAccessoryRepeatDelayMs = mobileTerminalKeyRepeatDelayMs;
const terminalMobileAccessoryRepeatIntervalMs = mobileTerminalKeyRepeatIntervalMs;

function terminalMobileAccessoryRepeats(action) {
  return ['arrow-up', 'arrow-down', 'arrow-left', 'arrow-right', 'tmux-scroll-up', 'tmux-scroll-down'].includes(action);
}

function beginTerminalMobileAccessoryKeyPress(session, action, event, button) {
  if (!terminalMobileAccessoryRepeats(action) || event.button > 0) return false;
  const key = String(session || '');
  const existing = terminalMobileAccessoryKeyPresses.get(key);
  if (existing) endTerminalMobileAccessoryKeyPress(key, event, button);
  const state = terminalMobileAccessoryState(key);
  const cursor = terminalMobileAccessoryCursorData(key, action);
  const editorShift = isFileEditorItem(key) ? state?.shift === true : undefined;
  const heldData = cursor && terminalMobileAccessoryModifierActive(state)
    ? terminalMobileAccessoryModifiedData(cursor, state) : '';
  const press = {action, pointerId: event.pointerId, delayTimer: null, repeatTimer: null};
  terminalMobileAccessoryKeyPresses.set(key, press);
  button?.setPointerCapture?.(event.pointerId);
  // Send the first key on touch-down, then keep repeating it while held, as a hardware arrow key
  // does. Preventing default keeps xterm's hidden input focused and the palette open.
  sendTerminalMobileAccessoryInput(key, action);
  press.delayTimer = window.setTimeout(() => {
    if (terminalMobileAccessoryKeyPresses.get(key) !== press) return;
    const repeat = () => {
      if (terminalMobileAccessoryKeyPresses.get(key) !== press) return;
      if (editorShift !== undefined) sendHtmlEditorMobileAccessoryInput(key, action, editorShift);
      else if (heldData) sendTerminalMobileAccessoryData(key, heldData, {bypassMobileAccessoryModifiers: true});
      else sendTerminalMobileAccessoryInput(key, action);
      press.repeatTimer = window.setTimeout(repeat, terminalMobileAccessoryRepeatIntervalMs);
    };
    press.repeatTimer = window.setTimeout(repeat, terminalMobileAccessoryRepeatIntervalMs);
  }, terminalMobileAccessoryRepeatDelayMs);
  event.preventDefault();
  event.stopPropagation();
  return true;
}

function endTerminalMobileAccessoryKeyPress(session, event, button) {
  const key = String(session || '');
  const press = terminalMobileAccessoryKeyPresses.get(key);
  if (!press || press.pointerId !== event.pointerId) return false;
  window.clearTimeout(press.delayTimer);
  window.clearTimeout(press.repeatTimer);
  terminalMobileAccessoryKeyPresses.delete(key);
  terminalMobileAccessorySuppressedClicks.set(key, press.action);
  button?.releasePointerCapture?.(event.pointerId);
  event.preventDefault();
  event.stopPropagation();
  return true;
}

function consumeTerminalMobileAccessoryKeyClick(session, action) {
  const key = String(session || '');
  if (terminalMobileAccessorySuppressedClicks.get(key) !== action) return false;
  terminalMobileAccessorySuppressedClicks.delete(key);
  return true;
}

function beginTerminalMobileAccessoryLauncherPress(session, event, button) {
  const state = terminalMobileAccessoryState(session, {create: true});
  const pane = terminalMobileAccessoryPane(button);
  if (!state || event.button > 0 || !button || !pane) return false;
  // A real drag commonly produces no synthetic click. In that case the previous drag's click
  // suppression must not eat this new intentional tap; suppression is only for the immediate
  // click following the drag release that set it.
  state.suppressLauncherClick = false;
  const paneRect = pane.getBoundingClientRect();
  const launcherRect = button.getBoundingClientRect();
  const startX = Number.isFinite(state.x) ? state.x : launcherRect.left - paneRect.left;
  const startY = Number.isFinite(state.y) ? state.y : launcherRect.top - paneRect.top;
  const press = {
    pointerId: event.pointerId,
    longPressed: false,
    dragging: false,
    timer: null,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startX,
    startY,
    paneWidth: pane.clientWidth,
    paneHeight: pane.clientHeight,
    launcherWidth: button.offsetWidth,
    launcherHeight: button.offsetHeight,
  };
  state.launcherPress = press;
  button.setPointerCapture?.(event.pointerId);
  press.timer = window.setTimeout(() => {
    if (terminalMobileAccessoryState(session)?.launcherPress !== press) return;
    press.longPressed = true;
    state.open = true;
    state.more = true;
    state.palettePlacement = null;
    if (isFileEditorItem(session)) focusHtmlEditorMobileAccessory(session);
    syncTerminalMobileAccessoryState(session);
  }, terminalMobileAccessoryLongPressMs);
  return true;
}

function moveTerminalMobileAccessoryLauncherPress(session, event) {
  const state = terminalMobileAccessoryState(session);
  const press = state?.launcherPress;
  if (!state || !press || press.pointerId !== event.pointerId) return false;
  const dx = event.clientX - press.startClientX;
  const dy = event.clientY - press.startClientY;
  if (!press.dragging && Math.hypot(dx, dy) < terminalMobileAccessoryDragThresholdPx) return false;
  if (!press.dragging) {
    press.dragging = true;
    window.clearTimeout(press.timer);
  }
  const position = terminalMobileAccessoryLauncherDragPosition(press, event);
  state.x = position.x;
  state.y = position.y;
  state.palettePlacement = null;
  syncTerminalMobileAccessoryState(session);
  event.preventDefault();
  event.stopPropagation();
  return true;
}

function endTerminalMobileAccessoryLauncherPress(session, event, button) {
  const state = terminalMobileAccessoryState(session);
  const press = state?.launcherPress;
  if (!state || !press || press.pointerId !== event.pointerId) return false;
  window.clearTimeout(press.timer);
  state.launcherPress = null;
  button?.releasePointerCapture?.(event.pointerId);
  if (!press.longPressed && !press.dragging) {
    // iOS Safari can drop the click after a tap on this pointer-captured launcher, so a touch or
    // pen tap opens the keyboard on pointerup and the click that may follow is swallowed.
    if (event.type !== 'pointerup' || event.pointerType === 'mouse') return false;
    state.suppressLauncherClick = true;
    event.preventDefault();
    event.stopPropagation();
    sendTerminalMobileAccessoryInput(session, 'open');
    return true;
  }
  state.suppressLauncherClick = true;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

function consumeTerminalMobileAccessoryLauncherClick(session) {
  const state = terminalMobileAccessoryState(session);
  if (!state?.suppressLauncherClick) return false;
  state.suppressLauncherClick = false;
  return true;
}

function beginTerminalMobileAccessoryPalettePress(session, event, bar) {
  const state = terminalMobileAccessoryState(session, {create: true});
  const pane = terminalMobileAccessoryPane(bar);
  if (!state || event.button > 0 || !bar || !pane || state.open !== true) return false;
  const grabber = event.target?.closest?.('.mobile-terminal-key-grabber');
  if (!grabber || !bar.contains(grabber)) return false;
  const paneRect = pane.getBoundingClientRect();
  const launcher = pane.querySelector(`[data-terminal-mobile-toggle="${cssEscape(session)}"]`);
  if (!launcher) return false;
  const launcherWasHidden = launcher.hidden === true;
  if (launcherWasHidden) launcher.hidden = false;
  const launcherRect = launcher?.getBoundingClientRect?.();
  const launcherWidth = launcher?.offsetWidth || 0;
  const launcherHeight = launcher?.offsetHeight || 0;
  if (launcherWasHidden) launcher.hidden = true;
  const startX = Number.isFinite(state.x) ? state.x : (Number(launcherRect?.left) || 0) - paneRect.left;
  const startY = Number.isFinite(state.y) ? state.y : (Number(launcherRect?.top) || 0) - paneRect.top;
  const press = {
    pointerId: event.pointerId,
    dragging: false,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startX,
    startY,
    paneWidth: pane.clientWidth,
    paneHeight: pane.clientHeight,
    launcherWidth,
    launcherHeight,
  };
  state.palettePress = press;
  bar.setPointerCapture?.(event.pointerId);
  event.preventDefault();
  event.stopPropagation();
  return true;
}

function moveTerminalMobileAccessoryPalettePress(session, event) {
  const state = terminalMobileAccessoryState(session);
  const press = state?.palettePress;
  if (!state || !press || press.pointerId !== event.pointerId) return false;
  const dx = event.clientX - press.startClientX;
  const dy = event.clientY - press.startClientY;
  if (!press.dragging && Math.hypot(dx, dy) < terminalMobileAccessoryDragThresholdPx) return false;
  press.dragging = true;
  const position = terminalMobileAccessoryLauncherDragPosition(press, event);
  state.x = position.x;
  state.y = position.y;
  state.palettePlacement = null;
  syncTerminalMobileAccessoryState(session);
  event.preventDefault();
  event.stopPropagation();
  return true;
}

function endTerminalMobileAccessoryPalettePress(session, event, bar) {
  const state = terminalMobileAccessoryState(session);
  const press = state?.palettePress;
  if (!state || !press || press.pointerId !== event.pointerId) return false;
  state.palettePress = null;
  bar?.releasePointerCapture?.(event.pointerId);
  if (!press.dragging) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

const terminalMobileAccessoryShiftMap = Object.freeze({
  '`': '~',
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
});

function terminalMobileAccessoryShiftText(text) {
  if (text === '\t') return '\x1b[Z';
  if (text.length !== 1) return text;
  if (text >= 'a' && text <= 'z') return text.toUpperCase();
  return terminalMobileAccessoryShiftMap[text] || text;
}

function terminalMobileAccessoryControlText(text) {
  if (text.length !== 1) return text;
  const code = text.charCodeAt(0);
  if (code === 32) return '\x00';
  if (code === 63) return '\x7f';
  if (code >= 64 && code <= 95) return String.fromCharCode(code & 0x1f);
  if (code >= 97 && code <= 122) return String.fromCharCode(code - 96);
  return text;
}

function terminalMobileAccessoryModifiedData(text, state) {
  const ctrl = state.ctrl === true;
  const shift = state.shift === true;
  const meta = state.alt === true || state.cmd === true;
  const modifiers = 1 + Number(shift) + (meta ? 2 : 0) + (ctrl ? 4 : 0);
  const cursor = /^\x1b(?:\[|O)([A-DHF])$/.exec(text);
  if (cursor) return `\x1b[1;${modifiers}${cursor[1]}`;
  // DEL alone loses Shift. tmux recognizes the CSI-u encoding as S-BSpace.
  if (shift && text === '\x7f') return `\x1b[127;${modifiers}u`;
  let value = text;
  if (shift) value = terminalMobileAccessoryShiftText(value);
  if (ctrl) value = terminalMobileAccessoryControlText(value);
  return meta ? `\x1b${value}` : value;
}

function terminalDataWithMobileAccessoryModifiers(session, data) {
  const state = terminalMobileAccessoryState(session);
  const text = String(data || '');
  if (!state || !text || !terminalMobileAccessoryModifierActive(state)) return text;
  const value = terminalMobileAccessoryModifiedData(text, state);
  terminalMobileAccessoryClearModifiers(state, {session});
  syncTerminalMobileAccessoryState(session);
  return value;
}

async function pasteTerminalMobileAccessoryClipboard(session) {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard) {
    statusErr(t('common.clipboardUnavailable'));
    return false;
  }
  try {
    let text = '';
    if (typeof clipboard.read === 'function') {
      const items = await clipboard.read();
      const imageFiles = [];
      for (const item of items || []) {
        for (const type of item.types || []) {
          const blob = await item.getType(type);
          if (String(type).startsWith('image/')) imageFiles.push(new File([blob], pastedImageFilename('', type), {type}));
          else if (type === 'text/plain' && !text) text = await blob.text();
        }
      }
      if (imageFiles.length) {
        if (!beginPasteUpload(session)) return false;
        uploadFiles(session, imageFiles, {source: 'paste'}).finally(() => {
          pasteUploadInFlight = false;
        });
        return true;
      }
    }
    if (!text && typeof clipboard.readText === 'function') text = await clipboard.readText();
    if (!text) return false;
    noteTerminalExplicitInput(session);
    const sent = handleTerminalData(session, text, {mobileAccessory: true, bypassMobileAccessoryModifiers: true});
    // Palette keys already travel over the terminal socket; asking xterm to focus here summons
    // iPadOS's software keyboard after every arrow press.
    if (!sent) statusErr(terminalNotConnectedHtml(session));
    return sent;
  } catch (_error) {
    // Safari can reject a clipboard read after user activation expires; explain the failure instead
    // of pretending the terminal received text.
    statusErr(t('common.clipboardUnavailable'));
    return false;
  }
}

function sendTerminalMobileAccessoryData(session, data, options = {}) {
  if (!data) return false;
  noteTerminalExplicitInput(session);
  const sent = handleTerminalData(session, data, {...options, mobileAccessory: true});
  if (!sent) statusErr(terminalNotConnectedHtml(session));
  return sent;
}

function sendTerminalMobileAccessoryInput(session, action) {
  if (isFileEditorItem(session) && action !== 'open' && action !== 'close' && action !== 'more' && action !== 'shift') {
    const state = terminalMobileAccessoryState(session);
    const handled = sendHtmlEditorMobileAccessoryInput(session, action, state?.shift === true);
    if (handled && terminalMobileAccessoryModifierActive(state)) {
      terminalMobileAccessoryClearModifiers(state, {session});
      syncTerminalMobileAccessoryState(session);
    }
    return handled;
  }
  if (action === 'copy') {
    const item = terminals.get(session);
    const term = item?.term || null;
    const container = item?.container || document.getElementById(terminalDomId(session));
    void copyTerminalSelection(session, term, {}, container);
    return true;
  }
  if (action === 'command-p') {
    openFileQuickOpen();
    return true;
  }
  if (action === 'command-v') {
    void pasteTerminalMobileAccessoryClipboard(session);
    return true;
  }
  if (action === 'upload') return openFileUploadChooserForSession(session);
  if (action === 'tmux-scroll-up' || action === 'tmux-scroll-down') {
    const item = terminals.get(session);
    const term = item?.term;
    const container = item?.container || document.getElementById(terminalDomId(session));
    const pageLines = terminalScrollPageLines(term);
    const signedLines = action === 'tmux-scroll-up' ? -pageLines : pageLines;
    if (routeTerminalScrollLines(session, term, container, signedLines, {source: 'page-key'})) return true;
    // The palette represents physical PgUp/PgDn. In an alternate-screen TUI the router leaves
    // those keys to the app, so send their normal xterm byte rather than stealing its paging.
    const data = action === 'tmux-scroll-up' ? '\x1b[5~' : '\x1b[6~';
    return sendTerminalMobileAccessoryData(session, data, {bypassMobileAccessoryModifiers: true});
  }
  if (action === 'close') return dismissTerminalMobileAccessory(session);
  if (terminalMobileAccessoryModifierActions.includes(action) || action === 'more' || action === 'open') {
    toggleTerminalMobileAccessoryState(session, action);
    return true;
  }
  return sendTerminalMobileAccessoryData(session, terminalMobileAccessoryData(session, action));
}

function tmuxStatusModeForSession(session) {
  return tmuxStatusModes.get(String(session || '')) || 'none';
}

function tmuxStatusToggleHtml(session) {
  const mode = tmuxStatusModeForSession(session);
  const label = t(`pref.appearance.tmux_status_bar.${mode === 'none' ? 'off' : mode}`);
  const disabled = readOnlyMode ? ' disabled' : '';
  return `<button type="button" class="tab tmux-status-toggle tmux-status-toggle--${mode}" data-tmux-status-toggle="${esc(session)}" title="${esc(t('pref.appearance.tmux_status_bar.label'))}: ${esc(label)}" aria-label="${esc(t('pref.appearance.tmux_status_bar.label'))}: ${esc(label)}"${disabled}>${mode === 'top' ? '↑' : mode === 'bottom' ? '↓' : '·'}</button>`;
}

async function refreshTmuxStatusMode(session) {
  if (!clientCanUseUnscopedHostRequests() || !isTmuxSession(session)) return;
  const payload = await apiFetchJson(`/api/tmux-status?session=${encodeURIComponent(session)}`, {cache: 'no-store'});
  const mode = ['top', 'bottom', 'none'].includes(payload?.status) ? payload.status : 'none';
  tmuxStatusModes.set(String(session), mode);
  const button = document.querySelector(`[data-tmux-status-toggle="${cssEscape(session)}"]`);
  if (button) button.outerHTML = tmuxStatusToggleHtml(session);
}

function refreshTmuxStatusModeAfterSocketOpen(session) {
  return refreshTmuxStatusMode(session).catch(error => {
    if (error?.name !== 'AbortError') console.warn('tmux status read failed', error);
  });
}

async function cycleTmuxStatusMode(session) {
  if (readOnlyMode) return;
  const payload = await apiFetchJson(`/api/tmux-status?session=${encodeURIComponent(session)}`, {method: 'POST'});
  const mode = ['top', 'bottom', 'none'].includes(payload?.status) ? payload.status : 'none';
  tmuxStatusModes.set(String(session), mode);
  const button = document.querySelector(`[data-tmux-status-toggle="${cssEscape(session)}"]`);
  if (button) button.outerHTML = tmuxStatusToggleHtml(session);
}

function createPanel(session) {
  const sessionInfo = sessionMetadataForLayoutItem(session);
  return createFramedPanel({
    item: session,
    frame: {
      controlsHtml: panelControlsHtml(session),
      afterHeadHtml: `<div class="pane-info-bar panel-detail-row">
        <div class="pane-info-bar-popover-zone panel-popover-zone">
          <div id="panel-tab-${session}" class="panel-session-label">${panelHeaderStateHtml(sessionState(session, sessionInfo))}</div>
          <div id="meta-${session}" class="pane-info-bar-meta meta">${esc(t('pane.findingBranch'))}</div>
          ${sessionPopoverHtml(session, sessionInfo, sessionAgentKind(session), autoApproveStates.get(session)?.enabled === true, sessionState(session, sessionInfo))}
        </div>
        ${isTmuxSession(session) ? tmuxWindowBarHtml(session, sessionInfo, {infoBar: true}) : ''}
        ${isTmuxSession(session) ? `<div id="meta-controls-${session}" class="pane-info-bar-controls"></div>` : ''}
        ${isTmuxSession(session) ? tmuxStatusToggleHtml(session) : ''}
      </div>`,
      bodyClass: 'tab-pane active',
      bodyAttributes: `id="terminal-pane-${esc(session)}"`,
      bodyHtml: `<div id="term-${session}" class="terminal"></div>${terminalMobileAccessoryHtml(session)}`,
      toastContentHtml: `<div id="upload-${session}" class="upload-result toast" hidden></div>`,
      afterBodyHtml: `<div id="transcript-pane-${session}" class="tab-pane" data-dockview-region="content">
        <div class="transcript">
          <div class="transcript-head">${esc(t('common.transcript'))}</div>
          <div id="transcript-path-${session}" class="transcript-path-row">${esc(t('pane.findingTranscript'))}</div>
          <div id="transcript-${session}" class="transcript-preview">${esc(t('pane.findingTranscript'))}</div>
        </div>
      </div>
      <div id="summary-pane-${session}" class="tab-pane" data-dockview-region="content">
        <div class="summary">
          <div class="transcript-head">${esc(t('menu.tmux.aiTranscript', {session: sessionLabel(session)}))}</div>
          <div id="summary-context-${session}" class="summary-context" data-locale-text-key="summary.loadingContext">${esc(t('summary.loadingContext'))}</div>
          <div id="summary-${session}" class="summary-preview markdown-body" data-locale-text-key="summary.emptyPrompt">${esc(t('summary.emptyPrompt'))}</div>
        </div>
      </div>
      <div id="events-pane-${session}" class="tab-pane" data-dockview-region="content">
        <div class="summary">
          <div class="transcript-head">${esc(t('events.title'))}</div>
          <div id="events-${session}" class="event-list" data-locale-text-key="events.loading">${esc(t('events.loading'))}</div>
        </div>
      </div>`,
    },
    bind: bindPanelControls,
  });
}

function setMetadataRefreshButtonLoading(button, loading, idleLabel, idleTitle) {
  if (!button) return;
  button.classList.toggle('loading', loading);
  button.disabled = loading;
  button.setAttribute('aria-busy', loading ? 'true' : 'false');
  button.textContent = idleLabel;
  button.title = loading ? t('info.loadingRepo') : idleTitle;
  button.setAttribute('aria-label', loading ? t('info.loadingRepo') : idleTitle);
}

function syncTranscriptMetaLoadingUi() {
  document.getElementById(panelDomId(infoItemId))?.querySelectorAll('[data-info-refresh]').forEach(button => {
    setMetadataRefreshButtonLoading(button, transcriptMetadataState.loading, t('common.refresh'), t('common.refresh'));
  });
  const metaRefreshButton = refreshMeta;
  if (metaRefreshButton) {
    metaRefreshButton.classList.toggle('loading', transcriptMetadataState.loading);
    metaRefreshButton.disabled = transcriptMetadataState.loading;
    metaRefreshButton.setAttribute('aria-busy', transcriptMetadataState.loading ? 'true' : 'false');
    refreshMetaButtonChrome();
  }
  document.getElementById(panelDomId(infoItemId))?.classList.toggle('metadata-loading', transcriptMetadataState.loading);
}

function infoMetadataLoadingHtml() {
  return `<div class="info-empty info-loading" role="status" aria-live="polite">
    <span class="info-loading-spinner" aria-hidden="true"></span>
    <span>${esc(t('info.loadingRepo'))}</span>
  </div>`;
}

// client-side mirror of the backend parse_pull_request_ref — normalize a watched-PR entry
// ("owner/repo#N", "owner/repo/N", or a github.com PR URL) to the canonical "owner/repo#N", else ''.
// Used to dedupe and to match a stored entry (which may be a URL) against a PR's canonical ref.
function normalizeWatchedPrRef(entry) {
  const text = String(entry || '').trim();
  if (!text) return '';
  const seg = '[A-Za-z0-9._-]+';
  if (/github\.com/i.test(text) && /:\/\//.test(text)) {
    const match = text.match(new RegExp(`github\\.com/(${seg})/(${seg})/(?:pull|pulls)/(\\d+)`, 'i'));
    if (match) return `${match[1]}/${match[2]}#${Number(match[3])}`;
    return '';
  }
  const short = text.match(new RegExp(`^(${seg})/(${seg})(?:#|/(?:pull/)?)(\\d+)$`));
  if (short && Number(short[3]) > 0) return `${short[1]}/${short[2]}#${Number(short[3])}`;
  return '';
}

async function refreshWatchedPrs() {
  try {
    const data = await apiFetchJson('/api/watched-prs');
    applyWatchedPrsPayload(data);
  } catch (_error) {}
}

function applyWatchedPrsPayload(data) {
  if (!data || typeof data !== 'object') return false;
  watchedPrsData = {
    watched_prs: Array.isArray(data.watched_prs) ? data.watched_prs : [],
    truncated: Number(data.truncated) || 0,
    invalid: Array.isArray(data.invalid) ? data.invalid : [],
  };
  notifyWatchedPrTransitions(watchedPrsData.watched_prs);
  return true;
}

function yoagentChatScrollOwner(node = document.getElementById('yoagent-content')) {
  return node?.querySelector?.('.yoagent-chat-history') || node || null;
}

function scrollYoagentChatToBottom(node = document.getElementById('yoagent-content')) {
  const owner = yoagentChatScrollOwner(node);
  if (owner) owner.scrollTop = owner.scrollHeight;
  yoagentScrollbackLocked = false;
}

function yoagentChatHistoryIsNearBottom(owner, threshold = 48) {
  if (!owner) return true;
  return owner.scrollHeight - owner.clientHeight - owner.scrollTop <= threshold;
}

function yoagentChatScrollState(node = document.getElementById('yoagent-content')) {
  const owner = yoagentChatScrollOwner(node);
  return {
    nearBottom: yoagentChatHistoryIsNearBottom(owner),
    ownerTop: owner ? owner.scrollTop : 0,
  };
}

function restoreYoagentChatScrollState(node, state) {
  if (!node || !state) return;
  const owner = yoagentChatScrollOwner(node);
  if (owner) owner.scrollTop = state.ownerTop || 0;
  yoagentScrollbackLocked = state.nearBottom === false;
}

function installYoagentChatScrollTracker(node = document.getElementById('yoagent-content')) {
  const history = yoagentChatScrollOwner(node);
  if (!history || history.dataset.yoagentScrollTracker === 'true') return;
  history.dataset.yoagentScrollTracker = 'true';
  history.addEventListener('scroll', () => {
    yoagentScrollbackLocked = !yoagentChatHistoryIsNearBottom(history);
  }, {passive: true});
  const form = node?.querySelector?.('[data-yoagent-chat-form]');
  if (!form || form.dataset.yoagentWheelForward === 'true') return;
  form.dataset.yoagentWheelForward = 'true';
  form.addEventListener('wheel', event => {
    const maxTop = history.scrollHeight - history.clientHeight;
    const delta = Number(event.deltaY || 0);
    if (maxTop <= 0 || !delta) return;
    const nextTop = Math.max(0, Math.min(maxTop, history.scrollTop + delta));
    if (nextTop === history.scrollTop) return;
    event.preventDefault();
    history.scrollTop = nextTop;
    yoagentScrollbackLocked = !yoagentChatHistoryIsNearBottom(history);
  }, {passive: false});
}

function yoagentOpenMessageDetailsState(node = document.getElementById('yoagent-content')) {
  const openKeys = new Set();
  (node?.querySelectorAll?.('.yoagent-message-details[open][data-yoagent-message-details-key]') || []).forEach(details => {
    const key = details.dataset?.yoagentMessageDetailsKey || '';
    if (key) openKeys.add(key);
  });
  return openKeys;
}

function restoreYoagentOpenMessageDetailsState(node, openKeys) {
  if (!node || !openKeys?.size) return;
  (node.querySelectorAll?.('.yoagent-message-details[data-yoagent-message-details-key]') || []).forEach(details => {
    const key = details.dataset?.yoagentMessageDetailsKey || '';
    if (key && openKeys.has(key)) details.open = true;
  });
}

function yoagentShouldScrollBottom(options, scrollState) {
  if (options.scrollBottom === true) return true;
  if (options.scrollBottom === false) return false;
  if (yoagentScrollbackLocked) return false;
  return scrollState?.nearBottom !== false;
}

function focusYoagentChatInput(node = document.getElementById('yoagent-content')) {
  const input = node?.querySelector?.('[data-yoagent-chat-input]');
  if (!input || input.disabled) return;
  input.focus({preventScroll: true});
  const end = input.value.length;
  try { input.setSelectionRange(end, end); } catch (_) {}
}

function yoagentChatInputIsFocused(node = document.getElementById('yoagent-content')) {
  const input = node?.querySelector?.('[data-yoagent-chat-input]');
  return Boolean(input && document.activeElement === input);
}

function restoreYoagentChatInputFocus(node, inputFocused, selectionStart, selectionEnd) {
  if (!inputFocused) return false;
  const nextInput = node?.querySelector?.('[data-yoagent-chat-input]');
  if (!nextInput || nextInput.disabled) return false;
  nextInput.focus({preventScroll: true});
  if (selectionStart !== null && selectionEnd !== null) {
    try { nextInput.setSelectionRange(selectionStart, selectionEnd); } catch (_) {}
  }
  return true;
}

function refreshYoagentSummaryRegions(node = document.getElementById('yoagent-content')) {
  if (!node) return false;
  const chat = node.querySelector('.yoagent-chat');
  if (!chat) return false;
  const openDetails = yoagentOpenMessageDetailsState(node);
  chat.outerHTML = yoagentChatHtml();
  renderConversationMessageMarkdown(node);
  restoreYoagentOpenMessageDetailsState(node, openDetails);
  installYoagentChatScrollTracker(node);
  return true;
}

function yoagentBusyUiIsMounted(node = document.getElementById('yoagent-content')) {
  return Boolean(yoagentChatState.busy && node?.querySelector?.('.yoagent-chat-status'));
}

// Downgrade block-level headings (#/##/### …) to inline bold so an embedded agent heading renders as
// emphasis inside a compact card instead of a giant h1/h2 that balloons its height. Inline emphasis,
// code, lists, and links are left intact for marked.js to render.
// the LLM backends emit "loose" markdown (blank lines between list items, double blank
// lines between sections) which marked.js renders with big gaps. Tighten ONLY the yoagent inputs
// (not the shared file-editor preview): collapse 2+ blank lines to one, and drop blank lines between
// adjacent list items so a loose list renders as tightly as a tight one.
function yoagentTightMarkdown(text) {
  return String(text || '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^([ \t]*(?:[-*+]|\d+\.)[ \t].*)\n(?:[ \t]*\n)+(?=[ \t]*(?:[-*+]|\d+\.)[ \t])/gm, '$1\n');
}

function yoagentInlineMarkdown(text) {
  const downgraded = String(text || '').replace(/^[ \t]*#{1,6}[ \t]+(.*?)[ \t]*#*$/gm, (match, title) => (title ? `**${title}**` : ''));
  return yoagentTightMarkdown(downgraded);
}

function yoagentSessionFromHref(href) {
  try {
    const url = new URL(String(href || ''), window.location.href);
    return url.searchParams.get('yoagent-session') || '';
  } catch (_) {
    return '';
  }
}

function handleYoagentSessionLinkClick(event) {
  const anchor = event.target?.closest?.('a[href]');
  if (!anchor) return;
  const session = yoagentSessionFromHref(anchor.getAttribute('href') || '');
  if (!session) return;
  event.preventDefault();
  selectSession(session, {userInitiated: true});
}

function linkYoagentSessionCodeReferences(container) {
  if (!container) return;
  (container.querySelectorAll?.('code') || []).forEach(code => {
    if (code.closest('a')) return;
    const session = (code.textContent || '').trim();
    if (!session || !sessions.includes(session)) return;
    const previousText = code.previousSibling?.nodeType === Node.TEXT_NODE ? code.previousSibling.textContent || '' : '';
    if (!/(^|\b)(tmux\s+)?session\s*$/i.test(previousText)) return;
    const link = document.createElement('a');
    link.href = `?yoagent-session=${encodeURIComponent(session)}`;
    link.className = 'yoagent-session-link';
    link.title = t('yoagent.openSession', {session});
    code.replaceWith(link);
    link.appendChild(code);
  });
}

function installYoagentSessionLinks(container) {
  if (!container) return;
  linkYoagentSessionCodeReferences(container);
  return bindScopedOnce(container, 'yoagent-session-links', scope => (
    scope.ownEvent('click', container, 'click', handleYoagentSessionLinkClick)
  ));
}

function renderConversationMessageMarkdown(node = document.getElementById('yoagent-content')) {
  // Render assistant chat replies through the Markdown pipeline so bold titles, code, lists, and links
  // display formatted. Without marked.js the escaped-text fallback stays.
  if (!node || typeof window.marked === 'undefined') return;
  (node.querySelectorAll?.('.yoagent-global [data-yoagent-global-markdown]') || []).forEach(body => {
    renderMarkdownPreviewInto(body, yoagentTightMarkdown(body.textContent || ''));
    installYoagentSessionLinks(body);
    body.removeAttribute('data-yoagent-global-markdown');
  });
  (node.querySelectorAll?.('.yoagent-message.assistant [data-yoagent-markdown]') || []).forEach(body => {
    renderMarkdownPreviewInto(body, yoagentTightMarkdown(body.textContent || ''));
    installYoagentSessionLinks(body);
    body.removeAttribute('data-yoagent-markdown');
  });
}

function renderYoagentPanel(options = {}) {
  const node = document.getElementById('yoagent-content');
  if (!node) return;
  const scrollState = yoagentChatScrollState(node);
  const openDetails = yoagentOpenMessageDetailsState(node);
  const shouldScrollBottom = yoagentShouldScrollBottom(options, scrollState);
  const input = node.querySelector('[data-yoagent-chat-input]');
  const inputFocused = input && document.activeElement === input;
  const selectionStart = inputFocused ? input.selectionStart : null;
  const selectionEnd = inputFocused ? input.selectionEnd : null;
  if (input && options.preserveDraft !== false) yoagentChatState.draft = input.value || '';
  if (yoagentBusyUiIsMounted(node) && options.allowBusyRebuild !== true) {
    if (refreshYoagentSummaryRegions(node)) {
      if (shouldScrollBottom) scrollYoagentChatToBottom(node);
      else restoreYoagentChatScrollState(node, scrollState);
      restoreYoagentChatInputFocus(node, inputFocused, selectionStart, selectionEnd);
    }
    return;
  }
  if (options.summaryOnly && refreshYoagentSummaryRegions(node)) {
    if (shouldScrollBottom) scrollYoagentChatToBottom(node);
    else restoreYoagentChatScrollState(node, scrollState);
    restoreYoagentChatInputFocus(node, inputFocused, selectionStart, selectionEnd);
    return;
  }
  node.innerHTML = yoagentChatHtml();
  renderConversationMessageMarkdown(node);
  restoreYoagentOpenMessageDetailsState(node, openDetails);
  installYoagentChatScrollTracker(node);
  if (shouldScrollBottom) {
    requestAnimationFrame(() => scrollYoagentChatToBottom(node));
    setTimeout(() => scrollYoagentChatToBottom(node), 0);
  } else {
    restoreYoagentChatScrollState(node, scrollState);
  }
  if (options.focusInput) {
    requestAnimationFrame(() => focusYoagentChatInput(node));
    return;
  }
  if (!inputFocused) return;
  restoreYoagentChatInputFocus(node, inputFocused, selectionStart, selectionEnd);
}

function infoBranchRows() {
  return rawInfoBranchRows();
}

const infoGroupingStorageKey = 'yomux.info.grouping.v1';
const infoLegacyGroupingStorageKey = 'yomux.info2.grouping.v1';
const infoSortStorageKey = 'yomux.info.sort.v1';
const infoLegacySortStorageKey = 'yomux.info2.sort.v1';
const infoDefaultGrouping = Object.freeze(['tab', 'path', 'tmux-window']);
const infoDefaultSort = Object.freeze({key: 'date', dir: 'desc'});
const infoSearchMaxLength = 240;
const infoSortDefs = Object.freeze([
  {key: 'name', dir: 'asc', value: 'name:asc', labelKey: 'finder.sort.az'},
  {key: 'name', dir: 'desc', value: 'name:desc', labelKey: 'finder.sort.za'},
  {key: 'date', dir: 'desc', value: 'date:desc', labelKey: 'common.sort.recent'},
  {key: 'date', dir: 'asc', value: 'date:asc', labelKey: 'finder.sort.oldest'},
]);
const infoDimensionDefs = Object.freeze([
  {key: 'tab', labelKey: 'info.dimension.tab', legacyKeys: ['tab']},
  {key: 'tmux-session', labelKey: 'info.field.tabTmuxSession', legacyKeys: [], userSelectable: false},
  {key: 'tmux-window', labelKey: 'info.field.tmuxWindow', legacyKeys: ['tmux-window']},
  {key: 'tmux-pane', labelKey: 'info.field.tmuxWindow', legacyKeys: [], userSelectable: false},
  {key: 'ai', labelKey: 'info.dimension.ai', legacyKeys: ['ai']},
  {key: 'path', labelKey: 'common.pathLabel', legacyKeys: ['path']},
  {key: 'git-worktree', labelKey: 'common.pathLabel', legacyKeys: [], userSelectable: false},
  {key: 'local-repository', labelKey: 'common.pathLabel', legacyKeys: [], userSelectable: false},
  {key: 'hosted-repository', labelKey: 'common.pathLabel', legacyKeys: [], userSelectable: false},
  {key: 'branch', labelKey: 'common.branchLabel', legacyKeys: ['branch']},
  {key: 'pr', labelKey: 'common.pullRequestShort', legacyKeys: ['pr']},
  {key: 'linear', labelKey: 'info.field.linear', legacyKeys: ['linear']},
]);
const infoPresetDefs = Object.freeze([
  {key: 'tab-tmux-window', labelKey: 'info.preset.tabTmuxWindow.label', titleKey: 'info.preset.tabTmuxWindow.title', grouping: ['tab', 'tmux-window', 'path']},
  {key: 'tab-path', labelKey: 'info.preset.tabPath.label', titleKey: 'info.preset.tabPath.title', grouping: ['tab', 'path', 'tmux-window']},
  {key: 'path-branch', labelKey: 'info.preset.pathBranch.label', titleKey: 'info.preset.pathBranch.title', grouping: ['git-worktree', 'local-repository', 'branch']},
  {key: 'linear-pr', labelKey: 'info.preset.linearPr.label', titleKey: 'info.preset.linearPr.title', grouping: ['linear', 'pr']},
  {key: 'pr-branch', labelKey: 'info.preset.prBranch.label', titleKey: 'info.preset.prBranch.title', grouping: ['hosted-repository', 'pr', 'branch']},
]);
let infoGrouping = readStoredInfoGrouping();
let infoSort = readStoredInfoSort();
let infoSearch = '';
const infoCollapsedGroupKeys = new Set();

function localizedInfoDefinition(definition) {
  return {
    ...definition,
    ...(definition.labelKey ? {label: t(definition.labelKey)} : {}),
    ...(definition.titleKey ? {title: t(definition.titleKey)} : {}),
  };
}

function infoGroupDimensions() {
  return infoDimensionDefs.map(localizedInfoDefinition);
}

function infoGroupDimensionAllowedAtLevel(key, level, grouping = []) {
  const dimension = String(key || '').trim();
  const index = Number(level);
  if (!dimension || !Number.isInteger(index) || index < 0 || index > 5) return false;
  if (dimension === 'ai' && index === 0) return false;
  if (dimension === 'tmux-window' || dimension === 'tmux-pane') {
    const parent = Array.isArray(grouping) ? String(grouping[0] || '') : '';
    return index >= 1 && ['tab', 'tmux-session'].includes(parent);
  }
  return true;
}

function infoGroupDimensionsForLevel(level = 0, grouping = infoGrouping) {
  const index = Number(level);
  const normalizedIndex = Number.isInteger(index) ? Math.max(0, Math.min(5, index)) : 0;
  const activeGrouping = Array.isArray(grouping) ? grouping.slice() : normalizeInfoGrouping(grouping);
  const selectedKey = String(activeGrouping[normalizedIndex] || '');
  const dimensions = infoDimensionDefs
    .filter(dimension => dimension.userSelectable !== false || dimension.key === selectedKey)
    .filter(dimension => infoGroupDimensionAllowedAtLevel(dimension.key, normalizedIndex, activeGrouping))
    .map(localizedInfoDefinition);
  const selected = dimensions.find(dimension => dimension.key === selectedKey);
  const ordered = selected ? [selected, ...dimensions.filter(dimension => dimension !== selected)] : dimensions;
  const labels = new Set();
  return ordered.filter(dimension => {
    const label = String(dimension.label || dimension.key);
    if (labels.has(label)) return false;
    labels.add(label);
    return true;
  });
}

function infoSortFields() {
  return infoSortDefs.map(localizedInfoDefinition);
}

function infoGroupingPresets() {
  return infoPresetDefs.map(preset => {
    const localized = localizedInfoDefinition(preset);
    if (preset.key === 'tab-tmux-window') {
      localized.label = `${localized.label} > ${t('common.pathLabel')}`;
      localized.title = localized.label;
    }
    return {...localized, grouping: preset.grouping.slice()};
  });
}

function normalizeInfoGrouping(value, options = {}) {
  const valid = new Set(infoDimensionDefs.map(dimension => dimension.key));
  const input = Array.isArray(value) ? value : String(value || '').split(/[,\s|>]+/);
  const candidates = [];
  for (const item of input) {
    const key = String(item || '').trim();
    if (!key || !valid.has(key) || candidates.includes(key)) continue;
    candidates.push(key);
  }
  const migrated = options.migrateLegacyPresets ? normalizeInfoLegacyPresetGrouping(candidates) : candidates;
  const result = [];
  for (const key of Array.isArray(migrated) ? migrated : []) {
    if (!infoGroupDimensionAllowedAtLevel(key, result.length, result)) continue;
    result.push(key);
    if (result.length >= 6) break;
  }
  return (result.length ? result : infoDefaultGrouping).slice();
}

function normalizeInfoLegacyPresetGrouping(grouping) {
  const key = (Array.isArray(grouping) ? grouping : []).join('|');
  if (key === 'tab|tmux-window') return ['tab', 'tmux-window', 'path'];
  if (key === 'tab|ai|path|branch') return ['tab', 'path', 'tmux-window'];
  if (key === 'path|branch|tab|ai') return ['path', 'branch'];
  if (key === 'branch|path|tab|ai') return ['path', 'branch'];
  if (key === 'ai|tab|path|branch') return ['linear', 'pr'];
  return Array.isArray(grouping) ? grouping.slice() : infoDefaultGrouping.slice();
}

function readStoredInfoGrouping() {
  const raw = storageGet(infoGroupingStorageKey, '') || storageGet(infoLegacyGroupingStorageKey, '');
  if (!raw) return infoDefaultGrouping.slice();
  return normalizeInfoGrouping(safeJsonParse(raw, raw), {migrateLegacyPresets: true});
}

function writeInfoGrouping(value) {
  infoGrouping = normalizeInfoGrouping(value);
  storageSet(infoGroupingStorageKey, JSON.stringify(infoGrouping));
  return infoGrouping.slice();
}

function currentInfoGrouping() {
  return infoGrouping.slice();
}

function normalizeInfoSort(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = raw.trim().startsWith('{') ? JSON.parse(raw) : raw;
    } catch (_) {
      raw = value;
    }
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (['date-desc', 'date:desc', 'new', 'recent'].includes(text)) raw = {key: 'date', dir: 'desc'};
    else if (['date-asc', 'date:asc', 'old', 'oldest'].includes(text)) raw = {key: 'date', dir: 'asc'};
    else if (['name-asc', 'name:asc', 'az', 'a-z'].includes(text)) raw = {key: 'name', dir: 'asc'};
    else if (['name-desc', 'name:desc', 'za', 'z-a'].includes(text)) raw = {key: 'name', dir: 'desc'};
    else {
      const [key, dir] = text.split(/[:|,]/);
      raw = {key, dir};
    }
  }
  const rawKey = String(raw?.key || '').trim();
  const key = rawKey === 'date' ? 'date' : (rawKey ? 'name' : infoDefaultSort.key);
  const dir = String(raw?.dir || '').trim() === 'asc' ? 'asc' : 'desc';
  return {key, dir};
}

function readStoredInfoSort() {
  return normalizeInfoSort(storageGet(infoSortStorageKey, '') || storageGet(infoLegacySortStorageKey, '') || JSON.stringify(infoDefaultSort));
}

function writeInfoSort(value) {
  infoSort = normalizeInfoSort(value);
  storageSet(infoSortStorageKey, JSON.stringify(infoSort));
  return {...infoSort};
}

function currentInfoSort() {
  return {...infoSort};
}

function normalizeInfoSearch(value) {
  return String(value || '').slice(0, infoSearchMaxLength);
}

function currentInfoSearch() {
  return infoSearch;
}

function infoTreeGroupIdentity(group = {}) {
  const key = group.key ?? group.label ?? group.title ?? '';
  return [String(group.dimension || ''), String(key)];
}

function infoTreeGroupCollapseKey(group = {}, ancestorGroupIdentities = []) {
  const identities = Array.isArray(ancestorGroupIdentities) ? ancestorGroupIdentities.slice() : [];
  identities.push(infoTreeGroupIdentity(group));
  return encodeURIComponent(JSON.stringify(identities));
}

function setInfoTreeGroupCollapsed(key, collapsed) {
  const groupKey = String(key || '');
  if (!groupKey) return false;
  const wasCollapsed = infoCollapsedGroupKeys.has(groupKey);
  if (collapsed) infoCollapsedGroupKeys.add(groupKey);
  else infoCollapsedGroupKeys.delete(groupKey);
  return infoCollapsedGroupKeys.has(groupKey) !== wasCollapsed;
}

function pruneInfoTreeCollapsedGroups(activeKeys) {
  if (!(activeKeys instanceof Set) || !infoCollapsedGroupKeys.size) return;
  [...infoCollapsedGroupKeys].forEach(key => {
    if (!activeKeys.has(key)) infoCollapsedGroupKeys.delete(key);
  });
}

function refreshInfoGroupingControls() {
  document.querySelectorAll('.info-tree-actions-bar').forEach(bar => {
    const actions = bar.querySelector('.info-subtab-actions');
    bar.innerHTML = `${typeof infoGroupingControlsHtml === 'function' ? infoGroupingControlsHtml() : ''}${actions ? actions.outerHTML : ''}`;
  });
}

function setInfoGrouping(value) {
  const next = writeInfoGrouping(value);
  refreshInfoGroupingControls();
  renderInfoPanel();
  return next;
}

function setInfoSort(value, options = {}) {
  writeInfoSort(value);
  refreshInfoGroupingControls();
  renderInfoPanel();
  return {...infoSort};
}

function setInfoSortMode(value, options = {}) {
  return setInfoSort(value, options);
}

function setInfoSearch(value, options = {}) {
  infoSearch = normalizeInfoSearch(value);
  if (options.refreshControls === true) refreshInfoGroupingControls();
  if (options.render !== false) renderInfoPanel();
  return infoSearch;
}

function setInfoGroupingPreset(key) {
  const preset = infoPresetDefs.find(item => item.key === key);
  if (preset) setInfoGrouping(preset.grouping);
}

function setInfoGroupingLevel(level, value) {
  const index = Number(level);
  if (!Number.isInteger(index) || index < 0 || index > 5) return;
  const next = infoGrouping.slice();
  const key = String(value || '').trim();
  next[index] = key;
  setInfoGrouping(next);
}

function infoRecordAiKind(record = {}) {
  const direct = String(record?.aiAgentKey || record?.aiKind || '').trim();
  if (direct && direct !== '__no_ai__' && direct !== 'no-ai') return direct;
  const label = String(record?.aiAgentLabel || record?.aiLabel || '').trim();
  if (!label || /^no\s+ai$/i.test(label)) return '';
  if (label.includes(':')) return label.split(':').pop().trim();
  return label;
}

function infoRecordAiAgentLabel(record = {}) {
  return infoAgentKindLabel(infoRecordAiKind(record));
}

function infoRecordTmuxWindowIndex(record = {}) {
  const value = record?.aiWindowIndex ?? record?.aiWindow;
  return typeof tmuxWindowIndexKey === 'function' ? tmuxWindowIndexKey(value) : String(value ?? '').trim();
}

function infoRecordTmuxWindowLabel(record = {}) {
  if (!infoRecordHasAi(record)) return t('info.missing.tmuxWindow');
  return String(record?.tmuxWindowLabel || record?.aiLabel || '').trim() || t('info.field.tmuxWindow');
}

function infoRecordTmuxWindowKey(record = {}) {
  const explicit = String(record?.tmuxWindowKey || '').trim();
  if (explicit) return explicit;
  if (!infoRecordHasAi(record)) return '__no_tmux_window__';
  const index = infoRecordTmuxWindowIndex(record);
  return `${record?.tabSession || record?.tabKey || 'no-tab'}:${index || infoRecordTmuxWindowLabel(record)}:${infoRecordTmuxWindowLabel(record)}`;
}

function infoDimensionValue(record, dimension) {
  const fallback = {key: 'none', label: t('info.group.none'), title: ''};
  if (!record || !dimension) return fallback;
  if (dimension === 'tab') return {key: record.tabKey, label: record.tabLabel, title: record.tabTitle, sortValue: infoRecordNumericSortValue(record, 'tab')};
  if (dimension === 'tmux-session') return {key: record.tmuxSessionKey, label: record.tmuxSessionLabel, title: record.tmuxSessionTitle, sortValue: infoRecordNumericSortValue(record, 'tmux-session')};
  if (dimension === 'tmux-window') return {key: infoRecordTmuxWindowKey(record), label: infoRecordTmuxWindowLabel(record), title: record.tmuxWindowTitle || record.aiTitle || infoRecordTmuxWindowLabel(record), sortValue: infoRecordNumericSortValue(record, 'tmux-window')};
  if (dimension === 'tmux-pane') return {key: record.tmuxPaneKey, label: record.tmuxPaneLabel, title: record.tmuxPaneTitle, sortValue: infoRecordNumericSortValue(record, 'tmux-pane')};
  if (dimension === 'ai') return {key: infoRecordAiKind(record) || '__no_ai__', label: infoRecordAiAgentLabel(record), title: record.aiAgentTitle || infoRecordAiAgentLabel(record)};
  if (dimension === 'path') return {key: record.pathKey, label: record.pathTitle || record.pathLabel, title: record.pathTitle};
  if (dimension === 'git-worktree') return {key: record.gitWorktreeKey, label: record.gitWorktreeLabel, title: record.gitWorktreeTitle};
  if (dimension === 'local-repository') return {key: record.localRepositoryKey, label: record.localRepositoryLabel, title: record.localRepositoryTitle};
  if (dimension === 'hosted-repository') return {key: record.hostedRepositoryKey, label: record.hostedRepositoryLabel, title: record.hostedRepositoryTitle};
  if (dimension === 'branch') return {key: record.branchKey, label: record.branchLabel, title: record.branchTitle};
  if (dimension === 'pr') return {key: record.prKey, label: record.prTitle || record.prLabel, title: record.prTitle, sortValue: infoRecordNumericSortValue(record, 'pr')};
  if (dimension === 'linear') return {key: record.linearKey, label: record.linearTitle || record.linearLabel, title: record.linearTitle, sortValue: infoRecordNumericSortValue(record, 'linear')};
  return fallback;
}

function infoFirstIntegerFromValue(value) {
  const match = String(value || '').match(/\d+/);
  return match ? Number(match[0]) : NaN;
}

function infoPrNumberFromValue(value) {
  const direct = Number(value);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const text = String(value || '');
  const hashMatch = text.match(/#\s*(\d+)/);
  if (hashMatch) return Number(hashMatch[1]);
  const urlMatch = text.match(/\/pull\/(\d+)(?:\D|$)/);
  return urlMatch ? Number(urlMatch[1]) : NaN;
}

function infoRowPrNumber(row = {}) {
  for (const value of [row.prNumber, row.prLabel, row.prTitle, row.prSort, row.prUrl]) {
    const number = infoPrNumberFromValue(value);
    if (Number.isFinite(number)) return number;
  }
  return NaN;
}

function infoRelationshipRecords(rows = infoBranchRows()) {
  const records = [];
  const noTab = {
    session: '',
    label: t('info.missing.tabAndAi'),
    title: t('info.missing.tabOrAiForBranch'),
    kind: '',
    window: '',
    tabLabel: t('info.missing.tab'),
    aiLabel: t('info.missing.ai'),
  };
  for (const row of Array.isArray(rows) ? rows : []) {
    const directTabAgents = Array.isArray(row?.tabAgents) && row.tabAgents.length ? row.tabAgents : [];
    const pathTabAgents = Array.isArray(row?.pathTabAgents) && row.pathTabAgents.length ? row.pathTabAgents : [];
    const tabAgents = directTabAgents.length ? directTabAgents : (pathTabAgents.length ? pathTabAgents : [noTab]);
    for (const agent of tabAgents) {
      const session = String(agent?.session || '');
      const tabLabel = String(agent?.tabLabel || (session && typeof sessionLabel === 'function' ? sessionLabel(session) : session) || t('info.missing.tab'));
      const aiLabel = String(agent?.aiLabel || infoTabAgentAiLabel(agent));
      const aiKind = String(agent?.kind || '');
      const tmuxWindowIndex = String(agent?.windowIndex ?? agent?.window_index ?? agent?.window ?? '');
      const tmuxWindowKey = tmuxWindowIndex
        ? `${session || 'no-tab'}:${tmuxWindowIndex}:${aiLabel}`
        : '__no_tmux_window__';
      const tmuxWindowLabel = tmuxWindowKey === '__no_tmux_window__' ? t('info.missing.tmuxWindow') : aiLabel;
      const path = String(row?.path || '');
      const branch = String(row?.branch || '');
      const linearLabel = Array.isArray(row?.linearItems) && row.linearItems.length
        ? row.linearItems.map(item => item.identifier || item.url || '').filter(Boolean).join(', ')
        : String(row?.linearTitle || '').trim();
      const prKeyLabel = String(row?.prLabel || row?.prSort || row?.prTitle || '').trim();
      const prDisplayLabel = String(row?.prDescriptionTitle || row?.prTitle || row?.prSort || row?.prLabel || '').trim();
      const prNumber = infoRowPrNumber(row);
      const prCompactLabel = Number.isFinite(prNumber) ? `#${prNumber}` : prKeyLabel;
      const tmuxSessionKey = String(agent?.tmux_session_id || session || '__no_tmux_session__');
      const tmuxSessionLabel = String(agent?.tmux_session_name || session || t('info.group.none'));
      const tmuxPaneKey = String(agent?.tmux_pane_id || agent?.pane_target || (session && agent?.pane !== undefined ? `${session}:${agent?.window || '0'}.${agent.pane}` : '__no_tmux_pane__'));
      const tmuxPaneLabel = String(agent?.tmux_pane_label || (agent?.pane !== undefined && agent?.pane !== '' ? `${agent?.window || '0'}.${agent.pane}` : t('info.group.none')));
      const tmuxPaneTarget = String(agent?.tmux_pane_target || agent?.pane_target || '');
      const gitWorktreeKey = String(row?.gitWorktreeId || row?.git_worktree_id || row?.pathKey || '__no_git_worktree__');
      const gitWorktreeLabel = String(row?.gitWorktreeLabel || row?.git_worktree_label || row?.pathLabel || t('info.missing.path'));
      const gitWorktreeTitle = String(row?.gitWorktreeTitle || row?.git_worktree_title || row?.pathTitle || gitWorktreeLabel);
      const localRepositoryKey = String(row?.localRepositoryId || row?.local_repository_id || gitWorktreeKey || '__no_local_repository__');
      const localRepositoryLabel = String(row?.localRepositoryLabel || row?.local_repository_label || gitWorktreeLabel);
      const localRepositoryTitle = String(row?.localRepositoryTitle || row?.local_repository_title || localRepositoryLabel);
      const hostedRepositoryKey = String(row?.hostedRepositoryId || row?.hosted_repository_id || '__no_hosted_repository__');
      const hostedRepositoryLabel = String(row?.hostedRepositoryLabel || row?.hosted_repository_label || t('info.group.none'));
      const hostedRepositoryTitle = String(row?.hostedRepositoryTitle || row?.hosted_repository_title || hostedRepositoryLabel);
      records.push({
        id: [path, branch, session || 'no-tab', aiKind || 'no-ai', tmuxWindowIndex, prCompactLabel || prKeyLabel, linearLabel].join('\n'),
        tabKey: session || '__no_tab__',
        tabSession: session,
        tabLabel,
        tabTitle: String(agent?.title || tabLabel),
        tmuxSessionKey,
        tmuxSessionLabel,
        tmuxSessionTitle: tmuxSessionLabel,
        aiKey: `${agent?.kind || 'no-ai'}:${agent?.window || ''}:${aiLabel}`,
        aiKind,
        aiAgentKey: aiKind || '__no_ai__',
        aiAgentLabel: infoAgentKindLabel(aiKind),
        aiAgentTitle: infoAgentKindLabel(aiKind),
        aiWindow: String(agent?.window || ''),
        aiWindowIndex: String(agent?.windowIndex ?? agent?.window_index ?? agent?.window ?? ''),
        aiState: String(agent?.state || ''),
        aiPane: String(agent?.pane || ''),
        aiPaneTarget: String(agent?.pane_target || ''),
        tmuxPaneTarget,
        aiCurrent: agent?.current === true,
        aiWindowActive: agent?.window_active === true,
        aiPid: tmuxWindowProcessPid(agent),
        aiWorkingStoppedTs: Number.isFinite(Number(agent?.working_stopped_ts)) ? Number(agent.working_stopped_ts) : 0,
        aiIdleSince: Number.isFinite(Number(agent?.idle_since)) ? Number(agent.idle_since) : 0,
        aiLastActiveTs: Number.isFinite(Number(agent?.last_active_ts)) ? Number(agent.last_active_ts) : 0,
        aiLabel,
        aiTitle: String(agent?.title || aiLabel),
        tmuxWindowKey,
        tmuxWindowLabel,
        tmuxWindowTitle: String(agent?.title || tmuxWindowLabel),
        tmuxPaneKey,
        tmuxPaneLabel,
        tmuxPaneTitle: tmuxPaneTarget || tmuxPaneLabel,
        pathKey: infoNormalizedPath(path) || '__no_path__',
        pathLabel: String(row?.pathLabel || compactHomePath(path) || t('info.missing.path')),
        pathTitle: String(row?.pathTitle || path || t('info.missing.path')),
        pathActivityTs: Number.isFinite(row?.pathActivityTs) ? row.pathActivityTs : 0,
        pathActivitySource: String(row?.pathActivitySource || ''),
        pathObservations: Array.isArray(row?.pathObservations) ? row.pathObservations.slice(0, 100) : [],
        gitWorktreeKey,
        gitWorktreeLabel,
        gitWorktreeTitle,
        localRepositoryKey,
        localRepositoryLabel,
        localRepositoryTitle,
        hostedRepositoryKey,
        hostedRepositoryLabel,
        hostedRepositoryTitle,
        hostedRepositoryProvider: row?.hostedRepositoryProvider || '',
        branchKey: branch || '__no_branch__',
        branchLabel: branch || t('info.missing.branch'),
        branchTitle: branch || t('info.missing.branch'),
        branchHtml: row?.branchHtml || esc(branch || t('info.missing.branch')),
        branchState: normalizeInfoBranchState(row?.branchState),
        prKey: prCompactLabel || prKeyLabel || '__no_pr__',
        prLabel: prCompactLabel || prKeyLabel || prDisplayLabel || t('info.missing.pr'),
        prTitle: prDisplayLabel || prCompactLabel || t('info.missing.pr'),
        prNumber: Number.isFinite(prNumber) ? prNumber : null,
        prUrl: String(row?.prUrl || ''),
        prValues: Array.isArray(row?.prValues) ? row.prValues.slice() : [],
        githubIssues: Array.isArray(row?.githubIssues) ? row.githubIssues : [],
        prLookupState: String(row?.prLookupState || ''),
        prClass: String(row?.prClass || ''),
        prLifecycleText: String(row?.prLifecycleText || ''),
        prLifecycleClass: String(row?.prLifecycleClass || ''),
        prCiText: String(row?.prCiText || ''),
        prCiClass: String(row?.prCiClass || ''),
        prHtml: infoPrCellHtml(row) || '',
        linearKey: linearLabel || '__no_linear__',
        linearLabel: linearLabel || t('info.missing.linear'),
        linearTitle: String(row?.linearTitle || linearLabel || t('info.missing.linear')),
        linearHtml: infoLinearCellHtml(row) || '',
        linearItems: Array.isArray(row?.linearItems) ? row.linearItems.slice(0, 20) : [],
        desc: String(row?.desc || ''),
        updated: String(row?.updatedText || row?.updated || ''),
        updatedTitle: String(row?.updatedTitle || row?.updated || ''),
        updatedTs: Number.isFinite(row?.updatedTs) ? row.updatedTs : 0,
        updatedSource: String(row?.updatedSource || ''),
      });
    }
  }
  return infoSortedRecords(records, infoSort);
}

function infoCompareLabels(left, right, direction = 1) {
  const leftMissing = infoRecordMissingValue(left);
  const rightMissing = infoRecordMissingValue(right);
  if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
  return String(left || '').localeCompare(String(right || ''), undefined, {sensitivity: 'base'}) * direction;
}

function infoCompareNumbers(left, right, direction = 1) {
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  const leftHasNumber = Number.isFinite(leftNumber);
  const rightHasNumber = Number.isFinite(rightNumber);
  if (leftHasNumber && rightHasNumber && leftNumber !== rightNumber) return (leftNumber - rightNumber) * direction;
  if (leftHasNumber !== rightHasNumber) return leftHasNumber ? -1 : 1;
  return 0;
}

function infoRecordPrNumber(record = {}) {
  for (const value of [record.prNumber, record.prLabel, record.prTitle, record.prKey]) {
    const number = infoPrNumberFromValue(value);
    if (Number.isFinite(number)) return number;
  }
  return NaN;
}

function infoFirstRecordNumber(record = {}, values = []) {
  for (const value of values) {
    const number = infoFirstIntegerFromValue(value);
    if (Number.isFinite(number)) return number;
  }
  return NaN;
}

function infoRecordLinearNumber(record = {}) {
  const items = Array.isArray(record.linearItems) ? record.linearItems : [];
  for (const item of items) {
    const number = infoFirstRecordNumber(item, [item?.identifier, item?.title, item?.url]);
    if (Number.isFinite(number)) return number;
  }
  return infoFirstRecordNumber(record, [record.linearKey, record.linearLabel, record.linearTitle]);
}

function infoRecordNumericSortValue(record = {}, dimension = '') {
  if (dimension === 'pr') return infoRecordPrNumber(record);
  if (dimension === 'linear') return infoRecordLinearNumber(record);
  if (dimension === 'tab') return infoFirstRecordNumber(record, [record.tabKey, record.tabLabel, record.tabTitle, record.tabSession]);
  if (dimension === 'tmux-session') return infoFirstRecordNumber(record, [record.tmuxSessionLabel, record.tmuxSessionKey]);
  if (dimension === 'tmux-window') return infoFirstRecordNumber(record, [infoRecordTmuxWindowIndex(record), infoRecordTmuxWindowLabel(record), record.aiLabel, record.aiKey, record.aiTitle]);
  if (dimension === 'tmux-pane') return infoFirstRecordNumber(record, [record.tmuxPaneLabel, record.tmuxPaneKey]);
  return NaN;
}

function infoCompareNumberThenLabel(leftNumber, rightNumber, leftLabel, rightLabel, direction = 1) {
  const leftMissing = infoRecordMissingValue(leftLabel);
  const rightMissing = infoRecordMissingValue(rightLabel);
  if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
  const leftHasNumber = Number.isFinite(Number(leftNumber));
  const rightHasNumber = Number.isFinite(Number(rightNumber));
  if (leftHasNumber && rightHasNumber && Number(leftNumber) !== Number(rightNumber)) return (Number(leftNumber) - Number(rightNumber)) * direction;
  if (leftHasNumber !== rightHasNumber) return leftHasNumber ? -1 : 1;
  return infoCompareLabels(leftLabel, rightLabel, direction);
}

function infoCompareRecordNumberThenLabel(left = {}, right = {}, dimension = '', direction = 1) {
  return infoCompareNumberThenLabel(
    infoRecordNumericSortValue(left, dimension),
    infoRecordNumericSortValue(right, dimension),
    infoRecordLabel(left, dimension),
    infoRecordLabel(right, dimension),
    direction,
  );
}

function infoRecordLabel(record = {}, dimension = '') {
  if (dimension === 'tab') return record.tabLabel;
  if (dimension === 'tmux-session') return record.tmuxSessionLabel;
  if (dimension === 'tmux-window') return infoRecordTmuxWindowLabel(record);
  if (dimension === 'tmux-pane') return record.tmuxPaneLabel;
  if (dimension === 'ai') return infoRecordAiAgentLabel(record);
  if (dimension === 'linear') return record.linearLabel || record.linearTitle;
  if (dimension === 'pr') return record.prLabel || record.prTitle;
  if (dimension === 'path') return record.pathLabel;
  if (dimension === 'git-worktree') return record.gitWorktreeLabel;
  if (dimension === 'local-repository') return record.localRepositoryLabel;
  if (dimension === 'hosted-repository') return record.hostedRepositoryLabel;
  if (dimension === 'branch') return record.branchLabel;
  return '';
}

function infoSearchField(kind, ...values) {
  const text = values.map(singleLineText).filter(Boolean).join(' ');
  return text ? {kind, text} : null;
}

function infoSearchFields(kind, ...values) {
  const seen = new Set();
  return values
    .map(singleLineText)
    .filter(Boolean)
    .filter(value => {
      const key = value.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(text => ({kind, text}));
}

function infoPrSearchText(record = {}) {
  if (String(record?.prKey || '') === '__no_pr__') return '';
  const label = String(record?.prLabel || '').trim();
  const title = String(record?.prTitle || '').trim();
  const numberText = Number.isFinite(record?.prNumber)
    ? `#${record.prNumber}`
    : (!infoRecordMissingValue(label) ? label : '');
  const description = title && numberText && title.startsWith(numberText)
    ? title.slice(numberText.length).trim()
    : title;
  return [numberText, description, record.prLifecycleText, record.prCiText].filter(Boolean).join(' ');
}

function infoLinearSearchFields(record = {}) {
  if (String(record?.linearKey || '') === '__no_linear__') return [];
  const items = Array.isArray(record?.linearItems) ? record.linearItems : [];
  const fields = items
    .map(item => infoSearchField('linear', item?.identifier, item?.title, item?.state))
    .filter(Boolean);
  const label = String(record?.linearLabel || '').trim();
  const title = String(record?.linearTitle || '').trim();
  const description = title && label && title.startsWith(label) ? title.slice(label.length).trim() : title;
  const fallback = infoSearchField('linear', label, description);
  if (fallback) fields.push(fallback);
  return fields;
}

function infoRecordSearchFields(record = {}) {
  const observations = Array.isArray(record?.pathObservations) ? record.pathObservations : [];
  const observationFields = observations.flatMap(observation => [
    infoSearchField('path', observation?.path),
    infoSearchField('ai', observation?.actorKind),
    infoSearchField('observation-source', observation?.source),
  ]).filter(Boolean);
  return [
    ...infoSearchFields('tab', sessionLabel(record.tabSession), record.tabLabel, record.tabSession),
    infoSearchField('tmux-session', record.tmuxSessionLabel, record.tmuxSessionKey, record.tabSession),
    ...infoSearchFields('tmux-window', infoRecordTmuxWindowLabel(record), record.aiWindowIndex, record.aiPaneTarget),
    infoSearchField('tmux-pane', record.tmuxPaneLabel, record.tmuxPaneKey, record.tmuxPaneTarget, record.aiPaneTarget, record.aiPane),
    ...(infoRecordHasAi(record) ? infoSearchFields('ai', infoRecordAiAgentLabel(record), infoRecordAiKind(record)) : []),
    !infoRecordMissingValue(record?.pathLabel) && String(record?.pathKey || '') !== '__no_path__'
      ? infoSearchField('path', record.pathTitle || record.pathLabel)
      : null,
    infoSearchField('git-worktree', record.gitWorktreeLabel, record.gitWorktreeTitle),
    infoSearchField('local-repository', record.localRepositoryLabel, record.localRepositoryTitle),
    infoSearchField('hosted-repository', record.hostedRepositoryLabel, record.hostedRepositoryTitle),
    !infoRecordMissingValue(record?.branchLabel) && String(record?.branchKey || '') !== '__no_branch__'
      ? infoSearchField('branch', record.branchTitle || record.branchLabel)
      : null,
    infoSearchField('pr', infoPrSearchText(record)),
    ...infoLinearSearchFields(record),
    ...observationFields,
    !infoRecordMissingValue(record?.updated) ? infoSearchField('updated', record.updated) : null,
  ].filter(Boolean);
}

function infoSearchFieldMatches(field = {}, query = infoSearch) {
  const text = String(query || '').trim();
  const value = String(field?.text || '');
  return Boolean(text && (value.toLocaleLowerCase().includes(text.toLocaleLowerCase()) || Number.isFinite(fuzzySearchScore(text, [value]))));
}

function infoRecordSearchKindMatches(record = {}, kind = '', query = infoSearch) {
  const text = String(query || '').trim();
  if (!text || !kind) return false;
  return infoRecordSearchFields(record).some(field => field.kind === kind && infoSearchFieldMatches(field, text));
}

function infoRecordMatchesSearch(record = {}, query = infoSearch) {
  const text = String(query || '').trim();
  if (!text) return true;
  // The fuzzy scorer ranks a query inside one field. Relationship search instead allows terms
  // to traverse canonical edges: e.g. a worktree path plus its RuntimeActor or Tmux target.
  const fields = infoRecordSearchFields(record);
  return String(text).split(/\s+/).filter(Boolean).every(token => fields.some(field => infoSearchFieldMatches(field, token)));
}

function infoFilteredRecords(records = [], query = infoSearch) {
  return (Array.isArray(records) ? records : []).filter(record => infoRecordMatchesSearch(record, query));
}

function infoSearchHighlightHtml(value, query = infoSearch) {
  return fuzzyHighlightHtml(query, value, {markClass: 'info-tree-search-match'});
}

function infoRecordSearchValueHtml(record = {}, kind = '', value = '', query = infoSearch) {
  return infoRecordSearchKindMatches(record, kind, query)
    ? infoSearchHighlightHtml(value, query)
    : esc(value);
}

function infoGroupSearchKindMatches(group = {}, query = infoSearch) {
  const dimension = String(group?.dimension || '');
  if (!dimension) return false;
  return (Array.isArray(group.records) ? group.records : []).some(record => infoRecordSearchKindMatches(record, dimension, query));
}

function infoGroupSearchValueHtml(group = {}, value = '', query = infoSearch) {
  return infoGroupSearchKindMatches(group, query)
    ? infoSearchHighlightHtml(value, query)
    : esc(value);
}

function infoHighlightedLinkHtml(url, label, title = '', className = '', highlight = false) {
  const labelHtml = highlight ? infoSearchHighlightHtml(label) : esc(label);
  if (!url) return `<span>${labelHtml}</span>`;
  const titleAttr = title ? ` title="${esc(title)}"` : '';
  const classAttr = className ? ` class="${esc(className)}"` : '';
  return `<a href="${esc(url)}" target="_blank" rel="noreferrer noopener" draggable="false"${titleAttr}${classAttr}>${labelHtml}</a>`;
}

function compareInfoRecords(left, right, sort = infoSort, options = {}) {
  const normalizedSort = normalizeInfoSort(sort);
  const direction = normalizedSort.dir === 'desc' ? -1 : 1;
  let result = 0;
  if (normalizedSort.key === 'date') {
    result = infoCompareNumbers(left?.updatedTs, right?.updatedTs, direction);
  } else {
    result = infoCompareLabels(left?.pathLabel, right?.pathLabel, direction)
      || infoCompareLabels(left?.branchLabel, right?.branchLabel, direction)
      || infoCompareRecordNumberThenLabel(left, right, 'tab', direction)
      || infoCompareRecordNumberThenLabel(left, right, 'ai', direction)
      || infoCompareRecordNumberThenLabel(left, right, 'linear', direction)
      || infoCompareRecordNumberThenLabel(left, right, 'pr', direction);
  }
  if (result || options.fallback === false) return result;
  return (right?.updatedTs || 0) - (left?.updatedTs || 0)
    || infoCompareLabels(left?.pathLabel, right?.pathLabel)
    || infoCompareLabels(left?.branchLabel, right?.branchLabel)
    || infoCompareLabels(left?.tabLabel, right?.tabLabel)
    || infoCompareLabels(left?.aiLabel, right?.aiLabel)
    || infoCompareLabels(left?.prLabel, right?.prLabel);
}

function infoSortedRecords(records = [], sort = infoSort) {
  return (Array.isArray(records) ? records : []).slice().sort((left, right) => compareInfoRecords(left, right, sort));
}

function infoGroupRepresentativeRecord(group, sort = infoSort) {
  return infoSortedRecords(group?.records || [], sort)[0] || {};
}

function infoGroupTree(records = infoRelationshipRecords(), grouping = infoGrouping, sort = infoSort) {
  const levels = normalizeInfoGrouping(grouping);
  const build = (items, depth) => {
    const dimension = levels[depth];
    const sortedItems = infoSortedRecords(items, sort);
    if (!dimension) return {type: 'leaf-list', records: sortedItems};
    const groups = new Map();
    for (const record of sortedItems) {
      const value = infoDimensionValue(record, dimension);
      const key = String(value.key || value.label || 'none');
      if (!groups.has(key)) groups.set(key, {type: 'group', dimension, key, label: String(value.label || t('info.group.none')), title: String(value.title || value.label || ''), sortValue: value.sortValue, count: 0, records: [], children: []});
      const group = groups.get(key);
      if (!Number.isFinite(Number(group.sortValue)) && Number.isFinite(Number(value.sortValue))) group.sortValue = value.sortValue;
      group.count += 1;
      group.records.push(record);
    }
    const children = [...groups.values()]
      .sort((left, right) => compareInfoGroups(left, right, sort))
      .map(group => {
        const childTree = build(group.records, depth + 1);
        return {...group, children: childTree.children || childTree.records || []};
      });
    return {type: 'tree', dimension, children};
  };
  return build(records, 0);
}

function compareInfoGroups(left, right, sort = infoSort) {
  const normalizedSort = normalizeInfoSort(sort);
  const direction = normalizedSort.dir === 'desc' ? -1 : 1;
  if (normalizedSort.key === 'date') {
    const selectedResult = compareInfoRecords(infoGroupRepresentativeRecord(left, sort), infoGroupRepresentativeRecord(right, sort), sort, {fallback: false});
    if (selectedResult) return selectedResult;
  } else if (left?.dimension === right?.dimension && ['tab', 'tmux-window', 'linear', 'pr'].includes(left?.dimension)) {
    return infoCompareNumberThenLabel(left.sortValue, right.sortValue, left?.label, right?.label, direction)
      || (right?.count || 0) - (left?.count || 0);
  }
  return infoCompareLabels(left?.label, right?.label, normalizedSort.key === 'date' ? 1 : direction)
    || (right?.count || 0) - (left?.count || 0);
}

function infoTreeItemClasses(baseClass, options = {}) {
  return [
    baseClass,
    'info-tree-item',
    options.first ? 'info-tree-item-first' : '',
    options.last ? 'info-tree-item-last' : '',
  ].filter(Boolean).join(' ');
}

function infoRecordMissingValue(value) {
  const text = String(value || '').trim();
  return !text || /^no\s+(?:path|pr|linear|tab|ai|branch|tmux\s+sub-window)$/i.test(text);
}

function infoRecordHasTab(record) {
  return !infoRecordMissingValue(record?.tabLabel) && String(record?.tabKey || '') !== '__no_tab__' && Boolean(record?.tabSession);
}

function infoRecordHasAi(record) {
  return !infoRecordMissingValue(record?.aiLabel)
    && !String(record?.aiKey || '').startsWith('no-ai:')
    && Boolean(record?.tabSession)
    && String(record?.aiWindow || '') !== '';
}

function infoTabIsShown(record = {}) {
  const session = String(record?.tabSession || record?.tabKey || '').trim();
  return Boolean(session && typeof itemIsActivePaneTab === 'function' && itemIsActivePaneTab(session));
}

function infoRecordTabValueHtml(record = {}, options = {}) {
  if (!infoRecordHasTab(record)) return '';
  const label = String(options.label || record?.tabLabel || record?.tabSession || '').trim();
  if (!label) return '';
  const active = infoTabIsShown(record);
  const title = String(options.title || record?.tabTitle || label);
  const attrs = [`data-info-tab-state="${active ? 'active' : 'inactive'}"`];
  if (options.action !== false) attrs.push(`data-info-open-tab="${esc(record.tabSession)}"`);
  const sessionText = sessionLabel(record.tabSession);
  const sessionLabelHtml = infoRecordSearchKindMatches(record, 'tab')
    ? infoSearchHighlightHtml(sessionText)
    : undefined;
  return tmuxPaneTabTokenHtml(record.tabSession, {
    tag: options.action === false ? 'span' : 'button',
    classes: ['info-tree-tab-token', options.action === false ? 'info-tree-tab-token-static' : 'info-tree-tab-token-action'],
    active,
    title,
    attrs,
    sessionLabelHtml,
    leadingHtml: options.leadingHtml,
  });
}

function infoStatusBadgeHtml(record, text, className, options = {}) {
  const label = String(text || '').trim();
  if (!label) return '';
  const labelHtml = options.highlight ? infoSearchHighlightHtml(label) : esc(label);
  return pullRequestStatusBadgeHtml(record?.tabSession, label, className, {labelHtml});
}

function infoRecordPrStatusHtml(record) {
  const parts = [];
  const highlight = infoRecordSearchKindMatches(record, 'pr');
  if (record?.prLifecycleText) parts.push(infoStatusBadgeHtml(record, record.prLifecycleText, record.prLifecycleClass, {highlight}));
  if (record?.prCiText) parts.push(infoStatusBadgeHtml(record, record.prCiText, record.prCiClass, {highlight}));
  return parts.filter(Boolean).join(' ');
}

function infoRecordPrLookupStateHtml(record) {
  const state = String(record?.prLookupState || '').trim();
  if (!['loading', 'none', 'stale', 'error', 'not-requested'].includes(state)) return '';
  const labels = {
    loading: t('common.loading'),
    none: t('info.group.none'),
    stale: t('dialog.staleStatus'),
    error: t('common.unknown'),
    'not-requested': t('notify.permission.default'),
  };
  return `<span class="info-tree-pr-lookup-state info-tree-pr-lookup-state-${esc(state)}">${esc(labels[state])}</span>`;
}

function infoRecordPrDescHtml(record) {
  const values = Array.isArray(record?.prValues) ? record.prValues.filter(Boolean) : [];
  if (values.length) {
    const highlight = infoRecordSearchKindMatches(record, 'pr');
    return values.map(value => {
      const number = Number(value?.number);
      const numberText = Number.isFinite(number) ? `#${number}` : String(value?.title || '').trim();
      const title = String(value?.title || value?.description || '').trim();
      const href = String(value?.url || '').trim();
      const lifecycle = pullRequestLifecycleStatus(value);
      const ci = pullRequestCiStatus(value);
      return [
        value.provider ? pullRequestLinkHtml(value) : infoHighlightedLinkHtml(href, numberText, href || title || numberText, pullRequestStatusClass(value), highlight),
        title ? (highlight ? infoSearchHighlightHtml(title) : esc(title)) : '',
        !value.provider && lifecycle?.text ? infoStatusBadgeHtml(record, lifecycle.text, lifecycle.className, {highlight}) : '',
        ci?.text ? infoStatusBadgeHtml(record, ci.text, ci.className, {highlight}) : '',
      ].filter(Boolean).join(' ');
    }).join('<br>');
  }
  if (String(record?.prKey || '') === '__no_pr__') return infoRecordPrLookupStateHtml(record);
  const text = String(record?.prTitle || record?.prLabel || '').trim();
  if (infoRecordMissingValue(text)) return infoRecordPrLookupStateHtml(record);
  const label = String(record?.prLabel || '').trim();
  const numberText = Number.isFinite(record?.prNumber)
    ? `#${record.prNumber}`
    : (!infoRecordMissingValue(label) ? label : '');
  const highlight = infoRecordSearchKindMatches(record, 'pr');
  if (!numberText) return infoHighlightedLinkHtml(record?.prUrl || '', text, record?.prUrl || record?.prTitle || text, record?.prClass || '', highlight);
  const description = text.startsWith(numberText) ? text.slice(numberText.length).trim() : (text === numberText ? '' : text);
  return [
    infoHighlightedLinkHtml(record?.prUrl || '', numberText, record?.prUrl || record?.prTitle || numberText, record?.prClass || '', highlight),
    description ? (highlight ? infoSearchHighlightHtml(description) : esc(description)) : '',
    infoRecordPrStatusHtml(record),
  ]
    .filter(Boolean)
    .join(' ');
}

function infoRecordPrCount(record = {}) {
  return Array.isArray(record?.prValues) ? new Set(record.prValues.map(value => String(value?.id || value?.url || value?.number || '')).filter(Boolean)).size : 0;
}

function infoRecordPrCountHtml(record = {}) {
  const count = infoRecordPrCount(record);
  if (count <= 1) return '';
  return `<span class="info-tree-pr-count">${esc(tPlural('info.count.pr', count))}</span>`;
}

function infoLinearItemDescHtml(item = {}, options = {}) {
  const identifier = String(item?.identifier || '').trim();
  const title = String(item?.title || '').trim();
  const url = String(item?.url || '').trim();
  if (!identifier && !title) return '';
  const href = url || linearIssueUrl(identifier);
  const highlight = options.highlight === true;
  const identifierHtml = identifier ? infoHighlightedLinkHtml(href, identifier, href || title || identifier, '', highlight) : '';
  const description = title && title !== identifier ? (highlight ? infoSearchHighlightHtml(title) : esc(title)) : '';
  return [identifierHtml, description].filter(Boolean).join(' ');
}

function infoRecordLinearDescHtml(record) {
  if (String(record?.linearKey || '') === '__no_linear__') return '';
  const highlight = infoRecordSearchKindMatches(record, 'linear');
  const items = Array.isArray(record?.linearItems) ? record.linearItems : [];
  const withDescriptions = items
    .map(item => ({
      identifier: String(item?.identifier || '').trim(),
      title: String(item?.title || '').trim(),
      url: String(item?.url || '').trim(),
    }))
    .filter(item => item.identifier || item.title);
  if (withDescriptions.length) {
    return withDescriptions.map(item => infoLinearItemDescHtml(item, {highlight})).filter(Boolean).join(' ');
  }
  const title = String(record?.linearTitle || '').trim();
  const label = String(record?.linearLabel || '').trim();
  if (infoRecordMissingValue(title) && infoRecordMissingValue(label)) return '';
  if (!infoRecordMissingValue(label)) {
    const description = title && title !== label
      ? (title.startsWith(label) ? title.slice(label.length).trim() : title)
      : '';
    const href = linearIssueUrl(label);
    return [
      infoHighlightedLinkHtml(href, label, href || title || label, '', highlight),
      description ? (highlight ? infoSearchHighlightHtml(description) : esc(description)) : '',
    ].filter(Boolean).join(' ');
  }
  return highlight ? infoSearchHighlightHtml(title) : esc(title);
}

function infoFieldLabel(kind) {
  const labels = {
    path: 'common.field.path',
    'git-worktree': 'common.pathLabel',
    'local-repository': 'common.pathLabel',
    'hosted-repository': 'common.pathLabel',
    branch: 'info.field.gitBranch',
    pr: 'info.field.githubPr',
    linear: 'info.field.linear',
    tab: 'info.field.tabTmuxSession',
    ai: 'info.dimension.ai',
    'tmux-window': 'info.field.tmuxWindow',
    'tmux-pane': 'info.field.tmuxWindow',
    updated: 'common.updated',
  };
  return t(labels[kind] || kind);
}

function infoRecordFieldHtml(kind, html, title = '') {
  if (!html) return '';
  const titleAttr = title ? ` title="${esc(title)}"` : '';
  const label = infoFieldLabel(kind);
  return `<div class="info-tree-field info-tree-field-${esc(kind)}"${titleAttr}>
      <span class="info-tree-field-label">${esc(label)}:</span>
      <span class="info-tree-field-value">${html}</span>
    </div>`;
}

function infoRecordAgentPayload(record) {
  const agent = {
    kind: record.aiKind,
    state: record.aiState,
    window: record.aiWindow,
    window_index: record.aiWindowIndex || record.aiWindow,
    pane: record.aiPane,
    pane_target: record.aiPaneTarget,
    current: record.aiCurrent === true,
    window_active: record.aiWindowActive === true,
    working_stopped_ts: record.aiWorkingStoppedTs,
    idle_since: record.aiIdleSince,
    last_active_ts: record.aiLastActiveTs,
    pid: record.aiPid,
  };
  return agent;
}

function infoRecordCanonicalAgent(record) {
  const session = String(record?.tabSession || '').trim();
  const windowIndex = infoRecordTmuxWindowIndex(record);
  if (!session || windowIndex === null || typeof agentWindowStatusForSessionWindow !== 'function') return null;
  const info = transcriptMetadataState.payload.sessions?.[session] || null;
  return agentWindowStatusForSessionWindow(
    session,
    windowIndex,
    info,
    autoApproveStates.get(session),
    record?.aiPaneTarget || record?.tmuxPaneTarget || '',
    record?.aiKind || record?.aiAgentKey || '',
  );
}

function infoRecordDisplayAgent(record) {
  return infoRecordCanonicalAgent(record) || {...infoRecordAgentPayload(record), state: ''};
}

function infoRecordAgentActivityItem(record) {
  if (!infoRecordHasAi(record)) return null;
  const agent = infoRecordCanonicalAgent(record);
  if (!agent) return null;
  return agentWindowActivityIconForStatusItem(agent, record.aiKind, record.tabSession, {
    current: false,
    window_active: false,
    scheduleRefresh: false,
  });
}

function infoTabGroupStatusItem(group = {}) {
  return infoTabGroupStatusRecord(group)?.item || null;
}

function infoTabGroupStatusRecord(group = {}) {
  if (group.dimension !== 'tab') return null;
  let best = null;
  for (const record of Array.isArray(group.records) ? group.records : []) {
    const item = infoRecordAgentActivityItem(record);
    const rank = agentWindowStatusItemVisualRank(item);
    if (!item || rank >= 9) continue;
    if (!best || rank < best.rank) best = {record, item, rank};
  }
  return best;
}

function infoTabGroupLeadingActivityHtml(group = {}) {
  const representative = infoGroupRepresentativeRecord(group);
  const status = infoTabGroupStatusRecord(group);
  const record = representative || status?.record;
  if (!record || typeof agentWindowActivityIconHtmlForStatus !== 'function') return undefined;
  const session = String(record?.tabSession || '').trim();
  if (!session) return undefined;
  const info = transcriptMetadataState.payload.sessions?.[session] || {};
  const payload = autoApproveStates.get(session);
  const auto = payload?.enabled === true;
  const groupRecords = Array.isArray(group.records) ? group.records : [];
  const agents = groupRecords.map(infoRecordCanonicalAgent).filter(Boolean);
  const allAgents = sessionAgentWindowStatusPayloads(session, info, payload);
  const selectedKeys = new Set(agents.map(agent => agentWindowPhysicalKey(agent, info)));
  const fullSession = allAgents.every(agent => selectedKeys.has(agentWindowPhysicalKey(agent, info)));
  const statusSummary = fullSession
    ? sessionAgentWindowStatusSummary(session, info, payload)
    : agentWindowStatusSummary(agents, session, {info, hasAttributedWindows: true});
  return sessionTabLeadingActivityHtml(session, info, auto, {
    payload, statusSummary, activityMarkerClass: 'info-tree-tab-group-status', enabledOnly: false, toggle: !readOnlyMode,
  });
}

function infoRecordAiWindowButtonHtml(record, options = {}) {
  if (!infoRecordHasAi(record) || typeof tmuxWindowButtonHtml !== 'function') return '';
  const label = String(record?.aiLabel || '').trim();
  if (!label) return '';
  const labelHtml = infoRecordSearchValueHtml(record, 'tmux-window', label);
  const agent = infoRecordDisplayAgent(record);
  const active = agent.current === true || agent.window_active === true;
  const title = String(options.title || record.aiTitle || label);
  const attrs = options.action === false
    ? []
    : [
        `data-info-open-ai-tab="${esc(record.tabSession)}"`,
        `data-info-open-ai-window="${esc(record.aiWindow)}"`,
      ];
  return tmuxWindowButtonHtml({
    tag: options.action === false ? 'span' : 'button',
    classes: ['info-tree-ai-window-button'],
    session: record.tabSession,
    visibleName: label,
    labelHtml,
    numberLabel: record.aiWindowIndex || record.aiWindow || label,
    active,
    agentStatus: agent,
    agentKey: agent.kind || record.aiKind,
    title,
    attrs,
    ariaPressed: options.action !== false,
  });
}

function infoRecordAiRecencyHtml(record) {
  const agent = infoRecordDisplayAgent(record);
  const lastActive = Number(agent.idle_since || agent.last_active_ts || 0);
  if (!Number.isFinite(lastActive) || lastActive <= 0) return '';
  const text = typeof sessionPopoverAgentRecencyText === 'function'
    ? sessionPopoverAgentRecencyText(agent)
    : sessionFileRelativeTimeText(lastActive);
  return text ? `<span class="info-tree-ai-recency info-tree-trailing-meta">${esc(text)}</span>` : '';
}

function infoRecordAiPidHtml(record) {
  const pidText = tmuxWindowPidText(record?.aiPid);
  return pidText ? `<span class="info-tree-ai-pid">${esc(pidText)}</span>` : '';
}

function infoRecordAiValueHtml(record, options = {}) {
  if (!infoRecordHasAi(record)) return '';
  const buttonHtml = infoRecordAiWindowButtonHtml(record, options);
  if (!buttonHtml) return '';
  const pid = infoRecordAiPidHtml(record);
  const recency = infoRecordAiRecencyHtml(record);
  return `<span class="info-tree-ai-value tmux-window-bar info-tree-ai-window-token" data-tmux-window-label-mode="names" data-tmux-window-bar-context="info">${buttonHtml}${pid}${recency}</span>`;
}

function infoRecordUpdatedMetaHtml(record) {
  if (infoRecordMissingValue(record?.updated)) return '';
  const source = record?.updatedSource === 'git-commit' ? t('info.meta.gitCommit') : '';
  const text = [source, record.updated].filter(Boolean).join(' ');
  const title = [source, String(record?.updatedTitle || record.updated)].filter(Boolean).join(': ');
  const titleAttr = title ? ` title="${esc(title)}"` : '';
  return `<span class="info-tree-meta-updated info-tree-trailing-meta"${titleAttr}>${infoRecordSearchValueHtml(record, 'updated', text)}</span>`;
}

function infoRecordPathActivityMetaHtml(record) {
  const timestamp = Number(record?.pathActivityTs || 0);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const text = relativeTimeFormat(Math.max(0, Math.floor(Date.now() / 1000) - timestamp));
  const title = t('info.meta.latestPathActivity', {time: text});
  return `<span class="info-tree-meta-updated info-tree-meta-path-activity info-tree-trailing-meta" title="${esc(title)}">${esc(text)}</span>`;
}

function infoRecordMainChipsHtml(record, options = {}) {
  const hiddenDimensions = new Set(Array.isArray(options.hiddenDimensions) ? options.hiddenDimensions : []);
  const fields = [];
  const pathVisible = !hiddenDimensions.has('path') && !infoRecordMissingValue(record?.pathLabel) && String(record?.pathKey || '') !== '__no_path__';
  const branchVisible = !hiddenDimensions.has('branch') && !infoRecordMissingValue(record?.branchLabel) && String(record?.branchKey || '') !== '__no_branch__';
  const updatedMeta = infoRecordUpdatedMetaHtml(record);
  const linearDesc = infoRecordLinearDescHtml(record);
  if (!hiddenDimensions.has('linear') && linearDesc) fields.push(infoRecordFieldHtml('linear', linearDesc, record.linearTitle));
  const prDesc = infoRecordPrDescHtml(record);
  if (!hiddenDimensions.has('pr') && prDesc) fields.push(infoRecordFieldHtml('pr', `${prDesc}${infoRecordPrCountHtml(record)}`, record.prTitle));
  for (const issue of record.githubIssues || []) fields.push(infoRecordFieldHtml('pr', githubIssueLinkHtml(issue), issue.title));
  if (!record.prValues?.length && record.hostedRepositoryKey !== '__no_hosted_repository__' && record.hostedRepositoryTitle?.startsWith('https://')) {
    fields.push(infoRecordFieldHtml('path', hostedRepositoryLinkHtml({url: record.hostedRepositoryTitle, provider: record.hostedRepositoryProvider}), record.hostedRepositoryTitle));
  }
  if (!hiddenDimensions.has('tab') && infoRecordHasTab(record)) {
    fields.push(infoRecordFieldHtml('tab', infoRecordTabValueHtml(record), record.tabTitle));
  }
  if (!hiddenDimensions.has('tmux-window') && infoRecordHasAi(record)) {
    fields.push(infoRecordFieldHtml('ai', infoRecordAiValueHtml(record), record.aiTitle));
  }
  if (pathVisible) {
    const pathText = String(record?.pathTitle || record?.pathLabel || '').trim();
    fields.push(infoRecordFieldHtml('path', `<button type="button" class="info-tree-action-link info-tree-action-link-path" data-info-open-path="${esc(record.pathKey || pathText)}" title="${esc(pathText)}">${infoRecordSearchValueHtml(record, 'path', pathText)}</button>${infoRecordPathActivityMetaHtml(record)}${infoPathObservationEvidenceHtml(record)}`, record.pathTitle));
  }
  if (branchVisible) {
    const branchText = String(record?.branchTitle || record?.branchLabel || '').trim();
    const state = normalizeInfoBranchState(record?.branchState);
    const stateLabel = state === 'current' ? t('branch.current') : state;
    const stateHtml = `<span class="info-tree-branch-state info-tree-branch-state-${esc(state)}">${esc(stateLabel)}</span>`;
    fields.push(infoRecordFieldHtml('branch', `<span class="info-tree-value-text">${infoRecordSearchValueHtml(record, 'branch', branchText)}</span>${stateHtml}${updatedMeta}`, record.branchTitle));
  }
  return fields.join('');
}

function normalizeInfoBranchState(value) {
  const state = String(value || '').trim().toLowerCase();
  return ['current', 'worked', 'missing'].includes(state) ? state : 'available';
}

function infoRecordHtml(record, options = {}) {
  return `<div class="${esc(infoTreeItemClasses('info-tree-record', options))}" data-info-record="${esc(record.id)}">
    <div class="info-tree-record-main">${infoRecordMainChipsHtml(record, options)}</div>
  </div>`;
}

function infoTreeHiddenDimensions(ancestors, dimension) {
  return Array.from(new Set([...(Array.isArray(ancestors) ? ancestors : []), dimension].filter(Boolean)));
}

const infoDimensionCountKeys = Object.freeze({
  tab: 'common.tabs',
  'tmux-session': 'common.tabs',
  'tmux-window': 'info.count.tmuxWindow',
  'tmux-pane': 'info.count.tmuxWindow',
  ai: 'info.count.ai',
  path: 'common.pathCount',
  'git-worktree': 'common.pathCount',
  'local-repository': 'common.pathCount',
  'hosted-repository': 'common.pathCount',
  branch: 'info.count.branch',
  pr: 'info.count.pr',
  linear: 'info.count.linear',
});

function infoDimensionCountText(key, count) {
  return tPlural(infoDimensionCountKeys[key] || 'info.count.item', count);
}

function infoGroupLabelHtml(group = {}) {
  const label = String(group.label || '');
  if (group.dimension === 'path' && !infoRecordMissingValue(label) && String(group.key || '') !== '__no_path__') {
    const path = String(group.key || group.title || label);
    return `<span class="info-tree-group-label info-tree-group-label-path"><button type="button" class="info-tree-group-label-action" data-info-open-path="${esc(path)}" title="${esc(group.title || path)}">${infoGroupSearchValueHtml(group, label)}</button></span>`;
  }
  const representative = infoGroupRepresentativeRecord(group);
  if (group.dimension === 'tmux-window') {
    const html = infoRecordAiValueHtml(representative, {action: false});
    if (html) return `<span class="info-tree-group-label info-tree-group-label-ai">${html}</span>`;
  }
  if (group.dimension === 'pr') {
    const html = infoRecordPrDescHtml(representative);
    return `<span class="info-tree-group-label info-tree-group-label-pr">${html || esc(t('info.group.none'))}</span>`;
  }
  if (group.dimension === 'linear') {
    const html = infoRecordLinearDescHtml(representative);
    return `<span class="info-tree-group-label info-tree-group-label-linear">${html || esc(t('info.group.none'))}</span>`;
  }
  if (group.dimension === 'tab') {
    const tabHtml = infoRecordTabValueHtml(representative, {
      action: false,
      label,
      title: group.title || label,
      leadingHtml: infoTabGroupLeadingActivityHtml(group),
    });
    return tabHtml || `<span class="info-tree-group-label">${infoGroupSearchValueHtml(group, label)}</span>`;
  }
  return `<span class="info-tree-group-label">${infoGroupSearchValueHtml(group, label)}</span>`;
}

function infoGroupChildCountHtml(group = {}) {
  const directChildGroups = Array.isArray(group.children) ? group.children.filter(child => child?.type === 'group') : [];
  if (directChildGroups.length <= 1) return '';
  const dimension = directChildGroups[0]?.dimension || '';
  return `<span class="info-tree-group-child-count">(${esc(infoDimensionCountText(dimension, directChildGroups.length))})</span>`;
}

function infoGroupDimensionLabel(key) {
  if (key === 'tab' || key === 'tmux-window' || key === 'branch' || key === 'pr') return `${infoFieldLabel(key)}:`;
  return `${infoDimensionLabel(key)}:`;
}

function infoTreeChildrenHtml(children, depth = 0, ancestorDimensions = [], ancestorGroupIdentities = [], activeGroupKeys = null) {
  if (!Array.isArray(children) || !children.length) return '';
  return children.map((child, index) => {
    const treeItemOptions = {first: index === 0, last: index === children.length - 1};
    if (child?.type !== 'group') return infoRecordHtml(child, {...treeItemOptions, hiddenDimensions: ancestorDimensions});
    const hiddenDimensions = infoTreeHiddenDimensions(ancestorDimensions, child.dimension);
    const groupKey = infoTreeGroupCollapseKey(child, ancestorGroupIdentities);
    const childGroupIdentities = [...ancestorGroupIdentities, infoTreeGroupIdentity(child)];
    if (activeGroupKeys instanceof Set) activeGroupKeys.add(groupKey);
    const nested = child.children?.length && child.children[0]?.type === 'group'
      ? infoTreeChildrenHtml(child.children, depth + 1, hiddenDimensions, childGroupIdentities, activeGroupKeys)
      : (child.children || []).map((record, recordIndex, records) => infoRecordHtml(record, {
        first: recordIndex === 0,
        last: recordIndex === records.length - 1,
        hiddenDimensions,
      })).join('');
    const childCount = infoGroupChildCountHtml(child);
    const trailingMeta = child.dimension === 'path' ? infoRecordPathActivityMetaHtml(infoGroupRepresentativeRecord(child)) : '';
    const openAttr = infoCollapsedGroupKeys.has(groupKey) ? '' : ' open';
    return `<details class="${esc(infoTreeItemClasses('info-tree-group', treeItemOptions))}" data-info-dimension="${esc(child.dimension)}" data-info-depth="${depth}" data-info-group-key="${esc(groupKey)}"${openAttr}>
      <summary title="${esc(child.title)}">
        <span class="info-tree-group-dimension">${esc(infoGroupDimensionLabel(child.dimension))}</span>
        <span class="info-tree-group-label-line">${infoGroupLabelHtml(child)}${childCount}${trailingMeta}</span>
      </summary>
      <div class="info-tree-group-children">${nested}</div>
    </details>`;
  }).join('');
}

function infoDimensionLabel(key) {
  return infoGroupDimensions().find(dimension => dimension.key === key)?.label || key;
}

function infoTreeHtml(records = infoRelationshipRecords(), grouping = infoGrouping, sort = infoSort) {
  const normalizedSort = normalizeInfoSort(sort);
  const tree = infoGroupTree(records, grouping, normalizedSort);
  const activeGroupKeys = new Set();
  const childrenHtml = infoTreeChildrenHtml(tree.children || [], 0, [], [], activeGroupKeys);
  pruneInfoTreeCollapsedGroups(activeGroupKeys);
  return `<div class="info-tree" data-info-grouping="${esc(normalizeInfoGrouping(grouping).join(','))}" data-info-sort="${esc(`${normalizedSort.key}:${normalizedSort.dir}`)}" data-info-search="${esc(infoSearch.trim())}">${childrenHtml}</div>`;
}

function infoPanelRenderVisible() {
  return activePaneItems().includes(infoItemId);
}

function infoPanelRenderSignature() {
  return JSON.stringify({
    loading: transcriptMetadataState.loading,
    loaded: transcriptMetadataState.loaded,
    error: transcriptMetadataState.error,
    search: infoSearch,
    grouping: infoGrouping,
    sort: infoSort,
    meta: transcriptMetadataState.payload,
    agentStatus: sessions.map(session => [session, agentWindowStatusVisualSignature(autoApproveStates.get(session) || {})]),
  });
}

function renderInfoPanel(options = {}) {
  const node = document.getElementById('info-content');
  if (!node) return;
  if (options.force !== true && !infoPanelRenderVisible()) {
    recordClientPerfCounter('renderInfoPanel', 0, {skipped: 1});
    return;
  }
  let renderedNodes = 0;
  const perf = clientPerfStart('renderInfoPanel');
  try {
    return renderInfoPanelMeasured(node, options);
  } finally {
    renderedNodes = node.querySelectorAll?.('.info-tree-record, .info-tree-group')?.length || 0;
    clientPerfEnd(perf, {nodes: renderedNodes});
  }
}

function renderInfoPanelMeasured(node, options = {}) {
  const syncInfoContent = () => {
    if (typeof syncInfoTreeScrolledState === 'function') syncInfoTreeScrolledState(node.closest('.info-tree-panel'));
    if (typeof refreshPanePopouts === 'function') refreshPanePopouts(infoItemId);
  };
  const renderInfoContent = html => {
    node.innerHTML = html;
    syncInfoContent();
  };
  syncTranscriptMetaLoadingUi();
  const signature = infoPanelRenderSignature();
  if (options.force !== true && signature === infoPanelRenderCache.signature && infoPanelRenderCache.html) {
    const hasContent = Boolean(node.children?.length || String(node.innerHTML || '').trim());
    if (!hasContent) renderInfoContent(infoPanelRenderCache.html);
    else syncInfoContent();
    return;
  }
  const commitInfoContent = html => {
    infoPanelRenderCache.signature = signature;
    infoPanelRenderCache.html = html;
    renderInfoContent(html);
  };
  const allRecords = infoRelationshipRecords();
  const records = infoFilteredRecords(allRecords, infoSearch);
  if (!records.length) {
    if (allRecords.length && infoSearch.trim()) {
      commitInfoContent(`<div class="info-empty info-tree-empty">${localizedHtml('info.search.noMatches', {query: infoSearch.trim()})}</div>`);
      return;
    }
    if (transcriptMetadataState.loading) {
      commitInfoContent(infoMetadataLoadingHtml());
      return;
    }
    if (transcriptMetadataState.error) {
      commitInfoContent(`<div class="info-empty info-error">${esc(t('info.loadFailed'))} ${esc(transcriptMetadataLoadErrorText())}</div>`);
      return;
    }
    if (!transcriptMetadataState.loaded) {
      commitInfoContent(infoMetadataLoadingHtml());
      return;
    }
    commitInfoContent(`<div class="info-empty">${esc(t('info.empty'))}</div>`);
    return;
  }
  commitInfoContent(infoTreeHtml(records, infoGrouping, infoSort));
}

function infoPrCellHtml(row) {
  if (row?.prLabel) return linkHtml(row.prUrl || '', row.prLabel, row.prTitle || '', row.prClass || '');
  return row?.prHtml || '';
}

function infoLinearCellHtml(row) {
  if (Array.isArray(row?.linearItems)) {
    return row.linearItems.map(item => {
      if (item?.url) return linearIssueHtml(item);
      return linearIssueLinkHtml(item?.identifier || '');
    }).filter(Boolean).join(' ');
  }
  return row?.linearHtml || '';
}

function infoPathLabel(git) {
  const path = infoGitRoot(git);
  const label = compactHomePath(path);
  const parent = git?.worktree?.parent_root || '';
  if (!parent) return label;
  return worktreeDisplayText({name: label, parent_root: compactHomePath(parent)});
}

function infoPathTitle(git) {
  const path = infoGitRoot(git);
  const parent = git?.worktree?.parent_root || '';
  if (!parent) return path;
  return worktreeDisplayText({name: path, parent_root: parent});
}

function infoGitRoot(git) {
  return String(git?.worktree?.path || git?.root || git?.cwd || '');
}

function infoNormalizedPath(value) {
  const text = String(value || '').trim();
  return typeof normalizeDirectoryPath === 'function' ? normalizeDirectoryPath(text) : text.replace(/\/+$/, '') || text;
}

function infoGitPathKey(git) {
  return infoNormalizedPath(infoGitRoot(git));
}

function infoPathIsWithin(path, root) {
  const normalizedPath = infoNormalizedPath(path);
  const normalizedRoot = infoNormalizedPath(root);
  return Boolean(normalizedPath && normalizedRoot && (normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`)));
}

function infoHasWorkGraph(info = {}) {
  const graph = info?.work_graph;
  // A schema-valid graph is the source of truth even while it is empty. Falling back to the
  // compatibility projection here would resurrect stale paths from a prior metadata generation.
  return graph?.version === 1
    && ['git_worktrees', 'local_repositories', 'local_branches', 'hosted_repositories', 'pull_requests', 'linear_issues', 'path_observations', 'runtime_actors', 'tmux_sessions', 'tmux_windows', 'tmux_panes', 'worktree_branch_activity']
      .every(key => graph[key] && typeof graph[key] === 'object');
}

function infoSourceRoot(source = {}) {
  return source?.workGraph ? String(source?.worktree?.root || '') : infoGitRoot(source?.git);
}

function infoSourcePathLabel(source = {}) {
  if (!source?.workGraph) return infoPathLabel(source?.git);
  const root = infoSourceRoot(source);
  const parent = String(source?.worktree?.parent_root || '');
  return parent
    ? worktreeDisplayText({name: compactHomePath(root) || root, parent_root: compactHomePath(parent) || parent})
    : (compactHomePath(root) || root);
}

function infoSourcePathTitle(source = {}) {
  if (!source?.workGraph) return infoPathTitle(source?.git);
  const root = infoSourceRoot(source);
  const parent = String(source?.worktree?.parent_root || '');
  return parent ? worktreeDisplayText({name: root, parent_root: parent}) : root;
}

function infoSourceBranches(source = {}) {
  if (!source?.workGraph) return Array.isArray(source?.git?.other_branches?.branches) ? source.git.other_branches.branches : [];
  const graph = source.workGraph;
  return (source?.localRepository?.local_branch_ids || []).map(branchId => {
    const branch = graph.local_branches?.[branchId];
    if (!branch) return null;
    const pullRequests = (branch.pull_request_ids || []).map(prId => graph.pull_requests?.[prId]).filter(Boolean);
    const linear = (branch.linear_issue_ids || []).map(issueId => graph.linear_issues?.[issueId]).filter(Boolean);
    return {...branch, current: branch.id === source?.worktree?.current_branch_id, pull_requests: pullRequests, linear};
  }).filter(Boolean);
}

function infoSourceOwnsBranch(source = {}, branch = {}) {
  if (source?.workGraph) return String(branch?.id || '') === String(source?.worktree?.current_branch_id || '');
  return infoBranchOwnedBySource(source?.git, branch);
}

function infoSourceRepositoryUrl(source = {}) {
  return source?.workGraph
    ? String(source?.hostedRepository?.url || '')
    : String(source?.git?.github_repo?.url || '');
}

function infoBranchSourcesForSession(session, info) {
  const workGraph = info?.work_graph;
  if (!infoHasWorkGraph(info)) return [];
  const sources = [];
  for (const worktree of Object.values(workGraph.git_worktrees)) {
    const localRepository = workGraph.local_repositories?.[worktree?.local_repository_id];
    if (!localRepository) continue;
    const hostedRepositoryId = String(worktree.hosted_repository_id || localRepository.hosted_repository_id || '');
    const hostedRepository = workGraph.hosted_repositories?.[hostedRepositoryId] || null;
    sources.push({
      session,
      info,
      workGraph,
      sourceKey: String(worktree.id || ''),
      worktree,
      localRepository,
      hostedRepository,
      worktreeId: String(worktree.id || ''),
      localRepositoryId: String(localRepository.id || ''),
      hostedRepositoryId,
        gitWorktreeLabel: worktree.parent_root ? worktreeDisplayText({name: worktree.root, parent_root: worktree.parent_root}) : (compactHomePath(worktree.root) || worktree.root),
        gitWorktreeTitle: worktree.parent_root ? worktreeDisplayText({name: worktree.root, parent_root: worktree.parent_root}) : String(worktree.root || ''),
      localRepositoryLabel: compactHomePath(worktree.root) || worktree.root,
      localRepositoryTitle: String(localRepository.common_git_dir || worktree.root || ''),
      hostedRepositoryLabel: String(hostedRepository?.url || ''),
      hostedRepositoryTitle: String(hostedRepository?.url || ''),
      primary: worktree.id === Object.keys(workGraph.git_worktrees)[0],
    });
  }
  return sources;
}

function infoGraphTabAgentsForSource(source = {}) {
  const workGraph = source?.workGraph;
  const worktreeId = String(source?.worktreeId || '');
  if (!workGraph || !worktreeId) return [];
  const actors = Object.values(workGraph.runtime_actors || {});
  const result = [];
  for (const actor of actors) {
    if (!String(actor?.kind || '').trim()) continue;
    const observationIds = Array.isArray(actor?.path_observation_ids) ? actor.path_observation_ids : [];
    if (!observationIds.some(id => workGraph.path_observations?.[id]?.git_worktree_id === worktreeId)) continue;
    const pane = workGraph.tmux_panes?.[actor.tmux_pane_id] || {};
    const window = workGraph.tmux_windows?.[pane.tmux_window_id] || {};
    const displayPane = Array.isArray(source.info?.panes)
      ? source.info.panes.find(candidate => String(candidate?.target || '') === String(pane?.target || ''))
      : null;
    result.push({
      id: String(actor?.id || ''),
      tmux_session_id: String(window?.tmux_session_id || ''),
      tmux_session_name: String(workGraph.tmux_sessions?.[window?.tmux_session_id]?.name || ''),
      tmux_pane_id: String(pane?.id || ''),
      tmux_pane_label: String(pane?.index === undefined ? '' : `${window?.index || '0'}.${pane.index}`),
      tmux_pane_target: String(pane?.target || ''),
      kind: String(actor?.kind || ''),
      state: String(actor?.status || ''),
      window: String(window?.index || ''),
      window_index: String(window?.index || ''),
      window_label: String(window?.name || ''),
      pane: String(pane?.index || ''),
      pane_target: String(pane?.target || ''),
      path: String(actor?.cwd || pane?.current_path || ''),
      path_observation_ids: Array.isArray(actor?.path_observation_ids) ? [...actor.path_observation_ids] : [],
      current: displayPane?.active === true || (!displayPane && pane?.active === true),
      window_active: displayPane?.window_active === true || (!displayPane && pane?.window_active === true),
      pid: actor?.pid,
    });
  }
  return result;
}

function infoBranchSourcesForIndexedRepos() {
  const repos = Array.isArray(transcriptMetadataState.payload?.indexed_repos) ? transcriptMetadataState.payload.indexed_repos : [];
  return repos
    .filter(git => infoGitPathKey(git) && Array.isArray(git?.other_branches?.branches) && git.other_branches.branches.length)
    .map(git => ({session: '', info: {}, git, primary: false, indexed: true}));
}

function infoBranchOwnedBySource(git, branch) {
  const branchName = String(branch?.name || '');
  const currentBranch = String(git?.branch || '');
  return branch?.current === true && Boolean(branchName) && (!currentBranch || currentBranch === branchName);
}

function infoBranchGitMatches(git, branchName, options = {}) {
  const gitBranch = String(git?.branch || '');
  if (options.requireBranch === true) return Boolean(branchName && gitBranch && gitBranch === branchName);
  return !branchName || !gitBranch || gitBranch === branchName;
}

function infoAgentWindowMatchesBranchGit(agent, sourceRoot, branchName, options = {}) {
  const pathEntries = typeof agentWindowPathEntries === 'function' ? agentWindowPathEntries(agent) : [];
  const gitCandidates = [
    agent?.git,
    ...(pathEntries.map(entry => entry?.git)),
  ].filter(git => git && typeof git === 'object');
  let sawMatchingRoot = false;
  for (const git of gitCandidates) {
    if (infoGitPathKey(git) !== infoNormalizedPath(sourceRoot)) continue;
    sawMatchingRoot = true;
    if (infoBranchGitMatches(git, branchName, options)) return true;
  }
  if (sawMatchingRoot) return false;
  if (options.requireBranch === true) return false;
  const paths = [
    agent?.path,
    ...(Array.isArray(agent?.paths) ? agent.paths : []),
    ...(pathEntries.map(entry => entry?.path)),
  ].filter(Boolean);
  return paths.some(path => infoPathIsWithin(path, sourceRoot));
}

function infoAgentWindowMatchesPathRoot(agent, sourceRoot) {
  const pathEntries = typeof agentWindowPathEntries === 'function' ? agentWindowPathEntries(agent) : [];
  const gitCandidates = [
    agent?.git,
    ...(pathEntries.map(entry => entry?.git)),
  ].filter(git => git && typeof git === 'object');
  if (gitCandidates.some(git => infoGitPathKey(git) === infoNormalizedPath(sourceRoot))) return true;
  const paths = [
    agent?.path,
    ...(Array.isArray(agent?.paths) ? agent.paths : []),
    ...(pathEntries.map(entry => entry?.path)),
  ].filter(Boolean);
  return paths.some(path => infoPathIsWithin(path, sourceRoot));
}

function infoTabAgentLabel(session, agent = null) {
  const tabLabel = typeof sessionLabel === 'function' ? sessionLabel(session) : String(session || '');
  if (!agent) return t('info.tabAgent.withoutAi', {tab: tabLabel});
  return `${tabLabel} / ${infoTabAgentAiLabel(agent)}`;
}

function infoTabAgentAiLabel(agent = null) {
  if (!agent) return t('info.missing.ai');
  if (agent.aiLabel) return String(agent.aiLabel);
  if (agent.label && String(agent.label).includes(' / ')) return String(agent.label).split(' / ').slice(1).join(' / ') || 'AI';
  const agentLabel = typeof agentWindowCanonicalLabel === 'function'
    ? agentWindowCanonicalLabel(agent.window_index ?? agent.window, agent.kind, agent.window_label || agent.label || agent.kind)
    : String(agent.label || agent.kind || 'AI');
  return agentLabel || 'AI';
}

function infoAgentKindLabel(value) {
  const kind = String(value || '').trim();
  return kind || t('info.missing.ai');
}

function infoTabAgentEntry(session, agent = null) {
  const tabLabel = typeof sessionLabel === 'function' ? sessionLabel(session) : String(session || '');
  const aiLabel = infoTabAgentAiLabel(agent);
  const aiKind = String(agent?.kind || '');
  const label = infoTabAgentLabel(session, agent);
  const title = agent
    ? `${label}${agent.state ? ` · ${agent.state}` : ''}${agent.path ? ` · ${agent.path}` : ''}`
    : `${label} · ${t('info.missing.tmuxWindow')}`;
  return {
    session: String(session || ''),
    tmux_session_id: String(agent?.tmux_session_id || ''),
    tmux_session_name: String(agent?.tmux_session_name || ''),
    label,
    title,
    tabLabel,
    aiLabel,
    kind: aiKind,
    aiAgentLabel: infoAgentKindLabel(aiKind),
    window: String(agent?.window_index ?? agent?.window ?? ''),
    windowIndex: String(agent?.window_index ?? agent?.window ?? ''),
    state: String(agent?.state || ''),
    pane: String(agent?.pane || ''),
    pane_target: String(agent?.pane_target || ''),
    tmux_pane_id: String(agent?.tmux_pane_id || ''),
    tmux_pane_label: String(agent?.tmux_pane_label || ''),
    tmux_pane_target: String(agent?.tmux_pane_target || ''),
    current: agentWindowPayloadCurrent(agent) === true,
    window_active: agent?.window_active === true,
    pid: tmuxWindowProcessPid(agent),
    working_stopped_ts: Number.isFinite(Number(agent?.working_stopped_ts)) ? Number(agent.working_stopped_ts) : 0,
    idle_since: Number.isFinite(Number(agent?.idle_since)) ? Number(agent.idle_since) : 0,
    last_active_ts: Number.isFinite(Number(agent?.last_active_ts)) ? Number(agent.last_active_ts) : 0,
  };
}

function infoBranchTabAgentsForSource(source, branch) {
  if (!source.session) return [];
  const graphAgents = infoGraphTabAgentsForSource(source);
  if (source.workGraph) {
    const ownsBranch = infoSourceOwnsBranch(source, branch);
    const branchName = String(branch?.name || '');
    const branchOwners = graphAgents.filter(agent => {
      const worktree = source.workGraph?.git_worktrees?.[source.worktreeId] || {};
      const branchId = String(worktree.current_branch_id || '');
      // The canonical graph has no mutable actor-level Git projection. An actor can own the
      // checked-out branch directly; non-current branch ownership is represented by a durable
      // branch-activity edge, not by assigning every actor observing the worktree to every branch.
      if (ownsBranch) return true;
      return Object.values(source.workGraph?.worktree_branch_activity || {}).some(activity => {
        if (!(activity?.git_worktree_id === source.worktreeId
          && (activity?.local_branch_id === branch?.id || activity?.branch_name_snapshot === branchName))) return false;
        const observationIds = new Set(activity?.path_observation_ids || []);
        return (agent?.path_observation_ids || []).some(id => observationIds.has(id));
      });
    });
    if (branchOwners.length) return branchOwners.map(agent => infoTabAgentEntry(source.session, agent));
    // A session which observes a secondary worktree has no inferred owner for that worktree's
    // current branch. Keep the branch available in YO!info without fabricating a "No AI" row.
    return ownsBranch && source.primary === true ? [infoTabAgentEntry(source.session, null)] : [];
  }
  const owned = infoBranchOwnedBySource(source.git, branch);
  const root = infoGitRoot(source.git);
  const branchName = String(branch?.name || source.git?.branch || '');
  const agents = typeof sessionAgentWindowStatusPayloads === 'function'
    ? sessionAgentWindowStatusPayloads(source.session, source.info, autoApproveStates.get(source.session))
    : [];
  const matchingAgents = agents.filter(agent => infoAgentWindowMatchesBranchGit(agent, root, branchName, {requireBranch: !owned}));
  if (matchingAgents.length) return matchingAgents.map(agent => infoTabAgentEntry(source.session, agent));
  if (!owned) {
    return [];
  }
  if (source.primary === true && agents.length) return agents.map(agent => infoTabAgentEntry(source.session, agent));
  if (source.primary === true || !agents.length) return [infoTabAgentEntry(source.session, null)];
  return [];
}

function infoPathTabAgentsForSource(source) {
  if (!source.session) return [];
  const graphAgents = infoGraphTabAgentsForSource(source);
  if (source.workGraph) return graphAgents.map(agent => infoTabAgentEntry(source.session, agent));
  const root = infoGitRoot(source.git);
  if (!root) return [];
  const agents = typeof sessionAgentWindowStatusPayloads === 'function'
    ? sessionAgentWindowStatusPayloads(source.session, source.info, autoApproveStates.get(source.session))
    : [];
  const matchingAgents = agents.filter(agent => infoAgentWindowMatchesPathRoot(agent, root));
  if (matchingAgents.length) return matchingAgents.map(agent => infoTabAgentEntry(source.session, agent));
  return [infoTabAgentEntry(source.session, null)];
}

function mergedInfoTabAgents(...groups) {
  const seen = new Set();
  const result = [];
  for (const group of groups) {
    for (const item of Array.isArray(group) ? group : []) {
      const label = String(item?.label || '');
      const session = String(item?.session || '');
      const key = `${session}\n${label}`;
      if (!label || seen.has(key)) continue;
      seen.add(key);
      result.push({
        session,
        tmux_session_id: String(item?.tmux_session_id || ''),
        tmux_session_name: String(item?.tmux_session_name || ''),
        label,
        title: String(item?.title || label),
        tabLabel: String(item?.tabLabel || (session && typeof sessionLabel === 'function' ? sessionLabel(session) : session) || ''),
        aiLabel: String(item?.aiLabel || infoTabAgentAiLabel(item)),
        kind: String(item?.kind || ''),
        window: String(item?.window || ''),
        windowIndex: String(item?.windowIndex ?? item?.window_index ?? item?.window ?? ''),
        state: String(item?.state || ''),
        pane: String(item?.pane || ''),
        pane_target: String(item?.pane_target || ''),
        tmux_pane_id: String(item?.tmux_pane_id || ''),
        tmux_pane_label: String(item?.tmux_pane_label || ''),
        tmux_pane_target: String(item?.tmux_pane_target || ''),
        current: item?.current === true,
        window_active: item?.window_active === true,
        pid: tmuxWindowProcessPid(item),
        working_stopped_ts: Number.isFinite(Number(item?.working_stopped_ts)) ? Number(item.working_stopped_ts) : 0,
        idle_since: Number.isFinite(Number(item?.idle_since)) ? Number(item.idle_since) : 0,
        last_active_ts: Number.isFinite(Number(item?.last_active_ts)) ? Number(item.last_active_ts) : 0,
      });
    }
  }
  return result;
}

function infoTabAgentsText(items) {
  return (Array.isArray(items) ? items : []).map(item => item?.label || '').filter(Boolean).join(', ');
}

function rowWithInfoTabAgents(row, tabAgents) {
  const merged = mergedInfoTabAgents(tabAgents);
  const pathAgents = mergedInfoTabAgents(row?.pathTabAgents);
  const text = infoTabAgentsText(merged);
  return {
    ...row,
    tabAgents: merged,
    tabAgentsTitle: merged.map(item => item.title || item.label).filter(Boolean).join('\n'),
    pathTabAgents: pathAgents,
    pathTabAgentsTitle: pathAgents.map(item => item.title || item.label).filter(Boolean).join('\n'),
    session: text,
    current: merged.length > 0,
  };
}

function infoPathActivityForSource(source = {}) {
  const graph = source?.workGraph;
  const worktreeId = String(source?.worktreeId || '');
  if (graph && worktreeId) {
    const observations = Object.values(graph.path_observations || {})
      .filter(observation => observation?.git_worktree_id === worktreeId);
    const timestamp = Math.max(0, ...observations.map(observation => Number(observation?.last_observed_at || 0)));
    return {timestamp, source: String(observations.find(observation => Number(observation?.last_observed_at || 0) === timestamp)?.source || '')};
  }
  return {timestamp: 0, source: ''};
}

function infoPathObservationsForSource(source = {}) {
  const graph = source?.workGraph;
  const worktreeId = String(source?.worktreeId || '');
  if (!graph || !worktreeId) return [];
  const actors = graph.runtime_actors || {};
  return Object.values(graph.path_observations || {})
    .filter(observation => observation?.git_worktree_id === worktreeId)
    .map(observation => {
      const actor = actors[observation.runtime_actor_id] || null;
      return {
        id: String(observation?.id || ''),
        path: String(observation?.path || observation?.path_snapshot || ''),
        source: String(observation?.source || ''),
        lastObservedAt: Number(observation?.last_observed_at || 0),
        actorId: String(actor?.id || ''),
        actorKind: String(actor?.kind || ''),
      };
    })
    .sort((left, right) => right.lastObservedAt - left.lastObservedAt || left.path.localeCompare(right.path) || left.id.localeCompare(right.id));
}

function infoPathObservationEvidenceHtml(record = {}) {
  const observations = Array.isArray(record?.pathObservations) ? record.pathObservations : [];
  if (observations.length <= 1) return '';
  const summary = observations.map(observation => {
    const path = compactHomePath(observation.path) || observation.path;
    const actor = observation.actorKind || t('info.missing.ai');
    const source = observation.source || t('info.group.none');
    const recency = Number.isFinite(observation.lastObservedAt) && observation.lastObservedAt > 0
      ? relativeTimeFormat(Math.max(0, Math.floor(Date.now() / 1000) - observation.lastObservedAt))
      : '';
    return `<li><code>${esc(path)}</code> · ${esc(actor)} · ${esc(source)}${recency ? ` · ${esc(recency)}` : ''}</li>`;
  }).join('');
  return `<details class="info-tree-path-observations"><summary>${esc(tPlural('common.pathCount', observations.length))}</summary><ul>${summary}</ul></details>`;
}

function infoBranchRowForSource(source, branch, ownsSession) {
  const {session, info, git, primary} = source;
  const useCurrentWorkMetadata = ownsSession && primary && Boolean(source.workGraph);
  const currentPr = useCurrentWorkMetadata ? displayPullRequest(info) : null;
  const currentLinear = useCurrentWorkMetadata ? sessionWorkSummary(session, info).linearIssues || [] : [];
  const branchLinear = Array.isArray(branch.linear) ? branch.linear : [];
  const branchLinearIds = Array.isArray(branch.linear_ids) ? branch.linear_ids : [];
  const branchPullRequests = Array.isArray(branch.pull_requests)
    ? branch.pull_requests.filter(Boolean)
    : (branch.pull_request ? [branch.pull_request] : []);
  const prLinearIds = branchPullRequests.flatMap(pullRequest => Array.isArray(pullRequest?.linear_ids) ? pullRequest.linear_ids : []);
  const linearSourceItems = currentLinear.length ? currentLinear : branchLinear;
  const fallbackLinearIds = Array.from(new Set([...branchLinearIds, ...prLinearIds].map(item => String(item || '').trim()).filter(Boolean)));
  const linearIds = linearSourceItems.length
    ? linearSourceItems.map(issue => issue.identifier).filter(Boolean)
    : fallbackLinearIds;
  const linearHtml = linearSourceItems.length
    ? linearSourceItems.map(issue => linearIssueHtml(issue)).join(' ')
    : linearIds.map(linearIssueLinkHtml).filter(Boolean).join(' ');
  const prValues = branchPullRequests.length ? branchPullRequests : (currentPr?.number ? [currentPr] : []);
  const prValue = prValues[0] || null;
  const prHtml = prValues.map(pullRequestLinkHtml).filter(Boolean).join(' ');
  const prTitle = pullRequestTextForBranch(prValue, branch.subject || '');
  const prNumber = infoPrNumberFromValue(prValue?.number);
  const prDescriptionTitle = prValues.map(value => value?.number
    ? [`#${value.number}`, value.title || value.description || branch.subject || ''].filter(Boolean).join(' ')
    : '').filter(Boolean).join(' · ');
  const repoUrl = infoSourceRepositoryUrl(source);
  const prUrl = prValue?.url || hostedPullRequestUrlFromGit({github_repo: {...source.hostedRepository, url: repoUrl}}, prValue?.number);
  const prLabel = prValue?.number ? pullRequestLinkLabel(prValue) : '';
  const prClass = prValue?.number ? pullRequestStatusClass(prValue) : '';
  const prLifecycle = prValue?.number ? pullRequestLifecycleStatus(prValue) : null;
  const prLifecycleText = prLifecycle?.text || '';
  const prLifecycleClass = prLifecycle?.className || '';
  const prCiStatus = prValue?.number ? pullRequestCiStatus(prValue) : null;
  const prCiText = prCiStatus?.text || '';
  const prCiClass = prCiStatus?.className || '';
  const linearTitle = linearSourceItems.length
    ? linearSourceItems.map(issue => [issue.identifier, issue.state, issue.title].filter(Boolean).join(' ')).filter(Boolean).join(' · ')
    : linearIds.join(' ');
  const linearItems = linearSourceItems.length
    ? linearSourceItems.map(issue => ({
      identifier: String(issue?.identifier || ''),
      state: String(issue?.state || ''),
      title: String(issue?.title || ''),
      url: String(issue?.url || ''),
    })).filter(issue => issue.identifier || issue.url)
    : linearIds.map(identifier => ({identifier: String(identifier || '')})).filter(issue => issue.identifier);
  const desc = shortText(
    currentPr?.title
      || currentPr?.description
      || currentLinear.find(issue => issue.title)?.title
      || branch.subject
      || '',
    180,
  );
  const pathActivity = infoPathActivityForSource(source);
  const pathObservations = infoPathObservationsForSource(source);
  const workGraph = source?.workGraph;
  const branchId = String(branch?.id || '');
  const worktreeId = String(source?.worktreeId || '');
  const branchActivities = Object.values(workGraph?.worktree_branch_activity || {}).filter(activity => (
    activity?.git_worktree_id === worktreeId
      && (activity?.local_branch_id === branchId || activity?.branch_name_snapshot === branch?.name)
  ));
  const current = branch?.current === true;
  const missing = branch?.missing === true;
  const worked = !current && branchActivities.length > 0;
  const branchState = current ? 'current' : (missing ? 'missing' : (worked ? 'worked' : 'available'));
  const branchStateLabel = branchState === 'current'
    ? t('branch.current')
    : branchState;
  return {
    session: '',
    path: infoSourceRoot(source),
    pathLabel: infoSourcePathLabel(source),
    pathTitle: infoSourcePathTitle(source),
    pathActivityTs: pathActivity.timestamp,
    pathActivitySource: pathActivity.source,
    pathObservations,
    gitWorktreeId: String(source?.worktreeId || ''),
    gitWorktreeLabel: String(source?.gitWorktreeLabel || infoSourcePathLabel(source)),
    gitWorktreeTitle: String(source?.gitWorktreeTitle || infoSourcePathTitle(source)),
    localRepositoryId: String(source?.localRepositoryId || git?.local_repository?.id || ''),
    localRepositoryLabel: String(source?.localRepositoryLabel || infoSourcePathLabel(source)),
    localRepositoryTitle: String(source?.localRepositoryTitle || infoSourcePathTitle(source)),
    hostedRepositoryId: String(source?.hostedRepositoryId || ''),
    hostedRepositoryLabel: String(source?.hostedRepositoryLabel || git?.github_repo?.url || ''),
    hostedRepositoryTitle: String(source?.hostedRepositoryTitle || git?.github_repo?.url || ''),
    hostedRepositoryProvider: source?.hostedRepository?.provider || '',
    branch: branch.name || '',
    branchId,
    branchState,
    branchStateLabel,
    branchActivityIds: branchActivities.map(activity => String(activity?.id || '')).filter(Boolean),
    branchHtml: branchLinkHtml(git || {}, branch.name),
    desc,
    updated: branch.updated || '',
    updatedText: branchUpdatedText(branch),
    updatedTitle: branch.updated || branchUpdatedText(branch),
    updatedTs: Number.isFinite(branch.updated_ts) ? branch.updated_ts : 0,
    updatedSource: 'git-commit',
    prHtml: prHtml || '',
    prTitle,
    prDescriptionTitle,
    prUrl,
    prLabel,
    prValues,
    githubIssues: branch.github_issues || [],
    prLookupState: String(branch.pull_request_lookup_state || 'not-requested'),
    prNumber: Number.isFinite(prNumber) ? prNumber : null,
    prClass,
    prLifecycleText,
    prLifecycleClass,
    prCiText,
    prCiClass,
    prSort: prTitle || (prValue?.number ? String(prValue.number) : ''),
    linearHtml,
    linearItems,
    linearTitle,
    current,
    sourcePrimary: primary,
    tabAgents: infoBranchTabAgentsForSource(source, branch),
    pathTabAgents: infoPathTabAgentsForSource(source),
  };
}

function preferInfoBranchMetadataRow(existing, next) {
  if (!existing) return next;
  if (next.tabAgents?.length && !existing.tabAgents?.length) return next;
  if (next.tabAgents?.length && next.sourcePrimary && !existing.sourcePrimary) return next;
  return existing;
}

function mergeInfoBranchRow(existing, next) {
  if (!existing) return rowWithInfoTabAgents(next, next.tabAgents);
  const preferred = preferInfoBranchMetadataRow(existing, next);
  const mergedAgents = mergedInfoTabAgents(existing.tabAgents, next.tabAgents);
  const mergedPathAgents = mergedInfoTabAgents(existing.pathTabAgents, next.pathTabAgents);
  const branchState = preferred.branchState === 'current' || next.branchState === 'current'
    ? 'current'
    : (preferred.branchState === 'worked' || next.branchState === 'worked'
      ? 'worked'
      : (preferred.branchState === 'missing' || next.branchState === 'missing' ? 'missing' : 'available'));
  return rowWithInfoTabAgents({...preferred, pathTabAgents: mergedPathAgents, branchState}, mergedAgents);
}

function rawInfoBranchRows() {
  const rowsByKey = new Map();
  const infoSessions = Array.isArray(transcriptMetadataState.payload?.session_order) ? transcriptMetadataState.payload.session_order : sessions;
  for (const session of infoSessions) {
    const info = transcriptMetadataState.payload.sessions?.[session];
    for (const source of infoBranchSourcesForSession(session, info)) {
      for (const branch of infoSourceBranches(source)) {
        const key = source.workGraph
          ? `${source.localRepositoryId}\n${branch.id || branch.name || ''}`
          : `${infoGitPathKey(source.git)}\n${branch.name || ''}`;
        const row = infoBranchRowForSource(source, branch, infoSourceOwnsBranch(source, branch));
        rowsByKey.set(key, mergeInfoBranchRow(rowsByKey.get(key), row));
      }
    }
  }
  for (const source of infoBranchSourcesForIndexedRepos()) {
    for (const branch of source.git?.other_branches?.branches || []) {
      const key = `${infoGitPathKey(source.git)}\n${branch.name || ''}`;
      const row = infoBranchRowForSource(source, branch, false);
      rowsByKey.set(key, mergeInfoBranchRow(rowsByKey.get(key), row));
    }
  }
  return branchesNewestCommitFirst([...rowsByKey.values()]);
}

function bindMobileAccessoryControls(panel, session) {
  delegate(panel, 'pointerdown', '[data-terminal-mobile-toggle]', (event, button) => {
    if (isFileEditorItem(session)) event.preventDefault();
    beginTerminalMobileAccessoryLauncherPress(button.dataset.terminalMobileToggle || session, event, button);
  });
  delegate(panel, 'pointermove', '[data-terminal-mobile-toggle]', (event, button) => {
    moveTerminalMobileAccessoryLauncherPress(button.dataset.terminalMobileToggle || session, event, button);
  });
  delegate(panel, 'pointerup', '[data-terminal-mobile-toggle]', (event, button) => {
    endTerminalMobileAccessoryLauncherPress(button.dataset.terminalMobileToggle || session, event, button);
  });
  delegate(panel, 'pointercancel', '[data-terminal-mobile-toggle]', (event, button) => {
    endTerminalMobileAccessoryLauncherPress(button.dataset.terminalMobileToggle || session, event, button);
  });
  delegate(panel, 'contextmenu', '[data-terminal-mobile-toggle]', event => {
    event.preventDefault();
  });
  delegate(panel, 'click', '[data-terminal-mobile-toggle]', (event, button) => {
    event.preventDefault();
    event.stopPropagation();
    const targetSession = button.dataset.terminalMobileToggle || session;
    if (consumeTerminalMobileAccessoryLauncherClick(targetSession)) return;
    sendTerminalMobileAccessoryInput(targetSession, 'open');
  });
  delegate(panel, 'click', '[data-terminal-mobile-close]', (event, button) => {
    event.preventDefault();
    event.stopPropagation();
    sendTerminalMobileAccessoryInput(button.dataset.terminalMobileClose || session, 'close');
  });
  if (isFileEditorItem(session)) delegate(panel, 'pointerdown', '[data-terminal-mobile-close]', event => event.preventDefault());
  delegate(panel, 'pointerdown', '[data-terminal-mobile-keybar]', (event, bar) => {
    beginTerminalMobileAccessoryPalettePress(bar.dataset.terminalMobileKeybar || session, event, bar);
  });
  delegate(panel, 'pointermove', '[data-terminal-mobile-keybar]', (event, bar) => {
    moveTerminalMobileAccessoryPalettePress(bar.dataset.terminalMobileKeybar || session, event, bar);
  });
  delegate(panel, 'pointerup', '[data-terminal-mobile-keybar]', (event, bar) => {
    endTerminalMobileAccessoryPalettePress(bar.dataset.terminalMobileKeybar || session, event, bar);
  });
  delegate(panel, 'pointercancel', '[data-terminal-mobile-keybar]', (event, bar) => {
    endTerminalMobileAccessoryPalettePress(bar.dataset.terminalMobileKeybar || session, event, bar);
  });
  delegate(panel, 'pointerdown', '[data-terminal-mobile-key]', (event, button) => {
    // Do not blur xterm/close the software keyboard before the click sends its byte.
    if (beginTerminalMobileAccessoryKeyPress(button.dataset.terminalMobileSession || session, button.dataset.terminalMobileKey, event, button)) return;
    event.preventDefault();
    event.stopPropagation();
  });
  delegate(panel, 'pointerup', '[data-terminal-mobile-key]', (event, button) => {
    endTerminalMobileAccessoryKeyPress(button.dataset.terminalMobileSession || session, event, button);
  });
  delegate(panel, 'pointercancel', '[data-terminal-mobile-key]', (event, button) => {
    endTerminalMobileAccessoryKeyPress(button.dataset.terminalMobileSession || session, event, button);
  });
  delegate(panel, 'click', '[data-terminal-mobile-key]', (event, button) => {
    event.preventDefault();
    event.stopPropagation();
    const targetSession = button.dataset.terminalMobileSession || session;
    const action = button.dataset.terminalMobileKey;
    if (consumeTerminalMobileAccessoryKeyClick(targetSession, action)) return;
    sendTerminalMobileAccessoryInput(targetSession, action);
  });
  // Repeating keys already send on pointerdown; the others and Close would otherwise wait for a
  // click that iOS Safari can drop.
  bindScopedOnce(panel, 'terminal-mobile-touch-tap', scope => bindTouchTapActivation(scope, panel, '[data-terminal-mobile-close], [data-terminal-mobile-key]', (event, button) => {
    if (button.dataset.terminalMobileClose !== undefined) {
      event.preventDefault();
      sendTerminalMobileAccessoryInput(button.dataset.terminalMobileClose || session, 'close');
      return true;
    }
    const action = button.dataset.terminalMobileKey;
    if (terminalMobileAccessoryRepeats(action)) return false;
    event.preventDefault();
    sendTerminalMobileAccessoryInput(button.dataset.terminalMobileSession || session, action);
    return true;
  }));
}

function bindPanelControls(panel, session) {
  bindMobileAccessoryControls(panel, session);
  delegate(panel, 'click', '[data-tmux-status-toggle]', (event, button) => {
    event.preventDefault();
    event.stopPropagation();
    void cycleTmuxStatusMode(button.dataset.tmuxStatusToggle).catch(error => statusErr(userMessageText(error, t('common.requestFailed'))));
  });
  delegate(panel, 'click', '[data-tab]', (_event, button) => {
    const currentName = button.dataset.tabName;
    const nextName = currentName !== 'terminal' && button.classList.contains(CLS.active) ? 'terminal' : currentName;
    activateTab(button.dataset.tab, nextName, {userInitiated: true});
  });
  delegate(panel, 'click', '[data-window-dir], [data-window-index]', (event, button) => {
    if (button.dataset.pointerActionHandled === '1') {
      delete button.dataset.pointerActionHandled;
      return;
    }
    handleWindowStepButtonClick(event);
  });
  delegate(panel, 'click', '[data-terminal-connection-retry]', (event, button) => {
    event.preventDefault();
    event.stopPropagation();
    const targetSession = button.dataset.terminalConnectionRetry || session;
    // A stalled window switch re-runs its signal confirmation + refresh barrier; the unavailable
    // state keeps its session-startup retry.
    if (retryTmuxWindowSwitchLoading(targetSession)) return;
    showTerminalConnectionState(targetSession, 'connecting', t('tmuxWall.status.connecting'));
    void ensureTerminalRunning(targetSession);
  });
  delegate(panel, 'click', '[data-terminal-connection-cancel]', (event, button) => {
    event.preventDefault();
    event.stopPropagation();
    cancelTmuxWindowSwitchLoading(button.dataset.terminalConnectionCancel || session);
  });
  if (isTmuxSession(session)) {
    panel.querySelector('.panel-head')?.addEventListener('contextmenu', event => {
      if (event.target.closest('button, input')) return;
      event.preventDefault();
      event.stopPropagation();
      showSessionContextMenu(session, event.clientX, event.clientY);
    });
  }
  delegate(panel, 'click', '[data-context]', () => showContext(session));
  panel.addEventListener('click', event => {
    const target = event.target.closest('[data-auto-session]');
    if (!target || !panel.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
    toggleAutoApprove(target.dataset.autoSession || session);
  });
  delegate(panel, 'click', repoSelectorControlSelector, (event, button) => activateRepoSelectorControl(event, button, session));
  panel.querySelector('.meta')?.addEventListener('dragstart', event => event.stopPropagation());
  bindFileUpload(panel, session);
}

function hasFileDrag(event) {
  const types = Array.from(event.dataTransfer?.types || []);
  return types.includes('Files') || Boolean(event.dataTransfer?.files?.length);
}

function hasUploadableDrag(event) {
  // External file drops (any type) OR an image exposed as rich data with no File entry — both must be
  // claimed so a dragged image never leaks to the terminal-backed agent as a rich [Image #N] attachment.
  return hasFileDrag(event) || dataTransferHasImagePayload(event?.dataTransfer);
}

function bindFileUpload(panel, session) {
  if (readOnlyMode) return;
  setFileUploadDropLabel(panel);
  panel.addEventListener('dragenter', event => {
    if (!hasUploadableDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    panel.classList.add(CLS.fileDragOver);
  });
  panel.addEventListener('dragover', event => {
    if (!hasUploadableDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    panel.classList.add(CLS.fileDragOver);
  });
  panel.addEventListener('dragleave', event => {
    if (!hasUploadableDrag(event)) return;
    if (panel.contains(event.relatedTarget)) return;
    panel.classList.remove(CLS.fileDragOver);
  });
  panel.addEventListener('drop', async event => {
    if (!hasUploadableDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    panel.classList.remove(CLS.fileDragOver);
    // DOIT.57: remember the drop point so the post-upload suggestion overlay can anchor there.
    // Prefer the plain File list; fall back to images extracted from rich data (text/html <img>,
    // image MIME) so a dragged image exposed without a File still uploads instead of leaking.
    const dropped = event.dataTransfer?.files?.length
      ? event.dataTransfer.files
      : await dataTransferImageFiles(event.dataTransfer);
    uploadFiles(session, dropped, {suggestAt: {x: event.clientX, y: event.clientY}});
  });
}

function setFileUploadDropLabel(panel) {
  if (panel) panel.dataset.fileDropLabel = t('drop.uploadOverlay');
}

function relocalizeFileUploadDropLabels() {
  document.querySelectorAll?.('.panel[data-file-drop-label]').forEach(panel => {
    setFileUploadDropLabel(panel);
  });
}

function insertFileDragPayloadIntoTerminal(session, payload) {
  const references = terminalFileReferences(session, payload);
  if (!references.length) return;
  const inserted = insertIntoTerminal(session, `${references.map(shellQuote).join(' ')} `);
  const label = references.length === 1 ? references[0] : tPlural('common.pathCount', references.length);
  setStatusHtml(inserted
    ? `<span class="ok">${localizedHtml('status.insertedInto', {name: label, session: sessionLabel(session)})}</span>`
    : `<span class="err">${terminalNotConnectedHtml(session)}</span>`);
}

function bindClipboardPaste() {
  bindFileEditorImageDrop();
  if (readOnlyMode) return;
  return bindScopedOnce(document, 'clipboard-image-paste', scope => scope.ownEvent('paste', document, 'paste', async event => {
    if (!dataTransferHasImagePayload(event.clipboardData)) return;
    const editorTarget = markdownEditorPasteTarget(event);
    // Image-bearing paste: ALWAYS claim it (preventDefault + stopPropagation) so the raw image can never
    // reach a CodeMirror editor or terminal-backed agent as a rich [Image #N] attachment.
    // Then upload ALL pasted images and insert only textual references for the focused surface.
    event.preventDefault();
    event.stopPropagation();
    if (editorTarget) {
      if (editorTarget.surface === 'view-editor-unavailable') {
        statusErr(esc(editorTarget.panel?._pmError || t('editor.prosemirrorDidNotInitialize')));
        return;
      }
      const files = await dataTransferImageFiles(event.clipboardData, {editorUpload: true});
      if (!files.length) {
        statusErr(localizedHtml('status.selectPaneForImagePaste'));
        return;
      }
      if (!beginPasteUpload(`editor:${editorTarget.path}`)) return;
      uploadEditorFiles(editorTarget, files).finally(() => {
        pasteUploadInFlight = false;
      });
      return;
    }
    const session = pasteTargetSession(event);
    if (!session) {
      statusErr(localizedHtml('status.selectPaneForImagePaste'));
      return;
    }
    const files = await dataTransferImageFiles(event.clipboardData);
    if (!files.length) {
      // Claimed (so nothing leaks to the agent) but the image was exposed only as un-extractable rich
      // data (e.g. a remote <img> URL with no File and no data: URL).
      statusErr(localizedHtml('status.selectPaneForImagePaste'));
      return;
    }
    if (!beginPasteUpload(session)) return;
    uploadFiles(session, files, {source: 'paste'}).finally(() => {
      pasteUploadInFlight = false;
    });
  }, {capture: true}));
}

// Pictures copied from a ViewEdit land in Markdown ViewEdit at the caret, or after the selected pictures
// (its paste event reaches here from the picture-selection plugin). TextEdit takes the plain-text source
// natively, and HTML ViewEdit pastes through its own frame.
function pasteFileEditorPictures(event, pictures) {
  const target = markdownEditorPasteTarget(event);
  if (target?.surface !== 'view-editor') return false;
  event.preventDefault();
  event.stopPropagation();
  if (!fileEditorImageDropAllowed(target)) {
    statusErr(esc(t('common.readOnly')));
    return true;
  }
  const picked = prosemirrorSelectedPictures(target.panel);
  const end = picked.length ? Math.max(...picked) + 1 : null;
  const insertion = end === null ? target : {...target, selection: {from: end, to: end}};
  if (!insertFileEditorCarriedImages(insertion, pictures)) statusErr(localizedHtml('status.selectPaneForImagePaste'));
  return true;
}

function bindFileEditorImageDrop() {
  return bindScopedOnce(document, 'file-editor-image-drop', scope => {
    scope.ownEvent('dragover', document, 'dragover', event => {
      const editorTarget = fileEditorImageDropTarget(event);
      handleFileEditorImageDragOver(event, editorTarget);
    }, {capture: true});
    // The layout's split preview opens on dragenter. A picture headed into editor text drops at the
    // caret, so the layout must never see that drag and draw its dashed split box.
    scope.ownEvent('dragenter', document, 'dragenter', event => {
      const editorTarget = fileEditorImageDropTarget(event);
      const payload = editorTarget ? fileEditorImageDropPayload(event) : null;
      if (!payload || payload.kind === 'cancelled') return;
      event.preventDefault();
      event.stopPropagation();
    }, {capture: true});
    scope.ownEvent('dragleave', document, 'dragleave', event => {
      const editorTarget = fileEditorImageDropTarget(event);
      if (!editorTarget || !editorTarget.panel.contains(event.relatedTarget)) {
        editorTarget?.panel.classList.remove(CLS.fileDragOver);
        clearFileEditorImageDropCaret(editorTarget?.panel || null);
      }
    }, {capture: true});
    scope.ownEvent('drop', document, 'drop', event => {
      const editorTarget = fileEditorImageDropTarget(event);
      const payload = fileEditorImageDropPayload(event);
      if (!editorTarget && (payload?.kind === 'internal' || payload?.kind === 'cancelled')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        finishFileEditorImageMove(payload.id);
        clearFileEditorImageDropCaret(editorTarget?.panel || null);
        return;
      }
      if (!editorTarget || !payload) {
        clearFileEditorImageDropCaret();
        return;
      }
      handleFileEditorImageDrop(event, editorTarget);
    }, {capture: true});
    scope.ownEvent('dragend', document, 'dragend', () => {
      finishFileEditorImageMove();
      clearFileEditorImageDropCaret();
    });
    scope.ownEvent('keydown', document, 'keydown', event => {
      if (event.key === 'Escape') {
        cancelFileEditorImageMove();
        clearFileEditorImageDropCaret();
      }
    }, {capture: true});
  });
}

const fileEditorImageDropCaretState = {element: null, frame: 0, pending: null, visible: null};
const fileEditorImageMoveState = {nextId: 0, active: null, sources: new Map()};
const fileEditorImageMoveTransferType = 'application/x-yomux-editor-image';

// The long side of the thumbnail that follows the pointer while a picture is dragged out of the editor.
const fileEditorImageDragThumbnailMax = 96;

// setDragImage needs a node from the document the drag starts in; HTML ViewEdit drags start in its iframe.
// The thumbnail is a canvas copy of the picture the browser already decoded, so it works for files,
// data URIs, web pictures and SVG alike, and it is removed again when the drag finishes.
function fileEditorImageDragThumbnail(doc, picture) {
  doc.querySelector('[data-yomux-drag-thumbnail]')?.remove();
  const shown = picture?.getBoundingClientRect?.();
  let width = shown?.width || picture?.naturalWidth || 0, height = shown?.height || picture?.naturalHeight || 0;
  if (!(width > 0 && height > 0)) width = height = fileEditorImageDragThumbnailMax / 2;
  const scale = Math.min(1, fileEditorImageDragThumbnailMax / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  if (picture?.localName === 'svg') return fileEditorSvgDragThumbnail(doc, picture, width, height);
  const ratio = doc.defaultView?.devicePixelRatio || 1;
  const node = doc.createElement('canvas');
  node.dataset.yomuxDragThumbnail = '';
  node.width = Math.ceil(width * ratio);
  node.height = Math.ceil(height * ratio);
  node.style.cssText = `position:fixed;left:-10000px;top:-10000px;width:${width}px;height:${height}px;` +
    'opacity:0.85;pointer-events:none;border-radius:3px';
  if (picture?.complete && picture.naturalWidth > 0) {
    try {
      node.getContext('2d').drawImage(picture, 0, 0, node.width, node.height);
    } catch {
      // An undrawable picture still drags with an empty thumbnail of the right size.
    }
  }
  (doc.body || doc.documentElement).append(node);
  return node;
}

// An inline <svg> cannot be drawn into a canvas synchronously (it must be loaded as an image first),
// but setDragImage snapshots a live element, so the thumbnail is a scaled copy of the drawing itself.
function fileEditorSvgDragThumbnail(doc, picture, width, height) {
  const node = picture.cloneNode(true);
  const box = picture.getBoundingClientRect();
  node.removeAttribute('id');
  if (!node.hasAttribute('viewBox') && box.width > 0 && box.height > 0) node.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
  node.dataset.yomuxDragThumbnail = '';
  node.setAttribute('width', String(width));
  node.setAttribute('height', String(height));
  node.style.cssText = `position:fixed!important;left:-10000px!important;top:-10000px!important;width:${width}px!important;` +
    `height:${height}px!important;max-width:none!important;max-height:none!important;margin:0!important;` +
    'opacity:0.85!important;pointer-events:none!important;border-radius:3px';
  (doc.body || doc.documentElement).append(node);
  return node;
}

const fileEditorImageMimeByExtension = Object.freeze({
  png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
});

// What Chromium and Edge hand a file manager when a picture is dragged out of the window: DownloadURL,
// "mime:name:url". The name is fileEditorImageCarried's, the one every path uses (Save As suggestion,
// right-click Download); without it the browser names the file after the served URL. An embedded
// picture and an inline <svg> carry their own bytes as a data URL; a file or web picture is fetched
// from the URL the page shows it with.
function fileEditorImageNativeDownload(carried, picture) {
  if (!carried) return '';
  let url = '', mime = '';
  if (carried.kind === 'svg') {
    url = `data:image/svg+xml;base64,${utf8Base64(`${carried.svg}\n`)}`;
    mime = 'image/svg+xml';
  } else if (carried.kind === 'data') {
    url = carried.src;
    mime = String(carried.src).match(/^data:([^;,]+)/i)?.[1] || '';
  } else {
    // A file is fetched from the server by path: the picture the page shows may be a blob URL that
    // only this page can read. A web picture keeps the URL it is shown with.
    url = carried.kind === 'file' ? new URL(rawFileUrl(carried.path), location.href).href : picture?.currentSrc || picture?.src || '';
    mime = fileEditorImageMimeByExtension[String(carried.name).split('.').pop().toLowerCase()] || 'image/png';
  }
  return url && mime ? `${mime}:${String(carried.name).replace(/:/g, '-')}:${url}` : '';
}

// The element a drag started on: the <img> of a <picture>, or the outermost <svg> of a drawing.
function fileEditorImageDragElement(target) {
  const image = target?.closest?.('picture')?.querySelector('img') || target?.closest?.('img');
  if (image) return image;
  let svg = target?.closest?.('svg') || null;
  while (svg?.parentElement?.closest('svg')) svg = svg.parentElement.closest('svg');
  return svg || target;
}

function removeFileEditorImageDragThumbnail(active) {
  active?.thumbnail?.remove();
  if (active) active.thumbnail = null;
}

function beginFileEditorImageMove(event, source) {
  const transfer = event.dataTransfer;
  if (!transfer || !source?.panel || !Number.isInteger(source.from) || !Number.isInteger(source.to) ||
      source.from >= source.to || !source.sourceDoc) return null;
  const id = `yomux-image-${++fileEditorImageMoveState.nextId}`;
  fileEditorImageMoveState.active = {id, source};
  fileEditorImageMoveState.sources.set(id, source);
  setFileEditorImageDragSelectionSuppressed(source, true);
  transfer.setData(fileEditorImageMoveTransferType, id);
  transfer.effectAllowed = 'copyMove';
  // The source stays highlighted in place and the drop caret marks the target; the small thumbnail
  // also lets the OS show its copy or move badge, which an invisible drag image suppresses.
  const doc = event.target?.ownerDocument || document;
  const picture = fileEditorImageDragElement(event.target);
  const download = fileEditorImageNativeDownload(fileEditorImageCarried(source), picture);
  if (download) transfer.setData('DownloadURL', download);
  const thumbnail = fileEditorImageDragThumbnail(doc, picture);
  fileEditorImageMoveState.active.thumbnail = thumbnail;
  transfer.setDragImage?.(thumbnail, Math.min(12, thumbnail.clientWidth / 2), Math.min(12, thumbnail.clientHeight / 2));
  return id;
}

function beginFileEditorImagePointerMove(source) {
  if (!source?.panel || !Number.isInteger(source.from) || !Number.isInteger(source.to) ||
      source.from >= source.to || !source.sourceDoc) return null;
  const state = fileEditorImageMoveState;
  if (state.active) finishFileEditorImageMove();
  const id = `yomux-image-${++state.nextId}`;
  state.active = {id, source};
  state.sources.set(id, source);
  setFileEditorImageDragSelectionSuppressed(source, true);
  return id;
}

function setFileEditorImageDragSelectionSuppressed(source, suppressed) {
  document.documentElement.classList.toggle('file-editor-image-dragging', suppressed);
  const editorDocument = source?.view?.dom?.ownerDocument;
  editorDocument?.documentElement?.classList.toggle('file-editor-image-dragging', suppressed);
  const frameDocument = source?.frame?.contentDocument;
  frameDocument?.documentElement?.classList.toggle('file-editor-image-dragging', suppressed);
  // The parent stylesheet does not reach the preview iframe, so it carries its own selection guard.
  if (suppressed && frameDocument?.head && !frameDocument.querySelector('style[data-yomux-drag-guard]')) {
    const style = frameDocument.createElement('style');
    style.dataset.yomuxDragGuard = '';
    frameDocument.head.append(style);
    style.sheet.insertRule('.file-editor-image-dragging ::selection{background:transparent}');
  }
}

function finishFileEditorImageMove(id = null) {
  const state = fileEditorImageMoveState;
  const active = state.active;
  if (!active || id && active.id !== id) return false;
  state.sources.delete(active.id);
  state.active = null;
  removeFileEditorImageDragThumbnail(active);
  setFileEditorImageDragSelectionSuppressed(active.source, false);
  // A cross-tab drag may have left the caret on another panel.
  clearFileEditorImageDropCaret();
  return true;
}

function cancelFileEditorImageMove() {
  const active = fileEditorImageMoveState.active;
  if (!active) return false;
  active.cancelled = true;
  removeFileEditorImageDragThumbnail(active);
  setFileEditorImageDragSelectionSuppressed(active.source, false);
  clearFileEditorImageDropCaret(active.source.panel);
  return true;
}

function fileEditorImageMovePayload(event) {
  const transfer = event.dataTransfer;
  if (!transfer || !Array.from(transfer.types || []).includes(fileEditorImageMoveTransferType)) return null;
  const id = transfer.getData(fileEditorImageMoveTransferType) || fileEditorImageMoveState.active?.id;
  if (fileEditorImageMoveState.active?.id === id && fileEditorImageMoveState.active.cancelled) {
    return {kind: 'cancelled', id};
  }
  const source = fileEditorImageMoveState.sources.get(id);
  return source ? {kind: 'internal', id, source} : null;
}

function fileEditorImageDropCaretElement() {
  const state = fileEditorImageDropCaretState;
  if (state.element?.isConnected) return state.element;
  const caret = document.createElement('span');
  caret.className = 'file-editor-drop-caret';
  caret.hidden = true;
  caret.setAttribute('aria-hidden', 'true');
  document.body.append(caret);
  state.element = caret;
  return caret;
}

// While the drop caret shows, it alone marks the landing point; the floating file preview would cover it.
function setFileEditorImageDropCaretVisible(caret, visible) {
  caret.hidden = !visible;
  document.documentElement.classList.toggle('file-editor-drop-caret-visible', visible);
}

function clearFileEditorImageDropCaret(panel = null) {
  const state = fileEditorImageDropCaretState;
  if (panel) {
    panel.classList.remove(CLS.fileDragOver);
    const clearsVisible = state.visible?.target?.panel === panel;
    const clearsPending = state.pending?.target?.panel === panel;
    if (!clearsVisible && !clearsPending) return false;
    if (clearsVisible) {
      state.visible = null;
      if (state.element) setFileEditorImageDropCaretVisible(state.element, false);
    }
    if (clearsPending) state.pending = null;
    if (!state.pending && state.frame) {
      cancelAnimationFrame(state.frame);
      state.frame = 0;
    }
    return true;
  }
  new Set([state.visible?.target?.panel, state.pending?.target?.panel]
    .filter(Boolean)).forEach(activePanel => activePanel.classList.remove(CLS.fileDragOver));
  if (state.frame) cancelAnimationFrame(state.frame);
  state.frame = 0;
  state.pending = null;
  state.visible = null;
  if (state.element) setFileEditorImageDropCaretVisible(state.element, false);
  return true;
}

function fileEditorImageDropCaretCoordinates(event, target) {
  return target.surface === 'html-viewedit'
    ? {x: Number(target.dropX ?? event.clientX), y: Number(target.dropY ?? event.clientY)}
    : {x: Number(event.clientX), y: Number(event.clientY)};
}

function fileEditorDOMCaretPoint(doc, x, y) {
  const point = doc.caretPositionFromPoint?.(x, y);
  if (point) return {node: point.offsetNode, offset: point.offset};
  const range = doc.caretRangeFromPoint?.(x, y);
  return range ? {node: range.startContainer, offset: range.startOffset} : null;
}

function fileEditorImageDropInlineBoundary(view, position) {
  const doc = view?.state?.doc;
  const maximum = Number(doc?.content?.size);
  if (!doc || !Number.isFinite(maximum)) return null;
  const candidate = Math.max(0, Math.min(maximum, Number(position)));
  const resolved = doc.resolve(candidate);
  if (resolved.parent.inlineContent) return candidate;
  let nearest = null, distance = Infinity;
  doc.descendants((node, nodePosition) => {
    if (!node.isTextblock || !node.inlineContent) return;
    const from = nodePosition + 1, to = from + node.content.size;
    const point = Math.max(from, Math.min(to, candidate));
    const nextDistance = Math.abs(point - candidate);
    if (nextDistance < distance) {
      nearest = point;
      distance = nextDistance;
    }
  });
  return nearest;
}

function fileEditorImageDropPositionAt(target, x, y) {
  if (!target || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (target.surface === 'html-viewedit') {
    const point = target.frame._htmlViewEditDropSourcePosition?.(x, y);
    const rect = point?.caretRect;
    if (!point || !rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom)) return null;
    const frameRect = target.frame.getBoundingClientRect();
    return {...target, view: target.panel._cmView, frameDocument: target.frame.contentDocument,
      selection: {from: point.from, to: point.to}, sourceDoc: point.doc,
      dropCaretRect: {left: frameRect.left + rect.left, top: frameRect.top + rect.top,
        bottom: frameRect.top + rect.bottom}};
  }
  if (target.surface === 'view-editor') {
    const view = target.proseMirrorView;
    const doc = view?.dom?.ownerDocument;
    if (!view || !doc) return null;
    const point = fileEditorDOMCaretPoint(doc, x, y);
    let position = null;
    if (point && view.dom.contains(point.node)) {
      try {
        position = fileEditorImageDropInlineBoundary(view, view.posAtDOM(point.node, point.offset));
      } catch (_) {
        position = null;
      }
    }
    if (!Number.isInteger(position)) {
      const hit = view.posAtCoords({left: x, top: y});
      position = hit && fileEditorImageDropInlineBoundary(view, hit.pos);
    }
    if (!Number.isInteger(position)) return null;
    const rect = view.coordsAtPos(position);
    return {...target, selection: {from: position, to: position}, sourceDoc: view.state.doc,
      dropCaretRect: {left: rect.left, top: rect.top, bottom: rect.bottom}};
  }
  const view = target.view;
  const position = view?.posAtCoords({x, y});
  if (!Number.isInteger(position)) return null;
  const rect = view.coordsAtPos(position);
  return {...target, selection: {from: position, to: position}, sourceDoc: view.state.doc,
    dropCaretRect: {left: rect.left, top: rect.top, bottom: rect.bottom}};
}

function scheduleFileEditorImageDropCaret(event, target) {
  const state = fileEditorImageDropCaretState;
  const coordinates = fileEditorImageDropCaretCoordinates(event, target);
  if (!Number.isFinite(coordinates.x) || !Number.isFinite(coordinates.y)) {
    clearFileEditorImageDropCaret(target.panel);
    return;
  }
  state.pending = {target, ...coordinates};
  if (state.frame) return;
  state.frame = requestAnimationFrame(() => {
    state.frame = 0;
    const pending = state.pending;
    state.pending = null;
    if (!pending || !fileEditorImageDropAllowed(pending.target)) {
      clearFileEditorImageDropCaret(pending?.target.panel || null);
      return;
    }
    const position = fileEditorImageDropPositionAt(pending.target, pending.x, pending.y);
    const rect = position?.dropCaretRect;
    if (!position || !rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom)) {
      clearFileEditorImageDropCaret(pending.target.panel);
      return;
    }
    const caret = fileEditorImageDropCaretElement();
    caret.style.left = `${rect.left}px`;
    caret.style.top = `${rect.top}px`;
    caret.style.height = `${Math.max(1, rect.bottom - rect.top)}px`;
    setFileEditorImageDropCaretVisible(caret, true);
    state.visible = {...pending, position};
  });
}

function handleFileEditorImageDragOver(event, target = null) {
  const editorTarget = target || fileEditorImageDropTarget(event);
  const payload = fileEditorImageDropPayload(event);
  if (!editorTarget || !payload) {
    clearFileEditorImageDropCaret();
    return false;
  }
  if (payload.kind === 'cancelled') {
    event.dataTransfer.dropEffect = 'none';
    editorTarget.panel.classList.remove(CLS.fileDragOver);
    clearFileEditorImageDropCaret(editorTarget.panel);
    return true;
  }
  event.preventDefault();
  event.stopPropagation();
  const crossTab = fileEditorImageCrossTabDrop(payload, editorTarget);
  const allowed = fileEditorImageDropAllowed(editorTarget) &&
    (payload.kind !== 'internal' || crossTab || fileEditorImageMoveTargetAllowed(payload, editorTarget));
  event.dataTransfer.dropEffect = allowed
    ? payload.kind === 'internal' && !crossTab ? event.altKey ? 'copy' : 'move' : 'copy'
    : 'none';
  if (allowed) {
    editorTarget.panel.classList.add(CLS.fileDragOver);
    scheduleFileEditorImageDropCaret(event, editorTarget);
  } else {
    clearFileEditorImageDropCaret();
    editorTarget.panel.classList.remove(CLS.fileDragOver);
  }
  return true;
}

function handleFileEditorImagePointerDragOver(event, target, payload) {
  const crossTab = fileEditorImageCrossTabDrop(payload, target);
  if ((fileEditorImageMoveState.active?.id === payload.id && fileEditorImageMoveState.active.cancelled) ||
      !target || payload.kind !== 'internal' ||
      !fileEditorImageDropAllowed(target) || !(crossTab || fileEditorImageMoveTargetAllowed(payload, target))) {
    clearFileEditorImageDropCaret(target?.panel || null);
    return false;
  }
  const coordinates = fileEditorImageDropCaretCoordinates(event, target);
  const insertion = fileEditorImageDropPositionAt(target, coordinates.x, coordinates.y);
  if (!insertion || !(crossTab || fileEditorImageMoveTargetAllowed(payload, insertion))) {
    clearFileEditorImageDropCaret(target.panel);
    return false;
  }
  event.preventDefault();
  target.panel.classList.add(CLS.fileDragOver);
  scheduleFileEditorImageDropCaret(event, target);
  return true;
}

function prepareFileEditorImageDrop(event, target) {
  if (!target) return null;
  const insertion = captureFileEditorImageDropPosition(event, target);
  if (insertion) target.frame?._htmlViewEditPrepareDrop?.(insertion.sourceDoc);
  return insertion;
}

function handleFileEditorImagePointerDrop(event, target, payload) {
  if (payload?.kind === 'internal' && target) {
    const insertion = fileEditorImageMoveState.active?.cancelled ? null : prepareFileEditorImageDrop(event, target);
    if (insertion && !fileEditorImageMoveState.active?.cancelled) {
      if (fileEditorImageCrossTabDrop(payload, target)) {
        if (fileEditorImageDropAllowed(target)) insertFileEditorCrossTabImage(insertion, payload.source);
      } else if (!applyFileEditorImageMove(event, payload, target, insertion)) reportFileEditorImageDropRefused(target.panel);
    }
  }
  if (payload?.id) finishFileEditorImageMove(payload.id);
  clearFileEditorImageDropCaret(target?.panel || null);
  event.preventDefault();
  event.stopPropagation();
  return Boolean(payload);
}

function fileEditorImageDropTarget(event, html = null) {
  const frame = html?.frame || event.target?.closest?.('iframe.file-editor-html-preview') || null;
  const panel = html?.panel || frame?.closest?.('.file-editor-panel') || event.target?.closest?.('.file-editor-panel');
  if (!panel) return null;
  const path = fileEditorPanelPath(panel);
  const state = fileEditorPanelState(panel) || fileState.get(path);
  if (!path || !state) return null;
  if (frame) {
    const bounds = frame.getBoundingClientRect();
    return {panel, item: fileEditorPanelItem(panel), path, state, surface: 'html-viewedit', frame,
      dropX: html?.dropX ?? event.clientX - bounds.left, dropY: html?.dropY ?? event.clientY - bounds.top};
  }
  const target = event.target;
  if (panel._pmView?.dom?.contains(target)) return {panel, item: fileEditorPanelItem(panel), path, state, surface: 'view-editor', proseMirrorView: panel._pmView};
  if (panel._cmView?.dom?.contains(target)) return {panel, item: fileEditorPanelItem(panel), path, state, surface: 'text-editor', view: panel._cmView};
  return panel.contains(target) ? {panel, item: fileEditorPanelItem(panel), path, state, surface: 'unsupported'} : null;
}

function fileEditorImageDropPayload(event) {
  const internal = fileEditorImageMovePayload(event);
  if (internal) return internal;
  if (dataTransferHasImagePayload(event.dataTransfer)) return {kind: 'upload'};
  const payload = fileDragPayload(event);
  const paths = Array.from(new Set((payload?.paths || [payload?.path]).filter(Boolean)));
  return payload?.kind === 'file' && paths.length && paths.every(fileEditorImagePath)
    ? {kind: 'existing', paths} : null;
}

function fileEditorImagePath(path) {
  return ['image', 'unsupported-image'].includes(previewRendererForPath(String(path || ''))?.id);
}

function fileEditorImageDropAllowed(target) {
  return !readOnlyMode && ['text-editor', 'view-editor', 'html-viewedit'].includes(target.surface) &&
    target.state.kind === 'text' && target.panel._cmMode !== 'diff' &&
    fileEditorStateWritable(target.state);
}

// Another tab (or another view of the file) links the same image file; the source tab keeps its copy.
// The one description of a dragged picture. Every picture kind (a file of any image type, an
// embedded data URI, a web URL, an inline HTML <svg>) answers the same questions here, so moving,
// copying to another tab, and saving into Finder treat them all alike.
// Its name is one string everywhere (the file the OS file manager creates, the Save As suggestion,
// right-click Download): the picture's own name when it has one, otherwise YOmux's dated pasted-image
// name. The dated name is chosen the first time `name` is read and kept on the source, so one drag
// advances the shared counter once, and merely hovering a drag never does.
function fileEditorImageCarried(source) {
  if (!source) return null;
  const named = (carried, known, mime) => Object.defineProperty(carried, 'name', {
    enumerable: true,
    get: () => known || (source.datedPictureName ||= nextPasteFilename(mime)),
  });
  if (source.imagePath && fileEditorImagePath(source.imagePath)) {
    return {kind: 'file', path: source.imagePath, alt: source.imageAlt || '', name: basenameOf(source.imagePath)};
  }
  if (typeof source.inlineSvgName === 'string' && typeof source.sourceDoc?.sliceString === 'function') {
    const markup = source.sourceDoc.sliceString(source.from, source.to).trim();
    return /^<svg[\s>]/i.test(markup)
      ? named({kind: 'svg', alt: source.inlineSvgName.replace(/\.svg$/i, ''), svg: standaloneSvgMarkup(markup).trim()},
        source.inlineSvgName, 'image/svg+xml')
      : null;
  }
  const src = String(source.imageSrc || '').trim();
  const alt = source.imageAlt || '';
  if (/^data:image\//i.test(src)) {
    return named({kind: 'data', src, alt}, dataImageFileName(alt, src), String(src).match(/^data:([^;,]+)/i)?.[1] || '');
  }
  if (/^https?:\/\//i.test(src)) return named({kind: 'url', src, alt}, webImageFileName(src), '');
  return null;
}

// Drag, Copy, Cut, Delete and the right-click menu act on every selected picture. The grabbed picture's
// source lists all of them in document order in `group` (each entry is a source like any lone picture's);
// a lone picture has no group.
function fileEditorImageSources(source) {
  return source?.group?.length > 1 ? source.group : source ? [source] : [];
}

function fileEditorImageCarriedList(source) {
  return fileEditorImageSources(source).map(fileEditorImageCarried).filter(Boolean);
}

// What Copy and Cut leave on the clipboard for selected pictures: each picture's description (file path,
// data URI, web URL or inline <svg> markup) and its source text for other applications. Paste inside YOmux
// rebuilds the pictures from the descriptions, so a file stays a link and a drawing stays embedded in any tab.
const fileEditorPicturesClipboardType = 'application/x-yomux-editor-pictures';

function writeFileEditorPicturesClipboard(clipboardData, sources, text) {
  const pictures = sources.map(fileEditorImageCarried).filter(Boolean)
    .map(({kind, path, src, svg, alt}) => ({kind, path, src, svg, alt}));
  if (!pictures.length || !clipboardData) return false;
  clipboardData.setData(fileEditorPicturesClipboardType, JSON.stringify(pictures));
  clipboardData.setData('text/plain', text);
  return true;
}

// The clipboard is not trusted: each description must be a picture this editor could have carried itself.
function readFileEditorPicturesClipboard(clipboardData) {
  let pictures = null;
  try {
    pictures = JSON.parse(clipboardData?.getData?.(fileEditorPicturesClipboardType) || 'null');
  } catch (_error) {
    return null;
  }
  const valid = picture => {
    if (!picture || typeof picture !== 'object') return false;
    const text = value => typeof value === 'string';
    if (picture.alt !== undefined && !text(picture.alt)) return false;
    if (picture.kind === 'file') return text(picture.path) && fileEditorImagePath(picture.path);
    if (picture.kind === 'url') return text(picture.src) && /^https?:\/\/[^\s()<>"]+$/i.test(picture.src);
    if (picture.kind === 'data') return text(picture.src) && /^data:image\/[a-z0-9.+-]+(;[a-z0-9=.+-]+)*,[^\s()<>"]*$/i.test(picture.src);
    if (picture.kind === 'svg') return text(picture.svg) && /^<svg[\s>][\s\S]*<\/svg>\s*$/i.test(picture.svg);
    return false;
  };
  return Array.isArray(pictures) && pictures.length && pictures.every(valid) ? pictures : null;
}

const DATA_IMAGE_EXTENSIONS = Object.freeze({'svg+xml': 'svg', jpeg: 'jpg', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico'});

// '' when the alt text gives no usable name; the caller then uses the dated name.
function dataImageFileName(alt, src) {
  const subtype = (String(src).match(/^data:image\/([^;,]+)/i)?.[1] || 'png').toLowerCase();
  const extension = DATA_IMAGE_EXTENSIONS[subtype] || subtype.replace(/[^a-z0-9]+/g, '') || 'png';
  const stem = String(alt || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '');
  return stem ? `${stem}.${extension}` : '';
}

// The file name a web picture's own path ends in; '' when the path ends in a folder or an id.
function webImageFileName(url) {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
    return /^[^/]+\.[A-Za-z0-9]{2,5}$/.test(last) ? last : '';
  } catch (_error) {
    return '';
  }
}

// Bytes of an embedded data URI, base64 or percent-encoded.
function dataImageBlob(src) {
  const match = String(src).match(/^data:([^,]*?)(;base64)?,(.*)$/is);
  if (!match) return null;
  const type = match[1].split(';')[0] || 'application/octet-stream';
  if (!match[2]) return new Blob([decodeURIComponent(match[3])], {type});
  const binary = atob(match[3].replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], {type});
}

// A picture file is linked again; a URL picture is referenced again; an embedded picture (data
// URI, inline <svg>) is embedded again.
function fileEditorImageCrossTabDrop(payload, target) {
  const source = payload?.kind === 'internal' ? payload.source : null;
  return Boolean(fileEditorImageCarried(source) && target && (source.panel !== target.panel || source.path !== target.path));
}

function utf8Base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

// HTML takes an inline drawing as markup; Markdown has no inline <svg>, so it takes a data URI image.
// Data URI and web URL pictures keep their own src in either format.
function fileEditorCarriedImageReference(target, carried) {
  const renderer = previewRendererForPath(target.path)?.id || '';
  const src = carried.src || `data:image/svg+xml;base64,${utf8Base64(carried.svg)}`;
  const alt = String(carried.alt || carried.name || 'image');
  if (target.surface === 'html-viewedit' || renderer === 'html') {
    return carried.svg || `<img src="${htmlAttributeEscape(src)}" alt="${htmlAttributeEscape(alt)}">`;
  }
  if (target.surface === 'view-editor' || renderer === 'markdown') return `![${alt.replace(/[\[\]]/g, '') || 'image'}](${src})`;
  return '';
}

// Inserts every carried picture, in order, as one edit.
function insertFileEditorCarriedImages(insertion, carriedList) {
  const entries = [];
  for (const carried of carriedList) {
    if (carried.kind === 'file') {
      entries.push({path: carried.path, name: carried.name || basenameOf(carried.path)});
    } else {
      const reference = fileEditorCarriedImageReference(insertion, carried);
      if (reference) entries.push({reference});
    }
  }
  return entries.length > 0 && insertEditorImageReferences(insertion, entries);
}

function insertFileEditorCrossTabImage(insertion, source) {
  return insertFileEditorCarriedImages(insertion, fileEditorImageCarriedList(source));
}

// A drag that started inside an HTML preview keeps reporting to that frame; this finds the editor
// under the same point on the page, outside the frame.
function fileEditorImageDropTargetAtPoint(point, frame = null) {
  const element = document.elementFromPoint(point.x, point.y);
  if (!element || element === frame) return null;
  const event = {target: element, clientX: point.x, clientY: point.y, altKey: false, preventDefault() {}, stopPropagation() {}};
  const target = fileEditorImageDropTarget(event);
  return target && target.surface !== 'unsupported' ? {target, event} : null;
}

// A picture's source text lives in TextEdit's CodeMirror document: an HTML picture carries its range
// there directly, a Markdown picture carries the range the shared ProseMirror mapping gives it plus
// the CodeMirror document that range was read from. ViewEdit alone has no TextEdit, so no range.
function fileEditorImageTextSource(source) {
  if (source.surface === 'html-viewedit') return {view: source.view, doc: source.sourceDoc};
  const view = source.panel._cmView;
  return view && source.textDoc ? {view, doc: source.textDoc} : null;
}

function fileEditorImageMoveTargetAllowed(payload, target) {
  const source = payload.source;
  if (target.surface === 'text-editor') {
    const text = fileEditorImageTextSource(source);
    return Boolean(text) && source.panel === target.panel && source.path === target.path &&
      text.view === target.view && fileEditorImageMoveDocumentsEqual('html-viewedit', text.doc, text.view.state.doc) &&
      fileEditorImageMoveDocumentsEqual('html-viewedit', text.doc, target.sourceDoc || target.view.state.doc) &&
      (source.surface === 'html-viewedit' || fileEditorImageMoveDocumentsEqual(source.surface, source.sourceDoc, source.view.state.doc));
  }
  const targetView = source.surface === 'html-viewedit' ? target.panel._cmView : target.proseMirrorView;
  const targetDoc = target.sourceDoc || targetView?.state.doc;
  return source.panel === target.panel && source.path === target.path && source.surface === target.surface &&
    source.view === targetView && fileEditorImageMoveDocumentsEqual(source.surface, source.sourceDoc, targetDoc) &&
    fileEditorImageMoveDocumentsEqual(source.surface, source.sourceDoc, source.view.state.doc);
}

function fileEditorImageMoveDocumentsEqual(surface, left, right) {
  if (left === right) return true;
  return surface === 'html-viewedit'
    ? left?.toString() === right?.toString()
    : left?.eq(right) === true;
}

// The move or Alt-copy of one or several pictures' source text inside TextEdit's document: ONE history step.
// Several pictures land together at the drop point in document order. A drop inside any of their ranges
// changes nothing. ViewEdit follows through the normal TextEdit-to-ViewEdit sync, so no second document owner exists.
function applyFileEditorImageTextMove(sources, text, destination, copy) {
  const view = text.view;
  if (!fileEditorImageMoveDocumentsEqual('html-viewedit', view.state.doc, text.doc) || !Number.isInteger(destination)) return false;
  const ordered = [...sources].sort((left, right) => left.from - right.from);
  if (ordered.some(picture => destination >= picture.from && destination <= picture.to)) return true;
  const markup = ordered.map(picture => view.state.doc.sliceString(picture.from, picture.to)).join('');
  const removed = copy ? [] : ordered;
  const changes = [...removed.map(picture => ({from: picture.from, to: picture.to, insert: ''})), {from: destination, insert: markup}]
    .sort((left, right) => left.from - right.from);
  const caret = destination - removed.filter(picture => picture.to <= destination)
    .reduce((total, picture) => total + picture.to - picture.from, 0) + markup.length;
  if (ordered[0].surface === 'html-viewedit') {
    const nextSource = view.state.update({changes}).state.doc.toString();
    rememberHtmlViewEditRestore(ordered[0].panel, ordered[0].path, nextSource, {anchor: caret, head: caret});
  }
  // A drop (move or copy) is its own undo step. Otherwise CodeMirror joins typing that lands within
  // its group delay next to the dropped markup into the same history event, and Undo removes both.
  view.dispatch({changes, selection: {anchor: caret}, userEvent: copy ? 'input.drop.copy' : 'input.drop.move',
    annotations: window.YOmuxCodeMirror.isolateHistory.of('full')});
  return true;
}

function applyFileEditorImageMove(event, payload, target, insertion) {
  if (fileEditorImageSources(payload.source).length > 1) return applyFileEditorImageGroupMove(event, payload, insertion);
  const source = payload.source, copy = event.altKey;
  if (!fileEditorImageMoveTargetAllowed(payload, insertion) || source.path !== insertion.path) return false;
  if (insertion.surface === 'text-editor' || source.surface === 'html-viewedit') {
    return applyFileEditorImageTextMove([source], fileEditorImageTextSource(source), insertion.selection.from, copy);
  }
  if (source.surface === 'view-editor') {
    const view = source.view, destination = insertion.selection.from;
    if (!fileEditorImageMoveDocumentsEqual(source.surface, view.state.doc, source.sourceDoc) || !Number.isInteger(destination) ||
        destination >= source.richFrom && destination <= source.richTo) return true;
    const mappedDestination = !copy && destination > source.richTo
      ? destination - (source.richTo - source.richFrom) : destination;
    let transaction = view.state.tr;
    if (!copy) transaction = transaction.delete(source.richFrom, source.richTo);
    transaction = transaction.insert(mappedDestination, source.node);
    const caret = mappedDestination + source.node.nodeSize;
    transaction = transaction.setSelection(window.YOmuxProseMirror.TextSelection.near(transaction.doc.resolve(caret), 1)).scrollIntoView();
    // Split maps the move into TextEdit's Markdown at once. ViewEdit alone has no TextEdit to map
    // into, so the move goes through the view's own dispatch, which serializes and autosaves it.
    // A move TextEdit cannot take is undone as a whole: the picture stays where it was, neither removed nor duplicated.
    if (source.panel._cmView && !applySharedProseMirrorTransaction(source.panel, source.path, view, transaction)) return true;
    if (!source.panel._cmView) view.dispatch(transaction);
    view.dispatch(window.YOmuxProseMirror.closeHistory(view.state.tr));
    view.focus();
    refreshMarkdownFormattingToolbar(source.panel);
    return true;
  }
  return false;
}

// A move that cannot be applied (the document changed since the drag began, or the source has no
// mapping) leaves both editors unchanged and says so, instead of dropping the picture silently.
function reportFileEditorImageDropRefused(panel) {
  setFileEditorPanelStatus(panel, t('editor.changeUndone'), 'warn');
}

// Moving (or, with Alt, copying) several selected pictures: they land together at the drop point in
// document order, as one edit and one undo step. A drop inside any of them changes nothing.
function applyFileEditorImageGroupMove(event, payload, insertion) {
  const source = payload.source, copy = event.altKey;
  if (!fileEditorImageMoveTargetAllowed(payload, insertion) || source.path !== insertion.path) return false;
  if (insertion.surface === 'text-editor' || source.surface === 'html-viewedit') {
    return applyFileEditorImageTextMove(fileEditorImageSources(source), fileEditorImageTextSource(source), insertion.selection.from, copy);
  }
  const view = source.view, destination = insertion.selection.from;
  if (!fileEditorImageMoveDocumentsEqual(source.surface, view.state.doc, source.sourceDoc) || !Number.isInteger(destination)) return false;
  if (source.surface === 'view-editor') {
    const ordered = [...fileEditorImageSources(source)].sort((left, right) => left.richFrom - right.richFrom);
    if (ordered.some(picture => destination >= picture.richFrom && destination <= picture.richTo)) return true;
    const removed = copy ? [] : ordered;
    const mappedDestination = destination - removed.filter(picture => picture.richTo <= destination)
      .reduce((total, picture) => total + picture.richTo - picture.richFrom, 0);
    let transaction = view.state.tr;
    for (const picture of [...removed].reverse()) transaction = transaction.delete(picture.richFrom, picture.richTo);
    transaction = transaction.insert(mappedDestination, ordered.map(picture => picture.node));
    const caret = mappedDestination + ordered.reduce((total, picture) => total + picture.node.nodeSize, 0);
    transaction = transaction.setSelection(window.YOmuxProseMirror.TextSelection.near(transaction.doc.resolve(caret), 1)).scrollIntoView();
    dispatchProseMirrorPictureEdit(source.panel, source.path, view, transaction);
    view.focus();
    refreshMarkdownFormattingToolbar(source.panel);
    return true;
  }
  return false;
}

function handleFileEditorImageDrop(event, target = null) {
  const editorTarget = target || fileEditorImageDropTarget(event);
  const payload = fileEditorImageDropPayload(event);
  if (!editorTarget || !payload) {
    clearFileEditorImageDropCaret();
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation?.();
  if (payload.kind === 'cancelled') {
    finishFileEditorImageMove(payload.id);
    clearFileEditorImageDropCaret(editorTarget.panel);
    return true;
  }
  editorTarget.panel.classList.remove(CLS.fileDragOver);
  if (editorTarget.state.kind !== 'text') {
    statusErr(esc(t('preview.unsupported.default')));
    return true;
  }
  if (editorTarget.surface === 'unsupported') {
    statusErr(localizedHtml('status.selectPaneForImagePaste'));
    return true;
  }
  if (!fileEditorImageDropAllowed(editorTarget)) {
    statusErr(esc(t('common.readOnly')));
    return true;
  }
  const insertion = prepareFileEditorImageDrop(event, editorTarget);
  clearFileEditorImageDropCaret(editorTarget.panel);
  if (!insertion) {
    statusErr(localizedHtml('status.selectPaneForImagePaste'));
    return true;
  }
  if (payload.kind === 'internal') {
    if (fileEditorImageCrossTabDrop(payload, editorTarget)) {
      if (!insertFileEditorCrossTabImage(insertion, payload.source)) {
        statusErr(localizedHtml('status.selectPaneForImagePaste'));
      }
    } else if (!applyFileEditorImageMove(event, payload, editorTarget, insertion)) {
      reportFileEditorImageDropRefused(editorTarget.panel);
    }
    finishFileEditorImageMove(payload.id);
    return true;
  }
  if (payload.kind === 'existing') {
    if (!insertEditorImageReferences(insertion, payload.paths.map(path => ({path, name: basenameOf(path)})))) {
      statusErr(localizedHtml('status.selectPaneForImagePaste'));
    }
    return true;
  }
  void dataTransferImageFiles(event.dataTransfer, {editorUpload: true}).then(files => {
    if (!files.length) {
      statusErr(localizedHtml('status.selectPaneForImagePaste'));
      return;
    }
    return uploadEditorFiles(insertion, files);
  });
  return true;
}

function captureFileEditorImageDropPosition(event, target) {
  const coordinates = fileEditorImageDropCaretCoordinates(event, target);
  const visible = fileEditorImageDropCaretState.visible;
  if (visible?.target.panel === target.panel && visible.target.surface === target.surface
      && visible.x === coordinates.x && visible.y === coordinates.y) return visible.position;
  const pending = fileEditorImageDropCaretState.pending;
  if (pending?.target.panel === target.panel && pending.target.surface === target.surface
      && pending.x === coordinates.x && pending.y === coordinates.y) {
    const position = fileEditorImageDropPositionAt(target, coordinates.x, coordinates.y);
    if (position?.dropCaretRect) {
      const caret = fileEditorImageDropCaretElement();
      caret.style.left = `${position.dropCaretRect.left}px`;
      caret.style.top = `${position.dropCaretRect.top}px`;
      caret.style.height = `${Math.max(1, position.dropCaretRect.bottom - position.dropCaretRect.top)}px`;
      setFileEditorImageDropCaretVisible(caret, true);
      fileEditorImageDropCaretState.visible = {...pending, position};
    }
    return position;
  }
  return fileEditorImageDropPositionAt(target, coordinates.x, coordinates.y);
}

function markdownEditorPasteTarget(event) {
  const eventPanel = event.target?.closest?.('.file-editor-panel') || null;
  const focusedPanel = !eventPanel && isFileEditorItem(focusedPanelItem) ? panelNodes.get(focusedPanelItem) || null : null;
  const activePanel = !eventPanel && !focusedPanel ? document.querySelector('.file-editor-panel.active-pane') : null;
  const panel = eventPanel || focusedPanel || activePanel;
  const view = panel?._cmView || null;
  const proseMirrorView = panel?._pmView || null;
  if (!panel || panel._cmMode === 'diff') return null;
  const path = fileEditorPanelPath(panel) || fileItemPath(fileEditorPanelItem(panel) || focusedPanelItem);
  if (!path || previewRendererForPath(path)?.id !== 'markdown') return null;
  const previewContainer = event.target?.closest?.('.file-editor-preview-pane-panel') || null;
  const codeMirrorContainer = event.target?.closest?.('.file-editor-codemirror-panel') || null;
  const viewPane = previewContainer || panel.querySelector?.('.file-editor-preview-pane-panel') || null;
  const targetInViewPane = Boolean(previewContainer || (!codeMirrorContainer && document.activeElement && viewPane?.contains?.(document.activeElement)));
  const surface = proseMirrorView && targetInViewPane && viewPane?.contains?.(proseMirrorView.dom)
    ? 'view-editor'
    : view && (codeMirrorContainer || !targetInViewPane)
      ? 'text-editor'
      : viewPane && panel._pmRequired
        ? 'view-editor-unavailable'
        : previewContainer
          ? 'legacy-preview'
        : null;
  if (!surface) return null;
  const selection = surface === 'view-editor'
    ? {from: proseMirrorView.state.selection.from, to: proseMirrorView.state.selection.to}
    : surface === 'text-editor'
      ? {from: view.state.selection.main.from, to: view.state.selection.main.to}
      : null;
  const sourceDoc = surface === 'view-editor' ? proseMirrorView.state.doc : view?.state.doc;
  return {panel, item: fileEditorPanelItem(panel), state: fileEditorPanelState(panel),
    view, proseMirrorView, path, previewContainer, surface, selection, sourceDoc};
}

// ONE shared image-payload contract for BOTH paste (clipboardData) and drop (dataTransfer). A browser may
// expose an image as a File, OR as rich data (a text/html <img>, an image MIME type) with NO File. ALL of
// these must be detectable so the handlers can CLAIM the event and never let a raw image reach the
// terminal-backed agent as a rich [Image #N] attachment. See AGENTS.md (rich-data drag/paste note).
function dataTransferHasImagePayload(dt) {
  if (!dt) return false;
  if (Array.from(dt.items || []).some(item => item.kind === 'file' && String(item.type || '').startsWith('image/'))) return true;
  if (dt.files && Array.from(dt.files).some(file => String(file.type || '').startsWith('image/'))) return true;
  const types = Array.from(dt.types || []);
  if (types.some(type => String(type).startsWith('image/'))) return true;
  if (types.includes('text/html') && /<img\b/i.test(typeof dt.getData === 'function' ? (dt.getData('text/html') || '') : '')) return true;
  return false;
}

// Extract EVERY image in the payload as a renamed upload File, so multi-image prompts are deterministic
// (N images -> N uploaded path references, never one text ref + one attachment). Handles File items, a
// plain File list, and data: URL <img> sources embedded in text/html (browser image copies).
async function dataTransferImageFiles(dt, options = {}) {
  if (!dt) return [];
  const files = [];
  for (const item of Array.from(dt.items || [])) {
    if (item.kind !== 'file' || !String(item.type || '').startsWith('image/')) continue;
    const file = item.getAsFile?.();
    if (!file) continue;
    const type = file.type || item.type || 'image/png';
    files.push(new File([file], dataTransferImageFilename(file.name, type, options), {type}));
  }
  if (!files.length && dt.files) {
    for (const file of Array.from(dt.files)) {
      if (!String(file.type || '').startsWith('image/')) continue;
      const type = file.type || 'image/png';
      files.push(new File([file], dataTransferImageFilename(file.name, type, options), {type}));
    }
  }
  if (!files.length && typeof dt.getData === 'function') {
    const html = dt.getData('text/html') || '';
    const re = /<img\b[^>]*\bsrc\s*=\s*["']?(data:image\/[^"'\s>]+)/gi;
    let match;
    while ((match = re.exec(html))) {
      const file = dataUrlToImageFile(match[1]);
      if (file) files.push(options.editorUpload ? new File([file], dataTransferImageFilename('', file.type, options), {type: file.type}) : file);
    }
  }
  if (!files.length && typeof dt.getData === 'function') {
    const html = dt.getData('text/html') || '';
    const re = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
    let match;
    while ((match = re.exec(html))) {
      const source = match[1];
      if (!/^https?:\/\//i.test(source)) continue;
      try {
        const response = await fetch(source, {mode: 'cors'});
        if (!response.ok) continue;
        const blob = await response.blob();
        const type = blob.type || 'image/png';
        files.push(new File([blob], dataTransferImageFilename('', type, options), {type}));
      } catch (_) {}
    }
  }
  return files;
}

function dataTransferImageFilename(name, mimeType, options = {}) {
  if (!options.editorUpload) return pastedImageFilename(name, mimeType);
  const original = String(name || '').trim();
  return original || `image${imageSuffix(mimeType)}`;
}

function dataUrlToImageFile(dataUrl) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/i.exec(String(dataUrl || ''));
  if (!match) return null;
  const type = match[1];
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new File([bytes], pastedImageFilename('', type), {type});
  } catch (_) {
    return null;
  }
}

function beginPasteUpload(session) {
  const now = Date.now();
  if (pasteUploadInFlight) return false;
  const lockKeys = [pasteLockStorageKey, `yolomux.${pasteLockStorageKey.slice('yomux.'.length)}`];
  const activeLock = lockKeys
    .map(key => readStoredJson(key, null))
    .find(lock => lock?.expiresAt > now);
  if (activeLock) return false;
  storageSet(pasteLockStorageKey, JSON.stringify({session, expiresAt: now + 1500}));
  pasteUploadInFlight = true;
  return true;
}

function pasteTargetSession(event) {
  const panel = event.target?.closest?.('.panel');
  const panelSession = panel?.id?.startsWith('panel-') ? panel.id.slice('panel-'.length) : '';
  if (sessions.includes(panelSession) && activeSessions.includes(panelSession)) return panelSession;
  if (focusedTerminal && activeSessions.includes(focusedTerminal)) return focusedTerminal;
  if (focusedPanelItem && sessions.includes(focusedPanelItem) && activeSessions.includes(focusedPanelItem)) return focusedPanelItem;
  if (lastFocusedTmuxSession && activeSessions.includes(lastFocusedTmuxSession)) return lastFocusedTmuxSession;
  const activeTmuxSessions = activeSessions.filter(isTmuxSession);
  return activeTmuxSessions.length === 1 ? activeTmuxSessions[0] : null;
}

function nextPasteFilename(mimeType) {
  const stamp = pacificDateStamp();
  const suffix = imageSuffix(mimeType);
  const key = `${stamp}:${suffix}`;
  const next = nextPasteCounter(key);
  return `${stamp}-${String(next).padStart(3, '0')}${suffix}`;
}

function pastedImageFilename(originalName, mimeType) {
  const suffix = imageSuffixFromFilename(originalName) || imageSuffix(mimeType);
  const imageNumber = imageNumberFromFilename(originalName);
  if (Number.isFinite(imageNumber)) {
    return `${pacificDateStamp()}-${String(imageNumber).padStart(3, '0')}${suffix}`;
  }
  return nextPasteFilename(mimeType);
}

function nextPasteCounter(key) {
  const localValue = pasteCounters.get(key) || 0;
  const counters = readPasteCounters();
  const next = Math.max(localValue, pasteCounterValue(counters, key)) + 1;
  counters[key] = next;
  writePasteCounters(counters);
  pasteCounters.set(key, next);
  return next;
}

function readPasteCounters() {
  const counters = readStoredJson(pasteCountersStorageKey, {});
  return counters && typeof counters === 'object' ? counters : {};
}

function writePasteCounters(counters) {
  storageSet(pasteCountersStorageKey, JSON.stringify(counters));
}

function pasteCounterValue(counters, key) {
  return Number(counters?.[key]) || 0;
}

function imageNumberFromFilename(filename) {
  const name = pathBasename(filename || '').replace(/\.[A-Za-z0-9]{1,8}$/, '');
  const match = name.match(/(?:^|[^A-Za-z])image[^0-9]*(\d+)(?:[^0-9]|$)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function pasteUploadIndexFromPath(path) {
  const match = pathBasename(path || '').match(/^\d{8}-(\d{3})(?:\.[A-Za-z0-9]{1,8})$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function imageSuffixFromFilename(filename) {
  const match = String(filename || '').match(/(\.[A-Za-z0-9]{1,8})$/);
  if (!match) return '';
  const suffix = match[1].toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(suffix) ? (suffix === '.jpeg' ? '.jpg' : suffix) : '';
}

function pacificDateStamp() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}${values.month}${values.day}`;
}

function imageSuffix(mimeType) {
  const value = String(mimeType || '').toLowerCase();
  if (value.includes('jpeg') || value.includes('jpg')) return '.jpg';
  if (value.includes('gif')) return '.gif';
  if (value.includes('webp')) return '.webp';
  if (value.includes('bmp')) return '.bmp';
  if (value.includes('svg')) return '.svg';
  return '.png';
}

let fileUploadChooserElement = null;
let fileUploadChooserTarget = null;

function ensureFileUploadChooser() {
  if (fileUploadChooserElement && fileUploadChooserElement.isConnected !== false) return fileUploadChooserElement;
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.className = 'file-upload-chooser';
  input.setAttribute('aria-label', t('pref.section.uploads'));
  input.addEventListener('change', async () => {
    const target = fileUploadChooserTarget;
    fileUploadChooserTarget = null;
    const files = Array.from(input.files || []);
    input.value = '';
    if (!target || !files.length) return;
    if (target.kind === 'editor') {
      await uploadEditorFiles(target.editorTarget, files);
      return;
    }
    await uploadFiles(target.session, files, {source: 'chooser'});
  });
  document.body.appendChild(input);
  fileUploadChooserElement = input;
  return input;
}

function openFileUploadChooser(target) {
  if (readOnlyMode || !target) return false;
  const input = ensureFileUploadChooser();
  if (!input || typeof input.click !== 'function') return false;
  fileUploadChooserTarget = target;
  input.value = '';
  if (target.kind === 'editor') input.setAttribute('accept', 'image/*');
  else input.removeAttribute('accept');
  input.click();
  return true;
}

function openFileUploadChooserForSession(session) {
  const key = String(session || '');
  if (!isTmuxSession(key)) return false;
  return openFileUploadChooser({kind: 'terminal', session: key});
}

function openFileUploadChooserForEditor(panel, path) {
  const view = panel?._cmView || null;
  if (!view || previewRendererForPath(path)?.id !== 'markdown') return false;
  return openFileUploadChooser({kind: 'editor', editorTarget: {
    panel, item: fileEditorPanelItem(panel), state: fileEditorPanelState(panel), view, path,
  }});
}

async function uploadFiles(session, fileList, options = {}) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyUploadFiles'));
    return;
  }
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const totalBytes = files.reduce((total, file) => total + (Number(file?.size) || 0), 0);
  if (uploadMaxBytes > 0 && totalBytes > uploadMaxBytes) {
    statusErr(localizedHtml('status.uploadTooLarge', {selected: formatFileSize(totalBytes), limit: formatFileSize(uploadMaxBytes)}));
    showUploadRsyncRecommendation({session, sizeBytes: totalBytes});
    return;
  }
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file, file.name || 'upload.bin');
  }
  try {
    const payload = await apiFetchJson(`/api/upload?session=${encodeURIComponent(session)}`, {
      method: 'POST',
      credentials: 'same-origin',
      body: formData,
    });
    const paths = (payload.files || []).map(file => file.path).filter(Boolean);
    if (options.source === 'paste') syncPasteCountersFromPayload(payload);
    activateTab(session, 'terminal');
    const dropPayload = {path: paths[0], paths, kind: 'file'};
    const pathInserted = options.source === 'paste' || terminalDropShouldInsertPathFirst(session, dropPayload);
    const inserted = pathInserted
      ? (options.source === 'paste'
          ? insertPasteUploadReferences(session, payload.files || [], {silent: true})
          : insertUploadPaths(session, paths, {silent: true}))
      : false;
    if (paths.length && boolSetting('uploads.show_suggestions', true)) {
      const shown = showTerminalDropSuggestions(session, dropPayload, options.suggestAt?.x, options.suggestAt?.y, {pathInserted, anchorToPane: true});
      if (!shown && !pathInserted) insertUploadPaths(session, paths, {silent: true});
    } else if (!pathInserted) {
      insertUploadPaths(session, paths, {silent: true});
    }
    refreshTerminalAfterUpload(session);
    refreshOpenEventLogs();
  } catch (error) {
    showFileTransferError(error, {session, fallback: t('status.uploadFailed', {error: userMessageText(error, t('common.requestFailed'))})});
  }
}

async function uploadEditorFiles(editorTarget, fileList) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyUploadFiles'));
    return;
  }
  if (!editorImageInsertionTargetIsCurrent(editorTarget)) {
    statusErr(localizedHtml('status.selectPaneForImagePaste'));
    return;
  }
  if (!fileEditorStateWritable(fileEditorPanelState(editorTarget.panel) || fileState.get(editorTarget.path))) {
    statusErr(esc(t('common.readOnly')));
    return;
  }
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const totalBytes = files.reduce((total, file) => total + (Number(file?.size) || 0), 0);
  if (uploadMaxBytes > 0 && totalBytes > uploadMaxBytes) {
    statusErr(localizedHtml('status.uploadTooLarge', {selected: formatFileSize(totalBytes), limit: formatFileSize(uploadMaxBytes)}));
    showUploadRsyncRecommendation({item: focusedPanelItem, sizeBytes: totalBytes});
    return;
  }
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file, file.name || 'upload.bin');
  }
  try {
    const payload = await apiFetchJson(`/api/upload?editor_path=${encodeURIComponent(editorTarget.path)}`, {
      method: 'POST',
      credentials: 'same-origin',
      body: formData,
    });
    syncPasteCountersFromPayload(payload);
    if (!insertEditorImageReferences(editorTarget, payload.files || [])) {
      statusErr(localizedHtml('status.selectPaneForImagePaste'));
    }
  } catch (error) {
    showFileTransferError(error, {item: focusedPanelItem, fallback: t('status.uploadFailed', {error: userMessageText(error, t('common.requestFailed'))})});
  }
}

function refreshTerminalAfterUpload(session) {
  if (!isTmuxSession(session)) return;
  scheduleFit(session);
  refreshTerminal(session);
  requestAnimationFrame(() => {
    scheduleFit(session);
    refreshTerminal(session);
    requestAnimationFrame(() => refreshTerminal(session));
  });
}

function insertUploadPaths(session, paths, options = {}) {
  if (!paths.length) return false;
  const inserted = insertIntoTerminal(session, `${paths.map(shellQuote).join(' ')} `);
  if (!options.silent) {
    setStatusHtml(inserted
      ? `<span class="ok">${localizedHtml('status.insertedUploadPath', {session: sessionLabel(session)})}</span>`
      : `<span class="err">${terminalNotConnectedHtml(session)}</span>`);
  }
  return inserted;
}

function insertPasteUploadReferences(session, files, options = {}) {
  const references = pasteUploadReferences(files);
  if (!references.length) return insertUploadPaths(session, files.map(file => file.path).filter(Boolean), options);
  const inserted = insertIntoTerminal(session, references.join(' '));
  if (!options.silent) {
    setStatusHtml(inserted
      ? `<span class="ok">${localizedHtml('status.insertedPastedImage', {session: sessionLabel(session)})}</span>`
      : `<span class="err">${terminalNotConnectedHtml(session)}</span>`);
  }
  return inserted;
}

function pasteUploadReferences(files) {
  return (files || []).map((file, index) => {
    const path = file.path || '';
    if (!path) return '';
    const number = pasteUploadIndexFromPath(path) || index + 1;
    return `[Image #${number}] ${shellQuote(path)}`;
  }).filter(Boolean);
}

function editorImageInsertionTargetIsCurrent(editorTarget) {
  const panel = editorTarget?.panel, path = editorTarget?.path;
  const item = editorTarget?.item || fileEditorPanelItem(panel);
  if (!panel || !path || !item || !panel.isConnected ||
      fileEditorPanelItem(panel) !== item || fileEditorPanelPath(panel) !== path || panelNodes.get(item) !== panel) return false;
  const state = fileEditorPanelState(panel) || fileState.get(path);
  if (!state || (editorTarget.state && state !== editorTarget.state)) return false;
  if (editorTarget.surface === 'view-editor') {
    const view = editorTarget.proseMirrorView;
    if (!view || panel._pmView !== view || panel._pmPath !== path || !view.dom?.isConnected || !panel.contains(view.dom)) return false;
  } else if (editorTarget.view) {
    const view = editorTarget.view;
    if (panel._cmView !== view || panel._cmPath !== path || !view.dom?.isConnected || !panel.contains(view.dom)) return false;
  } else if (['text-editor', 'html-viewedit'].includes(editorTarget.surface)) {
    return false;
  }
  if (editorTarget.frame) {
    const frame = editorTarget.frame, frameDocument = editorTarget.frameDocument;
    if (!editorTarget.view || panel._cmView !== editorTarget.view || panel._cmPath !== path ||
        htmlEditorPreviewFrame(panel) !== frame || !frameDocument ||
        frame._htmlPreviewDocument !== frameDocument || frame.contentDocument !== frameDocument) return false;
  }
  const previewContainer = editorTarget.previewContainer;
  if (previewContainer && (!panel.contains(previewContainer) || previewContainer.hidden)) return false;
  return true;
}

function insertEditorImageReferences(editorTarget, files) {
  if (!editorImageInsertionTargetIsCurrent(editorTarget)) return false;
  const state = fileEditorPanelState(editorTarget?.panel) || fileState.get(editorTarget?.path);
  if (!fileEditorStateWritable(state) || state.kind !== 'text' || editorTarget.panel?._cmMode === 'diff') return false;
  const references = editorImageReferences(editorTarget, files);
  if (!references.length) return false;
  const proseMirrorView = editorTarget?.surface === 'view-editor' ? editorTarget.proseMirrorView : null;
  if (proseMirrorView?.state?.doc && typeof proseMirrorView.dispatch === 'function') {
    if (editorTarget.sourceDoc && proseMirrorView.state.doc !== editorTarget.sourceDoc) return false;
    const parser = editorTarget.panel?._pmParser;
    const fragments = references.map(reference => parser?.parse?.(reference)?.firstChild?.content).filter(Boolean);
    if (fragments.length === references.length) {
      let content = fragments[0];
      for (const fragment of fragments.slice(1)) content = content.append(fragment);
      const currentSize = proseMirrorView.state.doc.content.size;
      const from = Math.max(0, Math.min(currentSize, Number(editorTarget.selection?.from ?? proseMirrorView.state.selection.from)));
      const to = Math.max(from, Math.min(currentSize, Number(editorTarget.selection?.to ?? from)));
      // The caret lands after the inserted picture, as in the text editor. Leaving it where it was
      // (often the top of a tab never clicked) made Split scroll TextEdit to that old caret.
      const transaction = proseMirrorView.state.tr.replaceWith(from, to, content);
      const caret = Math.min(transaction.doc.content.size, from + content.size);
      transaction.setSelection(window.YOmuxProseMirror.TextSelection.near(transaction.doc.resolve(caret), -1));
      proseMirrorView.dispatch(transaction.scrollIntoView());
      proseMirrorView.focus?.();
      return true;
    }
    return false;
  }
  const view = editorTarget?.view;
  if (!view?.state?.doc || typeof view.dispatch !== 'function') {
    if (editorTarget.surface === 'html-viewedit') return false;
    const container = editorTarget?.previewContainer;
    const panel = editorTarget?.panel;
    const state = panel ? fileEditorPanelState(panel) : null;
    if (!container || !state || state.kind !== 'text') return false;
    const context = markdownPreviewSelectionContext(container);
    const line = Number(context?.block?.dataset?.sourceLine || 0);
    const offsets = context?.block
      ? markdownEditableRangeOffsets(state.content, line, context.block.dataset.sourceEndLine, context.block)
      : {start: state.content.length, end: state.content.length};
    const insert = references.join('\n');
    return markdownPreviewSourceChange(container, panel, editorTarget.path, offsets.start, offsets.start, `${insert}\n\n`);
  }
  if (editorTarget.sourceDoc && view.state.doc !== editorTarget.sourceDoc) return false;
  const selection = editorTarget?.selection || view.state.selection?.main || {};
  const docLength = Number(view.state.doc.length) || 0;
  const from = Math.max(0, Math.min(docLength, Number.isFinite(selection.from) ? selection.from : docLength));
  const to = Math.max(from, Math.min(docLength, Number.isFinite(selection.to) ? selection.to : from));
  const renderer = previewRendererForPath(editorTarget.path)?.id || '';
  const separator = renderer === 'html' ? '' : '\n';
  const insert = references.join(separator);
  if (editorTarget.surface === 'html-viewedit') {
    if (previewRendererForPath(editorTarget.path)?.id !== 'html') return false;
    view.dispatch({changes: {from, to, insert}, selection: {anchor: from + insert.length}});
    view.focus?.();
    return true;
  }
  view.dispatch({
    changes: {from, to, insert},
    selection: {anchor: from + insert.length},
  });
  view.focus?.();
  return true;
}

function editorImageReferences(editorTarget, files) {
  const path = editorTarget?.path || '';
  const renderer = previewRendererForPath(path)?.id || '';
  return (files || []).map(file => {
    // An embedded picture arrives as its finished reference (data URI image or inline <svg>).
    if (file.reference) return file.reference;
    const filePath = file.relative_path || file.path || file.saved_name || '';
    if (!filePath) return '';
    const target = file.relative_path || editorRelativeImagePath(path, filePath);
    const alt = editorImageAltName(file);
    if (editorTarget.surface === 'html-viewedit' || renderer === 'html') {
      return `<img src="${htmlAttributeEscape(editorUrlPath(target))}" alt="${htmlAttributeEscape(alt)}">`;
    }
    if (editorTarget.surface === 'view-editor' || renderer === 'markdown') {
      return `![${String(alt).replace(/[\[\]]/g, '') || 'image'}](${markdownLinkTarget(target)})`;
    }
    if (renderer === 'tex') return `\\includegraphics{${texPathEscape(target)}}`;
    return target;
  }).filter(Boolean);
}

function editorImageAltName(file) {
  const supplied = String(file.alt_name || '').trim();
  if (supplied) return supplied;
  const original = file.name || file.original_name || file.filename || file.saved_name || file.path || '';
  return String(original || 'image').split('/').pop().replace(/\.[^.]+$/, '') || 'image';
}

function editorRelativeImagePath(documentPath, imagePath) {
  const image = String(imagePath || '');
  if (!image.startsWith('/')) return image;
  const parent = dirnameOf(documentPath || '');
  if (!parent.startsWith('/')) return image;
  const from = parent.split('/').filter(Boolean);
  const to = image.split('/').filter(Boolean);
  let shared = 0;
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared++;
  return `${'../'.repeat(from.length - shared)}${to.slice(shared).join('/')}` || '.';
}

function editorUrlPath(path) {
  return String(path || '').split('/').map(part => encodeURIComponent(part)).join('/');
}

function htmlAttributeEscape(value) {
  return String(value || '').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function texPathEscape(value) {
  return String(value || '').replaceAll('\\', '\\textbackslash{}').replaceAll('{', '\\{').replaceAll('}', '\\}');
}

function markdownLinkTarget(path) {
  return String(path || '').split('/').map(part => encodeURIComponent(part)).join('/');
}

function syncPasteCountersFromPayload(payload) {
  const files = payload?.files || [];
  for (const file of files) syncPasteCounterFromPath(file.path || file.saved_name || '');
}

function syncPasteCounterFromPath(path) {
  const index = pasteUploadIndexFromPath(path);
  if (!Number.isFinite(index)) return;
  const suffix = imageSuffixFromFilename(path) || imageSuffix('');
  const stampMatch = pathBasename(path).match(/^(\d{8})-/);
  const stamp = stampMatch?.[1] || pacificDateStamp();
  const key = `${stamp}:${suffix}`;
  const localValue = pasteCounters.get(key) || 0;
  const counters = readPasteCounters();
  const next = Math.max(localValue, pasteCounterValue(counters, key), index);
  if (next <= localValue) return;
  counters[key] = next;
  writePasteCounters(counters);
  pasteCounters.set(key, next);
}

function insertIntoTerminal(session, text) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyTypeTerminals'));
    return false;
  }
  if (!handleTerminalData(session, text, {bypassMobileAccessoryModifiers: true, userInput: true})) return false;
  commitTerminalExplicitInputOwnership(session);
  if (autoFocusEnabled) terminals.get(session)?.term?.focus?.();
  return true;
}

function noteTerminalExplicitInput(session, event = null) {
  const item = terminals.get(session);
  if (!item) return;
  const eventType = String(event?.type || 'keydown');
  const modifierOnly = eventType === 'keydown' && ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'Process'].includes(event?.key);
  if (!modifierOnly && event?.isComposing !== true && item.lastExplicitInputStartedAt == null) {
    item.lastExplicitInputStartedAt = performanceNow();
    item.explicitInputEventType = eventType;
    const startedAt = item.lastExplicitInputStartedAt;
    // Chromium runs microtasks between native capture and target listeners.
    // Expire in a task so xterm can process the originating event first.
    setTimeout(function expireTerminalInput() {
      if (terminals.get(session) !== item || item.lastExplicitInputStartedAt !== startedAt) return;
      item.lastExplicitInputStartedAt = null;
      item.explicitInputEventType = null;
    }, 0);
    recordTerminalMobileInputTrace(session, 'input-start', {eventType, composing: event?.isComposing === true});
  }
  if (item.explicitInputOwnershipScheduled) return;
  item.explicitInputOwnershipScheduled = true;
  Promise.resolve().then(() => {
    const current = terminals.get(session);
    if (!current?.explicitInputOwnershipScheduled) return;
    commitTerminalExplicitInputOwnership(session);
  });
}

function commitTerminalExplicitInputOwnership(session) {
  const item = terminals.get(session);
  if (item) item.explicitInputOwnershipScheduled = false;
  // Pointer/focus activation normally commits both owners before the first byte. Keep the fallback
  // after transport delivery so secondary Finder/Differ or attention UI cannot delay xterm input.
  if (!fileExplorerChangesSessionInteractionIsCurrent(session)) {
    noteFileExplorerChangesSessionInteraction(session);
  }
  // focusin/pointer activation already established this ownership before a native key, paste, or
  // beforeinput event. Re-entering the user-focus path for every byte synchronously repeats
  // attention scans before xterm can emit onData; retain the fallback only for a stale owner.
  if (focusedTerminal !== session || focusedPanelItem !== session) {
    setFocusedTerminal(session, {userInitiated: true, syncFinder: false});
  }
}

function terminalDataWithoutPassiveReports(data, options = {}) {
  // Modified F3 shares its encoding with a cursor report. A native key/paste
  // event disambiguates it; an unprompted terminal response has no such owner.
  const text = options.explicitInput === true ? String(data || '').replace(/\x1b\[1;[2-8]R/g, 'key') : data;
  return stripTerminalQueryResponses(String(text || ''))
    .replace(/\x1b\[\??\d+(?:;\d+)?[Rn]/g, '')
    .replace(/\x1b\[\??\d+;\d+\$y/g, '')
    .replace(/\x1b\[(?:4|6|8);\d+;\d+t/g, '')
    .replace(/\x1bP[01]\$r[^\x1b\x9c]*(?:\x1b\\|\x9c)/g, '')
    .replace(/\x1b\](?:4;\d+|1\d);(?:rgb|rgba):[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, '')
    .replace(/\x1b\[[IO]/g, '')
    .replace(/\x1b\[[56](?:;[2-8])?~/g, '')
    .replace(/\x1b\[<\d+(?:;\d+){2}[mM]/g, '')
    .replace(/\x1b\[M[\s\S]{3}/g, '');
}

function terminalDataShouldAcknowledgeAttention(data, options = {}) {
  return terminalDataWithoutPassiveReports(data, options).length > 0;
}

function terminalInputSubmitsPrompt(data, options = {}) {
  return /[\r\n]$/.test(terminalDataWithoutPassiveReports(data, options));
}

function acknowledgeTerminalAttentionFromTransportInput(session, data, options = {}) {
  if (options.acknowledgeAttention === false) return false;
  if (!terminalDataShouldAcknowledgeAttention(data)) return false;
  if (typeof acknowledgeTerminalAttentionFromUserAction !== 'function') return false;
  const attentionOptions = {...(options.attentionOptions || {})};
  if (terminalInputSubmitsPrompt(data, options)) attentionOptions.questionPromptSubmitted = true;
  return acknowledgeTerminalAttentionFromUserAction(session, null, attentionOptions);
}

const terminalTmuxInputStates = new Map();
const tmuxWindowReadbackDelayMs = tmuxWindowReadbackMs;
const tmuxWindowReadbackRetryDelayMs = tmuxWindowReadbackRetryMs;
const tmuxWindowReadbackMaxAttempts = 6;
const terminalTmuxWindowRepeatMs = 900;

function terminalTmuxInputState(session, options = {}) {
  const key = String(session || '');
  if (!key) return null;
  let state = terminalTmuxInputStates.get(key) || null;
  if (!state && options.create === true) {
    state = {prefixPending: false, repeatUntilMs: 0};
    terminalTmuxInputStates.set(key, state);
  }
  return state;
}

function pruneTerminalTmuxInputState(session, now = Date.now()) {
  const key = String(session || '');
  const state = terminalTmuxInputState(key);
  if (!state) return null;
  if (Number(state.repeatUntilMs || 0) <= now) state.repeatUntilMs = 0;
  if (state.prefixPending !== true && !state.repeatUntilMs) {
    terminalTmuxInputStates.delete(key);
    return null;
  }
  return state;
}

function updateTerminalTmuxInputState(session, updates = {}) {
  const state = terminalTmuxInputState(session, {create: true});
  if (!state) return null;
  if (updates.prefixPending !== undefined) state.prefixPending = updates.prefixPending === true;
  if (updates.repeatUntilMs !== undefined) state.repeatUntilMs = Math.max(0, Number(updates.repeatUntilMs) || 0);
  return pruneTerminalTmuxInputState(session);
}

function pruneTerminalTmuxInputStates(now = Date.now()) {
  for (const session of terminalTmuxInputStates.keys()) pruneTerminalTmuxInputState(session, now);
}

const terminalTmuxWindowShortcutDefs = Object.freeze({
  n: {labelKey: 'terminal.window.next', repeatable: true},
  p: {labelKey: 'terminal.window.previous', repeatable: true},
  l: {labelKey: 'terminal.window.last', requireChanged: true, prefixOnly: true},
  w: {labelKey: 'terminal.window.chooser', requireChanged: true, prefixOnly: true},
  "'": {labelKey: 'terminal.window.prompt', requireChanged: true, prefixOnly: true},
  f: {labelKey: 'terminal.window.find', requireChanged: true, prefixOnly: true},
});

function terminalTmuxWindowShortcut(key, options = {}) {
  const value = String(key || '');
  const definition = terminalTmuxWindowShortcutDefs[value];
  if (definition && (!definition.prefixOnly || options.includePrefixOnly === true)) {
    return {
      label: t(definition.labelKey),
      ...(definition.repeatable ? {repeatable: true} : {}),
      ...(definition.requireChanged ? {requireChanged: true} : {}),
    };
  }
  if (options.includeNumbers === true && /^[0-9]$/.test(value)) {
    return {label: t('terminal.window.title', {name: value}), windowIndex: value};
  }
  return null;
}

function terminalTmuxPrefixWindowShortcut(key) {
  return terminalTmuxWindowShortcut(key, {includePrefixOnly: true, includeNumbers: true});
}

function terminalTmuxAltWindowShortcut(key) {
  return terminalTmuxWindowShortcut(key);
}

function tmuxWindowSignalReadbackUrl(session) {
  const params = new URLSearchParams();
  params.set('force', '1');
  const target = String(session || '').trim();
  if (target) params.set('session', target);
  return `/api/tmux-signals?${params.toString()}`;
}

function tmuxSignalPayloadData(payload) {
  return payload?.data && typeof payload.data === 'object' ? payload.data : payload;
}

function activeTmuxSignalWindowForSession(session, payload = tmuxSignalState) {
  const sessionText = String(session || '').trim();
  if (!sessionText) return null;
  const windows = Array.isArray(payload?.windows) ? payload.windows : [];
  return windows.find(windowRecord => tmuxSignalWindowSession(windowRecord) === sessionText && windowRecord?.active === true) || null;
}

function confirmTmuxWindowActiveOverridesFromRawSignals(payload = {}) {
  const windows = Array.isArray(payload?.windows) ? payload.windows : [];
  for (const windowRecord of windows) {
    if (windowRecord?.active !== true) continue;
    const session = tmuxSignalWindowSession(windowRecord);
    const activeIndex = tmuxWindowIndexKey(windowRecord?.window_index);
    const override = tmuxWindowActiveIndexOverride(session);
    if (!session || activeIndex === null || override === undefined || override === tmuxWindowPendingActiveIndex) continue;
    if (activeIndex === tmuxWindowIndexKey(override)) confirmTmuxWindowActiveIndexOverride(session, activeIndex);
  }
}

function reconcileTmuxWindowDirectTargetGuardsFromRawSignals(payload = {}) {
  if (typeof tmuxWindowDirectTargetGuard !== 'function') return;
  const windows = Array.isArray(payload?.windows) ? payload.windows : [];
  for (const windowRecord of windows) {
    if (windowRecord?.active !== true) continue;
    const session = tmuxSignalWindowSession(windowRecord);
    const activeIndex = tmuxWindowIndexKey(windowRecord?.window_index);
    const guard = tmuxWindowDirectTargetGuard(session);
    if (!session || activeIndex === null || !guard) continue;
    if (activeIndex === tmuxWindowIndexKey(guard.index)) {
      confirmTmuxWindowDirectTargetGuard(session, activeIndex, {sequence: guard.sequence});
      continue;
    }
  }
}

function transcriptPaneMatchesSignalPane(pane, signalPane) {
  if (!pane || !signalPane) return false;
  const paneIdentity = String(pane.pane_id || pane.target || '').trim();
  const signalIdentity = String(signalPane.pane_id || signalPane.target || '').trim();
  // Pane indices can change on a split or swap; conflicting physical IDs never fall back to index.
  if (/^%\d+$/.test(paneIdentity) && /^%\d+$/.test(signalIdentity)) return paneIdentity === signalIdentity;
  const paneTarget = String(pane.target || pane.pane_id || '').trim();
  const signalTarget = String(signalPane.target || signalPane.pane_id || '').trim();
  if (paneTarget && signalTarget && paneTarget === signalTarget) return true;
  const paneWindow = tmuxWindowIndexKey(pane.window ?? pane.window_index);
  const signalWindow = tmuxWindowIndexKey(signalPane.window_index);
  const paneIndex = String(pane.pane ?? pane.pane_index ?? '').trim();
  const signalIndex = String(signalPane.pane_index ?? '').trim();
  return paneWindow !== null && paneWindow === signalWindow && paneIndex && signalIndex && paneIndex === signalIndex;
}

function mergeTranscriptPaneWithSignalPane(pane, signalPane, activeIndex) {
  const next = {...pane};
  if (signalPane) {
    if (signalPane.window_index !== undefined) next.window = String(signalPane.window_index);
    if (signalPane.current_path) next.current_path = normalizeDirectoryPath(signalPane.current_path);
    if (signalPane.current_command) next.command = signalPane.current_command;
    if (signalPane.pane_id) next.pane_id = signalPane.pane_id;
    if (signalPane.target) next.target = signalPane.target;
    if (signalPane.pane_index !== undefined) next.pane = String(signalPane.pane_index);
    next.active = signalPane.active === true;
  }
  const windowIndex = tmuxWindowIndexKey(next.window ?? next.window_index);
  next.window_active = windowIndex !== null && windowIndex === activeIndex;
  return transcriptPaneMetadataEqual(pane, next) ? pane : next;
}

function applyTmuxSignalActiveWindowToTranscriptInfo(session, windowRecord, options = {}) {
  const activeIndex = tmuxWindowIndexKey(windowRecord?.window_index);
  const info = transcriptMetadataState.payload.sessions?.[session];
  const signalPanes = Array.isArray(windowRecord?.panes) ? windowRecord.panes : [];
  const signalTarget = terminalContextMenuPaneTargetForWindow({...windowRecord, panes: signalPanes});
  setTerminalContextMenuPaneTarget(
    document.getElementById(terminalDomId(session)),
    signalTarget,
  );
  if (activeIndex === null || !info || !Array.isArray(info.panes)) return false;
  const panes = info.panes.filter(pane => !signalPanes.length
    || tmuxWindowIndexKey(pane.window ?? pane.window_index) !== activeIndex
    || signalPanes.some(signalPane => transcriptPaneMatchesSignalPane(pane, signalPane))).map(pane => {
    const signalPane = signalPanes.find(item => transcriptPaneMatchesSignalPane(pane, item)) || null;
    return mergeTranscriptPaneWithSignalPane(pane, signalPane, activeIndex);
  });
  // A split can introduce a new active pane while another pane in the same window is already known.
  for (const signalPane of signalPanes) {
    if (panes.some(pane => transcriptPaneMatchesSignalPane(pane, signalPane))) continue;
    const synthesized = mergeTranscriptPaneWithSignalPane({
      window: windowRecord.window_index,
      window_name: windowRecord.window_name || '',
      pane: signalPane.pane_index ?? '',
      pane_id: signalPane.pane_id || signalPane.target || '',
      target: signalPane.target || signalPane.pane_id || '',
      current_path: signalPane.current_path || '',
      command: signalPane.current_command || '',
      active: signalPane.active === true,
    }, signalPane, activeIndex);
    panes.push(synthesized);
  }
  const activeWindowPanes = panes.filter(pane => pane.window_active);
  const selectedPane = activeWindowPanes.find(pane => pane.active === true)
    || activeWindowPanes.find(pane => transcriptPaneMetadataEqual(pane, info.selected_pane))
    || activeWindowPanes[0] || info.selected_pane || null;
  const nextInfo = transcriptInfoWithPaneSelection(info, panes, selectedPane);
  restartTranscriptStreamForPaneTarget(session, signalTarget);
  if (nextInfo === info) return false;
  setTranscriptMetadataPayload({
    ...transcriptMetadataState.payload,
    sessions: {...(transcriptMetadataState.payload.sessions || {}), [session]: nextInfo},
  });
  if (options.render !== false) {
    updatePanelHeader(session, nextInfo);
    renderInfoPanel();
    if (typeof refreshTabberPanelsForTmuxWindowChange === 'function') refreshTabberPanelsForTmuxWindowChange();
  }
  return true;
}

function restartTranscriptStreamForPaneTarget(session, paneTarget) {
  const target = String(paneTarget || '').trim();
  if (!target || typeof transcriptPreviewPaneIsActive !== 'function' || !transcriptPreviewPaneIsActive(session)) return false;
  const source = transcriptLifecycleScopes.get(session)?.value('stream');
  if (!source) return false;
  let currentTarget = '';
  try {
    currentTarget = new URL(String(source.url || ''), window.location.href).searchParams.get('pane_target') || '';
  } catch (_) {}
  if (currentTarget === target) return false;
  startTranscriptStream(session, {paneTarget: target, scrollBottom: false});
  return true;
}

function applyTmuxSignalActiveWindowsToTranscriptInfo(payload = {}) {
  const windows = Array.isArray(payload?.windows) ? payload.windows : [];
  let changed = false;
  const seen = new Set();
  for (const windowRecord of windows) {
    if (windowRecord?.active !== true) continue;
    const session = tmuxSignalWindowSession(windowRecord);
    if (!session || seen.has(session)) continue;
    seen.add(session);
    changed = applyTmuxSignalActiveWindowToTranscriptInfo(session, windowRecord, {render: false}) || changed;
  }
  if (changed) {
    for (const session of seen) updatePanelHeader(session, transcriptMetadataState.payload.sessions?.[session]);
    renderInfoPanel();
    if (typeof refreshTabberPanelsForTmuxWindowChange === 'function') refreshTabberPanelsForTmuxWindowChange();
  }
  return changed;
}

async function refreshTmuxWindowActiveFromSignals(session, options = {}) {
  const payload = await apiFetchJson(tmuxWindowSignalReadbackUrl(session), {cache: 'no-store'});
  const rawData = tmuxSignalPayloadData(payload);
  if (!tmuxWindowSwitchSequenceMatches(session, options.sequence)) return true;
  const expected = tmuxWindowIndexKey(options.expectedIndex);
  const rawWindowRecord = expected !== null ? activeTmuxSignalWindowForSession(session, rawData) : null;
  const data = applyTmuxSignalsPayload(payload);
  if (!data) return false;
  const windowRecord = expected !== null ? rawWindowRecord : activeTmuxSignalWindowForSession(session, data);
  const activeIndex = tmuxWindowIndexKey(windowRecord?.window_index);
  if (activeIndex === null) return false;
  if (expected !== null && activeIndex !== expected) {
    const override = tmuxWindowActiveIndexOverride(session);
    updateTmuxWindowBarActiveButtons(session, override === tmuxWindowPendingActiveIndex ? null : override);
    return false;
  }
  const previous = tmuxWindowIndexKey(options.previousIndex);
  const retryingChangedWindow = options.requireChanged === true && previous !== null && activeIndex === previous && options.acceptUnchanged !== true;
  if (retryingChangedWindow) {
    updateTmuxWindowBarActiveButtons(session, null);
    return false;
  }
  applyTmuxSignalActiveWindowToTranscriptInfo(session, windowRecord);
  confirmTmuxWindowActiveIndexOverride(session, activeIndex, {sequence: options.sequence});
  return true;
}

function scheduleTmuxWindowReadback(session, options = {}) {
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : tmuxWindowReadbackDelayMs;
  const attempt = Number.isFinite(options.attempt) ? Number(options.attempt) : 0;
  const run = () => {
    if (!tmuxWindowSwitchSequenceMatches(session, options.sequence)) return Promise.resolve(true);
    const acceptUnchanged = options.requireChanged === true && attempt + 1 >= tmuxWindowReadbackMaxAttempts;
    const readback = refreshTmuxWindowActiveFromSignals(session, {...options, acceptUnchanged});
    return Promise.resolve(readback).then(confirmed => {
      if (!tmuxWindowSwitchSequenceMatches(session, options.sequence)) return;
      if (confirmed) {
        beginTmuxWindowSwitchPaintBarrier(session, options);
        return;
      }
      if (attempt + 1 < tmuxWindowReadbackMaxAttempts) {
        scheduleTmuxWindowReadback(session, {...options, delayMs: tmuxWindowReadbackRetryDelayMs, attempt: attempt + 1});
      } else {
        // The last signal-readback attempt is not permission to reveal unconfirmed content: keep
        // an explicit stalled mask with Retry/Cancel instead of silently clearing it.
        stallTmuxWindowSwitchLoading(session, tmuxWindowSwitchOptionSequence(options));
      }
    }).catch(error => {
      console.warn('tmux sub-window signal readback failed', error);
      if (!tmuxWindowSwitchSequenceMatches(session, options.sequence)) return;
      if (attempt + 1 < tmuxWindowReadbackMaxAttempts) {
        scheduleTmuxWindowReadback(session, {...options, delayMs: tmuxWindowReadbackRetryDelayMs, attempt: attempt + 1});
      } else {
        const info = transcriptMetadataState.payload.sessions?.[session];
        reconcileTmuxWindowActiveIndexOverride(session, info, {expectedIndex: options.expectedIndex, sequence: options.sequence});
        if (!stallTmuxWindowSwitchLoading(session, tmuxWindowSwitchOptionSequence(options))) {
          clearTerminalConnectionState(session, {sequence: options.sequence});
        }
      }
    });
  };
  if (delayMs <= 0) return run();
  return new Promise(resolve => {
    setTimeout(() => resolve(run()), delayMs);
  });
}

function noteTerminalTmuxWindowSwitch(session, shortcut) {
  if (!shortcut) return false;
  const directIndex = tmuxWindowNumber(shortcut.windowIndex);
  const previousIndex = tmuxWindowInfoActiveIndex(transcriptMetadataState.payload.sessions?.[session]);
  const sequence = directIndex !== null
    ? setTmuxWindowActiveIndexOverride(session, directIndex)
    : setTmuxWindowActiveIndexPending(session);
  const targetLabel = directIndex !== null ? tmuxWindowTargetDisplayLabel(session, directIndex) : shortcut.label;
  showTmuxWindowSwitchLoading(session, sequence, targetLabel, directIndex);
  updateTerminalTmuxInputState(session, {repeatUntilMs: shortcut.repeatable ? Date.now() + terminalTmuxWindowRepeatMs : 0});
  statusOk(`${esc(shortcut.label)}: ${esc(sessionLabel(session))}`);
  scheduleFit(session);
  focusTerminalFromUserAction(session, 75);
  const requireChanged = shortcut.requireChanged === true || directIndex === null;
  scheduleTmuxWindowReadback(session, directIndex !== null
    ? {clearActiveIndexOverride: true, expectedIndex: directIndex, sequence}
    : {requireChanged: requireChanged && previousIndex !== null, previousIndex, sequence});
  return true;
}

function observeTerminalTmuxPrefixWindowSwitches(session, data) {
  const text = String(data || '');
  if (!text) return false;
  let pending = terminalTmuxInputState(session)?.prefixPending === true;
  let mirrored = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\x1b' && index + 1 < text.length) {
      const altShortcut = terminalTmuxAltWindowShortcut(text[index + 1]);
      if (altShortcut) {
        mirrored = noteTerminalTmuxWindowSwitch(session, altShortcut) || mirrored;
        index += 1;
        continue;
      }
    }
    const repeatUntil = Number(terminalTmuxInputState(session)?.repeatUntilMs || 0);
    const repeatActive = repeatUntil > Date.now();
    const repeatShortcut = repeatActive ? terminalTmuxPrefixWindowShortcut(char) : null;
    if (!pending && repeatShortcut && repeatShortcut.repeatable) {
      mirrored = noteTerminalTmuxWindowSwitch(session, repeatShortcut) || mirrored;
      continue;
    }
    if (pending) {
      mirrored = noteTerminalTmuxWindowSwitch(session, terminalTmuxPrefixWindowShortcut(char)) || mirrored;
      pending = false;
      continue;
    }
    if (char === '\x02') pending = true;
  }
  updateTerminalTmuxInputState(session, {prefixPending: pending});
  pruneTerminalTmuxInputStates();
  return mirrored;
}

function handleTerminalData(session, data, options = {}) {
  const perf = clientPerfStart('term.onData');
  try {
    return handleTerminalDataMeasured(session, data, options);
  } finally {
    clientPerfEnd(perf, {bytes: utf8ByteLength(data)});
  }
}

function handleTerminalDataMeasured(session, data, options = {}) {
  if (readOnlyMode) return false;
  const filtered = options.bypassMobileAccessoryModifiers === true
    ? stripTerminalQueryResponses(data)
    : terminalDataWithMobileAccessoryModifiers(session, stripTerminalQueryResponses(data));
  if (!filtered) return false;
  const current = terminals.get(session);
  const explicitInputStartedAt = Number(current?.lastExplicitInputStartedAt);
  const explicitInput = current?.lastExplicitInputStartedAt != null && Number.isFinite(explicitInputStartedAt)
    && terminalDataShouldAcknowledgeAttention(filtered, {explicitInput: true});
  if (explicitInput) {
    const durationMs = performanceNow() - explicitInputStartedAt;
    current.lastExplicitInputStartedAt = null;
    recordClientPerfCounter(current.explicitInputEventType === 'keydown' ? 'keydownToTermData' : 'inputToTermData', durationMs, {bytes: utf8ByteLength(filtered)});
    recordTerminalMobileInputTrace(session, 'input-data', {eventType: current.explicitInputEventType, durationMs, bytes: utf8ByteLength(filtered)});
    current.explicitInputEventType = null;
  }
  const socket = current?.socket;
  if (socket?.readyState !== WebSocket.OPEN) {
    if (explicitInput) commitTerminalExplicitInputOwnership(session);
    return false;
  }
  const sendPerf = clientPerfStart('wsSend');
  // Use printable xterm bytes as a fallback when the browser misses its DOM
  // input event. The shared classifier removes mouse reports and terminal
  // responses; explicit UI input and DOM key provenance retain control keys.
  const hasTypedText = terminalDataShouldAcknowledgeAttention(filtered, {explicitInput})
    && /[^\x00-\x1f\x7f-\x9f]/.test(filtered);
  const userInput = options.userInput !== false
    && (options.userInput === true || explicitInput || hasTypedText)
    && terminalDataShouldAcknowledgeAttention(filtered, {explicitInput: explicitInput || options.userInput === true});
  // Legacy xterm mouse reports contain byte values that must not be UTF-8 encoded.
  socket.send(options.binary === true
    ? Uint8Array.from(filtered, char => char.charCodeAt(0))
    : JSON.stringify({type: 'input', data: filtered, user_input: userInput}));
  clientPerfEnd(sendPerf, {bytes: utf8ByteLength(filtered)});
  if (userInput) noteTabberTerminalInput(session);
  if (userInput) {
    current.lastInputSentAt = performanceNow();
    recordTerminalMobileInputTrace(session, 'websocket-send', {bytes: utf8ByteLength(filtered)});
  }
  observeTerminalTmuxPrefixWindowSwitches(session, filtered);
  acknowledgeTerminalAttentionFromTransportInput(session, filtered, options);
  // Physical/mobile key input can arrive without another pointer event. Retire a touch-opened
  // tab detail here as well, while keeping passive terminal protocol reports from dismissing it.
  if (terminalDataShouldAcknowledgeAttention(filtered) && typeof closeOtherSessionPopovers === 'function') {
    closeOtherSessionPopovers(null, {force: true});
  }
  if (explicitInput) commitTerminalExplicitInputOwnership(session);
  return true;
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function uploadResultRecord(session, options = {}) {
  const key = String(session || '');
  if (!key) return null;
  let record = uploadResultRecords.get(key) || null;
  if (!record && options.create === true) {
    record = {entries: [], cleanupTimer: null};
    uploadResultRecords.set(key, record);
  }
  return record;
}

function clearUploadResultCleanup(session, record = uploadResultRecord(session)) {
  if (!record || record.cleanupTimer === null) return false;
  clearTimeout(record.cleanupTimer);
  record.cleanupTimer = null;
  return true;
}

function deleteUploadResultRecord(session) {
  const key = String(session || '');
  const record = uploadResultRecord(key);
  if (!record) return false;
  clearUploadResultCleanup(key, record);
  return uploadResultRecords.delete(key);
}

function moveUploadResultRecords(replacements) {
  const moved = Array.from(replacements, ([oldKey, newKey]) => [oldKey, newKey, uploadResultRecord(oldKey)])
    .filter(([oldKey, newKey, record]) => record && oldKey !== newKey);
  const sourceKeys = new Set(moved.map(([oldKey]) => oldKey));
  for (const [oldKey, , record] of moved) {
    clearUploadResultCleanup(oldKey, record);
    uploadResultRecords.delete(oldKey);
  }
  for (const [, newKey, record] of moved) {
    if (sourceKeys.has(newKey) || !uploadResultRecords.has(newKey)) uploadResultRecords.set(newKey, record);
  }
  return moved.length > 0;
}

function deliverUploadResultNotification(session, payload = {}, inserted = false) {
  const node = document.getElementById(`upload-${session}`);
  if (!node) return null;
  const files = payload.files || [];
  const paths = files.map(file => file.path).filter(Boolean);
  const label = files.length === 1 ? (files[0].saved_name || files[0].name || t('popover.kind.file')) : t('files.count', {count: files.length});
  const target = payload.target_dir || '';
  const uploadResultKey = inserted ? 'upload.resultInserted' : 'upload.resultTerminalDisconnected';
  const expiresAt = Date.now() + toastDurationMs;
  const newEntries = files.length
    ? files.map(file => {
      const name = file.saved_name || file.name || t('popover.kind.file');
      const destination = pathBasename(file.path || target) || target;
      return {
        id: ++uploadResultSequence,
        text: t(uploadResultKey, {name, destination}),
        path: file.path || '',
        expiresAt,
      };
    })
    : [{
      id: ++uploadResultSequence,
      text: t(uploadResultKey, {name: label, destination: pathBasename(target) || target}),
      path: target,
      expiresAt,
    }];
  const record = uploadResultRecord(session, {create: true});
  const active = [...record.entries.filter(entry => entry.expiresAt > Date.now()), ...newEntries].slice(-8);
  record.entries = active;
  renderUploadResult(session);
  return {expiresAt};
}

function ensureUploadResultShell(session, node) {
  return ensureToastShell(node, {
    title: t('upload.resultTitle', {session: sessionLabel(session)}),
    closeLabel: t('upload.hideStatus'),
    keepLabel: t('upload.keepStatus'),
    onKeep: () => keepUploadResult(session),
    onClose: () => hideUploadResult(session),
  });
}

function keepUploadResult(session) {
  const record = uploadResultRecord(session);
  if (!record) return;
  for (const entry of record.entries) entry.expiresAt = Number.POSITIVE_INFINITY;
  clearUploadResultCleanup(session, record);
}

function scheduleUploadResultCleanup(session, record, now) {
  clearUploadResultCleanup(session, record);
  const delays = record.entries
    .map(entry => entry.expiresAt - now)
    .filter(Number.isFinite);
  if (!delays.length) return;
  const delay = Math.max(1, Math.min(...delays));
  const timer = window.setTimeout(() => {
    const current = uploadResultRecord(session);
    if (current !== record || record.cleanupTimer !== timer) return;
    record.cleanupTimer = null;
    renderUploadResult(session);
  }, delay);
  record.cleanupTimer = timer;
}

function renderUploadResult(session) {
  const node = document.getElementById(`upload-${session}`);
  if (!node) return;
  const now = Date.now();
  const record = uploadResultRecord(session);
  const active = (record?.entries || []).filter(entry => entry.expiresAt > now).slice(-8);
  if (record) record.entries = active;
  if (!active.length) {
    node.hidden = true;
    const titleNode = node.querySelector('.toast-title');
    if (titleNode) titleNode.textContent = '';
    const textNode = node.querySelector('.toast-body');
    if (textNode) textNode.replaceChildren();
    deleteUploadResultRecord(session);
    return;
  }
  const textNode = ensureUploadResultShell(session, node);
  if (!textNode) return;
  const paths = active.map(entry => entry.path).filter(Boolean);
  node.hidden = false;
  textNode.title = paths.join('\n');
  renderToastLines(textNode, active.map(entry => ({
    text: entry.text,
    countdownMs: entry.expiresAt - now,
  })));
  scheduleUploadResultCleanup(session, record, now);
}

function hideUploadResult(session) {
  deleteUploadResultRecord(session);
  const node = document.getElementById(`upload-${session}`);
  if (node) {
    const titleNode = node.querySelector('.toast-title');
    if (titleNode) titleNode.textContent = '';
    const textNode = node.querySelector('.toast-body');
    if (textNode) textNode.replaceChildren();
    node.hidden = true;
  }
}

function updatePanelSlot(panel, session, slot, options = {}) {
  panel.dataset.slot = slot;
  panel.dataset.layoutItem = session;
  syncPaneRoleDom(panel, slot);
  const head = panel.querySelector('.panel-head');
  if (head) head.dataset.dragSlot = slot;
  if (isFileEditorItem(session) && options.renderEditor !== false) {
    renderFileEditorPanel(panel, session, {updateActiveFile: !dockviewLayoutActive(), captureViewState: false});
  }
  updatePaneExpandButton(panel, session);
  if (!hideDockviewInnerPaneTabs(panel)) updatePaneTabStrip(panel, slot);
}

function updatePaneExpandButton(panel, session) {
  const button = panel.querySelector('[data-pane-expand]');
  if (button) button.hidden = !canPaneExpand(session);
  const minimize = panel.querySelector('[data-pane-minimize]');
  if (minimize) minimize.hidden = !canPaneMinimize(session);
}

function scheduleTerminalReferenceUnderlineRepaint(session) {
  terminals.get(session)?.fileUnderlineController?.schedule?.({reason: 'activation', viewportChanged: true});
}

function syncPanelVisibility(previousActive = []) {
  if (typeof dockviewTabActivationIsCurrent === 'function') dockviewTabActivationIsCurrent(dockviewLayoutState.tabActivationPerf);
  const visible = new Set(activeSessions);
  const previouslyVisible = new Set(previousActive);
  const newlyVisibleFileSurfaces = activeSessions.filter(item => isFileExplorerItem(item) && !previouslyVisible.has(item));
  if (newlyVisibleFileSurfaces.length) {
    const generation = tabSwitchHighlightGeneration;
    scheduleTabSwitchPhaseTwo(generation, () => {
      for (const item of newlyVisibleFileSurfaces) {
        if (itemIsActivePaneTab(item)) activateFileExplorerSurface(item);
      }
    });
  }
  for (const session of new Set([...sessions, ...transcriptLifecycleScopes.keys(), ...summaryLifecycleScopes.keys(), ...tabberViewSessions.keys()])) {
    if (document.visibilityState === 'hidden' || !visible.has(session)) {
      stopTranscriptStream(session);
      stopSummaryStream(session);
      if (focusedTerminal === session) focusedTerminal = null;
    }
    updateTypingIndicator(session);
  }
  for (const session of activeSessions.filter(isTmuxSession)) {
    if (tmuxSessionStreamSurfaceVisible(session, 'transcript') && !transcriptLifecycleScopes.has(session)) startTranscriptStream(session, {scrollBottom: false});
    const pane = document.getElementById(`terminal-pane-${session}`);
    if (pane?.classList.contains(CLS.active)) {
      scheduleFit(session);
      scheduleTerminalReferenceUnderlineRepaint(session);
    }
  }
  if (typeof syncChatActiveLifecycle === 'function') syncChatActiveLifecycle();
  scheduleVisibleTerminalResizeAuthority();
  syncFileIndexStatusPollInterval();
}


function activateTab(session, name, options = {}) {
  if (name !== 'terminal' || options.userInitiated !== true) {
    setFocusedPanelItem(session, {userInitiated: options.userInitiated === true, deferSideSync: options.userInitiated === true});
  }
  if (name !== 'transcript') stopTranscriptStream(session);
  if (name !== 'summary') stopSummaryStream(session);
  document.querySelectorAll(`[data-tab="${session}"]`).forEach(button => {
    button.classList.toggle(CLS.active, button.dataset.tabName === name);
  });
  document.querySelectorAll(`[data-panel-tab-overflow="${session}"]`).forEach(button => {
    button.classList.toggle(CLS.active, ['transcript', 'summary', 'events'].includes(name));
  });
  for (const tabName of ['terminal', 'transcript', 'summary', 'events']) {
    const pane = document.getElementById(`${tabName}-pane-${session}`);
    if (pane) pane.classList.toggle(CLS.active, tabName === name);
  }
  updateTypingIndicator(session);
  if (name === 'terminal') {
    scheduleFit(session);
    refreshTerminal(session, {visibleOnly: true});
    // The pending fit owns geometry checks and blank-screen recovery after activation.
    if (options.userInitiated) focusTerminalFromUserAction(session, 0, options);
    else if (options.focusContent !== true) focusTerminalWhenAutoFocus(session, 25);
  } else {
    clearFocusedTerminal(session);
  }
  if (name === 'transcript') {
    startTranscriptStream(session, {scrollBottom: true});
  }
  if (name === 'summary') startSummaryStream(session);
  if (name === 'events') refreshEventLog(session);
  if (typeof syncClientEventDemand === 'function') syncClientEventDemand();
  if (typeof syncServerWatchRoots === 'function') syncServerWatchRoots();
  scheduleVisibleTerminalResizeAuthority();
}

function tmuxWindow(session, key, label) {
  if (readOnlyMode) {
    statusErr(localizedHtml('terminal.connection.readonlyTmuxWindow'));
    return;
  }
  // Callers acknowledge the exact source/target window before switching. Refocusing afterward
  // must not acknowledge a second, unrelated child selected by the parent-session summary.
  const focusAfterAcknowledgedSwitch = () => focusTerminalFromUserAction(session, 75, {
    acknowledgeAgentWindow: false,
    acknowledgePromptAttention: false,
  });
  const directIndex = tmuxWindowNumber(key?.windowIndex);
  if (directIndex !== null) {
    const previousInfo = transcriptMetadataState.payload.sessions?.[session] || null;
    const targetLabel = tmuxWindowTargetDisplayLabel(session, directIndex);
    const sequence = setTmuxWindowActiveIndexOverride(session, directIndex);
    showTmuxWindowSwitchLoading(session, sequence, targetLabel, directIndex);
    statusOk(`${esc(label)}: ${esc(sessionLabel(session))}`);
    scheduleFit(session);
    focusAfterAcknowledgedSwitch();
    apiFetchJson(`/api/tmux-window?session=${encodeURIComponent(session)}&window=${encodeURIComponent(String(directIndex))}`, {method: 'POST'})
      .then(() => {
        if (!tmuxWindowSwitchSequenceMatches(session, sequence)) return;
        // The select POST returning success IS tmux's confirmation (select-window is
        // synchronous and the repaint is already flowing) — reveal on the next painted
        // frame or the short cap. The readback below is button-state truth only; it no
        // longer gates the reveal.
        beginTmuxWindowSwitchPaintBarrier(session, {sequence});
        scheduleTmuxWindowReadback(session, {delayMs: 0, clearActiveIndexOverride: true, expectedIndex: directIndex, sequence});
      })
      .catch(error => {
        if (!clearTmuxWindowActiveIndexOverride(session, {sequence, clearDirectTarget: true})) return;
        setTmuxWindowSwitchLoadingPhase(session, 'failed', {sequence});
        clearTmuxWindowSwitchLoading(session, {sequence});
        clearTerminalConnectionState(session, {sequence});
        if (previousInfo) {
          setTranscriptMetadataPayload({
            ...transcriptMetadataState.payload,
            sessions: {...(transcriptMetadataState.payload.sessions || {}), [session]: previousInfo},
          });
          updatePanelHeader(session, previousInfo);
          renderInfoPanel();
        } else {
          reconcileTmuxWindowActiveIndexOverride(session, transcriptMetadataState.payload.sessions?.[session], {sequence});
        }
        statusErr(esc(userMessageText(error, t('terminal.window.failed', {error: error.message || error}))));
      });
    return;
  }
  const item = terminals.get(session);
  if (!item || item.socket?.readyState !== WebSocket.OPEN) {
    statusErr(terminalNotConnectedHtml(session));
    return;
  }
  const previousIndex = tmuxWindowInfoActiveIndex(transcriptMetadataState.payload.sessions?.[session]);
  const sequence = setTmuxWindowActiveIndexPending(session);
  showTmuxWindowSwitchLoading(session, sequence, label);
  fitTerminal(session);
  item.socket.send(JSON.stringify({type: 'input', data: String.fromCharCode(2) + key}));
  statusOk(`${esc(label)}: ${esc(sessionLabel(session))}`);
  scheduleFit(session);
  focusAfterAcknowledgedSwitch();
  // The keystroke was delivered on an open socket: tmux processes it and repaints in
  // milliseconds, exactly like typing Ctrl-B N in a native terminal. Confirm at send and
  // reveal on the next painted frame/cap; the readback remains button-state truth only.
  beginTmuxWindowSwitchPaintBarrier(session, {sequence});
  scheduleTmuxWindowReadback(session, {requireChanged: previousIndex !== null, previousIndex, sequence});
}

// Sequenced window-switch states mask the previous window completely; a generic (sequence-less)
// socket open or PTY output clear may lift only ordinary connecting/reconnecting states, never a
// pending switch — that false reveal is exactly the reported blank -> old window -> new window bounce.
const terminalConnectionMaskStates = Object.freeze(['switching', 'switch-stalled']);
const terminalConnectionSwitchingClass = 'terminal-connection-switching';

function terminalConnectionStateNode(session) {
  return document.getElementById(terminalDomId(session))?.querySelector?.('[data-terminal-connection-state]') || null;
}

function terminalConnectionStateHtml(session, state, text, options = {}) {
  const retry = options.retry === true
    ? `<button type="button" data-terminal-connection-retry="${esc(session)}">${esc(t('common.retry'))}</button>`
    : '';
  const cancel = options.cancel === true
    ? `<button type="button" data-terminal-connection-cancel="${esc(session)}">${esc(t('common.cancel'))}</button>`
    : '';
  const sequence = options.sequence === undefined ? '' : ` data-terminal-connection-sequence="${esc(String(options.sequence))}"`;
  return `<div class="terminal-connection-state terminal-connection-state--${esc(state)}" data-terminal-connection-state="${esc(state)}"${sequence} role="status"><span>${esc(text)}</span>${retry}${cancel}</div>`;
}

function showTerminalConnectionState(session, state, text, options = {}) {
  const container = document.getElementById(terminalDomId(session));
  if (!container) return null;
  let node = terminalConnectionStateNode(session);
  const replacement = document.createElement('div');
  replacement.innerHTML = terminalConnectionStateHtml(session, state, text, options);
  const next = replacement.firstElementChild;
  if (!next) return null;
  if (node) node.replaceWith(next);
  else container.appendChild(next);
  container.classList.add('terminal-connection-pending');
  container.classList.toggle(terminalConnectionSwitchingClass, terminalConnectionMaskStates.includes(state));
  return next;
}

function clearTerminalConnectionState(session, options = {}) {
  const node = terminalConnectionStateNode(session);
  if (!node) return false;
  const state = String(node.dataset.terminalConnectionState || '');
  if (options.sequence !== undefined && String(node.dataset.terminalConnectionSequence || '') !== String(options.sequence)) return false;
  if (options.sequence === undefined && terminalConnectionMaskStates.includes(state)) return false;
  const container = node.parentElement;
  node.remove();
  container?.classList.remove('terminal-connection-pending');
  container?.classList.remove(terminalConnectionSwitchingClass);
  return true;
}

function tmuxWindowTargetDisplayLabel(session, windowIndex) {
  const indexKey = tmuxWindowIndexKey(windowIndex);
  if (indexKey === null) return '';
  const record = tmuxWindowRecords(transcriptMetadataState.payload.sessions?.[session]?.panes)
    .find(item => String(item.index) === indexKey);
  if (record?.indexedButtonLabel) return record.indexedButtonLabel;
  if (typeof tmuxSignalWindowsForSession === 'function') {
    const windowRecord = tmuxSignalWindowsForSession(session)
      .find(item => tmuxWindowIndexKey(item?.window_index) === indexKey);
    const name = String(windowRecord?.window_name || '').trim();
    if (name) return `${indexKey}:${name}`;
  }
  return indexKey;
}

function showTmuxWindowSwitchLoading(session, sequence, targetLabel, expectedIndex = null) {
  const loading = beginTmuxWindowSwitchLoading(session, {sequence, targetLabel, expectedIndex});
  if (!loading) return null;
  armTmuxWindowSwitchRevealTimeout(session, loading);
  return showTerminalConnectionState(session, 'switching', t('terminal.window.switchLoading', {target: loading.targetLabel}), {sequence});
}

function armTmuxWindowSwitchRevealTimeout(session, loading = tmuxWindowSwitchLoading(session)) {
  if (!loading) return false;
  if (loading.revealTimer) clearTimeout(loading.revealTimer);
  const sequence = Number(loading.sequence);
  loading.revealTimer = setTimeout(() => {
    loading.revealTimer = 0;
    stallTmuxWindowSwitchLoading(session, sequence);
  }, tmuxWindowSwitchRevealTimeoutMs);
  return true;
}

function stallTmuxWindowSwitchLoading(session, sequence) {
  const loading = tmuxWindowSwitchLoading(session);
  if (!loading || Number(loading.sequence) !== Number(sequence)) return false;
  if (!tmuxWindowSwitchSequenceMatches(session, sequence)) return false;
  if (loading.phase === 'painted' || loading.phase === 'failed') return false;
  if (loading.revealTimer) {
    clearTimeout(loading.revealTimer);
    loading.revealTimer = 0;
  }
  // A timeout is an explicit degraded state, not permission to show unconfirmed content: keep the
  // opaque mask and offer Retry (re-run confirmation/refresh) and Cancel (return to the confirmed window).
  showTerminalConnectionState(session, 'switch-stalled', t('terminal.window.switchStalled', {target: loading.targetLabel}), {sequence, retry: true, cancel: true});
  return true;
}

function retryTmuxWindowSwitchLoading(session) {
  const loading = tmuxWindowSwitchLoading(session);
  if (!loading || !tmuxWindowSwitchSequenceMatches(session, loading.sequence)) return false;
  loading.phase = 'requested';
  showTerminalConnectionState(session, 'switching', t('terminal.window.switchLoading', {target: loading.targetLabel}), {sequence: loading.sequence});
  armTmuxWindowSwitchRevealTimeout(session, loading);
  // Re-run the readback for button truth, then reveal through the normal confirm+paint path.
  scheduleTmuxWindowReadback(session, loading.expectedIndex !== null
    ? {delayMs: 0, clearActiveIndexOverride: true, expectedIndex: loading.expectedIndex, sequence: loading.sequence}
    : {delayMs: 0, sequence: loading.sequence});
  beginTmuxWindowSwitchPaintBarrier(session, {sequence: loading.sequence});
  return true;
}

function cancelTmuxWindowSwitchLoading(session) {
  const loading = tmuxWindowSwitchLoading(session);
  if (!loading || !tmuxWindowSwitchSequenceMatches(session, loading.sequence)) return false;
  const sequence = Number(loading.sequence);
  loading.phase = 'failed';
  clearTmuxWindowSwitchLoading(session, {sequence});
  clearTerminalConnectionState(session, {sequence});
  clearTmuxWindowActiveIndexOverride(session, {sequence, clearDirectTarget: true});
  // Return to the last authoritatively confirmed window: a fresh expectation-free readback lands
  // on tmux's actual active window instead of guessing locally.
  const cancelSequence = nextTmuxWindowSwitchSequence(session);
  scheduleTmuxWindowReadback(session, {delayMs: 0, sequence: cancelSequence});
  return true;
}

// Reveal barrier — tuned for tmux's actual behavior: select-window is synchronous and tmux
// repaints every attached client IMMEDIATELY, so the new window's bytes are typically already
// ingested behind the mask before the select POST even resolves. Confirmation IS the POST
// success (or the sent keystroke for relative switches); the mask exists only to bridge the
// click -> confirmation race where a stale old-window frame could flash. After confirmation,
// reveal on the next painted binary frame — or after the short paint cap when the repaint
// already landed and no further frame is coming. The web must feel exactly like native tmux.
function beginTmuxWindowSwitchPaintBarrier(session, options = {}) {
  const sequence = tmuxWindowSwitchOptionSequence(options);
  const loading = setTmuxWindowSwitchLoadingPhase(session, 'confirmed', {sequence});
  if (!loading) {
    // No masked switch transaction (e.g. a cancel readback landing on the confirmed window):
    // keep the legacy sequence-guarded clear.
    return clearTerminalConnectionState(session, {sequence: options.sequence});
  }
  if (typeof setTimeout === 'function') {
    setTimeout(() => {
      const current = tmuxWindowSwitchLoading(session);
      if (!current || current.phase !== 'confirmed' || Number(current.sequence) !== Number(loading.sequence)) return;
      // The repaint was ingested before confirmation (the common case): the xterm buffer is
      // already the new window, so reveal now instead of waiting for a frame that came and went.
      requestAnimationFrame(() => finishTmuxWindowSwitchPaint(session, Number(loading.sequence)));
    }, tmuxWindowSwitchPaintCapMs);
  }
  return true;
}

// A structured text control frame from a newer backend must never be written into xterm,
// whatever the client no longer waits on (protocol-skew safety in both directions).
function consumeTerminalControlMessage(session, data) {
  if (typeof data !== 'string' || data.charCodeAt(0) !== 123) return false;
  let message = null;
  try { message = JSON.parse(data); } catch (_) { return false; }
  if (message?.type === 'resize-owner') {
    const item = terminals.get(session);
    if (item && /^\d{20}-\d{10}-\d{20}$/.test(message.token) && /^@\d+$/.test(message.window_id)) {
      item.resizeOwner = {token: message.token, window_id: message.window_id};
    }
    return true;
  }
  if (message?.type === 'application-scroll-error') {
    recordJsDebugEvent('terminal', {category: 'terminal', ok: false,
      message: `Wheel scroll rejected for ${session}: ${message.detail || message.reason}`});
    statusErr(esc(t('common.requestFailed')));
    return true;
  }
  return Boolean(message && message.type === 'refresh-ack');
}

function tmuxWindowSwitchPaintCallback(session) {
  const loading = tmuxWindowSwitchLoading(session);
  if (!loading || loading.phase !== 'confirmed') return undefined;
  const sequence = Number(loading.sequence);
  return () => {
    requestAnimationFrame(() => finishTmuxWindowSwitchPaint(session, sequence));
  };
}

function finishTmuxWindowSwitchPaint(session, sequence) {
  const current = tmuxWindowSwitchLoading(session);
  if (!current || current.phase !== 'confirmed') return false;
  const loading = setTmuxWindowSwitchLoadingPhase(session, 'painted', {sequence});
  if (!loading) return false;
  clearTerminalConnectionState(session, {sequence});
  clearTmuxWindowSwitchLoading(session, {sequence});
  scheduleVisibleTerminalResizeAuthority('focus');
  return true;
}

async function ensureTerminalRunning(session) {
  const key = String(session || '');
  const existing = terminalStartupPromises.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const item = terminals.get(session);
    const readyState = item?.socket?.readyState;
    const container = document.getElementById(terminalDomId(session));
    const boundToCurrentContainer = Boolean(item?.term && container?.isConnected && item.container === container);
    if (item && boundToCurrentContainer && readyState !== undefined && readyState !== WebSocket.CLOSING && readyState !== WebSocket.CLOSED) return;
    if (readOnlyMode) {
      startTerminal(session);
      return;
    }
    const knownFromTranscriptPayload = Boolean(transcriptMetadataState.loaded && transcriptMetadataState.payload.sessions?.[session]);
    if (!knownFromTranscriptPayload) showTerminalConnectionState(session, 'connecting', t('tmuxWall.status.connecting'));
    const ensured = knownFromTranscriptPayload || await ensureSession(session);
    if (!ensured) {
      const message = t('terminal.connection.sessionUnavailableRetry', {session: sessionLabel(session)});
      showTerminalConnectionState(session, 'unavailable', message, {retry: true});
      if (document?.defaultView && attentionAlerts) {
        emitNotification('terminalConnection', {
          session,
          title: sessionLabel(session),
          body: message,
          className: 'danger-alert toast',
          coalesceKey: `terminal-unavailable:${session}`,
        });
      }
      return;
    }
    clearTerminalConnectionState(session);
    startTerminal(session);
  })();
  terminalStartupPromises.set(key, promise);
  try {
    return await promise;
  } finally {
    if (terminalStartupPromises.get(key) === promise) terminalStartupPromises.delete(key);
  }
}

function suspendTerminalSocketForHiddenPage(item) {
  const socket = item?.socket;
  if (!socket) return false;
  item.manualClose = true;
  item.closeHandled = true;
  item.socket = null;
  tmuxSessionLifecycleReleaseSource(item.sessionLifecycleToken, socket);
  if (socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) socket.close();
  return true;
}

function suspendHiddenTerminalSockets() {
  for (const item of terminals.values()) suspendTerminalSocketForHiddenPage(item);
}

function resumeVisibleTerminalSockets() {
  for (const session of activeSessions.filter(isTmuxSession)) {
    const pane = document.getElementById(`terminal-pane-${session}`);
    const container = document.getElementById(terminalDomId(session));
    if (!itemIsActivePaneTab(session) || !pane?.classList.contains(CLS.active) || !container?.isConnected) continue;
    const item = terminals.get(session);
    if (item?.term && item.container === container) connectTerminalSocket(session, item);
  }
}

function connectTerminalSocket(session, item) {
  if (!item?.term || !item?.container) return;
  if (item.socket && item.socket.readyState !== WebSocket.CLOSED && item.socket.readyState !== WebSocket.CLOSING) return;
  const socket = new WebSocket(wsUrl(session));
  const lifecycleToken = tmuxSessionLifecycleOwnSource(session, socket);
  const socketIsCurrent = () => terminals.get(session) === item
    && item.socket === socket
    && tmuxSessionLifecycleSourceIsCurrent(socket);
  socket.binaryType = 'arraybuffer';
  item.socket = socket;
  item.sessionLifecycleToken = lifecycleToken;
  item.manualClose = false;
  item.closeHandled = false;
  socket.onopen = () => {
    if (!socketIsCurrent()) return;
    if (document.visibilityState === 'hidden') {
      suspendTerminalSocketForHiddenPage(item);
      return;
    }
    // Socket close clears logical focus while the native textarea can remain focused.
    if (terminalContainerOwnsNativeFocus(session, item.container)
        && [focusedPanelItem, editorNav.focusedItem, editorNav.pendingFocus?.item].every(target => !target || target === session)) {
      setFocusedTerminal(session);
    }
    clearTerminalRemovalLatency('session', session);
    item.terminalOutputSeen = false;
    item.reconnectAttempt = 0;
    dismissTerminalConnectionToasts(session);
    // Generic open clears only ordinary connecting/reconnecting states; a sequenced switching
    // mask survives reconnect and completes through the normal paint barrier (the reconnected
    // PTY's first frames are tmux's current window — exactly what the reveal waits for).
    clearTerminalConnectionState(session);
    const switchLoading = tmuxWindowSwitchLoading(session);
    if (switchLoading
      && switchLoading.phase === 'confirmed'
      && tmuxWindowSwitchSequenceMatches(session, switchLoading.sequence)) {
      beginTmuxWindowSwitchPaintBarrier(session, {sequence: switchLoading.sequence});
    }
    if (terminalIsVisible(session, item.container)) {
      scheduleFit(session);
      scheduleTerminalBlankScreenRefresh(session, {reason: 'socket-open'});
      scheduleRemoteResize(session);
    }
    void refreshTmuxStatusModeAfterSocketOpen(session);
    updateTypingIndicator(session);
    updateStatus();
    refreshTrackedSessionChrome(session);
  };
  socket.onmessage = event => {
    if (!socketIsCurrent() || !item.term) return;
    try {
      processTerminalSocketFrame(session, item, event.data);
    } catch (error) {
      recoverTerminalAfterFrameFailure(session, item, error);
    }
  };
  socket.onclose = event => {
    if (!socketIsCurrent()) return;
    if (document.visibilityState === 'hidden') {
      suspendTerminalSocketForHiddenPage(item);
      return;
    }
    if (item.manualClose || item.closeHandled) return;
    tmuxSessionLifecycleReleaseSource(lifecycleToken, socket);
    postEvent(session, 'terminal_disconnected', `terminal disconnected from ${session}`, {});
    clearFocusedTerminal(session);
    updateStatus();
    refreshTrackedSessionChrome(session);
    // Confirm once before reconnecting: a dead tmux session is pruned without the old reconnect
    // backoff loop, while a live session still reconnects after a transient close.
    confirmSessionGoneOrReconnect(session, item, event, lifecycleToken);
  };
  socket.onerror = () => {
    if (!socketIsCurrent()) return;
    updateTypingIndicator(session);
    updateStatus();
    refreshTrackedSessionChrome(session);
  };
}

const terminalFrameRecoveryAttempts = new Map();

function recoverTerminalAfterFrameFailure(session, item, error) {
  recordJsDebugEvent('client_failure', {
    ...jsDebugFailureDetails('client_failure', error),
    component: 'terminal-websocket-frame',
    session,
  });
  if (terminals.get(session) !== item) return false;
  const attempt = Math.max(1, Number(terminalFrameRecoveryAttempts.get(session) || 0) + 1);
  terminalFrameRecoveryAttempts.set(session, attempt);
  closeTerminalItem(session, item);
  if (!activeSessions.includes(session)) return false;
  const delay = Math.min(2000, 100 * 2 ** Math.min(4, attempt - 1));
  showTerminalConnectionState(session, 'reconnecting', t('terminal.connection.reconnectingToast', {
    seconds: Math.max(1, Math.round(delay / 1000)),
  }));
  setTimeout(() => {
    if (terminals.has(session) || !activeSessions.includes(session) || !document.getElementById(terminalDomId(session))) return;
    startTerminal(session);
  }, delay);
  return true;
}

// One frame-processing owner for the terminal WebSocket. PTY output stays raw binary; small
// structured text control frames (the switch refresh acknowledgement) are consumed here and never
// written to xterm.
function processTerminalSocketFrame(session, item, data) {
  const dataBytes = data instanceof ArrayBuffer ? data.byteLength : utf8ByteLength(data);
  const writePerf = clientPerfStart('xtermWrite');
  let consumedControl = false;
  if (consumeTerminalControlMessage(session, data)) {
    consumedControl = true;
  } else {
    const inputSentAt = Number(item.lastInputSentAt || 0);
    if (inputSentAt > 0) {
      recordClientPerfCounter('inputToFirstOutput', performanceNow() - inputSentAt, {bytes: dataBytes});
      recordTerminalMobileInputTrace(session, 'first-output', {durationMs: performanceNow() - inputSentAt, bytes: dataBytes});
      item.lastInputSentAt = 0;
    }
    writeTerminalOutput(session, item, data);
  }
  clientPerfEnd(writePerf, {bytes: dataBytes});
  terminalFrameRecoveryAttempts.delete(session);
  if (consumedControl) return;
  const firstOutput = item.terminalOutputSeen !== true;
  item.terminalOutputSeen = true;
  // Output resumes a committed paint barrier; it must not consume a held tab's pointer intent.
  if (dockviewLayoutState.tabActivationPerf?.terminal) dockviewFinishTabActivationPerf(session);
  clearTerminalConnectionState(session);
  // Reconcile dimensions once tmux has attached. The shared sender alone consumes
  // a pending focus claim; output must not renew an already published appearance.
  if (firstOutput && terminalIsVisible(session, item.container)) {
    sendRemoteResize(session);
  }
  item.fileUnderlineController?.schedule?.({reason: 'output'});
  if (firstOutput) scheduleTerminalBlankScreenRefresh(session, {reason: 'first-output'});
  scheduleTerminalAttentionHighlight(session);
}

function writeTerminalOutput(session, item, data) {
  const binary = data instanceof ArrayBuffer;
  const term = item.term;
  const afterParse = binary ? tmuxWindowSwitchPaintCallback(session) : null;
  // A settled output queue can repaint immediately instead of waiting on an empty xterm write.
  // Both payload types use this owner so activation never skips unparsed output.
  item.pendingTerminalWrites = (item.pendingTerminalWrites || 0) + 1;
  term.write(binary ? new Uint8Array(data) : String(data), () => {
    if (terminals.get(session) !== item || item.term !== term) return;
    item.pendingTerminalWrites -= 1;
    afterParse?.();
  });
}

function bindTerminalContainerForSession(session, term, container) {
  if (!session || !term || !container) return;
  return bindScopedOnce(container, `terminal-container:${session}`, scope => {
  normalizeAppOwnedControls(container);
  installTerminalMobileAccessoryResizeSync();
  installTerminalMobileAccessorySurfaceSync();
  setTerminalContextMenuPaneTarget(container, terminalContextMenuPaneTargetForSession(session));
  installTerminalContextMenu(session, term, container);
  installTerminalCopyShortcut(session, term, container);
  installTerminalFileDrop(session, container);
  enableTerminalScroll(session, term, container);
  observeTerminalResize(session, container);
  scope.ownEvent('focusin', container, 'focusin', event => {
    recordTerminalMobileInputTrace(session, 'focusin', {target: viewportDiagnosticsFocusedElementText(event.target)});
    setFocusedTerminal(session);
  });
  scope.ownEvent('focusout', container, 'focusout', event => {
    recordTerminalMobileInputTrace(session, 'focusout', {target: viewportDiagnosticsFocusedElementText(event.target)});
    clearFocusedTerminal(session, {blurredContainer: container});
  });
  scope.ownEvent('copy', container, 'copy', event => {
    copyTerminalSelectionToClipboardEvent(session, term, event, container);
  }, {capture: true});
  scope.ownEvent('keydown', container, 'keydown', event => {
    const keyKind = ['Backspace', 'Enter'].includes(event.key) ? event.key.toLowerCase() : (event.key?.length === 1 ? 'printable' : 'control');
    recordTerminalMobileInputTrace(session, 'keydown', {keyKind, composing: event.isComposing === true});
    noteTerminalExplicitInput(session, event);
  }, {capture: true});
  scope.ownEvent('paste', container, 'paste', event => {
    recordTerminalMobileInputTrace(session, 'paste', {types: Array.from(event.clipboardData?.types || [])});
    noteTerminalExplicitInput(session, event);
  }, {capture: true});
  scope.ownEvent('beforeinput', container, 'beforeinput', event => {
    recordTerminalMobileInputTrace(session, 'beforeinput', {inputType: String(event.inputType || ''), composing: event.isComposing === true});
    noteTerminalExplicitInput(session, event);
  }, {capture: true});
  scope.ownEvent('compositionstart', container, 'compositionstart', () => {
    recordTerminalMobileInputTrace(session, 'compositionstart');
  }, {capture: true});
  scope.ownEvent('compositionend', container, 'compositionend', () => {
    recordTerminalMobileInputTrace(session, 'compositionend');
  }, {capture: true});
  });
}

function terminalUnicode11AddonCtor() {
  return window.Unicode11Addon?.Unicode11Addon || null;
}

function applyTerminalUnicode11Addon(term) {
  const Unicode11AddonCtor = terminalUnicode11AddonCtor();
  if (!Unicode11AddonCtor || typeof term?.loadAddon !== 'function' || !term?.unicode) return false;
  try {
    const addon = new Unicode11AddonCtor();
    term.loadAddon(addon);
    term.unicode.activeVersion = '11';
    return term.unicode.activeVersion === '11';
  } catch (error) {
    console.warn('xterm Unicode 11 width addon failed', error);
    return false;
  }
}

function startTerminal(session) {
  if (tabberViewSessions.has(session) && !tabberViewSessionReady.has(session)) {
    void ensureTabberViewSessionReady(session).then(ready => {
      if (ready && activeSessions.includes(session)) startTerminal(session);
    });
    return;
  }
  const existing = terminals.get(session);
  const reconnectAttempt = existing?.reconnectAttempt || 0;
  const container = document.getElementById(terminalDomId(session));
  if (!container) return;
  if (existing?.term && existing.container === container) {
    connectTerminalSocket(session, existing);
    return;
  }
  if (existing) {
    closeTerminalItem(session, existing);
    terminals.delete(session);
  }
  const TerminalCtor = window.Terminal?.Terminal || window.Terminal;
  if (!TerminalCtor) {
    container.innerHTML = `<pre class="terminal-error">${esc(t('terminal.xtermLoadFailed'))}</pre>`;
    statusErr(localizedHtml('status.xtermUnavailable'));
    return;
  }
  container.innerHTML = '';
  const size = estimateTerminalSize(container);
  const displayTheme = terminalThemeForGlobalTheme();
  const renderTheme = terminalRenderThemeForGlobalTheme();
  const term = new TerminalCtor({
    cols: size.cols,
    rows: size.rows,
    cursorBlink: typeof terminalCursorBlinkEnabled === 'function' ? terminalCursorBlinkEnabled() : true,
    convertEol: false,
    fontFamily: terminalFontFamily,
    fontSize: terminalFontSize,
    letterSpacing: 0,
    lineHeight: 1.0,
    scrollback: terminalScrollback,
    disableStdin: readOnlyMode,
    theme: terminalThemeForSession(session, renderTheme),
    minimumContrastRatio: terminalMinimumContrastRatio(),
    // Unicode11Addon uses xterm's unicode width service; this local xterm build gates it behind proposed API opt-in.
    allowProposedApi: true,
    // Alt-screen TUIs (claude, vim, less) enable mouse reporting, which makes xterm send drags to the app
    // instead of selecting text — so Ctrl-C/Cmd-C has nothing to copy. Option-click (Mac) forces a text
    // selection anyway; on Linux/Windows hold Shift while dragging (xterm's built-in bypass).
    macOptionClickForcesSelection: true,
  });
  term.yomuxAgentKind = sessionAgentKind(session);
  applyTerminalUnicode11Addon(term);
  term.open(container);
  // match the container bg to the terminal theme so every pane shares one white.
  applyTerminalContainerTheme(container, displayTheme);
  installTerminalLinkProvider(session, term, container);
  installTerminalOsc52Bridge(session, term);   // Claude/tmux OSC 52 clipboard escapes -> browser clipboard
  const openedSize = estimateTerminalSize(container, term);
  if (term.cols !== openedSize.cols || term.rows !== openedSize.rows) {
    term.resize(openedSize.cols, openedSize.rows);
  }
  const item = {
    term,
    socket: null,
    container,
    manualClose: false,
    reconnectAttempt,
    reconnectTimer: null,
    resizeTimer: null,
    scrollTimer: null,
    pendingScrollLines: 0,
    blankScreenRefreshTimer: 0,
    blankScreenRefreshAttempts: 0,
    attentionHighlightFrame: 0,
    terminalOutputSeen: false,
    pendingAppearanceClaim: false,
    pendingTerminalWrites: 0,
    refreshViewportFrame: 0,
    refreshViewportRows: 0,
    fileUnderlineController: null,
    containerBindingDispose: null,
  };
  terminals.set(session, item);
  installTerminalCursorOutput(session, item);
  scheduleVisibleTerminalResizeAuthority();
  item.fileUnderlineController = installTerminalFileReferenceUnderlines(session, term, container);
  item.containerBindingDispose = bindTerminalContainerForSession(session, term, container);
  term.onFocus?.(() => {
    setFocusedTerminal(session);
  });
  term.onBlur?.(() => {
    clearFocusedTerminal(session, {blurredContainer: container});
  });
  // xterm can emit focus and mouse-tracking bytes from hover. Keep Differ commits on DOM
  // keydown/paste/beforeinput and pane pointerdown, not on the terminal transport stream.
  term.onData(data => {
    recordTerminalMobileInputTrace(session, 'on-data', {bytes: utf8ByteLength(data)});
    handleTerminalData(session, data);
  });
  term.onBinary?.(data => handleTerminalData(session, data, {binary: true, bypassMobileAccessoryModifiers: true, userInput: false}));
  if (focusedTerminal === session && terminalPaneIsActive(session)) focusTerminalDom(session);
  connectTerminalSocket(session, item);
}

function updateTypingIndicator(session) {
  const item = terminals.get(session);
  const container = item?.container || document.getElementById(terminalDomId(session));
  const pane = document.getElementById(`terminal-pane-${session}`);
  const panel = document.getElementById(panelDomId(session));
  const ready = Boolean(
    item?.socket?.readyState === WebSocket.OPEN
    && focusedTerminal === session
    && pane?.classList.contains(CLS.active)
  );
  container?.classList.toggle('typing-ready', ready);
  panel?.classList.toggle('typing-ready-pane', ready);
  panel?.classList.toggle('yolo-ready-pane', ready && autoApproveStates.get(session)?.enabled === true);
}

function updateStatus() {
  if (layoutStatusSurfaceOwnsMessage()) return;
  if (activeSessions.length === 0) {
    showLayoutStatus(t('terminal.status.noSessionSelected'));
    statusEl.removeAttribute('title');
    return;
  }
  const activeTmuxSessions = activeSessions.filter(isTmuxSession);
  if (!activeTmuxSessions.length) {
    showLayoutStatus(t('terminal.status.viewShown', {view: infoTabLabel()}));
    statusEl.removeAttribute('title');
    return;
  }
  let open = 0;
  for (const session of activeTmuxSessions) {
    const item = terminals.get(session);
    if (item?.socket?.readyState === WebSocket.OPEN) open += 1;
  }
  const total = activeTmuxSessions.length;
  showLayoutStatus(open === total ? '' : t('terminal.connection.connShort', {open, total}));
  statusEl.title = open === total ? '' : t('terminal.connection.socketsTitle', {open, total});
}

async function toggleAutoApprove(session) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.yoloReadOnlyChange'));
    return;
  }
  const state = autoApproveStates.get(session) || {};
  const current = state.enabled === true;
  await setAutoApprove(session, !current);
}

function applyAutoApproveCommandState(session, state) {
  autoApproveStates.set(session, state);
  updateDocumentTitle();
  refreshAgentWindowActivityDisplays();
  renderInfoPanel();
  renderAutoApproveButton(session, state);
  scheduleTerminalAttentionHighlight(session);
}

function beginAutoApproveCommand(session, enabled) {
  const previous = autoApproveStates.get(session) || null;
  const optimistic = {
    ...(previous || {}),
    target: session,
    enabled: enabled === true,
    last_action: enabled ? 'on' : 'off',
  };
  autoApproveStates.set(session, optimistic);
  renderAutoApproveButton(session, optimistic);
  return {previous};
}

function rollbackAutoApproveCommand(session, undo, error) {
  const payload = error?.payload || {};
  if (error?.status && (payload?.target || payload?.session)) {
    applyAutoApproveCommandState(session, autoApproveStateWithSnapshotRevision(payload));
    return;
  }
  const previous = undo?.previous || {target: session, enabled: false, last_action: 'off'};
  autoApproveStates.set(session, previous);
  renderAutoApproveButton(session, previous);
}

function applyAutoApproveCommandResult(session, payload) {
  const state = autoApproveStateWithSnapshotRevision(payload);
  applyAutoApproveCommandState(session, state);
  return payload;
}

function autoApproveCommandRoute(session, enabled) {
  return commandRoute({
    ...COMMAND_ROUTES['auto-approve-toggle'],
    operationKey: () => session,
    pendingLabel: t('status.yoloLoading'),
    overdueLabel: 'Still working...',
    overdueMs: 250,
    optimistic: () => beginAutoApproveCommand(session, enabled),
    rollback: (undo, _params, error) => rollbackAutoApproveCommand(session, undo, error),
    applyResult: payload => applyAutoApproveCommandResult(session, payload),
  });
}

async function setAutoApprove(session, enabled) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.yoloReadOnlyChange'));
    return;
  }
  const source = document.querySelector(`[data-yolo-session="${cssEscape(session)}"]`);
  const route = autoApproveCommandRoute(session, enabled);
  try {
    await dispatchCommand(route, {
      url: `/api/auto-approve?session=${encodeURIComponent(session)}&enabled=${enabled ? '1' : '0'}`,
    }, source);
    return true;
  } catch (_error) {
    // dispatchCommand has already rolled back the optimistic state and surfaced the typed reason.
    return false;
  }
}

async function refreshAutoStatuses(options = {}) {
  const result = await loadAutoStatuses({...options, render: false});
  renderAutoApproveStatusSurfaces(result);
  bindClipboardPaste();
  refreshOpenEventLogs();
}

const startupSnapshotFreshnessMs = 5_000;

function autoApproveSnapshotIsFresh() {
  return loadAutoStatuses.lastResult !== null
    && Date.now() - Number(loadAutoStatuses.updatedAt || 0) < startupSnapshotFreshnessMs;
}

function goAgentStatusUsesActivityFallback() {
  return statsOnlyBootEnabled() || /^go(?:\s|$)/i.test(String(bootstrap?.backendLabel || '').trim());
}

function fetchAutoApproveSnapshot() {
  return apiFetchJson('/api/auto-approve').catch(error => {
    if (!isApiPendingResponse(error)) throw error;
    return waitForApiOperationResult(error, {
      kind: String(error?.operation?.kind || ''),
      url: '/api/auto-approve',
      method: 'GET',
    });
  });
}

function adoptTabberActivityAsAutoStatusFallback(options = {}) {
  const payload = tabberActivityPayload;
  const authoritativeStatus = agentWindowSnapshotIsAuthoritative(payload);
  const onlyMissingStatusRows = options.onlyMissingStatusRows === true && !authoritativeStatus;
  if (typeof agentWindowActivitySnapshotFresh === 'function' && !agentWindowActivitySnapshotFresh(payload)) return 0;
  const sessionsPayload = payload?.agent_windows;
  if (!sessionsPayload || typeof sessionsPayload !== 'object' || Array.isArray(sessionsPayload)) return 0;
  const snapshotRevision = agentWindowSnapshotRevision(payload);
  const rosterSessions = new Set(
    Array.isArray(payload?.session_order)
      ? payload.session_order.map(session => String(session || '').trim()).filter(Boolean)
      : [],
  );
  const sessionStates = {};
  let adopted = 0;
  // The stats-only layout can mount only the Debug/JS surface, so its layout
  // session list may not contain the machine-wide tmux sessions yet. The
  // activity payload itself is the authoritative roster; include both sources
  // so a working pane receives its marker before Tabber is opened.
  const candidateSessions = new Set([...activeSessions, ...rosterSessions, ...Object.keys(sessionsPayload)]);
  for (const session of [...candidateSessions].filter(session => (
    isTmuxSession(session) || rosterSessions.has(String(session))
  ))) {
    // Metadata/roster fallbacks may carry agent-window identity without a state. Do not
    // promote those rows and accidentally erase a previously known canonical status.
    const rows = agentWindowPayloadRows(sessionsPayload[String(session)])
      .filter(row => String(row?.state || '').trim() !== '');
    if (!rows.length && !authoritativeStatus) continue;
    const existing = autoApproveStates.get(session);
    const existingRevision = agentWindowSnapshotRevision(existing);
    const existingRows = agentWindowPayloadRows(existing?.agent_windows);
    if (onlyMissingStatusRows && existingRows.length > 0
        && agentWindowSnapshotRevision(existing) !== snapshotRevision) continue;
    let mergedRows;
    if (onlyMissingStatusRows) {
      const activityByKey = new Map(rows.map(row => [agentWindowPayloadKey(row), row]).filter(([key]) => key));
      const matchedKeys = new Set();
      mergedRows = existingRows.map(row => {
        const key = agentWindowPayloadKey(row);
        const activityRow = key ? activityByKey.get(key) : null;
        if (!activityRow || !agentWindowSameInstance(activityRow, row)) return row;
        matchedKeys.add(key);
        const currentState = String(row?.state || '').trim();
        if (currentState && agentWindowStateKey(currentState) !== 'unavailable') return row;
        return {...row, ...activityRow};
      });
      for (const row of rows) {
        const key = agentWindowPayloadKey(row);
        if (key && !matchedKeys.has(key) && !existingRows.some(existingRow => agentWindowPayloadKey(existingRow) === key)) {
          mergedRows.push(row);
        }
      }
    } else {
      mergedRows = rows;
    }
    if (existingRevision === snapshotRevision && existingRows.length === mergedRows.length
        && existingRows.every((row, index) => row === mergedRows[index])) continue;
    sessionStates[session] = {
      ...existing,
      target: session,
      enabled: existing?.enabled === true,
      agent_window_status_fresh: payload.agent_window_status_fresh,
      agent_window_snapshot_revision: snapshotRevision,
      agent_windows: mergedRows,
    };
    adopted += 1;
  }
  if (!adopted) return 0;
  // Activity and SSE carry the same backend window projection. Admit both through
  // the same revision guard and state reducer, preserving YO controls as metadata.
  const result = applyAutoApprovePayload({
    patch: true, collection: 'sessions', changes: sessionStates,
    fields: {topology_generation: tmuxTopologyGeneration},
  }, {render: false, deferForMetadata: false});
  return result?.applied ? result.changedSessions.length : 0;
}

function loadAutoStatuses(options = {}) {
  if (!clientCanUseUnscopedHostRequests()) {
    return Promise.resolve({applied: false, sessionsChanged: false, previousActive: activeSessions.slice()});
  }
  if (loadAutoStatuses.request && options.force !== true) return loadAutoStatuses.request;
  if (options.force !== true && options.preferFresh === true && autoApproveSnapshotIsFresh()) return Promise.resolve(loadAutoStatuses.lastResult);
  const guardIsCurrent = loadAutoStatuses.guard.begin();
  const requestGeneration = loadAutoStatuses.guard.generation;
  const topologyEpoch = tmuxTopologyEpoch;
  const requestIsCurrent = () => guardIsCurrent() && topologyEpoch === tmuxTopologyEpoch;
  const request = (async () => {
  let result = null;
  try {
    if (goAgentStatusUsesActivityFallback()) {
      let routeResult = null;
      if (!statsOnlyBootEnabled()) {
        const payload = await fetchAutoApproveSnapshot();
        if (!requestIsCurrent()) return {applied: false, staleRequest: true, sessionsChanged: false, previousActive: activeSessions.slice()};
        routeResult = applyAutoApprovePayload(payload, {...options, topologyEpoch, requestGeneration});
      }
      // Go owns agent status through the activity product. Seed the activity cache
      // when the full app starts, and continue using it as the live-status repair
      // source while preserving YO state from the Go toggle route.
      if (statsOnlyBootEnabled() || loadAutoStatuses.goActivitySeeded !== true) {
        await fetchTabberActivity({visible: true, allowHidden: true});
        if (!statsOnlyBootEnabled()) loadAutoStatuses.goActivitySeeded = true;
      }
      if (!requestIsCurrent()) return {applied: false, staleRequest: true, sessionsChanged: false, previousActive: activeSessions.slice()};
      const adopted = statsOnlyBootEnabled() || routeResult?.applied !== true
        ? adoptTabberActivityAsAutoStatusFallback()
        : adoptTabberActivityAsAutoStatusFallback({onlyMissingStatusRows: true});
      result = routeResult || {applied: false, sessionsChanged: false, previousActive: activeSessions.slice()};
      result.applied = result.applied || adopted > 0;
    } else {
      const payload = await fetchAutoApproveSnapshot();
      if (!requestIsCurrent()) return {applied: false, staleRequest: true, sessionsChanged: false, previousActive: activeSessions.slice()};
      result = applyAutoApprovePayload(payload, {...options, topologyEpoch, requestGeneration});
    }
    if (requestIsCurrent()) {
      loadAutoStatuses.lastResult = result;
      loadAutoStatuses.updatedAt = Date.now();
    }
  } catch (_) {
    if (!requestIsCurrent()) return {applied: false, staleRequest: true, sessionsChanged: false, previousActive: activeSessions.slice()};
    // Go owns the machine-wide agent status product. Keep terminal/tab status
    // authoritative when the YO capability is unavailable or its route fails by
    // consuming that shared activity snapshot;
    // otherwise metadata-only fallback downgrades a working Codex pane to merely
    // "Active" and drops the green working marker.
    if (typeof fetchTabberActivity === 'function') {
      try {
        await fetchTabberActivity({visible: true, allowHidden: true});
        if (requestIsCurrent()) adoptTabberActivityAsAutoStatusFallback();
      } catch (_) {}
    }
    if (options.sessionFallback !== false && !goAgentStatusUsesActivityFallback()) {
      for (const session of activeSessions.filter(isTmuxSession)) {
        if (!requestIsCurrent() || !tmuxSessionLifecycleAllowsTopologySession(session)) continue;
        try {
          const payload = await apiFetchJson(`/api/auto-approve?session=${encodeURIComponent(session)}`);
          if (requestIsCurrent() && tmuxSessionLifecycleAllowsTopologySession(session)) {
            autoApproveStates.set(session, autoApproveStateWithSnapshotRevision(payload));
          }
        } catch (_) {}
      }
    }
    result = {applied: false, sessionsChanged: false, previousActive: activeSessions.slice()};
  }
  if (result) result.requestGeneration = requestGeneration;
  if (options.render !== false && !result?.rendered) renderAutoApproveStatusSurfaces(result);
  return result;
  })();
  const settledRequest = request.finally(() => {
    if (loadAutoStatuses.request === settledRequest) loadAutoStatuses.request = null;
  });
  loadAutoStatuses.request = settledRequest;
  return settledRequest;
}
loadAutoStatuses.request = null;
loadAutoStatuses.lastResult = null;
loadAutoStatuses.updatedAt = 0;
loadAutoStatuses.goActivitySeeded = false;
loadAutoStatuses.guard = makeGenerationGuard();

function autoApproveStateWithSnapshotRevision(state, revision = agentWindowSnapshotRevision(state)) {
  if (!state || typeof state !== 'object') return state;
  const normalizedRevision = Number(revision || 0);
  if (!Number.isInteger(normalizedRevision) || normalizedRevision <= 0 || agentWindowSnapshotRevision(state) === normalizedRevision) return state;
  return {...state, agent_window_snapshot_revision: normalizedRevision};
}

function renderAutoApproveStatusSurfaces(result = {}) {
  if (typeof refreshDebugAgentWindowLiveDetails === 'function') refreshDebugAgentWindowLiveDetails();
  if (Array.isArray(result?.changedSessions) && !result.changedSessions.length && !result.sessionsChanged) {
    const revisionSessions = [...autoApproveStates.keys()];
    refreshTabberPanelsForAgentWindowPublication({producer: 'status-response',
      requestGeneration: result.requestGeneration,
      revision: revisionSessions.map(session => agentWindowSnapshotRevision(autoApproveStates.get(session))),
      changedSessions: []});
    result.rendered = true;
    return;
  }
  const perf = clientPerfStart('autoStatusRender');
  const changedSessions = Array.isArray(result?.changedSessions) ? result.changedSessions : sessions;
  try {
    if (result?.sessionsChanged) renderPanels(result.previousActive || activeSessions.slice());
    updateDocumentTitle();
  // Re-toggle the YO markers' working class from the fresh states on the SAME poll the title updates,
  // so a finished/idle pane's marker stops spinning instead of lingering (the transcript poll path
  // updated the title but never re-synced the markers).
    renderAutoApproveButtons(changedSessions);
    refreshAgentWindowActivityDisplays(changedSessions, {producer: 'status-response',
      requestGeneration: result.requestGeneration, revision: changedSessions.map(session => agentWindowSnapshotRevision(autoApproveStates.get(session))), changedSessions});
    trackSessionStateChanges(changedSessions);
    syncTerminalAttentionHighlights(changedSessions);
    if (result && typeof result === 'object') result.rendered = true;
  } finally {
    clientPerfEnd(perf, {sessions: changedSessions.length});
  }
}

let deferredSealedAutoApprovePayload = null;

function sealedAutoApprovePayloadNeedsMetadata(payload) {
  if (transcriptMetadataState.loaded !== true) return false;
  if (agentWindowSnapshotRevision(payload) <= 0) return false;
  const statusSessions = payload?.sessions;
  if (!statusSessions || typeof statusSessions !== 'object') return false;
  const metadataSessions = transcriptMetadataState.payload?.sessions || {};
  return Object.keys(statusSessions).some(session => !Object.prototype.hasOwnProperty.call(metadataSessions, session));
}

function deferSealedAutoApprovePayload(payload) {
  const heldRevision = agentWindowSnapshotRevision(deferredSealedAutoApprovePayload);
  if (agentWindowSnapshotRevision(payload) >= heldRevision) deferredSealedAutoApprovePayload = payload;
}

function heldSealIsFullyOvertaken(held, revision) {
  // Authority is PER SESSION, never a global maximum. A held seal carries one revision
  // for every session it names, so a single unrelated or already-advanced session must
  // not authorise discarding status that another named session never received. Only
  // complete per-session coverage means the seal carries nothing new.
  if (!(revision > 0)) return false;
  const heldSessions = Object.keys(held?.sessions || {});
  if (!heldSessions.length) return false;
  return heldSessions.every(session => agentWindowSnapshotRevision(autoApproveStates.get(session)) >= revision);
}

function reconcileDeferredSealedAutoApprove() {
  // The ONE owner that resolves a held sealed payload, called from every terminal
  // session-metadata outcome. A deferred payload used to be released only on the
  // success tail, so a malformed/superseded/older-generation outcome left it held
  // with nothing recorded and nothing scheduled to revisit it - the published
  // consumer revision could then never advance again. Every terminal boundary now
  // applies it, discards it, or records that it is still legitimately waiting.
  //
  // Authority is preserved, not bypassed: a payload is applied only when metadata
  // genuinely covers its sessions, and is never applied merely to empty the holder.
  if (!deferredSealedAutoApprovePayload) return {state: 'none', revision: 0};
  const held = deferredSealedAutoApprovePayload;
  const revision = agentWindowSnapshotRevision(held);
  if (heldSealIsFullyOvertaken(held, revision)) {
    // EVERY session this seal names has already applied that revision or newer, so it
    // carries no truth any consumer still needs. A partial overtake falls through and
    // is retained below rather than discarding an unserved session's status.
    deferredSealedAutoApprovePayload = null;
    return {state: 'discarded_superseded_revision', revision};
  }
  if (sealedAutoApprovePayloadNeedsMetadata(held)) {
    // Still genuinely waiting on metadata. This retention has NO unconditional local
    // bound: it is revisited only when a SUBSEQUENT metadata event occurs. Every
    // terminal outcome of `applySessionMetadataPayload` now re-enters this reconciler,
    // and that function is re-entered by the server-driven `transcripts_changed` path
    // and by `refreshSessionMetadata` callers - but if no further metadata event ever
    // arrives, the payload stays held. Recording the state is what makes that wait
    // observable; it is not a guarantee that the wait ends.
    return {state: 'retained_awaiting_metadata', revision};
  }
  deferredSealedAutoApprovePayload = null;
  applyAutoApprovePayload(held, {render: false, deferForMetadata: false});
  return {state: 'applied', revision};
}

function finalizeSessionMetadataOutcome(applied, reason, payload, details = {}) {
  // Single finalization boundary: reuse the existing `lastApply` outcome owner and
  // attach the deferred-payload disposition to it, so no terminal return needs its
  // own copy of the reconciliation and no second result map exists.
  const deferredSealed = reconcileDeferredSealedAutoApprove();
  return noteSessionMetadataApply(applied, reason, payload, {...details, deferredSealed});
}

function applyClientEventKeyedPatch(current, payload, keyForRecord = null) {
  if (!payload || payload.patch !== true || !current || typeof current !== 'object') return current;
  const collection = String(payload.collection || '');
  const currentRecords = current[collection];
  const listCollection = Array.isArray(currentRecords);
  if (!collection || (!listCollection && (!currentRecords || typeof currentRecords !== 'object'))) return null;
  const records = new Map();
  if (listCollection) {
    if (typeof keyForRecord !== 'function') return null;
    for (const record of currentRecords) {
      const key = String(keyForRecord(record) || '');
      if (!key || records.has(key)) return null;
      records.set(key, record);
    }
  } else {
    for (const [key, record] of Object.entries(currentRecords)) records.set(key, record);
  }
  const changes = payload.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return null;
  for (const key of payload.removed_keys || []) records.delete(String(key || ''));
  for (const [key, record] of Object.entries(changes)) records.set(key, record);
  const fields = payload.fields && typeof payload.fields === 'object' && !Array.isArray(payload.fields) ? payload.fields : {};
  const next = {...current, ...fields};
  for (const field of payload.removed_fields || []) delete next[String(field || '')];
  next[collection] = listCollection ? Array.from(records.values()) : Object.fromEntries(records);
  return next;
}

function applyAutoApprovePayload(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return false;
  const hasTopologyGeneration = Object.prototype.hasOwnProperty.call(payload, 'topology_generation');
  const payloadTopologyGeneration = hasTopologyGeneration
    ? Number(payload.topology_generation || 0)
    : (payload.patch === true ? tmuxTopologyGeneration : 0);
  if (payloadTopologyGeneration < tmuxTopologyGeneration || !tmuxTopologyPayloadIsCurrent(payload)) {
    return {applied: false, staleTopology: true, sessionsChanged: false, previousActive: activeSessions.slice()};
  }
  if (Number.isFinite(Number(options.topologyEpoch)) && Number(options.topologyEpoch) !== tmuxTopologyEpoch) {
    return {applied: false, staleTopology: true, sessionsChanged: false, previousActive: activeSessions.slice()};
  }
  let rulesChanged = payload.rules !== undefined;
  if (payload.patch === true) {
    rulesChanged = Object.prototype.hasOwnProperty.call(payload.fields || {}, 'rules');
    payload = applyClientEventKeyedPatch({
      session_order: sessions.slice(),
      sessions: Object.fromEntries(autoApproveStates),
      rules: yoloRulesPayload,
      topology_generation: tmuxTopologyGeneration,
    }, payload);
    if (!payload) return false;
  }
  adoptTopologyGeneration(payload);
  if (payload.status === 'refreshing') {
    return {applied: false, refreshing: true, sessionsChanged: false, previousActive: activeSessions.slice()};
  }
  if (options.deferForMetadata !== false && sealedAutoApprovePayloadNeedsMetadata(payload)) {
    deferSealedAutoApprovePayload(payload);
    return {applied: false, deferred: true, sessionsChanged: false, previousActive: activeSessions.slice()};
  }
  const previousActive = activeSessions.slice();
  const topologySessions = Array.isArray(payload.session_order)
    ? payload.session_order.filter(tmuxSessionLifecycleAllowsTopologySession)
    : null;
  const sessionsChanged = topologySessions ? updateSessionList(topologySessions) : false;
  if (rulesChanged && payload.rules) {
    yoloRulesPayload = payload.rules;
    renderPreferencesPanels();
  }
  const changedSessionSet = new Set(sessionsChanged ? sessions : []);
  const snapshotRevision = agentWindowSnapshotRevision(payload);
  const activityRevision = agentWindowSnapshotRevision(tabberActivityPayload);
  for (const session of sessions) {
    const previousState = autoApproveStates.get(session) || {};
    const state = autoApproveStateWithSnapshotRevision(payload.sessions?.[session] || {target: session, enabled: false, last_action: 'off'}, snapshotRevision);
    const stateRevision = agentWindowSnapshotRevision(state);
    const previousRevision = agentWindowSnapshotRevision(previousState);
    if (previousRevision > 0 && (stateRevision > 0 && stateRevision < previousRevision
        || stateRevision === 0 && (typeof state.agent_window_status_fresh === 'boolean' || agentWindowPayloadRows(state.agent_windows).length > 0))) continue;
    const previousMismatch = agentWindowSnapshotRevisionsMismatch(agentWindowPayloadRows(previousState.agent_windows).length > 0, agentWindowSnapshotRevision(previousState), activityRevision);
    const nextMismatch = agentWindowSnapshotRevisionsMismatch(agentWindowPayloadRows(state.agent_windows).length > 0, stateRevision, activityRevision);
    // Revisions still advance even when publication carries identical visible state.
    // The paired-snapshot mismatch is separately visible and must invalidate chrome.
    if (previousMismatch !== nextMismatch
        || JSON.stringify({...previousState, agent_window_snapshot_revision: 0})
          !== JSON.stringify({...state, agent_window_snapshot_revision: 0})) changedSessionSet.add(session);
    autoApproveStates.set(session, state);
    if (changedSessionSet.has(session)) reconcileTmuxWindowMetadataFromAgentWindows(session, state);
  }
  const changedSessions = Array.from(changedSessionSet);
  const result = {applied: true, sessionsChanged, previousActive, changedSessions, workingAgentTransitionNotifications: 0};
  if (options.requestGeneration !== undefined) result.requestGeneration = options.requestGeneration;
  if (options.render !== false) renderAutoApproveStatusSurfaces(result);
  // Deliver after the status render. Rendering may rebuild a pane and its toast stack; inserting a
  // transition toast before that pass makes it disappear immediately even though classification ran.
  if (typeof reconcileWorkingAgentTransitionNotifications === 'function') {
    for (const session of changedSessions) {
      const state = autoApproveStates.get(session) || {target: session, enabled: false, last_action: 'off'};
      result.workingAgentTransitionNotifications += reconcileWorkingAgentTransitionNotifications(session, state);
    }
  }
  return result;
}

function reconcileTmuxWindowMetadataFromAgentWindows(session, payload = {}) {
  const info = transcriptMetadataState.payload.sessions?.[session];
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  const agentWindows = typeof agentWindowPayloadRows === 'function'
    ? agentWindowPayloadRows(payload.agent_windows)
    : [];
  if (!info || !agentWindows.length) return false;
  const paneWindows = new Set(panes.map(pane => tmuxWindowIndexKey(pane?.window)).filter(index => index !== null));
  const missing = agentWindows.filter(agent => {
    const index = tmuxWindowIndexKey(agent?.window_index ?? agent?.window);
    return index !== null && !paneWindows.has(index);
  });
  if (!missing.length) return false;
  const reconciledPanes = [...panes, ...missing.map(agent => {
    const window = tmuxWindowIndexKey(agent.window_index ?? agent.window);
    const name = String(agent.window_name || agent.kind || 'window').trim();
    const active = agent.current === true || agent.window_active === true;
    return {
      window,
      window_name: name,
      process_label: name,
      target: agent.pane_target || '',
      pane_id: agent.pane_target || '',
      active,
      window_active: active,
      pid: agent.pid || null,
      process_label_pid: agent.pid || null,
    };
  })].sort((left, right) => Number(left.window) - Number(right.window));
  setTranscriptMetadataPayload({
    ...transcriptMetadataState.payload,
    sessions: {
      ...(transcriptMetadataState.payload.sessions || {}),
      [session]: {
        ...info,
        panes: reconciledPanes,
        selected_pane: reconciledPanes.find(pane => pane.window_active === true) || info.selected_pane,
      },
    },
  });
  return true;
}

function autoApproveOwnerLabel(payload) {
  const owner = payload?.lock_owner || {};
  const pid = owner.pid ? `pid ${owner.pid}` : '';
  const root = owner.project_root || '';
  return [pid, root].filter(Boolean).join(' ') || structuredMessageText(payload, 'last_action', t('yolo.ownerFallback'));
}

function renderAutoApproveButtons(sessionNames = sessions) {
  const controlNodes = collectSessionControlNodes(sessionNames);
  for (const session of sessionNames) {
    const state = autoApproveStates.get(session) || {target: session, enabled: false, last_action: 'off'};
    renderAutoApproveButton(session, state, controlNodes.get(session));
  }
}

function renderAutoApproveButton(session, payload, controlNodes = null) {
  const nodes = controlNodes || collectSessionControlNodes([session]).get(session);
  const buttons = nodes.yoloButtons;
  const enabled = payload?.enabled === true;
  const locked = payload?.locked === true && !enabled;
  const working = sessionYoloIsWorking(session, payload);
  for (const button of buttons) {
    syncPressedButton(button, enabled);
    button.classList.toggle('inactive', !enabled && !locked);
    button.classList.toggle('locked', locked);
    button.classList.toggle('working', working);
    button.closest('.pane-tab')?.classList.remove('is-working');
    button.textContent = t('brand.marker');
    const actionText = structuredMessageText(payload, 'last_action');
    const action = actionText ? t('yolo.actionSuffix', {action: actionText}) : '';
    const readonly = readOnlyMode ? t('yolo.readonlySuffix') : '';
    const buttonLabel = enabled
      ? t('yolo.buttonOnForSession', {session: sessionLabel(session), action, readonly})
      : locked
        ? t('yolo.buttonOwnedBy', {owner: autoApproveOwnerLabel(payload)})
      : t('yolo.buttonOffForSession', {session: sessionLabel(session), readonly});
    button.setAttribute('aria-label', buttonLabel);
    button.title = buttonLabel;
  }
  updatePanelHeader(session, transcriptMetadataState.payload.sessions?.[session], nodes);
  updateTypingIndicator(session);
}

function tmuxSessionStreamLifecycleScope(scopes, session) {
  scopes.get(session)?.dispose('replaced');
  let scope = null;
  const token = tmuxSessionLifecycleToken(session);
  scope = createLifecycleScope({
    isCurrent: () => scopes.get(session) === scope && tmuxSessionLifecycleTokenIsCurrent(token),
    onDispose: () => {
      tmuxSessionLifecycleReleaseScope(token, scope);
      if (scopes.get(session) === scope) scopes.delete(session);
    },
  });
  tmuxSessionLifecycleOwnScope(token, scope);
  scopes.set(session, scope);
  return {scope, token};
}

function ownTmuxSessionStream(scope, token, source) {
  tmuxSessionLifecycleOwnSource(token?.name, source);
  return scope.replace('stream', source, value => {
    tmuxSessionLifecycleReleaseSource(token, value);
    value?.close?.();
  });
}

function stopTmuxSessionStreamScope(scopes, session, expectedSource = null) {
  const scope = scopes.get(session);
  if (!scope || (expectedSource && scope.value('stream') !== expectedSource)) return false;
  return scope.dispose('stopped');
}

function stopAllTmuxSessionStreamScopes(scopes, reason = 'stopped') {
  let stopped = 0;
  const cleanup = createLifecycleScope();
  for (const scope of [...scopes.values()].reverse()) {
    cleanup.replace(scope, scope, value => {
      if (value.dispose(reason)) stopped += 1;
    });
  }
  cleanup.dispose(reason);
  return stopped;
}

function tmuxSessionStreamSurfaceVisible(session, kind) {
  return document.visibilityState !== 'hidden' && itemIsActivePaneTab(session)
    && document.getElementById(`${kind}-pane-${session}`)?.classList.contains(CLS.active);
}

function startSummaryStream(session) {
  stopSummaryStream(session);
  if (!tmuxSessionStreamSurfaceVisible(session, 'summary')) return;
  const node = document.getElementById(summaryDomId(session));
  if (!node) return;
  delete node.dataset.localeTextKey;
  if (readOnlyMode) {
    node.textContent = t('transcript.adminRequired');
    statusErr(`${esc(t('transcript.adminStatus'))}`);
    return;
  }
  // Accumulate the raw streamed text and render it through the markdown pipeline
  // (coalesced to one render per frame) so the panel shows formatted markdown,
  // not raw `##`/`**`/backticks. The leading `[codex]` status lines render as
  // plain paragraphs, then the model's markdown summary renders properly.
  let raw = `${t('summary.stream.starting')}\n\n`;
  let renderScheduled = false;
  const {scope, token} = tmuxSessionStreamLifecycleScope(summaryLifecycleScopes, session);
  let source = null;
  const streamIsCurrent = () => source && scope.current() && scope.value('stream') === source;
  const renderSummary = () => {
    renderScheduled = false;
    if (!streamIsCurrent()) return;
    renderMarkdownPreviewInto(node, raw);
    node.scrollTop = node.scrollHeight;
  };
  const appendSummary = text => {
    if (!streamIsCurrent()) return;
    raw += text;
    if (!renderScheduled) {
      renderScheduled = true;
      requestAnimationFrame(renderSummary);
    }
  };
  const finishSummary = () => {
    // Terminal frames can arrive before the scheduled paint; retirement invalidates that callback.
    renderSummary();
    stopSummaryStream(session, source);
  };
  source = new EventSource(`/api/summary-stream?session=${encodeURIComponent(session)}&lookback=${60 * 60}`);
  ownTmuxSessionStream(scope, token, source);
  renderSummary();
  source.addEventListener('meta', event => {
    if (!streamIsCurrent()) return;
    const payload = safeJsonParse(event.data, null);
    if (!payload) return;
    const fallback = t(payload.fallback ? 'summary.stream.source.recentTail' : 'summary.stream.source.lastHour');
    const projectCount = Array.isArray(payload.projects) ? payload.projects.length : 0;
    appendSummary(`${t('summary.stream.summarizing', {source: fallback, focus: payload.focus_root || session})}\n`);
    if (payload.summary_model) {
      appendSummary(`${t('summary.stream.model', {
        model: payload.summary_model,
        effort: payload.summary_effort || t('summary.stream.effortDefault'),
      })}\n`);
    }
    appendSummary(`${tPlural('summary.stream.projectInventory', projectCount)}\n\n`);
  });
  source.addEventListener('log', event => {
    if (!streamIsCurrent()) return;
    const payload = safeJsonParse(event.data, null);
    if (payload?.text) appendSummary(`${t('summary.stream.log', {text: payload.text})}\n`);
  });
  source.addEventListener('delta', event => {
    if (!streamIsCurrent()) return;
    const payload = safeJsonParse(event.data, null);
    if (payload?.text) appendSummary(payload.text);
  });
  source.addEventListener('summary_error', event => {
    if (!streamIsCurrent()) return;
    // A bad frame must still tear the stream down (this is the error path); guard the read but always stop
    // — an unguarded JSON.parse throw here would leak the EventSource.
    const payload = safeJsonParse(event.data, null);
    appendSummary(`\n${t('summary.stream.error', {error: userMessageText(payload, t('summary.stream.failed'))})}\n`);
    finishSummary();
  });
  source.addEventListener('done', event => {
    if (!streamIsCurrent()) return;
    const payload = safeJsonParse(event.data, null);
    if (payload?.return_code && payload.return_code !== 0) {
      appendSummary(`\n${t('summary.stream.exited', {code: payload.return_code})}\n`);
    }
    finishSummary();
  });
  source.onerror = () => {
    if (!streamIsCurrent()) return;
    appendSummary(`\n${t('terminal.summary.streamDisconnected')}\n`);
    finishSummary();
  };
}

function stopSummaryStream(session, expectedSource = null) {
  stopTmuxSessionStreamScope(summaryLifecycleScopes, session, expectedSource);
}

function reloadIsSafe() {
  // Don't yank the page out from under unsaved work or active typing.
  for (const file of fileState.values()) {
    if (file?.dirty) return false;
  }
  const active = document.activeElement;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return false;
  return true;
}

let selfUpdateAvailableTarget = '';
const selfUpdateReloadState = {
  pending: false,
  target: '',
  oldInstanceId: '',
  jobId: '',
  generation: 0,
  attempts: 0,
  timer: null,
  deferredToastShown: false,
};
const selfUpdateReloadPollMs = 1501;
const selfUpdateReloadMaxAttempts = 120;

function dismissToastNode(node) {
  if (!node) return;
  const alertId = Number(node.dataset?.alertId || 0);
  if (alertId) removeAttentionAlert(alertId);
  else node.remove?.();
}

function dismissUpdateAvailableToasts(ownerToast = null) {
  const toasts = new Set();
  if (ownerToast) toasts.add(ownerToast);
  for (const node of document.querySelectorAll?.('.toast-update-available') || []) {
    toasts.add(node);
  }
  for (const node of toasts) dismissToastNode(node);
}

function hideUpdateBadge() {
  const badge = document.querySelector('[data-update-badge]');
  if (!badge) return;
  badge.hidden = true;
  delete badge.dataset.updateTarget;
  renderUpdateBadgeChrome();
}

function renderUpdateBadgeChrome() {
  const badge = document.querySelector('[data-update-badge]');
  if (!badge) return;
  const target = String(badge.dataset.updateTarget || selfUpdateAvailableTarget || '').trim();
  badge.textContent = t('update.badgeLabel');
  badge.setAttribute('aria-label', t('update.badgeAria'));
  badge.title = badge.hidden
    ? t('update.badgeTitle')
    : (badge.dataset.updateBuildState === 'ready'
      ? t('update.badgeAvailable', {target: target ? ` (${target})` : ''})
      : `${t('update.availableBody', {target: target ? ` (${target})` : ''})} ${updateBuildStatusText(badge.dataset.updateBuildState, badge.dataset.updateBuildError)}`);
}

function markSelfUpdateReloadPending(target = '') {
  selfUpdateReloadState.pending = true;
  selfUpdateReloadState.target = String(target || selfUpdateReloadState.target || '').trim();
  selfUpdateReloadState.attempts = 0;
  selfUpdateReloadState.deferredToastShown = false;
  if (selfUpdateReloadState.target) serverVersionReloadHandled = selfUpdateReloadState.target;
  document.getElementById('serverUpdateBanner')?.remove();
}

function selfUpdateOwnsServerVersion(serverVersion) {
  if (!selfUpdateReloadState.pending) return false;
  if (!selfUpdateReloadState.target || serverVersion === selfUpdateReloadState.target) {
    if (serverVersion) serverVersionReloadHandled = serverVersion;
    return true;
  }
  return false;
}

function selfUpdateReloadDeferredReason() {
  for (const file of fileState.values()) {
    if (file?.dirty) return t('update.defer.unsavedEdits');
  }
  const active = document.activeElement;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
    return t('update.defer.activeTyping');
  }
  return t('update.defer.currentActivity');
}

function showSelfUpdateReloadDeferredToast() {
  if (selfUpdateReloadState.deferredToastShown) return;
  selfUpdateReloadState.deferredToastShown = true;
  emitNotification('update', {
    title: t('update.softwareTitle'),
    lines: [t('update.reloadDeferred', {reason: selfUpdateReloadDeferredReason()})],
    className: 'attention-alert toast toast-update', coalesceKey: 'self-update-reload-deferred',
  });
}

function maybeReloadAfterSelfUpdate() {
  if (!selfUpdateReloadState.pending) return false;
  if (reloadIsSafe()) {
    location.reload();
    return true;
  }
  showSelfUpdateReloadDeferredToast();
  scheduleSelfUpdateReloadPoll();
  return false;
}

function scheduleSelfUpdateReloadPoll(delayMs = selfUpdateReloadPollMs) {
  if (!selfUpdateReloadState.pending) return;
  if (selfUpdateReloadState.timer) clearTimeout(selfUpdateReloadState.timer);
  selfUpdateReloadState.timer = window.setTimeout(() => {
    selfUpdateReloadState.timer = null;
    pollSelfUpdateReload();
  }, delayMs);
}

async function pollSelfUpdateReload() {
  if (!selfUpdateReloadState.pending) return false;
  const generation = selfUpdateReloadState.generation;
  const current = () => selfUpdateReloadState.pending && generation === selfUpdateReloadState.generation;
  let complete = false;
  selfUpdateReloadState.attempts += 1;
  try {
    const job = await apiFetchJson(`/api/self-update/status?check=${Date.now()}`, {cache: 'no-store'});
    if (!current()) return false;
    const matching = job?.job?.id === selfUpdateReloadState.jobId && Boolean(selfUpdateReloadState.jobId);
    complete = matching && job.job.state === 'complete' && job.job.target_version === selfUpdateReloadState.target;
    if (matching && ['preparing', 'activating', 'restarting'].includes(job.job.state)) {
      emitNotification('update', {title: t('update.installing'), lines: [job.job.progress], coalesceKey: 'self-update-result'});
    }
    if (matching && job.job.state === 'failed') {
      selfUpdateReloadState.pending = false;
      selfUpdateReloadState.jobId = '';
      emitNotification('update', {
        title: t('update.failed'),
        lines: [userMessageText(job.job, t('update.seeServerLogs'))],
        coalesceKey: 'self-update-result',
      });
      return false;
    }
  } catch (_error) {
    // Keep checking the server while its update job is becoming available.
  }
  if (!current()) return false;
  try {
    const ping = await apiFetchJson(`/api/ping?selfUpdate=${Date.now()}`, {cache: 'no-store'});
    if (!current()) return false;
    if (!complete || !ping?.version || (selfUpdateReloadState.target && ping.version !== selfUpdateReloadState.target) || !ping.instance_id || ping.instance_id === selfUpdateReloadState.oldInstanceId) {
      // The previous listener may still answer after a failed restart. Keep the
      // bounded timeout path below active for reachable but stale instances too.
    } else {
      return maybeReloadAfterSelfUpdate();
    }
  } catch (_error) {
    // The old process may already be gone. Keep polling until the replacement server answers.
  }
  if (!current()) return false;
  if (selfUpdateReloadState.attempts >= selfUpdateReloadMaxAttempts) {
    selfUpdateReloadState.pending = false;
    emitNotification('update', {title: t('update.softwareTitle'), lines: [t('update.restartTimeout')], actions: [updateActionButton(t('update.checkRestart'), () => startSelfUpdateReloadPolling(selfUpdateReloadState.target, selfUpdateReloadState.oldInstanceId, selfUpdateReloadState.jobId))], coalesceKey: 'self-update-timeout'});
    return false;
  }
  scheduleSelfUpdateReloadPoll();
  return false;
}

function startSelfUpdateReloadPolling(target = '', oldInstanceId = '', jobId = '') {
  selfUpdateReloadState.generation = (selfUpdateReloadState.generation || 0) + 1;
  selfUpdateReloadState.jobId = String(jobId);
  markSelfUpdateReloadPending(target);
  selfUpdateReloadState.oldInstanceId = String(oldInstanceId || '');
  scheduleSelfUpdateReloadPoll(0);
}

function showServerUpdateBanner(version) {
  let banner = document.getElementById('serverUpdateBanner');
  if (banner && banner.parentElement) {
    banner.dataset.version = version;
    return;
  }
  banner = [...(document.body?.children || [])].find(node => node?.id === 'serverUpdateBanner') || null;
  if (banner) {
    banner.dataset.version = version;
    return;
  }
  banner = document.createElement('div');
  banner.id = 'serverUpdateBanner';
  banner.className = 'server-update-banner';
  banner.dataset.version = version;
  const msg = document.createElement('span');
  msg.className = 'server-update-banner-msg';
  msg.textContent = t('update.available');
  const reload = makeButton({className: 'server-update-banner-reload', label: t('common.reload'), onClick: () => location.reload()});
  const dismiss = makeButton({
    className: 'server-update-banner-dismiss',
    label: t('update.dismiss'),
    ariaLabel: t('update.dismiss'),
    onClick: () => banner.remove(),
  });
  const actions = document.createElement('div');
  actions.className = 'toast-control-row server-update-banner-actions';
  actions.append(reload, dismiss);
  banner.append(msg, actions);
  document.body.appendChild(banner);
}

function maybeHandleServerVersionChange(serverVersion, serverClientRevision = '') {
  // The boot version/revision only update on page load; this lets a long-lived
  // client learn that the running server no longer matches the bundle that booted this tab.
  const normalizedServerVersion = String(serverVersion || '');
  const bootVersion = String(bootstrap.version || '');
  const versionChanged = normalizedServerVersion && normalizedServerVersion !== bootVersion;
  const versionReloadAllowed = versionChanged && updateNotificationAllowsVersion(bootVersion, normalizedServerVersion);
  const bootClientRevision = String(bootstrap.clientRevision || '');
  const normalizedClientRevision = String(serverClientRevision || '');
  const reloadNotificationsEnabled = normalizeUpdateNotificationLevel(updateNotificationLevelSetting()) !== 'none';
  const clientRevisionChanged = reloadNotificationsEnabled && normalizedClientRevision && bootClientRevision && normalizedClientRevision !== bootClientRevision;
  if (!versionReloadAllowed && !clientRevisionChanged) return;
  if (versionReloadAllowed && selfUpdateOwnsServerVersion(normalizedServerVersion)) return;
  const reloadKey = versionReloadAllowed ? `version:${normalizedServerVersion}` : `client:${normalizedClientRevision}`;
  if (serverVersionReloadHandled === reloadKey) return;
  serverVersionReloadHandled = reloadKey;
  if (boolSetting('general.reload_on_update_auto', false) && reloadIsSafe()) {
    location.reload();
    return;
  }
  showServerUpdateBanner(versionReloadAllowed ? normalizedServerVersion : reloadKey);
}

async function applySessionMetadataPayload(payload, options = {}) {
  // Validate BEFORE adopting anything. A malformed or superseded response must be rejected while it
  // still cannot touch shared identity: a late reply from the server that was just replaced would
  // otherwise flip the epoch back after the replacement's bytes had already landed.
  if (!payload || typeof payload !== 'object') return finalizeSessionMetadataOutcome(false, 'malformed_payload', payload);
  const requestIsCurrent = typeof options.requestIsCurrentPayload === 'function'
    ? () => options.requestIsCurrentPayload(payload)
    : (typeof options.requestIsCurrent === 'function' ? options.requestIsCurrent : () => true);
  if (!requestIsCurrent()) {
    // A superseded response still carries a true fact about the SERVER's build queue: which build
    // will observe the request that produced it. That fact is not about whether THIS client request
    // is still current, so discarding it with the payload is what left a forced read awaiting build
    // zero -- a target every payload already satisfies -- whenever its apply lost the race against a
    // concurrent refresh or a `transcripts_changed` push. Recording it here is safe without the
    // epoch adoption above, because the recorder refuses an identity from any other epoch and never
    // lowers the number.
    noteSessionMetadataPendingIdentity(payload);
    return finalizeSessionMetadataOutcome(false, 'superseded_request', payload);
  }
  const epochChanged = adoptServerEpoch(sessionMetadataPayloadIdentity(payload)?.epoch);
  if (epochChanged && typeof options.onServerEpochAdopted === 'function') options.onServerEpochAdopted();
  const incomingIdentity = sessionMetadataPayloadIdentity(payload);
  if (incomingIdentity?.epoch === transcriptMetadataState.epoch && payload.status !== 'refreshing'
      && incomingIdentity.generation < Math.max(transcriptMetadataState.generation, transcriptMetadataState.mutationGeneration)) {
    return finalizeSessionMetadataOutcome(false, 'older_metadata_generation', payload);
  }
  const payloadTopologyGeneration = Number(payload?.topology_generation || 0);
  if (Object.prototype.hasOwnProperty.call(payload, 'topology_generation')
      && Number.isSafeInteger(payloadTopologyGeneration)
      && !tmuxTopologyPayloadIsCurrent(payload, payload.status === 'refreshing' ? null : payload.session_order)) {
    return finalizeSessionMetadataOutcome(false, 'older_topology_generation', payload, {
      payloadTopologyGeneration,
      currentTopologyGeneration: tmuxTopologyGeneration,
    });
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'topology_generation')
      && Number.isSafeInteger(payloadTopologyGeneration)
      && payloadTopologyGeneration >= transcriptMetadataState.rosterGeneration) {
    transcriptMetadataState.rosterGeneration = payloadTopologyGeneration;
  }
  noteSessionMetadataPendingIdentity(payload);
  if (payload.status === 'refreshing') {
    return finalizeSessionMetadataOutcome(false, 'refreshing', payload, {
      topologyGeneration: payloadTopologyGeneration,
    });
  }
  const filteredSessions = Object.fromEntries(
    Object.entries(payload.sessions || {}).filter(([session]) => tmuxSessionLifecycleAllowsTopologySession(session)),
  );
  const filteredOrder = Array.isArray(payload.session_order)
    ? payload.session_order.filter(tmuxSessionLifecycleAllowsTopologySession)
    : payload.session_order;
  // A payload from a different server process shares NO baseline with the one on screen. Both the
  // preserved lightweight metadata and `work_graph.generation` are process-local, so merging the
  // previous epoch's graph into this payload would relabel a dead server's data as the new
  // server's, and comparing their generations would refuse the new server's builds outright.
  const priorPayload = epochChanged ? {} : transcriptMetadataState.payload;
  const nextPayload = transcriptPayloadWithTmuxWindowOverrides({...payload, sessions: filteredSessions, session_order: filteredOrder}, priorPayload);
  const currentSessions = priorPayload?.sessions || {};
  const payloadIdentity = sessionMetadataPayloadIdentity(payload);
  const newerMetadataBuild = payloadIdentity?.epoch === transcriptMetadataState.epoch
    && payloadIdentity.generation > transcriptMetadataState.generation;
  for (const [session, nextInfo] of Object.entries(nextPayload?.sessions || {})) {
    const nextGeneration = Number(nextInfo?.work_graph?.generation || 0);
    const currentGeneration = Number(currentSessions?.[session]?.work_graph?.generation || 0);
    if (!newerMetadataBuild && nextGeneration > 0 && currentGeneration > nextGeneration) {
      return finalizeSessionMetadataOutcome(false, 'older_work_graph_generation', payload, {session});
    }
  }
  if (!epochChanged) applyTmuxRosterRenames(payload.renames, filteredOrder);
  setTranscriptMetadataPayload(nextPayload, {invalidateRequest: options.source !== 'request'});
  adoptTopologyGeneration(payload);
  // Metadata can arrive after the more-frequent auto-approve poll. Keep every agent window that
  // poll already proved exists, so a late or missed tmux window event cannot make buttons vanish
  // until the next poll repairs the client model.
  for (const session of Object.keys(transcriptMetadataState.payload.sessions || {})) {
    reconcileTmuxWindowMetadataFromAgentWindows(session, autoApproveStates.get(session));
  }
  transcriptMetadataState.loaded = true;
  transcriptMetadataState.error = null;
  if (typeof warmTabberDataOnLaunch === 'function') warmTabberDataOnLaunch();
  maybeHandleServerVersionChange(transcriptMetadataState.payload.server_version, transcriptMetadataState.payload.client_revision);
  applyAgentAvailabilityPayload(transcriptMetadataState.payload);
  updateMetadataBadgePulses(transcriptMetadataState.payload);
  const previousActive = activeSessions.slice();
  const sessionsChanged = updateSessionList(transcriptMetadataState.payload.session_order || []);
  finalizeSessionMetadataOutcome(true, 'applied', payload);
  // SSE enrichment can advance the roster after Tabber's one-time launch
  // warmup. Repaint from the accepted model even when activity polling is held.
  if (typeof scheduleTabberTreeLayoutStateSync === 'function') scheduleTabberTreeLayoutStateSync({refreshTree: true});
  // The payload is committed before the slower auto-status refresh. Refresh only the cached rows
  // now so an open Tabs menu reflects this accepted metadata generation without waiting for that
  // unrelated request or losing the render tail to a newer refresh.
  if (typeof refreshOpenTabsMenuRows === 'function') refreshOpenTabsMenuRows();
  if (options.refreshAuto !== false) {
    await loadAutoStatuses();
  }
  // The payload is already committed above; only the render tail is abandoned here, so the applied
  // generation stands and the reason says which half stopped.
  if (!requestIsCurrent()) return finalizeSessionMetadataOutcome(false, 'committed_render_superseded', payload, {committed: true});
  transcriptMetadataState.loading = false;
  if (sessionsChanged) renderPanels(previousActive);
  if (sessionsChanged) renderSessionButtons();
  else updateTopbarActivityStatus();
  renderInfoPanel();
  renderYoagentPanel();
  if (options.refreshActivity !== false) refreshActivitySummary({silent: true});
  for (const session of activeSessions.filter(isTmuxSession)) {
    const preview = document.getElementById(transcriptDomId(session));
    const info = transcriptMetadataState.payload.sessions?.[session];
    const agent = info?.agents?.find(item => item.transcript) || info?.agents?.[0];
    updatePanelHeader(session, info);
    renderSummaryContext(session, info, agent);
    if (!preview) continue;
    if (agent?.transcript) {
      updateTranscriptPathRow(session, agent.transcript);
      if (options.refreshContext === false) continue;
      if (typeof transcriptPreviewPaneIsActive === 'function' && !transcriptPreviewPaneIsActive(session)) continue;
      clearTranscriptContextLoadError(preview);
      preview.textContent = `${t('transcript.meta', {sessionId: agent.session_id || '', status: agent.status || ''})}\n\n${t('transcript.loadingRecentContext')}`;
      refreshTranscriptPreview(session, preview, {preserveScroll: false});
    } else {
      relocalizeTranscriptPanelStatus(session);
    }
  }
  // Metadata owners above refresh content; shell labels must not reconfigure every live editor/terminal.
  renderPaneTabStrips({deferDuringTerminalActivation: true, renderAttached: false});
  scheduleFileExplorerActiveTabSync();
  if (typeof syncServerWatchRoots === 'function') syncServerWatchRoots();
  trackSessionStateChanges();
  refreshOpenEventLogs();
  return true;
}

function applyTranscriptsPayload(payload, options = {}) {
  return applySessionMetadataPayload(payload, options);
}

async function fetchAndApplySessionMetadata(fetchPayload, applyPayload) {
  let payload;
  try {
    payload = await fetchPayload();
  } catch (error) {
    return {ok: false, stage: 'fetch', error};
  }
  try {
    await applyPayload(payload);
  } catch (error) {
    return {ok: false, stage: 'apply', error};
  }
  return {ok: true, payload};
}

function transcriptMetadataLoadErrorSnapshot(error, stage = 'fetch') {
  const normalizedStage = stage === 'apply' ? 'apply' : 'fetch';
  const fallback = normalizedStage === 'fetch'
    ? {key: 'transcript.lookupFailed', params: {}, fallback: ''}
    : {key: '', params: {}, fallback: String(error?.message || error || '')};
  return {...userMessageSnapshot(error, fallback), stage: normalizedStage};
}

function tmuxRosterEventOrder(payload) {
  const raw = Array.isArray(payload?.session_order)
    ? payload.session_order
    : (Array.isArray(payload?.sessions) ? payload.sessions : payload?.roster);
  return normalizedSessionOrder(raw);
}

function tmuxRosterEventGeneration(payload) {
  const raw = payload?.roster_generation ?? payload?.topology_generation ?? payload?.generation;
  return Number.isSafeInteger(Number(raw)) && Number(raw) >= 0 ? Number(raw) : 0;
}

function validTmuxRosterRenames(renames, nextOrder) {
  if (!Array.isArray(renames) || !Array.isArray(nextOrder)) return [];
  return renames.filter(rename => {
    const oldSession = String(rename?.old_session || '').trim();
    const newSession = String(rename?.new_session || '').trim();
    const oldSessionIdentity = String(rename?.old_session_identity || '').trim();
    const currentOldIdentity = transcriptMetadataState.payload?.sessions?.[oldSession]?.session_identity;
    return oldSession && newSession && oldSession !== newSession
      && nextOrder.includes(newSession) && sessions.includes(oldSession)
      && (!nextOrder.includes(oldSession) || (oldSessionIdentity && currentOldIdentity === oldSessionIdentity));
  });
}

function applyTmuxRosterRenames(renames, nextOrder) {
  const validRenames = validTmuxRosterRenames(renames, nextOrder);
  if (validRenames.length && typeof replaceTmuxSessionsInClient === 'function') {
    const replacements = new Map(validRenames.map(rename => [String(rename.old_session).trim(), String(rename.new_session).trim()]));
    replaceTmuxSessionsInClient(replacements, nextOrder, {authoritativeRoster: true});
  }
  return validRenames;
}

function applyTmuxRosterPayload(payload, envelope = {}) {
  if (!payload || typeof payload !== 'object') return false;
  const eventEpoch = String(payload.server_epoch || payload.epoch || envelope.epoch || '');
  if (!eventEpoch) return false;
  if (transcriptMetadataState.epoch && transcriptMetadataState.epoch !== eventEpoch) return false;
  const nextOrder = tmuxRosterEventOrder(payload);
  const generation = tmuxRosterEventGeneration(payload);
  if (!nextOrder || !tmuxTopologyPayloadIsCurrent({...payload, topology_generation: generation}, nextOrder)) return false;
  adoptServerEpoch(eventEpoch);
  const priorPayload = transcriptMetadataState.payload && typeof transcriptMetadataState.payload === 'object'
    ? transcriptMetadataState.payload
    : {};
  const validRenames = applyTmuxRosterRenames(payload.renames, nextOrder);
  const replacements = new Map(validRenames.map(rename => [String(rename.old_session).trim(), String(rename.new_session).trim()]));
  const metadataSessions = Object.fromEntries(Object.entries(priorPayload.sessions || {})
    .map(([session, metadata]) => [replacements.get(session) || session, metadata])
    .filter(([session]) => nextOrder.includes(session)));
  setTranscriptMetadataPayload({
    ...priorPayload,
    sessions: metadataSessions,
    session_order: nextOrder,
    topology_generation: generation,
  });
  transcriptMetadataState.rosterGeneration = generation;
  adoptTopologyGeneration({topology_generation: generation});
  const previousActive = activeSessions.slice();
  const sessionsChanged = updateSessionList(nextOrder);
  if (sessionsChanged) {
    updateDocumentTitle();
    renderSessionButtons();
  }
  renderPanels(previousActive);
  if ((sessionsChanged || validRenames.length) && typeof refreshTabberPanels === 'function') refreshTabberPanels();
  if (typeof refreshOpenTabsMenuRows === 'function') refreshOpenTabsMenuRows();
  return true;
}

function noteForcedSessionMetadataSettleOutcome(reason, target, details = {}) {
  const previousApply = transcriptMetadataState.lastApply;
  transcriptMetadataState.lastApply = {
    ...(previousApply || {}),
    applied: false,
    reason,
    epoch: transcriptMetadataState.epoch,
    awaitedGeneration: Number(target || 0),
    appliedGeneration: Number(transcriptMetadataState.generation || 0),
    at: Date.now(),
    previousApplyReason: String(previousApply?.reason || ''),
    previousApplyPayloadGeneration: Number(previousApply?.payloadGeneration || 0),
    ...details,
  };
  // The diagnostic record stays -- it is what a Debug pane reads -- but the verdict is also
  // RETURNED, because the caller that forced this refresh is the only code that can decide what a
  // non-convergence means for the thing it just did.
  return sessionMetadataResult(false, reason, {awaitedGeneration: Number(target || 0), ...details});
}

async function settleForcedSessionMetadata(target) {
  // The server answers a forced read from its cache -- the bytes always predate the request -- and
  // names the generation of the build that will observe it. That build is announced on the
  // `transcripts` client-event channel, which a client only receives while it demands that channel,
  // so a forced refresh cannot rely on the push to complete. Converge on the named generation with
  // bounded cache reads, and record a machine-readable reason when it does not arrive.
  //
  // Convergence is a property of the model, not of one request: the applied generation is shared
  // state, so a later refresh superseding this one still moves this one forward. The TARGET is not
  // shared -- it is captured from this request's own response and never re-read -- because a
  // concurrent force or an epoch adoption can change what the shared pending number means.
  //
  // Two things genuinely invalidate the work. A tmux topology mutation, because a payload built
  // before it may still name a session this client has since created or killed. And a server epoch
  // change, because the generation being awaited belongs to a process that is gone: the replacement
  // restarts at zero, so waiting for "50" against it would either never end or -- before the epoch
  // was part of the identity -- end instantly against a build that predates the request.
  // A force that was handed no build identity is a protocol failure, never a normal outcome: the
  // caller asked for a build that observes its mutation and the responder named none. It stays an
  // error case so that a server -- or a fixture -- that stops speaking the contract is caught here
  // rather than quietly turning every forced refresh into a no-op.
  if (!target) return sessionMetadataResult(false, 'forced_no_pending_identity');
  const topologyEpoch = tmuxTopologyEpoch;
  const topologyIsCurrent = () => topologyEpoch === tmuxTopologyEpoch;
  const serverIsCurrent = () => target.epoch === transcriptMetadataState.epoch;
  const requestIsCurrent = () => topologyIsCurrent() && serverIsCurrent();
  // Preserve the target as shared diagnostic state even when the response that named it loses a
  // render race. The forced caller and the failure record must report the same generation the server
  // promised, not a later transient payload's zero pending field.
  if (serverIsCurrent() && target.generation > transcriptMetadataState.pendingGeneration) {
    transcriptMetadataState.pendingGeneration = target.generation;
  }
  const settleGround = () => (serverIsCurrent() ? 'forced_settle_topology_changed' : 'forced_settle_epoch_changed');
  const deadline = Date.now() + forcedSessionMetadataSettleTimeoutMs;
  // The ground is checked BEFORE the applied generation on every pass, because a replacement
  // server's counter is an unrelated sequence: reading "generation >= 50" against it and calling
  // that convergence is the exact false success this loop exists to prevent.
  while (true) {
    if (!requestIsCurrent()) return noteForcedSessionMetadataSettleOutcome(settleGround(), target.generation);
    if (Number(transcriptMetadataState.generation || 0) >= target.generation) {
      return sessionMetadataResult(true, 'converged', {requested: target, applied: {epoch: transcriptMetadataState.epoch, generation: Number(transcriptMetadataState.generation || 0)}});
    }
    if (Date.now() >= deadline) return noteForcedSessionMetadataSettleOutcome('forced_generation_never_arrived', target.generation);
    await new Promise(resolve => setTimeout(resolve, forcedSessionMetadataSettlePollMs));
    if (!requestIsCurrent()) return noteForcedSessionMetadataSettleOutcome(settleGround(), target.generation);
    // An unforced read is a pure cache hit server-side: it never starts work, it only reveals
    // whether the build this request already asked for has committed. A read that fails is an
    // outcome of the convergence, never of the caller's own work: the caller may be a session
    // mutation that has already committed, and throwing here would roll it back.
    //
    // A payload from a replacement server is valid to render -- refusing it would leave the pane on
    // bytes from a dead process -- but a delayed response from the server that was replaced is not.
    const fetchEpochGeneration = clientEventTransportState.epochGeneration;
    const fetchServerEpoch = clientEventTransportState.resourceEpoch;
    try {
      const payload = await apiFetchJson('/api/session-metadata');
      const payloadEpoch = sessionMetadataPayloadIdentity(payload)?.epoch || '';
      const responseIsCurrent = () => topologyIsCurrent()
        && (fetchEpochGeneration === clientEventTransportState.epochGeneration
          || (payloadEpoch && payloadEpoch !== fetchServerEpoch && payloadEpoch === clientEventTransportState.resourceEpoch));
      await applySessionMetadataPayload(payload, {
        refreshAuto: false,
        refreshActivity: false,
        refreshContext: false,
        source: 'request',
        requestIsCurrent: responseIsCurrent,
      });
    } catch (error) {
      return noteForcedSessionMetadataSettleOutcome('forced_settle_read_failed', target.generation, {
        cause: userMessageText(error, String(error?.message || error || '')),
      });
    }
  }
}

async function refreshSessionMetadata(options = {}) {
  if (transcriptMetadataState.request && options.force !== true) return transcriptMetadataState.request;
  const guardIsCurrent = transcriptMetadataState.guard.begin();
  const topologyEpoch = tmuxTopologyEpoch;
  let serverEpochGeneration = clientEventTransportState.epochGeneration;
  const requestIsCurrent = () => guardIsCurrent()
    && topologyEpoch === tmuxTopologyEpoch
    && serverEpochGeneration === clientEventTransportState.epochGeneration;
  const onServerEpochAdopted = () => {
    serverEpochGeneration = clientEventTransportState.epochGeneration;
  };
  transcriptMetadataState.loading = true;
  transcriptMetadataState.error = null;
  syncTranscriptMetaLoadingUi();
  renderInfoPanel();
  const request = (async () => {
    try {
      const params = new URLSearchParams();
      if (options.force === true) params.set('force', '1');
      const suffix = params.toString();
      const result = await fetchAndApplySessionMetadata(
        () => apiFetchJson(`/api/session-metadata${suffix ? `?${suffix}` : ''}`),
        payload => applySessionMetadataPayload(payload, {
          refreshAuto: options.refreshAuto !== false,
          refreshContext: true,
          refreshActivity: options.refreshActivity !== false,
          source: 'request',
          // Opening the client-event stream adopts this same server epoch while the metadata
          // request is in flight. Its epochGeneration counter is newer by the time the response
          // arrives, but the payload is still current; only a different epoch is stale.
          requestIsCurrentPayload: payload => {
            const payloadEpoch = sessionMetadataPayloadIdentity(payload)?.epoch || '';
            return requestIsCurrent()
              || (topologyEpoch === tmuxTopologyEpoch
                && payloadEpoch !== ''
                && payloadEpoch === clientEventTransportState.resourceEpoch);
          },
          onServerEpochAdopted,
        }),
      );
      if (!result.ok && requestIsCurrent()) {
        transcriptMetadataState.error = transcriptMetadataLoadErrorSnapshot(result.error, result.stage);
        if (!statsOnlyBootEnabled()) console.error(`session metadata ${result.stage} failed`, result.error);
        for (const session of activeSessions.filter(isTmuxSession)) {
          renderTranscriptMetadataLoadError(session);
        }
      }
      // Every exit reports a typed outcome. A forced refresh that never observed the generation it
      // was promised used to resolve exactly like one that did, so the only way to tell a converged
      // post-mutation refresh from a timed-out one was to read `lastApply` by hand.
      if (!result.ok) {
        return sessionMetadataResult(false, requestIsCurrent() ? `${result.stage}_failed` : 'superseded_request', {
          stage: result.stage,
          cause: userMessageText(result.error, String(result.error?.message || result.error || '')),
        });
      }
      // The target comes from THIS response, captured before any other refresh can move shared
      // state. A response that named no build to wait for cannot be settled against: the force is
      // reported as unsatisfiable rather than resolved against bytes that predate the request.
      if (options.force === true) return await settleForcedSessionMetadata(forcedSessionMetadataTarget(result.payload));
      return sessionMetadataResult(transcriptMetadataState.lastApply?.applied === true, transcriptMetadataState.lastApply?.reason || 'applied');
    } finally {
      if (transcriptMetadataState.request === request) {
        transcriptMetadataState.loading = false;
        transcriptMetadataState.request = null;
        syncTranscriptMetaLoadingUi();
        renderInfoPanel();
      }
    }
  })();
  transcriptMetadataState.request = request;
  return request;
}

function refreshSessionMetadataAfterCurrent(options = {}) {
  const current = transcriptMetadataState.request;
  if (!current) return refreshSessionMetadata(options);
  const queued = transcriptMetadataState.queuedRefresh;
  if (queued?.afterRequest === current) return queued.promise;
  const promise = current.then(
    () => refreshSessionMetadata(options),
    () => refreshSessionMetadata(options),
  );
  const record = {afterRequest: current, promise};
  transcriptMetadataState.queuedRefresh = record;
  const clear = () => {
    if (transcriptMetadataState.queuedRefresh === record) transcriptMetadataState.queuedRefresh = null;
  };
  promise.then(clear, clear);
  return promise;
}

async function refreshTranscripts(options = {}) {
  return refreshSessionMetadata(options);
}

let paneInfoBarResizeObserver = null;
const PANE_INFO_BAR_SCROLL_START_HOLD_SECONDS = 3;
const PANE_INFO_BAR_SCROLL_END_HOLD_SECONDS = 2;

function paneInfoBarScrollDurationSeconds(distancePx) {
  const distance = Math.max(0, Number(distancePx) || 0);
  return Math.min(90, Math.max(12, distance / 22));
}

function paneInfoBarScrollTiming(distancePx) {
  const travelSeconds = paneInfoBarScrollDurationSeconds(distancePx);
  const totalSeconds = PANE_INFO_BAR_SCROLL_START_HOLD_SECONDS + travelSeconds + PANE_INFO_BAR_SCROLL_END_HOLD_SECONDS;
  const startPercent = (PANE_INFO_BAR_SCROLL_START_HOLD_SECONDS / totalSeconds) * 100;
  const endPercent = ((PANE_INFO_BAR_SCROLL_START_HOLD_SECONDS + travelSeconds) / totalSeconds) * 100;
  return {
    totalSeconds,
    timing: `linear(0 0%, 0 ${startPercent.toFixed(2)}%, 1 ${endPercent.toFixed(2)}%, 1 100%)`,
  };
}

function paneInfoBarMetaNodes(root = document) {
  if (!root) return [];
  const nodes = [];
  if (root.matches?.('.pane-info-bar-meta')) nodes.push(root);
  if (typeof root.querySelectorAll === 'function') nodes.push(...root.querySelectorAll('.pane-info-bar-meta'));
  return [...new Set(nodes)];
}

function observePaneInfoBarResizeTarget(target) {
  if (!target || !paneInfoBarResizeObserver) return;
  if (target._paneInfoBarResizeObserved === true) return;
  target._paneInfoBarResizeObserved = true;
  paneInfoBarResizeObserver.observe(target);
}

function ensurePaneInfoBarResizeObserver(meta, viewport = null, text = null) {
  if (!meta || typeof window === 'undefined' || typeof window.ResizeObserver !== 'function') return;
  if (!paneInfoBarResizeObserver) {
    paneInfoBarResizeObserver = new ResizeObserver(entries => {
      for (const entry of entries || []) schedulePaneInfoBarMetaOverflowSync(entry?.target?.closest?.('.pane-info-bar') || entry?.target || document);
    });
  }
  observePaneInfoBarResizeTarget(meta);
  const bar = meta.closest?.('.pane-info-bar');
  observePaneInfoBarResizeTarget(bar);
  observePaneInfoBarResizeTarget(viewport);
  observePaneInfoBarResizeTarget(text);
}

function syncPaneInfoBarMetaOverflow(root = document) {
  for (const meta of paneInfoBarMetaNodes(root)) {
    const viewport = meta.querySelector?.('.pane-info-bar-scroll-viewport');
    const text = viewport?.querySelector?.('.pane-info-bar-scroll-text');
    ensurePaneInfoBarResizeObserver(meta, viewport, text);
    if (!viewport || !text) {
      meta.classList?.remove?.('pane-info-bar-meta-overflow');
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-distance');
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-offset');
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-duration');
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-timing');
      continue;
    }
    const viewportWidth = Number(viewport.clientWidth || viewport.getBoundingClientRect?.().width || 0);
    const textWidth = Number(text.scrollWidth || text.getBoundingClientRect?.().width || 0);
    const distance = Math.max(0, Math.ceil(textWidth - viewportWidth));
    const overflowing = distance > 1;
    meta.classList?.toggle?.('pane-info-bar-meta-overflow', overflowing);
    if (overflowing) {
      const previousDistance = Number.parseFloat(meta.style?.getPropertyValue?.('--pane-info-bar-scroll-distance') || '');
      const scrollDistance = Number.isFinite(previousDistance) && previousDistance > 0 && Math.abs(previousDistance - distance) <= 4
        ? previousDistance
        : distance;
      const scrollTiming = paneInfoBarScrollTiming(scrollDistance);
      setStylePropertyIfChanged(meta.style, '--pane-info-bar-scroll-distance', `${scrollDistance}px`);
      setStylePropertyIfChanged(meta.style, '--pane-info-bar-scroll-offset', `${-scrollDistance}px`);
      setStylePropertyIfChanged(meta.style, '--pane-info-bar-scroll-duration', `${scrollTiming.totalSeconds.toFixed(2)}s`);
      setStylePropertyIfChanged(meta.style, '--pane-info-bar-scroll-timing', scrollTiming.timing);
    } else {
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-distance');
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-offset');
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-duration');
      removeStylePropertyIfPresent(meta.style, '--pane-info-bar-scroll-timing');
    }
  }
}

function schedulePaneInfoBarMetaOverflowSync(root = document) {
  const run = () => syncPaneInfoBarMetaOverflow(root);
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => {
    run();
    requestAnimationFrame(run);
  });
  else setTimeout(run, 0);
}

function updatePanelInfoBarMeta(session, info) {
  const meta = document.getElementById(`meta-${session}`);
  if (!meta) return;
  const controls = document.getElementById(`meta-controls-${session}`);
  info = sessionMetadataForLayoutItem(session, info);
  const {controlsHtml, metadataHtml} = paneInfoBarMetaParts(session, info);
  const html = stripTitleAttrs(metadataHtml);
  if (controls) setInnerHtmlIfChanged(controls, controlsHtml);
  const changed = setInnerHtmlIfChanged(meta, html);
  meta.removeAttribute('title');
  if (changed) schedulePaneInfoBarMetaOverflowSync(meta);
}

function updatePanelHeader(session, info, controlNodes = null) {
  const tab = document.getElementById(paneTabDomId(session));
  const panel = document.getElementById(panelDomId(session));
  info = sessionMetadataForLayoutItem(session, info);
  const auto = autoApproveStates.get(session)?.enabled === true;
  const state = sessionState(session, info);
  updatePanelControlLabels(session, info, controlNodes);
  syncAttentionAnimation(panel, state.attention === true);
  if (tab) {
    tab.className = 'panel-session-label';
    applyPanelHeaderState(tab, state, auto);
    tab.removeAttribute('title');
  }
  scheduleAgentWindowActivityAnimationSync(panel || document);
  updatePanelInfoBarMeta(session, info);
  const popover = panel?.querySelector(':scope .panel-popover-zone > .session-popover');
  if (popover) {
    const agentKind = sessionAgentKind(session);
    const wrapper = document.createElement('div');
    wrapper.innerHTML = sessionPopoverHtml(session, info, agentKind, auto, state);
    popover.replaceWith(wrapper.firstElementChild);
  }
  applyPanelStateClasses(panel, state);
}

function refreshSessionChrome(session) {
  refreshAgentWindowActivityDisplays();
  updatePanelHeader(session, transcriptMetadataState.payload.sessions?.[session]);
}

function refreshTrackedSessionChrome(session) {
  refreshSessionChrome(session);
  trackSessionStateChanges();
}

function refreshActivePanelHeaders() {
  for (const session of activeSessions.filter(isTmuxSession)) {
    relocalizeTerminalPanelChrome(session);
  }
}

function renderSummaryContext(session, info, agent) {
  const node = document.getElementById(`summary-context-${session}`);
  if (!node) return;
  delete node.dataset.localeTextKey;
  node.innerHTML = summaryContextHtml(session, info, agent);
}

function relocalizeTerminalPanelChrome(session) {
  const panel = document.getElementById(panelDomId(session));
  if (!panel) return false;
  relocalizeVirtualPanelChrome(panel);
  const terminalTab = panel.querySelector('.terminal-tab');
  if (terminalTab) {
    const info = transcriptMetadataState.payload.sessions?.[session];
    const title = terminalTabTitle(session, info);
    terminalTab.textContent = terminalTabLabel(session, info);
    terminalTab.title = title;
    terminalTab.setAttribute('aria-label', title);
  }
  panel.querySelectorAll('.pane-actions').forEach(button => {
    button.title = t('common.sessionActions');
    button.setAttribute('aria-label', t('common.sessionActions'));
  });
  updatePanelHeader(session, transcriptMetadataState.payload.sessions?.[session]);
  panel.querySelectorAll('[data-locale-text-key]').forEach(node => {
    node.textContent = t(node.dataset.localeTextKey);
  });
  const statusToggle = panel.querySelector(`[data-tmux-status-toggle="${cssEscape(session)}"]`);
  if (statusToggle) statusToggle.outerHTML = tmuxStatusToggleHtml(session);
  const transcriptHead = panel.querySelector(`#transcript-pane-${cssEscape(session)} .transcript-head`);
  if (transcriptHead) transcriptHead.textContent = t('common.transcript');
  const summaryHead = panel.querySelector(`#summary-pane-${cssEscape(session)} .transcript-head`);
  if (summaryHead) summaryHead.textContent = t('menu.tmux.aiTranscript', {session: sessionLabel(session)});
  const eventsHead = panel.querySelector(`#events-pane-${cssEscape(session)} .transcript-head`);
  if (eventsHead) eventsHead.textContent = t('events.title');
  relocalizeTranscriptPanelStatus(session);
  return true;
}

function transcriptPathRowHtml(path, fallback = '') {
  if (!path) return `<span class="transcript-path-missing">${esc(fallback || t('transcript.noPath'))}</span>`;
  return `<span class="transcript-path-label">${esc(t('common.field.path'))}</span><span class="transcript-path-value">${esc(path)}</span>${pathCopyButtonHtml(path, {className: 'transcript-path-copy', title: t('common.copyTranscriptPath')})}`;
}

function updateTranscriptPathRow(session, path, fallback = '') {
  const row = document.getElementById(`transcript-path-${session}`);
  if (!row) return;
  row.innerHTML = transcriptPathRowHtml(path, fallback);
}

function transcriptMetadataLoadErrorText() {
  const fallback = transcriptMetadataState.error?.stage === 'apply'
    ? t('common.requestFailed')
    : t('transcript.lookupFailed');
  return userMessageText(transcriptMetadataState.error, fallback);
}

function transcriptMetadataLoadErrorLabel() {
  return transcriptMetadataState.error?.stage === 'apply'
    ? transcriptMetadataLoadErrorText()
    : t('transcript.lookupFailed');
}

function transcriptAgentErrorText(agent) {
  return structuredMessageText(agent, 'error', String(agent?.error || t('transcript.noAgentFound')));
}

function transcriptContextLoadErrorText(error) {
  return t('transcript.contextLoadFailed', {error: userMessageText(error, t('common.requestFailed'))});
}

function clearTranscriptContextLoadError(preview) {
  if (!preview) return;
  delete preview._transcriptContextLoadError;
  preview.querySelector?.('.transcript-context-error')?.remove?.();
}

function renderTranscriptContextLoadError(preview) {
  if (!preview) return;
  const error = preview._transcriptContextLoadError;
  const existing = preview.querySelector?.('.transcript-context-error');
  if (!error) {
    existing?.remove?.();
    return;
  }
  const html = `<div class="transcript-item system transcript-context-error"><div class="transcript-text">${esc(transcriptContextLoadErrorText(error))}</div></div>`;
  if (existing) existing.outerHTML = html;
  else preview.insertAdjacentHTML?.('beforeend', html);
}

function renderTranscriptMetadataLoadError(session) {
  const meta = document.getElementById(`meta-${session}`);
  const preview = document.getElementById(transcriptDomId(session));
  const error = transcriptMetadataLoadErrorText();
  const label = transcriptMetadataLoadErrorLabel();
  if (meta) meta.innerHTML = `<span class="err">${esc(label)}</span>`;
  updateTranscriptPathRow(session, '', label);
  if (preview) {
    clearTranscriptContextLoadError(preview);
    preview.textContent = transcriptMetadataState.error?.stage === 'apply'
      ? error
      : t('transcript.lookupFailedWithError', {error});
  }
}

function relocalizeTranscriptPanelStatus(session) {
  const preview = document.getElementById(transcriptDomId(session));
  if (!preview) return;
  if (transcriptMetadataState.error) {
    renderTranscriptMetadataLoadError(session);
    return;
  }
  const info = transcriptMetadataState.payload.sessions?.[session];
  const agent = info?.agents?.find(item => item.transcript) || info?.agents?.[0];
  if (agent?.transcript) {
    renderTranscriptContextLoadError(preview);
    return;
  }
  clearTranscriptContextLoadError(preview);
  const message = agent?.error ? transcriptAgentErrorText(agent) : t('transcript.noAgentFound');
  updateTranscriptPathRow(session, '', message);
  preview.textContent = message;
}

async function refreshTranscriptPreview(session, preview, options = {}) {
  const lifecycleToken = tmuxSessionLifecycleToken(session);
  const guard = preview._transcriptContextLoadGuard ||= makeGenerationGuard();
  const latestRequest = guard.begin();
  const url = transcriptContextApiUrl('/api/context-items', session, transcriptPreviewMessages, options);
  const requestIsCurrent = () => latestRequest()
    && tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)
    && document.getElementById(transcriptDomId(session)) === preview
    && transcriptContextApiUrl('/api/context-items', session, transcriptPreviewMessages, options) === url;
  try {
    const payload = await apiFetchJson(url);
    if (!requestIsCurrent()) return;
    if (!applyContextItemsPayloadFromPush(payload, {...options, session, preview})) {
      preview.textContent = JSON.stringify(payload, null, 2);
    }
  } catch (error) {
    if (!requestIsCurrent()) return;
    if (isApiPendingResponse(error)) {
      if (error.operationId && apiOperationState.terminal.has(error.operationId)) return;
      clearTranscriptContextLoadError(preview);
      preview.textContent = t('transcript.loadingRecentContext');
      return;
    }
    preview._transcriptContextLoadError = userMessageSnapshot(error, {key: 'common.requestFailed', params: {}, fallback: ''});
    renderTranscriptContextLoadError(preview);
  }
}

function applyContextItemsPayloadFromPush(payload = {}, options = {}) {
  if (!payload || !payload.items) return false;
  const session = payload.session || options.session || '';
  const preview = options.preview || (session ? document.getElementById(transcriptDomId(session)) : null);
  if (!preview) return false;
  updateTranscriptPathRow(session, payload.path);
  renderTranscriptItems(preview, payload.path, payload.items, options);
  return true;
}

function renderContextTailPayload(session, payload = {}) {
  const modal = document.getElementById('modal');
  const body = document.getElementById('modalBody');
  if (!modal || !body || modal.dataset.modalKind !== 'context' || modal.dataset.modalSession !== String(session || '')) return false;
  delete body.dataset.localeTextKey;
  body.textContent = payload.text
    ? `${payload.path}\n\n${payload.text}`
    : JSON.stringify(payload, null, 2);
  return true;
}

function applyContextProductOperationResult(record, result = {}) {
  const context = record?.context && typeof record.context === 'object' ? record.context : {};
  const session = String(context.session || '');
  if (record?.kind === 'context_items') {
    const preview = session ? document.getElementById(transcriptDomId(session)) : null;
    if (result.state === 'ready' && result.data && typeof result.data === 'object') {
      return applyContextItemsPayloadFromPush(result.data, {session, preview, preserveScroll: true});
    }
    if (result.state === 'failed' && preview) {
      preview._transcriptContextLoadError = userMessageSnapshot(result, {key: 'common.requestFailed', params: {}, fallback: ''});
      renderTranscriptContextLoadError(preview);
      return true;
    }
    return false;
  }
  if (record?.kind !== 'context_tail') return false;
  if (result.state === 'ready' && result.data && typeof result.data === 'object') {
    return renderContextTailPayload(session, result.data);
  }
  if (result.state === 'failed') {
    const modal = document.getElementById('modal');
    const body = document.getElementById('modalBody');
    if (!modal || !body || modal.dataset.modalKind !== 'context' || modal.dataset.modalSession !== session) return false;
    delete body.dataset.localeTextKey;
    body.textContent = userMessageText(result, t('common.requestFailed'));
    return true;
  }
  return false;
}

function startTranscriptStream(session, options = {}) {
  stopTranscriptStream(session);
  if (!tmuxSessionStreamSurfaceVisible(session, 'transcript')) return;
  const preview = document.getElementById(transcriptDomId(session));
  if (!preview) return;
  const url = transcriptContextApiUrl('/api/context-stream', session, transcriptPreviewMessages, options);
  const {scope, token: lifecycleToken} = tmuxSessionStreamLifecycleScope(transcriptLifecycleScopes, session);
  const source = new EventSource(url);
  ownTmuxSessionStream(scope, lifecycleToken, source);
  const streamIsCurrent = () => scope.current() && scope.value('stream') === source;
  source.addEventListener('reset', event => {
    if (!streamIsCurrent()) return;
    const payload = safeJsonParse(event.data, null);
    if (!payload) return;
    updateTranscriptPathRow(session, payload.path);
    renderTranscriptItems(preview, payload.path, payload.items || [], {scrollBottom: options.scrollBottom === true});
  });
  source.addEventListener('items', event => {
    if (!streamIsCurrent()) return;
    const payload = safeJsonParse(event.data, null);
    if (!payload) return;
    appendTranscriptItems(preview, payload.items || []);
  });
  source.addEventListener('ping', () => {});
  source.onerror = () => {
    if (!streamIsCurrent()) return;
    scope.release('stream', source);
    const pane = document.getElementById(`transcript-pane-${session}`);
    if (scope.current() && tmuxSessionStreamSurfaceVisible(session, 'transcript')) {
      statusErr(localizedHtml('terminal.transcript.streamDisconnected', {session: sessionLabel(session)}));
      const reconnectTimer = setTimeout(() => {
        scope.release('reconnect', reconnectTimer);
        if (scope.current()
            && tmuxSessionStreamSurfaceVisible(session, 'transcript')) {
          startTranscriptStream(session, {scrollBottom: false});
        }
      }, 1500);
      tmuxSessionLifecycleOwnTimer(lifecycleToken, reconnectTimer);
      scope.replace('reconnect', reconnectTimer, timer => {
        tmuxSessionLifecycleReleaseTimer(lifecycleToken, timer);
        clearTimeout(timer);
      });
    }
  };
}

function transcriptContextApiUrl(route, session, messages, options = {}) {
  const params = [`session=${encodeURIComponent(session)}`, `messages=${encodeURIComponent(messages)}`];
  const paneTarget = String(
    options.paneTarget !== undefined
      ? options.paneTarget
      : (typeof terminalContextMenuPaneTargetForSession === 'function' ? terminalContextMenuPaneTargetForSession(session) : ''),
  ).trim();
  if (paneTarget) params.push(`pane_target=${encodeURIComponent(paneTarget)}`);
  const windowIndex = String(options.window || '').trim();
  if (windowIndex && !paneTarget) params.push(`window=${encodeURIComponent(windowIndex)}`);
  return `${route}?${params.join('&')}`;
}

function stopTranscriptStream(session, expectedSource = null) {
  stopTmuxSessionStreamScope(transcriptLifecycleScopes, session, expectedSource);
}

function renderTranscriptItems(container, path, items, options = {}) {
  container._transcriptContextLoadGuard?.invalidate();
  const shouldScrollBottom = options.scrollBottom === true;
  const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 32;
  const oldTop = container.scrollTop;
  const oldHeight = container.scrollHeight;
  const blocks = items.map(item => transcriptItemHtml(item));
  delete container._transcriptContextLoadError;
  container.innerHTML = blocks.join('');
  if (shouldScrollBottom) {
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
    });
  } else if (options.preserveScroll) {
    if (wasNearBottom) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTop = Math.max(0, oldTop + container.scrollHeight - oldHeight);
    }
  } else {
    container.scrollTop = container.scrollHeight;
  }
}

function appendTranscriptItems(container, items) {
  if (!items.length) return;
  const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 32;
  container.insertAdjacentHTML('beforeend', items.map(item => transcriptItemHtml(item)).join(''));
  const rendered = Array.from(container.querySelectorAll('.transcript-item'));
  const extra = rendered.length - transcriptPreviewMessages;
  for (const item of rendered.slice(0, Math.max(0, extra))) item.remove();
  if (wasNearBottom) {
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
    });
  }
}

function transcriptItemHtml(item) {
  const role = normalizeRole(item.role);
  const roleKeys = {
    assistant: 'transcript.role.assistant',
    user: 'transcript.role.user',
    tool_use: 'transcript.role.toolUse',
    tool_result: 'transcript.role.toolResult',
    summary: 'transcript.role.summary',
    system: 'transcript.role.system',
  };
  const roleLabel = t(roleKeys[role] || 'common.message');
  const meta = [item.timestamp, item.cwd].map(value => String(value || '')).filter(Boolean).join(', ');
  const header = meta ? t('transcript.itemHeader', {role: roleLabel, meta}) : roleLabel;
  return `<div class="transcript-item ${role}">
    <div class="transcript-role">${esc(header)}</div>
    <div class="transcript-text">${esc(item.text || '')}</div>
  </div>`;
}

function eventItemHtml(event) {
  const details = event.details && typeof event.details === 'object' ? event.details : {};
  const message = structuredMessageText(event, 'message');
  const detailText = Object.entries(details)
    .filter(([, value]) => value != null && value !== '')
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(',') : value}`)
    .join(' · ');
  const title = detailText ? `${message}\n${detailText}` : message;
  return `<div class="event-item" title="${esc(title)}">
    <span class="event-time">${esc(formatEventTime(event.time))}</span>
    <span class="event-type">${esc(event.type || t('common.eventLabel'))}</span>
    <span class="event-message">${esc(message)}${detailText ? ` · ${esc(detailText)}` : ''}</span>
  </div>`;
}

function formatEventTime(value) {
  const date = new Date(value || 0);
  if (Number.isNaN(date.getTime())) return '';
  return localizedDateTimeFormat(date.getTime() / 1000, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function eventLogRefreshRecord(session) {
  const key = String(session || '');
  let record = eventLogRefreshRecords.get(key);
  if (!record) {
    record = {request: null, pending: false};
    eventLogRefreshRecords.set(key, record);
  }
  return record;
}

function refreshEventLog(session) {
  const node = document.getElementById(`events-${session}`);
  if (!node) return Promise.resolve(false);
  const lifecycleToken = tmuxSessionLifecycleToken(session);
  if (!tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return Promise.resolve(false);
  const record = eventLogRefreshRecord(session);
  if (record.request) {
    record.pending = true;
    return record.request;
  }
  delete node.dataset.localeTextKey;
  const scrollTop = Number(node.scrollTop) || 0;
  const request = (async () => {
    try {
      const payload = await apiFetchJson(`/api/events?session=${encodeURIComponent(session)}&limit=120`);
      if (!tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return false;
      const events = Array.isArray(payload.events) ? payload.events : [];
      node.innerHTML = events.length
        ? events.slice().reverse().map(eventItemHtml).join('')
        : `<div class="event-empty">${esc(t('events.empty'))}</div>`;
      // A push is an invalidation, not a command to move a reader away from
      // the older page of the bounded tail they are inspecting.
      node.scrollTop = scrollTop;
      return true;
    } catch (error) {
      if (!tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) return false;
      if (error?.status) {
        node.innerHTML = `<div class="event-empty">${esc(userMessageText(error.payload, t('events.loadFailed')))}</div>`;
        return false;
      }
      node.innerHTML = `<div class="event-empty">${localizedHtml('events.loadFailedWithError', {error})}</div>`;
      return false;
    } finally {
      if (record.request === request) {
        record.request = null;
        if (record.pending && tmuxSessionLifecycleTokenIsCurrent(lifecycleToken)) {
          record.pending = false;
          Promise.resolve().then(() => refreshEventLog(session));
        }
      }
    }
  })();
  record.request = request;
  return request;
}

function refreshOpenEventLogs() {
  const refreshes = [];
  for (const session of activeSessions.filter(isTmuxSession)) {
    const pane = document.getElementById(`events-pane-${session}`);
    if (pane?.classList.contains(CLS.active)) refreshes.push(refreshEventLog(session));
  }
  return Promise.all(refreshes);
}

function refreshEventLogsFromPush(payload = {}) {
  const pushedSessions = Array.isArray(payload.sessions) ? [...new Set(payload.sessions.map(session => String(session || '')).filter(Boolean))] : [];
  if (pushedSessions.length) {
    const refreshes = [];
    for (const session of pushedSessions) {
      const pane = document.getElementById(`events-pane-${session}`);
      if (pane?.classList.contains(CLS.active)) refreshes.push(refreshEventLog(session));
    }
    return Promise.all(refreshes);
  }
  const session = String(payload.session || '');
  if (session) {
    const pane = document.getElementById(`events-pane-${session}`);
    return pane?.classList.contains(CLS.active) ? refreshEventLog(session) : Promise.resolve([]);
  }
  return refreshOpenEventLogs();
}

function postEvent(session, type, message, details = {}) {
  const event = {session, type, message, details};
  return postEventBatch([event]).then(acknowledged => acknowledged.has(event));
}

const eventPostBatchMax = 64;

async function postEventBatch(events) {
  const lifecycleTokens = new Map();
  const batch = events.filter(event => {
    const lifecycleToken = event.session ? tmuxSessionLifecycleToken(event.session) : null;
    lifecycleTokens.set(event, lifecycleToken);
    return !lifecycleToken || tmuxSessionLifecycleTokenIsCurrent(lifecycleToken);
  });
  const chunks = Array.from({length: Math.ceil(batch.length / eventPostBatchMax)}, (_, index) => batch.slice(index * eventPostBatchMax, (index + 1) * eventPostBatchMax));
  const results = await Promise.all(chunks.map(async chunk => {
    try {
      const response = await apiFetch('/api/events', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({events: chunk}),
      });
      if (!response.ok) return null;
      return {events: chunk, refreshRequired: (await response.json())?.event_log_refresh_required === true};
    } catch {
      return null;
    }
  }));
  const accepted = new Set(results.flatMap(result => result?.events || []));
  const currentEvents = [...accepted].filter(event => {
    const lifecycleToken = lifecycleTokens.get(event);
    return !lifecycleToken || tmuxSessionLifecycleTokenIsCurrent(lifecycleToken);
  });
  if (currentEvents.length && results.some(result => result?.refreshRequired)) {
    const sessionIds = [...new Set(currentEvents.map(event => String(event.session || '')).filter(Boolean))];
    const refreshTarget = currentEvents.some(event => !String(event.session || '')) ? {} : {sessions: sessionIds};
    refreshEventLogsFromPush(refreshTarget).catch(error => console.warn('event batch fallback refresh failed', error));
  }
  return accepted;
}

function normalizeRole(role) {
  const value = String(role || 'message').toLowerCase();
  if (value.includes('tool_use')) return 'tool_use';
  if (value.includes('tool_result')) return 'tool_result';
  if (value.includes('assistant')) return 'assistant';
  if (value.includes('user')) return 'user';
  if (value.includes('summary')) return 'summary';
  if (value.includes('system')) return 'system';
  return 'system';
}

function renderLatency(latestMs) {
  const samples = latencySamples.slice(-latencySamplesMax);
  if (samples.length === 0) {
    latencyLine.setAttribute('points', '');
  } else {
    const maxMs = Math.max(100, ...samples);
    const width = 44;
    const height = 18;
    const points = samples.map((value, index) => {
      const x = samples.length === 1 ? width : (index / (samples.length - 1)) * width;
      const y = height - 1 - (Math.min(value, maxMs) / maxMs) * (height - 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    latencyLine.setAttribute('points', points.join(' '));
  }

  latencyMeter.classList.remove('good', 'warn', 'bad');
  if (latestMs == null) {
    latencyMeter.classList.add('bad');
    latencyNumber.textContent = '-- ms';
    return;
  }
  latencyNumber.textContent = `${latestMs} ms`;
  if (latestMs <= 80) {
    latencyMeter.classList.add('good');
  } else if (latestMs <= 200) {
    latencyMeter.classList.add('warn');
  } else {
    latencyMeter.classList.add('bad');
  }
}

async function updateLatency() {
  return measureClientHealth();
}

function refreshAll({forceMetadata = true, settleTerminalResize = true} = {}) {
  void refreshSettings({silent: true});
  resyncVisibleTerminalRemoteSizes(settleTerminalResize ? 'refresh' : '');
  refreshVisibleTerminalScreens('manual-refresh');
  refreshTranscripts(forceMetadata ? {force: true} : {});
  refreshAutoStatuses();
  if (typeof retryNetworkFailedFileExplorerExpansion === 'function') void retryNetworkFailedFileExplorerExpansion();
  refreshWatchedFilesystem({full: true});
}

function scheduleReconnectResync(reason = '') {
  if (clientEventTransportState.resyncTimer) currentClientEventTransportLifecycleScope().release('resync', clientEventTransportState.resyncTimer);
  const scope = currentClientEventTransportLifecycleScope();
  const timer = setTimeout(() => {
    if (!scope.current() || clientEventTransportState.resyncTimer !== timer) return;
    scope.relinquish('resync', timer);
    clientEventTransportState.resyncTimer = null;
    refreshAll({forceMetadata: false, settleTerminalResize: false});
  }, reconnectResyncDebounceMs);
  clientEventTransportState.resyncTimer = timer;
  scope.ownTimer('resync', timer);
}

function resyncVisibleTerminalRemoteSizes(reason = '') {
  for (const session of activeSessions.filter(isTmuxSession)) scheduleFit(session);
  if (reason === 'refresh') scheduleVisibleTerminalResizeAuthority('refresh');
  if (reason === 'refresh') scheduleSettledTerminalResizeAuthority();
}

function installReconnectResyncHandlers() {
  if (statsOnlyBootEnabled()) return;
  document.addEventListener('visibilitychange', () => {
    const visible = document.visibilityState === 'visible';
    if (!visible) suspendHiddenTerminalSockets();
    syncFileIndexStatusPollInterval();
    syncPanelVisibility(activeSessions.slice());
    if (visible) {
      resumeVisibleTerminalSockets();
      if (typeof syncClientEventDemand === 'function') syncClientEventDemand({immediate: true});
      scheduleReconnectResync('visible');
      resyncVisibleTerminalRemoteSizes('visible');
      updateLatency();
      if (fileExplorerMode === 'tabber' && typeof fetchTabberActivity === 'function') fetchTabberActivity();
      if (typeof syncServerWatchRoots === 'function') syncServerWatchRoots({immediate: true});
      return;
    }
    if (typeof syncServerWatchRoots === 'function') syncServerWatchRoots({deactivate: true, immediate: true});
    if (typeof syncClientEventDemand === 'function') syncClientEventDemand({immediate: true});
  });
  window.addEventListener('online', () => {
    scheduleReconnectResync('online');
    resyncVisibleTerminalRemoteSizes('online');
  });
}

let initialAppShellPainted = false;

function paintInitialAppShell() {
  if (initialAppShellPainted) return;
  renderSessionButtons();
  renderPanels([], {prune: false});
  seedVisualActivePaneItem(activeSessions);
  updatePanelInactiveOverlays();
  initialAppShellPainted = true;
}

let runtimeCompatibilityChecked = false;

async function checkRuntimeCompatibilityOnce() {
  if (runtimeCompatibilityChecked) return;
  runtimeCompatibilityChecked = true;
  try {
    const report = await apiFetchJson('/api/runtime/compatibility', {cache: 'no-store'});
    if (report.probe_status !== 'measured' && report.probe_status !== 'not_applicable') {
      console.warn('Runtime compatibility probe unavailable:', report.probe_status);
    }
    for (const warning of report.warnings) {
      emitNotification('runtimeCompatibility', {
        lines: t(warning.message_key, warning.message_params),
        coalesceKey: `runtime-compatibility:${warning.code}`,
        countdownMs: warning.timeout_ms,
        className: 'attention-alert toast runtime-compatibility-warning',
      });
    }
  } catch (error) {
    console.warn('Runtime compatibility check failed:', error);
  }
}

async function boot() {
  if (bootstrap.guestWorkspace) return bootShareWorkspace();
  installNativeAppViewportOwner();
  installPreviewScrollOwnershipCapture();
  installTouchContextMenuOwner();
  syncNativeAppViewport({force: true});
  applySettingsPayload(clientSettingsPayload, {initial: true, force: true});
  installReconnectResyncHandlers();
  waitForYomuxFontsReady({timeoutMs: 0}).catch(() => {});
  syncAppViewportBreakpointClasses();
  // i18n: AWAIT the active locale catalog (all-static-fetch) before the first render so menus,
  // tabs, and the wordmark paint in the right language from the start — no flash of raw t() keys (the
  // menu bar renders synchronously at boot, before any later re-render could fix it). A 'system' pref is
  // resolved client-side against navigator.language (the server can't see the browser locale).
  if (typeof initializeJsDebugStatsBeforeStreams === 'function') {
    void initializeJsDebugStatsBeforeStreams().catch(error => {
      console.warn('initial YO!stats stream startup failed', error);
    });
  }
  await applyLocale(resolveLocalePref(initialSetting('general.language', 'system')));
  installGlobalThemeMediaListener();
  applyFileExplorerStaticLabels();
  renderTransportWarning();
  renderTabMetaToggle();
  bindTopbarMetrics();
  syncInitialLayoutUrl();
  showLayoutStatus(t('status.yoloLoading'));
  loadNotificationDelivery();
  if (!statsOnlyBootEnabled()) void checkRuntimeCompatibilityOnce();
  const initialAutoStatusesPromise = statsOnlyBootEnabled()
    ? Promise.resolve(false)
    : loadAutoStatuses().catch(error => {
      console.warn('initial auto-status refresh failed', error);
      return false;
    });
  bindClipboardPaste();
  paintInitialAppShell();
  // Stats-only Go boot owns the stats surface and app shell. Do not start
  // unrelated route work that the negotiated backend explicitly does not
  // implement; those requests used to create misleading boot failures.
  if (statsOnlyBootEnabled()) {
    // Tabber is a read-only topology consumer, not one of the full application
    // routes disabled by stats-only boot. Load session metadata when Tabber is
    // present, but always load the global activity snapshot: pane tabs and the
    // JS stats Agents view need the same live Codex/Claude marker even when the
    // operator has not mounted Tabber. Keep auto-status, terminals, filesystem
    // watchers, and other full-app producers disabled on this partial backend.
    if (typeof itemInLayout === 'function' && itemInLayout(tabberItemId)) {
      await refreshTranscripts({refreshAuto: false, refreshContext: false, refreshActivity: false});
    }
    await fetchTabberActivity({visible: true, allowHidden: true});
    // Stats-only Go boot deliberately uses the activity snapshot as its live-status
    // source. Adopt it before painting
    // pane tabs, otherwise every session keeps the neutral placeholder even when
    // the activity payload says the Codex pane is working.
    adoptTabberActivityAsAutoStatusFallback();
    renderPaneTabStrips();
    if (typeof itemInLayout === 'function' && itemInLayout(tabberItemId)) refreshTabberPanels();
    return;
  }
  bindClipboardPaste();
  paintInitialAppShell();
  scheduleDeferredSettingsMetadataRefresh();
  // Start the shared event stream before any slow or unsupported application boot request. Async
  // filesystem operations rely on its terminal replay; waiting for transcript/terminal startup can
  // otherwise leave an accepted operation pending even though the server has already completed it.
  installClientEventStream();
  await refreshTranscripts({refreshAuto: false});
  installYomuxFontMetricRefresh();
  updatePanelInactiveOverlays();
  if (clientPushCanSupplyData() && typeof syncServerWatchRoots === 'function') syncServerWatchRoots();
  await Promise.all(activeSessions.filter(isTmuxSession).map(session => ensureTerminalRunning(session)));
  initialAutoStatusesPromise.then(() => {
    renderAutoApproveButtons();
    refreshAgentWindowActivityDisplays();
    refreshActivePanelHeaders();
    trackSessionStateChanges();
  });
  refreshWatchedPrs();
  renderAutoApproveButtons();
  updateLatency();
  installRuntimeIntervals();
  scheduleStartupHelperTip();
  installDevAutoReload();
  document.querySelector('[data-update-badge]')?.addEventListener('click', triggerSelfUpdate);
  checkForUpdateOnce();
  scheduleEditorBundlePreload();
  schedulePageLoadProfileCompletion();
}
