// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Continuation of the Finder/file-explorer module (split from 40_file_explorer_files.js to keep each
// partial under a readable size): per-row click/drag, the file context menu, and file CRUD actions.
// Concatenated immediately after 40 by tools/static_build.py, so it shares the same bundle scope.

async function onFileTreeRowClick(row, fullPath, entry, event) {
  closeFileImagePreview();
  const selectionOnly = updateFileTreeSelectionFromClick(row, fullPath, event);
  if (selectionOnly) return;
  if (entry.kind === 'dir') {
    // A cold expansion is visually open before its listing resolves. Treat its pending state as
    // expanded too, so a second user click reaches the shared collapse path and cancels the reveal.
    if (fileExplorerExpanded.has(fullPath) || fileExplorerPendingExpansions.has(fullPath)) {
      collapseDirectoryRow(row, fullPath, {manual: true});
    } else {
      await expandDirectoryRow(row, fullPath, {manual: true, user: true});
    }
    return;
  }
  if (entry.kind === 'file') {
    updateFileExplorerCurrentFileHighlight();
  }
}

function startFileTreeDrag(event, row, fullPath, entry) {
  closeFileImagePreview();
  if (!fileExplorerSelectedPaths.has(fullPath)) selectFileTreePath(fullPath);
  const paths = fileTreeActionPaths(fullPath);
  const payloadObject = {path: fullPath, paths, kind: entry.kind, name: entry.name};
  beginFileDrag(payloadObject);
  const payload = JSON.stringify(payloadObject);
  event.dataTransfer.effectAllowed = 'copyMove';
  setYomuxDragData(event.dataTransfer, 'file', payload);
  event.dataTransfer.setData('text/plain', paths.join('\n'));
  startFileDragPreview(event, paths, entry);
}

async function fetchFilePathInfo(path, options = {}) {
  const normalized = normalizeDirectoryPath(path);
  return requestFileExplorerFsResource(
    'info',
    normalized,
    options,
    () => fetchFilesystemBatchItem('info', normalized, {
      dedupe: options.fresh !== true,
      trigger: fileExplorerFsBatchTrigger(options),
      terminalOwner: options.terminalOwner,
      immediate: options.immediate === true,
    }),
    {
      skipRequest: () => suppressBackgroundFilesystemFetch(options),
      skipValue: null,
      onCoalesce: () => recordPendingFileExplorerFsBatchTrigger('info', normalized, options),
    },
  );
}

async function fetchDirectoryFileCount(path) {
  const normalized = normalizeDirectoryPath(path);
  return apiFetchJson(`/api/batch/count?path=${encodeURIComponent(normalized)}`);
}

function finderRelativeCopyEntryForSelection(path, info, options = {}) {
  const finderRoot = normalizeDirectoryPath(options.finderRoot || currentFileExplorerRoot());
  const displayRelativePath = pathRelativeToDirectory(path, finderRoot);
  if (!displayRelativePath || displayRelativePath === path) return {available: false, text: '', reason: 'outside-finder-root', mode: 'finder'};
  const finderRootRealpath = options.finderRootInfo?.realpath ? normalizeDirectoryPath(options.finderRootInfo.realpath) : '';
  const targetRealpath = info?.realpath ? normalizeDirectoryPath(info.realpath) : '';
  // Finder promises a relative path from its displayed root. If either realpath lookup failed,
  // we cannot prove a symlink stayed below that root, so disable instead of copying a misleading path.
  if (!finderRootRealpath || !targetRealpath) return {available: false, text: '', reason: 'unverified-finder-root', mode: 'finder'};
  const resolvedRelativePath = pathRelativeToDirectory(targetRealpath, finderRootRealpath);
  if (!resolvedRelativePath || resolvedRelativePath === targetRealpath) return {available: false, text: '', reason: 'outside-finder-root', mode: 'finder'};
  return {available: true, text: displayRelativePath, reason: '', mode: 'finder'};
}

function repoRelativeCopyEntryForSelection(info) {
  const text = String(info?.relative_path || '').trim();
  if (!text) return {available: false, text: '', reason: 'missing-repo-relative-path', mode: 'repo'};
  return {available: true, text, reason: '', mode: 'repo'};
}

function fileTreeRelativeCopyMode(row, options = {}) {
  if (options.relativePathMode === 'repo' || options.relativePathMode === 'finder') return options.relativePathMode;
  if (row?.closest?.('.file-explorer-changes-panel')) return 'repo';
  return 'finder';
}

async function fileTreeRelativeCopyEntries(row, selectedPaths, infos, options = {}) {
  const mode = fileTreeRelativeCopyMode(row, options);
  if (mode === 'repo') return selectedPaths.map((_, index) => repoRelativeCopyEntryForSelection(infos[index]));
  const finderRoot = normalizeDirectoryPath(options.finderRoot || currentFileExplorerRoot());
  let finderRootInfo = options.finderRootInfo || null;
  if (!finderRootInfo) {
    try {
      finderRootInfo = await fetchFilePathInfo(finderRoot, {fresh: true});
    } catch (_error) {
      finderRootInfo = null;
    }
  }
  return selectedPaths.map((path, index) => finderRelativeCopyEntryForSelection(path, infos[index], {finderRoot, finderRootInfo}));
}

function fileExplorerIndexContextAction(path, entry) {
  if (!['dir', 'file'].includes(entry?.kind)) return null;
  const normalized = normalizeStoredFileExplorerIndexedDir(path);
  if (!normalized) return null;
  if (fileExplorerDirectoryIsIndexed(normalized)) return {mode: 'unindex', labelKey: 'contextmenu.disallowIndex'};
  const indexedRoot = fileExplorerIndexedRootForPath(normalized);
  const exclusion = fileExplorerIndexExclusionForPath(normalized);
  if (!indexedRoot) return entry.kind === 'dir' ? {mode: 'index', labelKey: 'contextmenu.allowIndex'} : null;
  if (exclusion === normalized) return {mode: 'include', labelKey: 'contextmenu.allowIndex'};
  if (exclusion) return null;
  return {mode: 'exclude', labelKey: 'contextmenu.disallowIndex'};
}

function applyFileExplorerIndexContextAction(path, action) {
  if (action?.mode === 'index') return setFileExplorerDirectoryIndexed(path, true);
  if (action?.mode === 'unindex') return setFileExplorerDirectoryIndexed(path, false);
  if (action?.mode === 'exclude') return setFileExplorerPathExcluded(path, true);
  if (action?.mode === 'include') return setFileExplorerPathExcluded(path, false);
  return false;
}

function finderPathActionDisabledReason() {
  if (readOnlyMode) return t('contextmenu.readOnlyUnavailable');
  return '';
}

function finderOpenInNewTabActionsForContext(context = {}) {
  const fullPath = String(context.fullPath || '');
  const entry = context.entry || {};
  const selectedPaths = Array.isArray(context.selectedPaths) ? context.selectedPaths : [];
  const primaryInfo = context.primaryInfo;
  const menuState = context.menuState || {};
  if (selectedPaths.length !== 1) return [];
  if (entry.kind === 'dir') {
    // The listing's descriptor-bound .git probe is enough to offer this action now. The tab
    // owns its potentially slow history request after it has painted its Loading state.
    if (entry.is_repo !== true && !primaryInfo?.repo_root) return [];
    return [{
      label: t('contextmenu.showDiff'),
      item: gitDiffItemFor(fullPath),
      disabled: false,
      disabledReason: '',
      // The context menu already refreshes this path's metadata. Opening the tab starts its
      // own history request, so do not send a second fresh info request for the same click.
      action: () => openGitDiffTab(fullPath, {userInitiated: true}),
    }];
  }
  if (entry.kind !== 'file') return [];
  const baseDisabledReason = finderPathActionDisabledReason();
  const baseDisabled = menuState.openInNewTabDisabled === true || Boolean(baseDisabledReason);
  const previewMime = String(primaryInfo?.preview_mime || '').toLowerCase();
  const diffCapabilityReason = !primaryInfo?.repo_root
    ? `${t('common.diff')} ${t('common.notAvailable')}`
    : Number(primaryInfo?.size) > MAX_FILE_PREVIEW_BYTES
      ? t('editor.fileTooLargeTitle')
      : primaryInfo?.diff_capable === false || openFileKindForPreviewPath(entry.name || fullPath) !== 'text' || (previewMime && !previewMime.startsWith('text/'))
        ? t('fs.error.binary')
        : '';
  const diffDisabled = baseDisabled || Boolean(diffCapabilityReason);
  const diffDisabledReason = baseDisabledReason || diffCapabilityReason;
  const actionForMode = (mode, labelKey, disabled = baseDisabled, disabledReason = baseDisabledReason) => ({
    label: t(labelKey),
    mode,
    canonical: true,
    disabled,
    disabledReason: disabled ? disabledReason : '',
      action: () => openFileInAdditionalEditorTab(fullPath, entry, {canonical: true, userInitiated: true, viewMode: mode, resetWorkingDiffRefs: mode === 'diff'}),
  });
  if (previewRendererForPath(fullPath)?.previewOnly === true) {
    return [actionForMode('preview', 'contextmenu.previewNewTab')];
  }
  return [
    actionForMode('edit', 'contextmenu.editNewTab'),
    actionForMode('preview', 'contextmenu.previewNewTab'),
    actionForMode('diff', 'contextmenu.showDiff', diffDisabled, diffDisabledReason),
  ];
}

function sameFileTreeContextMenuSelection(fullPath, selectedPaths) {
  const currentPaths = fileTreeActionPaths(fullPath);
  return currentPaths.length === selectedPaths.length && currentPaths.every((path, index) => path === selectedPaths[index]);
}

function fileContextMenuIcon(name) {
  const paths = {
    open: '<path d="M14 4h6v6M20 4l-9 9M18 13v6a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h6"/>',
    edit: '<path d="m4 16-.8 4.8L8 20 19.7 8.3a2.1 2.1 0 0 0-3-3L5 17M14.8 6.2l3 3"/>',
    preview: '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/>',
    diff: '<path d="M5 5h14M5 9h9M5 15h14M10 19h9M17 8v4M7 13v4"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    rename: '<path d="m4 16-.8 4.8L8 20 19.7 8.3a2.1 2.1 0 0 0-3-3L5 17M14.8 6.2l3 3"/>',
    archive: '<path d="M4 4h16v5H4zM6 9v11h12V9M10 13h4"/>',
    copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h2"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="m4 17 5-5 3 3 3-4 5 6"/>',
    download: '<path d="M12 3v12m0 0 5-5m-5 5-5-5M4 17v3h16v-3"/>',
    index: '<path d="M12 21s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12Z"/><circle cx="12" cy="9" r="2.2"/>',
    delete: '<path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3"/>',
    expand: '<path d="M8 4H4v4m0-4 6 6m6-6h4v4m0-4-6 6M4 16v4h4m-4 0 6-6m10 2v4h-4m4 0-6-6"/>',
    restore: '<path d="M4 4v6h6M4 10a8 8 0 1 1-1 5"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    pin: '<path d="m16 3 5 5-4 1-4 4v5l-2 2-2-6-6-2 2-2h5l4-4zM5 19l-2 2"/>',
    transcript: '<path d="M6 3h9l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v5h5M8 12h8M8 16h8"/>',
    summary: '<path d="M4 5h16v14H4zM8 9h8M8 12h5M8 15h8"/>',
    event: '<path d="M4 4v16h16M7 15l4-4 3 2 5-6"/><path d="M16 7h3v3"/>',
  };
  return `<svg class="file-context-menu-icon-svg" data-menu-icon="${esc(name)}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${paths[name] || paths.open}</svg>`;
}

function renderFileTreeContextMenu(menu, row, fullPath, entry, selectedPaths, infos, relativeCopyEntries, options = {}) {
  if (!menu) return;
  if (options.append !== true) menu.replaceChildren();
  const closeMenu = options.closeMenu || closeFileContextMenu;
  const appendButton = (label, action, buttonOptions = {}) => appendContextMenuButton(menu, label, action, closeMenu, {
    ...buttonOptions,
    className: [buttonOptions.className || '', options.actionClass || ''].filter(Boolean).join(' '),
  });
  const appendSeparator = () => {
    const separator = appendContextMenuSeparator(menu);
    if (options.separatorClass) separator.classList.add(options.separatorClass);
  };
  const relativePaths = relativeCopyEntries.filter(item => item?.available).map(item => item.text);
  const menuState = fileContextMenuState(entry, selectedPaths, relativeCopyEntries);
  const multiple = selectedPaths.length > 1;
  const openInNewTab = typeof options.openInNewTab === 'function'
    ? options.openInNewTab
    : () => openFileInAdditionalEditorTab(fullPath, entry, {userInitiated: true});
  const actionContext = {fullPath, entry, selectedPaths, infos, primaryInfo: infos[0] || null, menuState};
  const openInNewTabActions = options.includeOpenInNewTabActions === false ? [] : Array.isArray(options.openInNewTabActions) && options.openInNewTabActions.length
    ? options.openInNewTabActions
    : options.surface === 'finder'
      ? finderOpenInNewTabActionsForContext(actionContext)
      : [{label: options.openInNewTabLabel || t('contextmenu.openNewTab'), action: openInNewTab}];
  for (const action of openInNewTabActions) {
    const label = typeof action.label === 'function' ? action.label(actionContext) : action.label;
    const disabledReason = action.disabledReason || '';
    appendButton(label || t('contextmenu.openNewTab'), action.action, {
      disabled: action.disabled ?? menuState.openInNewTabDisabled,
      title: disabledReason,
      ariaLabel: disabledReason ? `${label}. ${disabledReason}` : label,
      iconHtml: fileContextMenuIcon(action.mode || 'open'),
    });
  }
  if (openInNewTabActions.length) appendSeparator();
  appendButton(t('finder.info.title'), () => showFileGetInfo(fullPath), {iconHtml: fileContextMenuIcon('info')});
  appendButton(t('common.rename'), options.renameAction || (() => beginFileTreeRename(row, selectedPaths[0], entry)), {disabled: menuState.renameDisabled, iconHtml: fileContextMenuIcon('rename')});
  if (entry?.kind === 'dir') {
    appendButton(t('contextmenu.zipDownload'), () => triggerFolderZipDownload(fullPath), {disabled: menuState.zipDownloadDisabled, iconHtml: fileContextMenuIcon('archive')});
  }
  appendSeparator();
  appendButton(t(multiple ? 'contextmenu.copyRelativePaths' : 'contextmenu.copyRelativePath'), button => copyFilePath(relativePaths.join('\n'), 'relative', {button}), {disabled: menuState.copyRelativeDisabled, iconHtml: fileContextMenuIcon('copy')});
  appendButton(t(multiple ? 'contextmenu.copyFullPaths' : 'contextmenu.copyFullPath'), button => copyFilePath(selectedPaths.join('\n'), 'path', {button}), {iconHtml: fileContextMenuIcon('copy')});
  appendButton(t('contextmenu.copyImage'), button => copyImageFileToClipboard(selectedPaths[0], {button}), {disabled: menuState.copyImageDisabled, iconHtml: fileContextMenuIcon('image')});
  appendButton(t('common.download'), () => triggerFileDownload(fullPath), {disabled: menuState.downloadDisabled, iconHtml: fileContextMenuIcon('download')});
  if (menuState.indexAction && options.includeIndexAction !== false) {
    appendSeparator();
    appendButton(t(menuState.indexAction.labelKey), () => applyFileExplorerIndexContextAction(fullPath, menuState.indexAction), {disabled: menuState.indexToggleDisabled, iconHtml: fileContextMenuIcon('index')});
  }
  appendSeparator();
  appendButton(t(multiple ? 'contextmenu.deleteSelected' : 'contextmenu.delete'), options.deleteAction || (() => deleteFileTreePath(fullPath, entry, selectedPaths)), {disabled: menuState.deleteDisabled, iconHtml: fileContextMenuIcon('delete')});
}

function appendOpenFileTabContextMenuActions(menu, item, refreshPosition) {
  const fullPath = fileItemPath(item);
  if (!menu || !fullPath) return;
  const row = document.querySelector(`.file-tree-row[data-path="${cssEscape(fullPath)}"]`);
  const entry = fileTreeEntryFromRow(fullPath) || {kind: 'file', name: basenameOf(fullPath)};
  menu.dataset.fileContextItem = item;
  let rendered = false;
  const removeActions = () => menu.querySelectorAll('.file-tab-context-action, .file-tab-context-separator').forEach(node => node.remove());
  const renameAction = () => {
    const currentRow = document.querySelector(`.file-tree-row[data-path="${cssEscape(fullPath)}"]`);
    const currentEntry = fileTreeEntryFromRow(fullPath) || entry;
    if (currentRow) {
      beginFileTreeRename(currentRow, fullPath, currentEntry);
      return;
    }
    const currentName = currentEntry.name || basenameOf(fullPath);
    const nextName = window.prompt(t('common.renameNamed', {name: currentName}), currentName);
    if (nextName !== null) void renameFileTreePath(fullPath, currentEntry, nextName);
  };
  const render = (infos = [], relativeCopyEntries = [{available: false, text: '', reason: 'pending'}]) => {
    if (menu.dataset.fileContextItem !== item || (rendered && !menu.isConnected)) return;
    removeActions();
    const section = appendContextMenuSeparator(menu);
    section.classList.add('file-tab-context-separator');
    renderFileTreeContextMenu(menu, row, fullPath, entry, [fullPath], infos, relativeCopyEntries, {
      append: true,
      includeOpenInNewTabActions: false,
      includeIndexAction: false,
      closeMenu: closeSessionContextMenu,
      actionClass: 'file-tab-context-action',
      separatorClass: 'file-tab-context-separator',
      renameAction,
      deleteAction: () => deleteFileTreePath(fullPath, entry, [fullPath], {closeOpenEditorItem: item}),
    });
    refreshPosition();
    rendered = true;
  };
  render();
  void Promise.all([fetchFilePathInfo(fullPath, {user: true, immediate: true}).catch(error => {
    console.warn('fs info failed', fullPath, error);
    return null;
  })]).then(async infos => {
    const relativeCopyEntries = await fileTreeRelativeCopyEntries(row, [fullPath], infos, {relativePathMode: 'finder'});
    render(infos, relativeCopyEntries);
  });
}

async function refreshFileTreeContextMenu(menu, row, fullPath, entry, selectedPaths, options = {}) {
  const infos = await Promise.all(selectedPaths.map(path => fetchFilePathInfo(path, {user: true, immediate: true}).catch(error => {
    console.warn('fs info failed', path, error);
    return null;
  })));
  const relativeCopyEntries = await fileTreeRelativeCopyEntries(row, selectedPaths, infos, options);
  if (!menu.isConnected || !sameFileTreeContextMenuSelection(fullPath, selectedPaths)) return;
  renderFileTreeContextMenu(menu, row, fullPath, entry, selectedPaths, infos, relativeCopyEntries, options);
}

function showFileTreeContextMenu(row, fullPath, entry, x, y, options = {}) {
  closeFileContextMenu();
  closeTerminalContextMenu();
  closeSessionContextMenu();
  closeFileImagePreview();
  closeOtherSessionPopovers(null);
  // The repo-info hover popover (branch/SHA/dirty) has its own show/hide timers and open-state
  // tracked on the row; hiding only the popover DOM node leaves that state armed, so a still-hot
  // pointermove over the row can reopen it right behind the context menu. Route through its own
  // controller when bound so timers and state are reset the same way any other dismissal is.
  row?.__yomuxRepoHoverController?.closeNow?.();
  hideFileTreeRepoPopover();
  if (!fileExplorerSelectedPaths.has(fullPath)) selectFileTreePath(fullPath);
  const selectedPaths = fileTreeActionPaths(fullPath);
  const menu = document.createElement('div');
  menu.className = 'terminal-context-menu file-context-menu context-menu-icon-rows';
  menu.setAttribute('role', 'menu');
  const pendingRelativeCopyEntries = selectedPaths.map(() => ({available: false, text: '', reason: 'pending'}));
  renderFileTreeContextMenu(menu, row, fullPath, entry, selectedPaths, [], pendingRelativeCopyEntries, options);
  fileContextMenu.open(menu, x, y);
  void refreshFileTreeContextMenu(menu, row, fullPath, entry, selectedPaths, options);
}

let activeFileGetInfo = null;

function fileGetInfoMetadataAvailable(metadata) {
  const nullableFields = ['owner', 'owner_id', 'group', 'group_id', 'created', 'accessed', 'allocated_size'];
  return metadata != null && nullableFields.every(key => Object.hasOwn(metadata, key))
    && Number.isInteger(metadata.mode) && metadata.mode >= 0 && metadata.mode <= 0o7777
    && typeof metadata.permissions === 'string' && metadata.permissions.length === 10
    && typeof metadata.octal_mode === 'string' && /^[0-7]{4}$/.test(metadata.octal_mode)
    && typeof metadata.metadata_identity === 'string' && metadata.metadata_identity.length > 0
    && typeof metadata.permission_edit_reason === 'string';
}

async function fileMetadataStream(url, options, signal, onProgress) {
  const response = await apiFetch(url, {...options, signal, deadlineMs: 600001});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let terminal = null;
  let failure = null;
  const parser = createFileQuickOpenSseParser((event, payload) => {
    if (event === 'error') failure = new Error(payload.error);
    else if (event === 'done') { terminal = payload; onProgress(payload); }
    else if (event === 'progress') onProgress(payload);
  });
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      parser.feed(decoder.decode(chunk.value, {stream: true}));
    }
    parser.feed(decoder.decode());
    if (failure) throw failure;
    if (!terminal) throw new Error('Filesystem operation ended without a result');
    return terminal;
  } finally {
    await retireStreamReader(reader);
  }
}

async function showFileGetInfo(path) {
  activeFileGetInfo?.close();
  const state = {path, metadata: null, read: new AbortController(), size: null, mutation: null, close: null};
  activeFileGetInfo = state;
  const current = () => activeFileGetInfo === state;
  await showFileEditorDecisionDialog({
    title: 'Get Info', className: 'file-get-info',
    bodyHtml: '<div data-info-header>Loading…</div><div data-info-fields></div><div data-info-size role="status"></div><div data-info-permissions></div><div data-info-result role="status"></div>',
    actions: [{id: 'close', label: 'Close'}],
    onMount: host => {
      state.close = () => host.querySelector('[data-dialog-action]').click();
      const header = host.querySelector('[data-info-header]');
      const fields = host.querySelector('[data-info-fields]');
      const permissions = host.querySelector('[data-info-permissions]');
      const size = host.querySelector('[data-info-size]');
      const result = host.querySelector('[data-info-result]');
      const unavailable = value => value == null || value === '' ? 'Unavailable' : String(value);
      const timestamp = value => value == null ? 'Unavailable' : localizedExactDateTimeFormat(value);
      const showResult = data => {
        result.textContent = `${data.cancelled ? t('finder.info.cancelled') : ''} ${t('finder.info.chmodCounts', data)}`;
        for (const error of data.errors || []) {
          const line = document.createElement('div'); line.textContent = `${error.path}: ${error.error}`; result.appendChild(line);
        }
        if (data.errors_truncated) result.append(document.createTextNode(' Additional path errors omitted.'));
        if (data.operation_error) result.append(document.createTextNode(` ${data.operation_error}`));
      };
      const render = metadata => {
        metadata = metadata || {};
        state.metadata = metadata;
        const complete = fileGetInfoMetadataAvailable(metadata);
        const isDirectory = metadata.kind === 'dir' && !metadata.is_symlink;
        const identity = (name, id) => [name, id == null ? '' : String(id)].filter((value, index, values) => value != null && value !== '' && values.indexOf(value) === index).join(' · ');
        const logicalSize = !isDirectory && metadata.size != null ? `${formatFileSize(metadata.size)} (${metadata.size.toLocaleString()} bytes)` : null;
        const allocatedSize = !isDirectory && metadata.allocated_size != null ? `${formatFileSize(metadata.allocated_size)} on disk` : null;
        header.innerHTML = `<span class="file-info-icon${metadata.kind === 'dir' ? ' is-directory' : ''}" aria-hidden="true"></span><div class="file-info-identity"><strong>${esc(metadata.name || basenameOf(path))}</strong><span>${esc(metadata.is_symlink ? 'Symbolic link' : metadata.kind || 'File')}</span></div><span class="file-info-size">${esc(isDirectory || metadata.size == null ? '' : formatFileSize(metadata.size))}</span>`;
        const general = [
          ['Kind', metadata.is_symlink ? 'Symbolic link' : metadata.kind],
          ...(!isDirectory ? [['Size', [logicalSize, allocatedSize].filter(Boolean).join(' · ') || null]] : []),
          ['Where', path], ['Created', timestamp(metadata.created)], ['Modified', timestamp(metadata.mtime)],
        ];
        const more = [
          ['Accessed', timestamp(metadata.accessed)],
          ...(metadata.realpath && metadata.realpath !== path ? [['Resolved path', metadata.realpath]] : []),
          ...(metadata.is_symlink ? [['Symlink target', metadata.symlink_target]] : []),
        ];
        const sharing = complete ? [
          ['Owner', identity(metadata.owner, metadata.owner_id)], ['Group', identity(metadata.group, metadata.group_id)],
          ['Permissions', `${metadata.permissions} (${metadata.octal_mode})`],
        ] : [];
        const author = metadata.git_history?.[0]?.author;
        if (author) more.push(['Last Git author', author]);
        const metadataRows = entries => `<dl>${entries.map(([label,value]) => `<dt>${esc(label)}</dt><dd>${esc(unavailable(value))}</dd>`).join('')}</dl>`;
        fields.innerHTML = `<details open><summary>General</summary>${metadataRows(general)}</details>${more.length ? `<details><summary>More Info</summary>${metadataRows(more)}</details>` : ''}`;
        const reason = !complete ? 'Get Info metadata is unavailable from this backend. Rebuild and restart the server to enable permissions.'
          : readOnlyMode ? 'Permission changes require a YOmux administrator account' : metadata.permission_edit_reason;
        const disabled = Boolean(reason);
        const permissionRows = ['Owner', 'Group', 'Others'].map((name, index) => `<tr><th scope="row">${name}</th>${[4, 2, 1].map((bit, column) => { const mask = bit << ((2 - index) * 3); return `<td><input type="checkbox" data-permission-bit="${mask}" aria-label="${name} ${['Read', 'Write', 'Execute'][column]}" ${complete && (metadata.mode & mask) ? 'checked' : ''}></td>`; }).join('')}</tr>`).join('');
        const recursiveControl = metadata.kind === 'dir' && !metadata.is_symlink ? '<label><input type="checkbox" data-permission-recursive> Apply recursively</label>' : '';
        permissions.innerHTML = `<details open><summary>Sharing &amp; Permissions</summary>${metadataRows(sharing)}${reason ? `<p ${complete ? '' : 'data-info-warning'} role="status">${esc(reason)}</p>` : ''}<p>OS checks use the account running YOmux.</p>
          <fieldset ${disabled ? 'disabled' : ''}><legend>Access</legend><div class="file-info-access-controls"><table><thead><tr><th scope="col">Account</th><th scope="col">Read</th><th scope="col">Write</th><th scope="col">Execute</th></tr></thead><tbody>${permissionRows}</tbody></table>
          <button type="button" class="file-info-apply-permissions" data-permission-apply hidden>Apply</button></div>${recursiveControl}</fieldset></details>`;
        const applyButton = permissions.querySelector('[data-permission-apply]');
        const syncApplyButton = () => {
          const selectedMode = [...permissions.querySelectorAll('[data-permission-bit]:checked')].reduce((sum,box) => sum | Number(box.dataset.permissionBit), 0);
          applyButton.hidden = disabled || selectedMode === (Number(metadata.mode) & 0o777);
        };
        permissions.querySelectorAll('[data-permission-bit]').forEach(input => input.addEventListener('change', syncApplyButton));
        permissions.querySelector('[data-permission-apply]').addEventListener('click', async () => {
          const mode = [...permissions.querySelectorAll('[data-permission-bit]:checked')].reduce((sum,box) => sum | Number(box.dataset.permissionBit), 0);
          const recursive = permissions.querySelector('[data-permission-recursive]')?.checked === true;
          const inspected = state.metadata;
          try {
            if (recursive) {
              const choice = await showFileEditorDecisionDialog({title: 'Apply permissions recursively?', message: `Apply the exact selected rwx bits (${mode.toString(8).padStart(3,'0')}), including execute, recursively to ${path} and every descendant? Symlinks are skipped. Completed changes cannot be undone by Cancel.`, actions: [{id:'no',label:'No'},{id:'yes',label:'Yes',variant:'danger'}]});
              if (choice !== 'yes' || !current()) return;
            }
            permissions.querySelector('fieldset').disabled = true;
            state.mutation = new AbortController();
            result.innerHTML = '<span>Applying permissions…</span> <button type="button" data-permission-cancel>Cancel</button>';
            result.querySelector('button').onclick = () => state.mutation.abort();
            const changed = await fileMetadataStream('/api/fs/chmod', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path,identity:inspected.metadata_identity,original_mode:inspected.mode,mode,recursive,confirmed:recursive})}, state.mutation.signal, data => {
              if (!current()) return;
              const span = result.querySelector('span');
              if (span) span.textContent = t('finder.info.chmodCounts', data);
            });
            if (!current()) return;
            showResult(changed);
            if (changed.metadata) {
              render(changed.metadata);
              const openState = fileState.get(path);
              if (openState) {
                refreshOpenFileWriteAccess(path, openState, changed.metadata);
                // A prior permission-denied read leaves an error tab with no bytes to preserve.
                // Retry that read after chmod so an already-open editor or preview recovers in place.
                if (openState.kind === 'error' && !openState.externalMissing && !openState.dirty) {
                  await replaceOpenFileStateFromDisk(path, changed.metadata);
                }
              }
            }
            await refreshFileExplorerTrees({force:true,preserveExpanded:true,preserveScroll:true});
          } catch (error) {
            if (current()) result.textContent = state.mutation?.signal.aborted ? `${t('finder.info.cancelled')} ${result.textContent}` : String(error);
          } finally {
            state.mutation = null;
            if (current()) permissions.querySelector('fieldset').disabled = readOnlyMode || !fileGetInfoMetadataAvailable(state.metadata) || Boolean(state.metadata.permission_edit_reason);
          }
        });
      };
      const calculateSize = async () => {
        state.size?.abort();
        const controller = new AbortController(); state.size = controller;
        let lastProgressAt = null;
        let lastProgressData = null;
        size.innerHTML = '<span>Calculating contents…</span> <button type="button" data-size-cancel>Cancel</button> <button type="button" data-size-recalculate>Recalculate</button>';
        size.querySelector('[data-size-cancel]').onclick = () => controller.abort();
        size.querySelector('[data-size-recalculate]').onclick = calculateSize;
        const renderSizeProgress = data => {
          const bytes = Math.max(Number(data.bytes) || 0, Number(data.allocated_bytes) || 0);
          size.querySelector('span').textContent = t('finder.info.sizeCounts', {state: t(data.complete ? 'debug.cost.total' : data.partial ? 'finder.info.partial' : 'finder.info.calculating'), bytes: bytes.toLocaleString(), human_size: formatFileSize(bytes), files: data.files, folders: data.folders, error: data.operation_error || ''});
          size.querySelector('[data-size-cancel]').hidden = data.complete === true;
          if (data.errors_truncated) size.querySelector('span').append(document.createTextNode(' Additional path errors omitted.'));
          size.querySelectorAll('.file-info-size-error').forEach(line => line.remove());
          for (const error of data.errors || []) { const line = document.createElement('div'); line.className = 'file-info-size-error'; line.textContent = `${error.path}: ${error.error}`; size.appendChild(line); }
          lastProgressData = data;
        };
        try {
          const final = await fileMetadataStream(`/api/fs/directory-size?path=${encodeURIComponent(path)}`, {}, controller.signal, data => {
            if (!current() || state.size !== controller) return;
            const now = performance.now();
            if (data.complete || lastProgressAt === null || now - lastProgressAt >= 1000) {
              lastProgressAt = now;
              renderSizeProgress(data);
            }
          });
          if (current() && state.size === controller && final !== lastProgressData) renderSizeProgress(final);
        } catch (error) {
          if (current() && state.size === controller) {
            size.querySelector('[data-size-cancel]').hidden = true;
            size.querySelector('span').textContent = controller.signal.aborted ? `Cancelled (partial). ${size.querySelector('span').textContent}` : String(error);
          }
        }
      };
      void (async () => {
        try {
          const metadata = await apiFetchJson(`/api/fs/info?path=${encodeURIComponent(path)}&include_git=1`, {signal:state.read.signal});
          if (!current()) return;
          render(metadata);
          if (metadata?.kind === 'dir' && metadata.is_symlink !== true) void calculateSize();
        } catch (error) { if (current()) fields.textContent = String(error); }
      })();
    },
  });
  state.read.abort(); state.size?.abort(); state.mutation?.abort();
  if (current()) activeFileGetInfo = null;
}

function fileContextMenuState(entry, selectedPaths, relativeCopyEntries) {
  const multiple = selectedPaths.length > 1;
  const indexAction = fileExplorerIndexContextAction(selectedPaths[0], entry);
  const relativeEntries = Array.isArray(relativeCopyEntries)
    ? relativeCopyEntries.map(item => typeof item === 'string' ? {available: Boolean(item)} : item)
    : [];
  return {
    copyRelativeDisabled: relativeEntries.length !== selectedPaths.length || relativeEntries.some(item => !item?.available),
    // General file reads and downloads still require admin access; Repo Diff uses
    // separate repository read routes and does not enable these file actions.
    openInNewTabDisabled: multiple || entry?.kind !== 'file' || readOnlyMode,
    copyImageDisabled: multiple || !entryIsImageFile(entry) || readOnlyMode,
    downloadDisabled: multiple || entry?.kind !== 'file' || readOnlyMode,
    zipDownloadDisabled: multiple || entry?.kind !== 'dir' || readOnlyMode,
    indexAction,
    indexToggleDisabled: readOnlyMode || multiple || !indexAction,
    renameDisabled: readOnlyMode || multiple,
    deleteDisabled: readOnlyMode,
  };
}

function entryIsImageFile(entry) {
  return entry?.kind === 'file' && previewMediaKindForPath(entry.name || entry.path || '') === 'image';
}

async function copyFilePath(path, label, options = {}) {
  const text = String(path || '');
  await copyTextWithFeedback(text, {...options, statusText: t(label === 'relative' ? 'status.copiedRelativePath' : 'status.copiedPath')});
}

async function copyImageFileToClipboard(path, options = {}) {
  if (!globalThis.ClipboardItem || !navigator?.clipboard?.write) {
    await copyFilePath(path, 'path');
    showLayoutStatus(t('status.imageClipboardUnavailable'));
    return;
  }
  try {
    const result = await fetchRawFileBlob(path);
    if (!result.ok) {
      if (!result.aborted) showFileTransferError(result.error, {fallback: t('common.copyFailed', {error: t('common.requestFailed')})});
      return;
    }
    const blob = await clipboardPngBlob(result.blob);
    await navigator.clipboard.write([new ClipboardItem({'image/png': blob})]);
    showCopyFeedback({button: options.button, statusText: t('status.copiedImage', {name: basenameOf(path)})});
  } catch (error) {
    showFileTransferError(error, {fallback: t('common.copyFailed', {error: userMessageText(error, t('common.requestFailed'))})});
  }
}

function rawFileDownloadUrl(path) {
  return rawFileUrl(path, {download: 1});
}

function downloadFilenameFromContentDisposition(header, fallback = 'download') {
  const text = String(header || '');
  const starMatch = text.match(/filename\*=UTF-8''([^;]+)/i);
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1]).trim() || fallback;
    } catch (_error) {
      return fallback;
    }
  }
  const quotedMatch = text.match(/filename="([^"]+)"/i);
  if (quotedMatch) return quotedMatch[1].trim() || fallback;
  const bareMatch = text.match(/filename=([^;]+)/i);
  return bareMatch ? bareMatch[1].trim() || fallback : fallback;
}

function saveBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'download';
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function showFileTransferError(error, options = {}) {
  const primitiveFallback = typeof error === 'string' || typeof error === 'number' ? String(error) : '';
  const text = userMessageText(error, primitiveFallback || options.fallback || t('fileTransfer.failed')).trim();
  statusErr(esc(text));
  emitNotification('fileTransfer', {
    session: options.session, item: options.item || focusedPanelItem || fileExplorerItemId,
    title: t('fileTransfer.failedTitle'), lines: [text], countdownMs: 20000,
  });
}

async function showFileTransferResponseError(response, fallback = '', options = {}) {
  const payload = await response.json().catch(() => ({}));
  showFileTransferError(payload, {...options, fallback: fallback || response.statusText || `HTTP ${response.status}`});
}

async function triggerFileDownload(path) {
  if (!path) return;
  const label = basenameOf(path) || path;
  showLayoutStatus(t('fileTransfer.downloading', {name: label}));
  try {
    const result = await fetchRawFileBlob(path, {params: {download: 1}});
    if (!result.ok) {
      if (!result.aborted) showFileTransferError(result.error, {fallback: t('fileTransfer.downloadFailed', {name: label})});
      return;
    }
    const filename = downloadFilenameFromContentDisposition(result.contentDisposition, basenameOf(path) || 'download');
    saveBlobDownload(result.blob, filename);
    showLayoutStatus(t('fileTransfer.downloadStarted', {name: filename}));
  } catch (error) {
    showFileTransferError(error, {fallback: t('fileTransfer.downloadFailed', {name: label})});
  }
}

async function openRawFileInNewTab(path) {
  if (!path) return;
  const opened = window.open('about:blank', '_blank');
  if (opened) opened.opener = null;
  try {
    const result = await fetchRawFileBlob(path);
    if (!result.ok) {
      opened?.close?.();
      if (!result.aborted) showFileTransferError(result.error, {fallback: t('preview.openFailed', {path})});
      return;
    }
    const objectUrl = URL.createObjectURL(result.blob);
    if (opened) opened.location.href = objectUrl;
    else window.open(objectUrl, '_blank', 'noopener,noreferrer');
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  } catch (error) {
    opened?.close?.();
    showFileTransferError(error, {fallback: t('preview.openFailed', {path})});
  }
}

async function triggerFolderZipDownload(path) {
  if (!path) return;
  const label = basenameOf(path) || path;
  showLayoutStatus(t('fileTransfer.zipping', {name: label}));
  try {
    const response = await apiFetch(zipFileDownloadUrl(path), {cache: 'no-store', deadlineMs: apiFetchLongOperationDeadlineMs});
    if (!response.ok) {
      await showFileTransferResponseError(response, t('fileTransfer.downloadFailed', {name: label}));
      return;
    }
    const fallbackName = `${basenameOf(path) || 'folder'}.zip`;
    const filename = downloadFilenameFromContentDisposition(response.headers.get('Content-Disposition'), fallbackName);
    const blob = await response.blob();
    saveBlobDownload(blob, filename);
    showLayoutStatus(t('fileTransfer.downloadStarted', {name: filename}));
  } catch (error) {
    showFileTransferError(error, {fallback: t('fileTransfer.downloadFailed', {name: label})});
  }
}

function copyCurrentFileExplorerPath(options = {}) {
  void copyFilePath(displayedFileExplorerRoot() || fileExplorerRoot || homePath || '/', 'path', options);
}

function childNameToPath(root, name) {
  const trimmed = String(name || '').trim();
  if (!trimmed || /[/\x00\r\n]/.test(trimmed)) return '';
  return childPath(normalizeDirectoryPath(root), trimmed);
}

function fileExplorerCreationRoot() {
  return normalizeDirectoryPath(activeTmuxDirectoryPath() || currentFileExplorerRoot());
}

async function createFileExplorerFile() {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyCreateFiles'));
    return;
  }
  const name = window.prompt(t('dialog.newFileName'));
  const path = childNameToPath(fileExplorerCreationRoot(), name);
  if (!path) return;
  try {
    await apiFetchJson('/api/fs/write', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({path, content: '', create_only: true}),
    });
    showLayoutStatus(t('status.created', {name: basenameOf(path)}));
    invalidateFileExplorerRoots([dirnameOf(path)]);
    await refreshFileExplorerTrees();
    await openFileInEditor(path, {name: basenameOf(path)}, {viewMode: 'edit'});
  } catch (error) {
    statusErr(localizedHtml('status.newFileFailed', {error}));
  }
}

async function createFileExplorerFolder() {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyCreateFolders'));
    return;
  }
  const name = window.prompt(t('dialog.newFolderName'));
  const path = childNameToPath(fileExplorerCreationRoot(), name);
  if (!path) return;
  try {
    await apiFetchJson('/api/fs/mkdir', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({path}),
    });
    showLayoutStatus(t('status.created', {name: basenameOf(path)}));
    invalidateFileExplorerRoots([dirnameOf(path)]);
    await refreshFileExplorerTrees();
  } catch (error) {
    statusErr(localizedHtml('status.newFolderFailed', {error}));
  }
}

function fileTreeExpandCollapseAllButtonHtml(action, extraClass = '') {
  const expand = action === 'expand';
  const title = t(expand ? 'changes.expandAll' : 'common.collapseAll');
  const classes = ['file-explorer-header-action', 'file-tree-expand-collapse-all', extraClass].filter(Boolean).join(' ');
  return `<button type="button" class="${esc(classes)}" data-file-tree-expand-collapse-all="${expand ? 'expand' : 'collapse'}" title="${esc(title)}" aria-label="${esc(title)}">${fileTreeExpandCollapseAllIconHtml(action)}</button>`;
}

function fileTreeExpandCollapseAllIconHtml(action) {
  const expand = action === 'expand';
  const arrows = expand
    ? '<path d="M6.2 6.2 3 3"/><path d="M3 3h3"/><path d="M3 3v3"/><path d="M9.8 6.2 13 3"/><path d="M13 3h-3"/><path d="M13 3v3"/><path d="M6.2 9.8 3 13"/><path d="M3 13h3"/><path d="M3 13v-3"/><path d="M9.8 9.8 13 13"/><path d="M13 13h-3"/><path d="M13 13v-3"/>'
    : '<path d="M3 3 6.2 6.2"/><path d="M6.2 6.2h-3"/><path d="M6.2 6.2v-3"/><path d="M13 3 9.8 6.2"/><path d="M9.8 6.2h3"/><path d="M9.8 6.2v-3"/><path d="M3 13l3.2-3.2"/><path d="M6.2 9.8h-3"/><path d="M6.2 9.8v3"/><path d="M13 13 9.8 9.8"/><path d="M9.8 9.8h3"/><path d="M9.8 9.8v3"/>';
  return `<svg class="file-tree-expand-collapse-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${arrows}</svg>`;
}

function fileTreeExpandCollapseAllButtonsHtml(extraClass = '') {
  return `${fileTreeExpandCollapseAllButtonHtml('expand', extraClass)}${fileTreeExpandCollapseAllButtonHtml('collapse', extraClass)}`;
}

async function fileExplorerDirectoryPathsForRoot(root = currentFileExplorerRoot()) {
  const normalizedRoot = normalizeDirectoryPath(root);
  const seen = new Set([normalizedRoot]);
  const result = [];
  const queue = [normalizedRoot];
  while (queue.length) {
    const directory = queue.shift();
    const entries = await fetchDirectory(directory);
    if (!Array.isArray(entries)) continue;
    for (const entry of sortedFileTreeEntries(entries, fileExplorerTreeSortModeForView('finder'), {includeHidden: fileExplorerShowHidden})) {
      if (entry?.kind !== 'dir') continue;
      const child = childPath(directory, entry.name);
      if (seen.has(child)) continue;
      seen.add(child);
      result.push(child);
      queue.push(child);
    }
  }
  return result;
}

function addFileExplorerExpandedPathAncestors(path, root = currentFileExplorerRoot()) {
  const normalizedRoot = normalizeDirectoryPath(root || '');
  const target = normalizeDirectoryPath(path || '');
  if (!normalizedRoot || !target || target === normalizedRoot || !pathIsInsideDirectory(target, normalizedRoot)) return false;
  let changed = false;
  let parent = normalizedRoot;
  for (const part of childPathParts(normalizedRoot, target)) {
    const nextPath = childPath(parent, part);
    if (!fileExplorerExpanded.has(nextPath)) {
      fileExplorerExpanded.add(nextPath);
      changed = true;
    }
    parent = nextPath;
  }
  return changed;
}

async function expandSyncFileExplorerAffectedDirectories() {
  const plan = fileExplorerSyncPlan(fileExplorerSyncCommandSessionTarget());
  const root = normalizeDirectoryPath(plan.root || currentFileExplorerRoot());
  if (!root) return false;
  resetFileExplorerSyncManualCollapsesIfNeeded(plan);
  const paths = fileExplorerSyncExplicitExpansionTargets(plan, root);
  resetFileExplorerAppliedSyncPlan();
  if (root !== currentFileExplorerRoot()) {
    const opened = await openFileExplorerAt(root, {preserveExpanded: false, preserveScroll: false});
    if (!opened) return false;
  }
  const generation = ++fileExplorerSyncState.generation;
  let changed = false;
  for (const path of paths) {
    changed = addFileExplorerExpandedPathAncestors(path, root) || changed;
  }
  if (changed) await refreshFileExplorerTrees({preserveExpanded: true, preserveScroll: true});
  for (const path of paths) {
    if (generation !== fileExplorerSyncState.generation) return changed;
    changed = await expandFileExplorerTreesToPath(path, root, generation, {scrollIntoView: false, auto: true}) || changed;
  }
  setFileExplorerVisibleSyncTarget(plan.session, root);
  rememberFileExplorerSyncExpandedState(plan.session, root);
  markFileExplorerSyncPlanApplied(plan);
  scheduleFileTreeMetadataRefresh({highlightsOnly: true});
  if (typeof syncServerWatchRoots === 'function') syncServerWatchRoots();
  return changed;
}

async function expandAllFileExplorerDirectories() {
  if (fileExplorerRootMode === 'sync') {
    await expandSyncFileExplorerAffectedDirectories();
    return;
  }
  const paths = await fileExplorerDirectoryPathsForRoot(currentFileExplorerRoot());
  fileExplorerExpanded.clear();
  for (const path of paths) fileExplorerExpanded.add(path);
  rememberFileExplorerSyncExpandedState();
  await refreshFileExplorerTrees({preserveExpanded: true, preserveScroll: true});
  if (typeof syncServerWatchRoots === 'function') syncServerWatchRoots();
}

async function collapseAllFileExplorerDirectories() {
  if (fileExplorerRootMode === 'sync') {
    const plan = fileExplorerSyncPlan(fileExplorerSyncCommandSessionTarget());
    for (const path of fileExplorerSyncExpansionPaths(plan)) rememberFileExplorerSyncManualCollapse(path);
  }
  fileExplorerExpanded.clear();
  rememberFileExplorerSyncExpandedState();
  await refreshFileExplorerTrees({preserveExpanded: false, preserveScroll: true});
  if (typeof syncServerWatchRoots === 'function') syncServerWatchRoots();
}

function fileExplorerToolbarView(container = null) {
  return fileExplorerViewForItem(container?.closest?.('.file-explorer-panel')?.dataset?.panelItem)
    || fileExplorerViewForItem(container?.dataset?.panelItem)
    || normalizeFileExplorerMode(fileExplorerMode);
}

async function setAllFileTreeDirectoriesExpanded(source, expand, options = {}) {
  const view = options.view || fileExplorerToolbarView(source);
  if (view === 'tabber') return;
  if (view === 'differ' || source?.closest?.('.file-explorer-changes-panel')) {
    setAllFileExplorerChangesDirectoriesExpanded(expand);
    return;
  }
  if (expand) await expandAllFileExplorerDirectories();
  else await collapseAllFileExplorerDirectories();
}

function handleFileExplorerTreeToolbarAction(container, event) {
  const action = event.target.closest('[data-file-explorer-tree-dates], [data-file-explorer-permissions], [data-file-tree-expand-collapse-all]');
  if (!action || !container?.contains(action)) return false;
  event.preventDefault();
  event.stopPropagation();
  const view = fileExplorerToolbarView(container);
  if (action.matches('[data-file-explorer-permissions]')) {
    toggleFileExplorerPermissions();
  } else if (action.matches('[data-file-tree-expand-collapse-all]')) {
    setAllFileTreeDirectoriesExpanded(action, action.dataset.fileTreeExpandCollapseAll === 'expand', {view})
      .catch(error => statusErr(localizedHtml('status.treeActionFailed', {error})));
  } else {
    cycleFileExplorerTreeDateMode(view);
  }
  return true;
}

function handleFileExplorerTreeToolbarChange(container, event) {
  const select = event.target.closest('[data-file-explorer-tree-sort]');
  if (!select || !container?.contains(select)) return false;
  event.preventDefault();
  event.stopPropagation();
  setFileExplorerViewSetting(fileExplorerToolbarView(container), 'treeSortMode', select.value);
  return true;
}

function bindFileExplorerHeaderActions(container = document) {
  if (!container) return null;
  return bindScopedOnce(container, 'file-explorer-header-actions', scope => {
  normalizeAppOwnedControls(container);
  scope.ownEvent('click', container, 'click', event => {
    if (handleFileExplorerTreeToolbarAction(container, event)) return;
    const action = event.target.closest('[data-file-explorer-new-file], [data-file-explorer-new-folder], [data-file-explorer-refresh], [data-file-explorer-collapse], [data-file-explorer-tree-dates], [data-file-explorer-permissions], [data-file-tree-expand-collapse-all]');
    if (!action || !container.contains(action)) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.matches('[data-file-explorer-new-file]')) createFileExplorerFile();
    else if (action.matches('[data-file-explorer-new-folder]')) createFileExplorerFolder();
    else if (action.matches('[data-file-explorer-refresh]')) {
    const view = fileExplorerToolbarView(container);
    if (view === 'tabber') {
      fetchTabberActivity();
      refreshTabberPanels();
    } else if (view === 'differ') fetchSessionFiles({destination: 'differ', session: fileExplorerSessionFilesTargetSession(), force: true});
      else {
        // A user-requested refresh must bypass the Finder directory cache; otherwise the control
        // only repaints cached rows and cannot reveal filesystem changes.
        syncServerWatchRoots({immediate: true, force: true, user: true});
        refreshFileExplorerTrees({fresh: true});
        fetchSessionFiles({destination: 'finder', session: fileExplorerFinderTargetSession(), silent: true, force: true});
      }
    } else if (action.matches('[data-file-explorer-collapse]')) {
      collapseAllFileExplorerDirectories().catch(error => statusErr(localizedHtml('status.collapseFailed', {error})));
    }
  });
  scope.ownEvent('change', container, 'change', event => {
    handleFileExplorerTreeToolbarChange(container, event);
  });
  });
}

async function deleteFileTreePath(fullPath, entry, paths = null, options = {}) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyDeleteFiles'));
    return;
  }
  const deletePaths = compactNestedPaths(paths || fileTreeActionPaths(fullPath));
  const kind = t(entry.kind === 'dir' ? 'dialog.delete.kindDirectory' : 'dialog.delete.kindFile');
  const confirmText = tPlural('dialog.delete', deletePaths.length, {
    kind,
    path: deletePaths[0],
    paths: deletePaths.join('\n'),
  });
  if (!window.confirm(confirmText)) return;
  if (!await confirmLargeDirectoryDeletes(deletePaths, fullPath, entry)) return;
  const closeItem = options.closeOpenEditorItem;
  const closePath = closeItem && isFileEditorItem(closeItem) ? fileItemPath(closeItem) : '';
  if (closePath && deletePaths.includes(closePath) && fileEditorStateForItem(closePath, closeItem)?.dirty) {
    const closedState = await confirmDirtyFileClose(closePath, panelNodes.get(closeItem));
    if (!closedState) return;
  }
  try {
    const deleteRequests = deletePaths.map(path => apiFetchJson('/api/fs/delete', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path}),
      }));
    // Remove the rows as soon as deletion is accepted by the browser. The requests remain authoritative;
    // a failure below refreshes the directory and restores any path that still exists.
    for (const path of deletePaths) fileExplorerSelectedPaths.delete(path);
    markFileExplorerDeletedPaths(deletePaths);
    if (deletePaths.includes(fileExplorerSelectionAnchor)) fileExplorerSelectionAnchor = null;
    invalidateFileExplorerRoots(deletePaths.map(dirnameOf));
    removeFileTreePathsImmediately(deletePaths);
    const results = await Promise.allSettled(deleteRequests);
    const deletedPaths = deletePaths.filter((path, index) => results[index].status === 'fulfilled');
    for (const path of Array.from(fileState.keys())) {
      if (!deletedPaths.some(deletedPath => path === deletedPath || path.startsWith(`${deletedPath}/`))) continue;
      if (closePath === path) {
        await removeOpenFile(path, {confirmDirty: false, render: false, item: closeItem});
        if (!fileState.has(path)) continue;
      }
      syncOpenFileContentFromPanels(path);
      if (fileState.get(path)?.dirty) markOpenFileMissing(path);
      else removeOpenFile(path, {confirmDirty: false, render: false});
    }
    const failedPaths = deletePaths.filter((path, index) => results[index].status === 'rejected');
    if (failedPaths.length) {
      clearFileExplorerDeletedPaths(failedPaths);
      invalidateFileExplorerRoots(failedPaths.map(dirnameOf));
      await refreshFileExplorerTrees({fresh: true});
      throw results[deletePaths.indexOf(failedPaths[0])].reason;
    }
    showLayoutStatus(tPlural('status.deleted', deletePaths.length, {name: basenameOf(deletePaths[0])}));
    await refreshFileExplorerTrees();
    if (typeof refreshVisibleSessionFilesSurfaces === 'function') {
      await refreshVisibleSessionFilesSurfaces({silent: true, force: true});
    }
    renderSessionButtons();
    renderPaneTabStrips();
  } catch (error) {
    statusErr(localizedHtml('status.deleteFailed', {error}));
  }
}

function fileTreeEntryFromRow(path) {
  const row = document.querySelector(`.file-tree-row[data-path="${cssEscape(path)}"]`);
  if (!row) return null;
  return {
    kind: row.dataset.kind || '',
    name: row.dataset.name || basenameOf(path),
    is_repo: row.dataset.isRepo === 'true',
  };
}

async function fileTreeDeleteEntryForPath(path, primaryPath, primaryEntry = null) {
  if (path === primaryPath && primaryEntry?.kind) return primaryEntry;
  const rowEntry = fileTreeEntryFromRow(path);
  if (rowEntry?.kind) return rowEntry;
  try {
    return await fetchFilePathInfo(path, {fresh: true});
  } catch (error) {
    console.warn('delete path info failed', path, error);
    return null;
  }
}

async function confirmLargeDirectoryDeletes(deletePaths, primaryPath, primaryEntry = null) {
  for (const path of deletePaths) {
    const entry = await fileTreeDeleteEntryForPath(path, primaryPath, primaryEntry);
    if (entry?.kind !== 'dir') continue;
    let count = null;
    try {
      const payload = await fetchDirectoryFileCount(path);
      count = Number(payload?.files);
    } catch (error) {
      console.warn('directory delete count failed', path, error);
      if (!window.confirm(t('dialog.delete.countFailed', {path}))) return false;
      continue;
    }
    if (!Number.isFinite(count) || count <= 5) continue;
    if (!window.confirm(t('dialog.delete.largeDirectory', {count: Math.round(count), path}))) return false;
  }
  return true;
}

// C10: keyboard delete for the Finder tree. macOS Finder deletes the selection with Command-Delete (plain
// Delete is a text-edit key on Mac), so on a Mac UI require metaKey+Backspace/Delete; on PC/File Explorer a
// plain Delete works. Returns true once it has consumed the event so the global tab-close shortcut (which
// also binds Mod+Delete) does NOT also fire. Guarded against text/rename inputs, readonly, and no selection.
// File Explorer / Finder-style keyboard navigation over the SHARED selection. Works for the Finder AND the
// Differ (both render `.file-tree-row`). Arrow Up/Down move the lead (cursor) and single-select it; Shift+
// Arrow (and Shift+Home/End) extend the range from the anchor; Home/End jump; Mod+A selects all. Same
// surface gating as handleFileExplorerDeleteShortcut so it only fires when the Finder/Differ is active and
// not while typing in a rename input. Returns true if it handled the key.
// macOS Finder list-view keyboard PARITY. This is the PURE key->intent map (unit-tested in
// layout_url.test.js) so the bindings are verifiable without a DOM. mods: {shift, mod (Cmd on Mac /
// Ctrl on PC), alt}. Returns an intent string or null (key not claimed).
function fileExplorerKeyIntent(key, mods) {
  if (mods.alt) return null;
  const shift = mods.shift === true;
  const mod = mods.mod === true;
  switch (key) {
    case 'Enter': return (mod || shift) ? null : 'rename';                          // Finder Return = rename
    case 'ArrowDown': return mod ? 'open' : (shift ? 'extend-down' : 'move-down');  // Cmd-Down = open
    case 'ArrowUp': return mod ? 'enclosing' : (shift ? 'extend-up' : 'move-up');   // Cmd-Up = enclosing folder
    case 'ArrowRight': return (mod || shift) ? null : 'expand';                     // expand / step into first child
    case 'ArrowLeft': return (mod || shift) ? null : 'collapse';                    // collapse / step to parent
    case 'Home': return mod ? null : (shift ? 'extend-home' : 'move-home');
    case 'End': return mod ? null : (shift ? 'extend-end' : 'move-end');
    case ' ': return (mod || shift) ? null : 'preview';                             // Space = Quick Look (preview)
    default: break;
  }
  if (mod && (key === 'o' || key === 'O')) return 'open';                           // Cmd-O = open
  if (mod && (key === 'a' || key === 'A')) return 'select-all';                     // Cmd-A = select all
  if (!mod && typeof key === 'string' && key.length === 1 && key !== ' ') return 'typeahead';   // type-to-select
  return null;
}

let fileExplorerTypeaheadBuffer = '';
let fileExplorerTypeaheadTimer = null;

// macOS Finder type-ahead: accumulate typed chars (buffer resets after a pause); pressing the SAME single
// char again cycles to the next match. Selects the first row whose name starts with the buffer, searching
// forward from the lead (wrapping).
function fileExplorerTypeaheadSelect(rows, leadIndex, char, selectLead) {
  if (fileExplorerTypeaheadTimer) clearTimeout(fileExplorerTypeaheadTimer);
  fileExplorerTypeaheadTimer = setTimeout(() => { fileExplorerTypeaheadBuffer = ''; }, fileExplorerTypeaheadClearMs);
  const lower = char.toLowerCase();
  const cycling = fileExplorerTypeaheadBuffer === lower;
  fileExplorerTypeaheadBuffer = cycling ? lower : (fileExplorerTypeaheadBuffer + lower);
  const prefix = fileExplorerTypeaheadBuffer;
  const nameOf = row => String(row.dataset.name || basenameOf(row.dataset.path)).toLowerCase();
  const start = leadIndex < 0 ? 0 : (cycling ? leadIndex + 1 : leadIndex);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[(start + i) % rows.length];
    if (nameOf(row).startsWith(prefix)) { selectLead(row); return; }
  }
}

// The tree row's aria-expanded state and its descendants must always use this one state calculation. Finder
// opts into expansion, while Differ defaults to expanded and persists only folders the user collapsed.
function fileTreeDirectoryExpanded(fullPath, options = {}) {
  if (options.collapsedSet instanceof Set) return !options.collapsedSet.has(fullPath);
  if (options.differMode === true || options.row?.closest?.('.file-explorer-changes-panel')) {
    return !changesFolderCollapsed.has(fullPath);
  }
  return fileExplorerPendingExpansions.has(fullPath)
    || options.autoExpand === true
    || (options.expandedSet instanceof Set ? options.expandedSet : fileExplorerExpanded).has(fullPath);
}
function setFileTreeDirectoryExpanded(row, fullPath, expand) {
  if (row.closest('.file-explorer-changes-panel')) {
    if (expand) changesFolderCollapsed.delete(fullPath);
    else changesFolderCollapsed.add(fullPath);
    writeStoredChangesFolderCollapsed();
    renderFileExplorerChangesPanels({force: true});
    return;
  }
  if (expand) expandDirectoryRow(row, fullPath, {manual: true});
  else collapseDirectoryRow(row, fullPath, {manual: true});
}

const finderTreeInteractionController = createSharedTreeInteractionController({
  name: 'finder',
  rowSelector: '.file-tree-row[data-path]',
  allowRange: true,
  allowSelectAll: true,
  applyCurrentClasses: false,
  isRowSelectable: row => Boolean(
    row
    && !row.dataset.tabberType
    && !row.closest?.('.file-explorer-changes-panel')
    && (row.dataset.kind === 'file' || row.dataset.kind === 'dir'),
  ),
  selectedIds: () => fileExplorerSelectedPaths,
  getLeadId: () => fileExplorerSelectionLead,
  setLeadId: id => { fileExplorerSelectionLead = id; },
  selectRow(row, id) {
    setFileExplorerSelectionPin(true);
    selectFileTreePath(id || row?.dataset?.path || '');
  },
  selectRange(row, id) {
    setFileExplorerSelectionPin(true);
    selectFileTreeRange(row, id || row?.dataset?.path || '', {clear: true});
  },
  afterSelectAll(rows) {
    setFileExplorerSelectionPin(true);
    fileExplorerSelectionAnchor = rows[0]?.dataset?.path || null;
  },
  isExpanded: row => row?.dataset?.kind === 'dir' && fileTreeDirectoryExpanded(row.dataset.path || '', {row}),
  setExpanded(row, expanded) {
    const path = row?.dataset?.path || '';
    if (!path || row?.dataset?.kind !== 'dir') return;
    setFileTreeDirectoryExpanded(row, path, expanded === true);
  },
});

function finderTreeContainerForEvent(event) {
  const treeSel = '.file-explorer-tree-panel';
  return event?.target?.closest?.(treeSel)
    || (fileExplorerSelectionLead && document.querySelector(`.file-tree-row[data-path="${cssEscape(fileExplorerSelectionLead)}"]`)?.closest?.(treeSel))
    || document.querySelector(`.panel.file-explorer-panel ${treeSel}`)
    || document.querySelector(treeSel)
    || document;
}

function finderTreeLeadRow(container) {
  const rows = finderTreeInteractionController.rows(container);
  const leadIndex = rows.findIndex(item => item.dataset.path === fileExplorerSelectionLead);
  return {
    rows,
    leadIndex: leadIndex >= 0 ? leadIndex : rows.findIndex(item => fileExplorerSelectedPaths.has(item.dataset.path)),
  };
}

function finderTreeRowEntry(row, path) {
  return {
    kind: row?.dataset?.kind,
    name: row?.dataset?.name || basenameOf(path),
    is_repo: row?.dataset?.isRepo === 'true',
  };
}

// File Explorer / Finder-style keyboard nav over the SHARED selection (Finder AND Differ render
// .file-tree-row). Dispatches the PURE fileExplorerKeyIntent map onto the live tree. Same surface gating
// as the delete shortcut. Returns true if it handled the key.
function handleFileExplorerArrowNav(event) {
  // Tabber owns numeric session selection on its own panel. Let its bubbling handler
  // resolve the window row and toggle that exact view instead of consuming the digit as Finder typeahead.
  if (typeof tabberNumericSessionKeyEventIsOwned === 'function' && tabberNumericSessionKeyEventIsOwned(event)) return false;
  const intent = fileExplorerKeyIntent(event.key, {shift: event.shiftKey, mod: event.metaKey || event.ctrlKey, alt: event.altKey});
  if (!intent) return false;
  if (!fileExplorerKeyboardEventAllowsAction(event)) return false;
  const consume = () => { event.preventDefault(); event.stopPropagation(); };
  // Cmd-Up opens the enclosing folder (move the Finder root up a level) — independent of the row list.
  if (intent === 'enclosing') {
    consume();
    const root = currentFileExplorerRoot();
    const parent = dirnameOf(root);
    if (parent && parent !== root) openFileExplorerManualRoot(parent);
    return true;
  }
  const container = finderTreeContainerForEvent(event);
  const {rows, leadIndex} = finderTreeLeadRow(container);
  if (!rows.length) return false;
  const selectLead = row => finderTreeInteractionController.selectRow(container, row, event);
  if (intent === 'typeahead') { consume(); fileExplorerTypeaheadSelect(rows, leadIndex, event.key, selectLead); return true; }
  // Intents that act on the current lead row.
  if (intent === 'rename' || intent === 'open' || intent === 'preview') {
    if (leadIndex < 0) return false;
    const leadRow = rows[leadIndex];
    const leadPath = leadRow.dataset.path;
    const isDir = leadRow.dataset.kind === 'dir';
    const entry = finderTreeRowEntry(leadRow, leadPath);
    if (intent === 'rename') {                     // Finder Return = rename; tracked files move via git mv (backend)
      consume();
      beginFileTreeRename(leadRow, leadPath, entry);
      return true;
    }
    if (intent === 'open') {                       // Cmd-O / Cmd-Down: open
      consume();
      if (!isDir) openFileInEditor(leadPath, entry);
      else openFileExplorerManualRoot(leadPath);   // Finder: open a folder = descend into it
      return true;
    }
    if (intent === 'preview') {                    // Space = Quick Look-style preview (image popover) of a file
      consume();
      if (document.querySelector('.file-image-preview-popover')) closeFileImagePreview();
      else if (!isDir) openFileImagePreview(leadRow, leadPath, entry);
      return true;
    }
  }
  return finderTreeInteractionController.handleKeydown(event, container);
}

function handleFileExplorerDeleteShortcut(event) {
  const key = String(event.key || '').toLowerCase();
  if (key !== 'backspace' && key !== 'delete') return false;
  if (isMacPlatform()) {
    if (!(event.metaKey === true && event.ctrlKey !== true && event.altKey !== true)) return false;
  } else if (key !== 'delete' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return false;
  }
  // Only when the Finder is the active surface and not while editing text (rename input, etc.).
  if (!eventTargetIsFileExplorerSurface(event.target) && !isFileExplorerItem(focusedPanelItem)) return false;
  if (!globalShortcutTargetAllowsAppAction(event.target)) return false;
  const paths = compactNestedPaths(Array.from(fileExplorerSelectedPaths));
  if (!paths.length) return false;
  event.preventDefault();
  event.stopPropagation();
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyDeleteFiles'));
    return true;
  }
  const primary = paths[0];
  const row = document.querySelector(`.file-tree-row[data-path="${cssEscape(primary)}"]`);
  const entry = row
    ? {kind: row.dataset.kind, name: row.dataset.name || basenameOf(primary), is_repo: row.dataset.isRepo === 'true'}
    : {kind: 'file', name: basenameOf(primary)};
  deleteFileTreePath(primary, entry, paths);
  return true;
}

function beginFileTreeRename(row, fullPath, entry) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyRenameFiles'));
    return;
  }
  closeFileContextMenu();
  const targetRow = row || document.querySelector(`.file-tree-row[data-path="${cssEscape(fullPath)}"]`);
  const nameNode = targetRow?.querySelector('.file-tree-name');
  if (!targetRow || !nameNode) return;
  fileTreeRenamePath = fullPath;
  selectFileTreePath(fullPath);
  targetRow.classList.add('renaming');
  targetRow.draggable = false;
  const currentName = entry?.name || basenameOf(fullPath);
  const input = document.createElement('input');
  input.className = 'file-tree-rename-input';
  input.value = currentName;
  input.setAttribute('aria-label', t('common.renameNamed', {name: currentName}));
  nameNode.replaceChildren(input);
  let finished = false;
  let commitInFlight = false;
  const finish = async commit => {
    if (finished || commitInFlight) return;
    if (!commit) {
      finished = true;
      fileTreeRenamePath = null;
      targetRow.classList.remove('renaming');
      targetRow.draggable = entry.kind === 'file' || entry.kind === 'dir';
      nameNode.textContent = currentName;
      return;
    }
    const nextName = input.value.trim();
    if (!nextName || nextName === currentName) {
      finish(false);
      return;
    }
    commitInFlight = true;
    const renamed = await renameFileTreePath(fullPath, entry, nextName);
    if (renamed) finished = true;
    else {
      commitInFlight = false;
      input.focus();
    }
  };
  input.addEventListener('click', event => event.stopPropagation());
  input.addEventListener('dblclick', event => event.stopPropagation());
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
  setTimeout(() => {
    input.focus();
    const dot = currentName.lastIndexOf('.');
    const selectEnd = dot > 0 ? dot : currentName.length;
    input.setSelectionRange(0, selectEnd);
  }, 0);
}

async function renameFileTreePath(fullPath, entry, newName) {
  if (readOnlyMode) {
    statusErr(localizedHtml('status.readOnlyRenameFiles'));
    return false;
  }
  const currentName = entry?.name || basenameOf(fullPath);
  const trimmed = newName.trim();
  if (!trimmed || trimmed === currentName) return false;
  try {
    const payload = await apiFetchJson('/api/fs/rename', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({path: fullPath, new_name: trimmed}),
    });
    const newPath = payload.path;
    markFileIndexRootsRefreshing(payload.reindex_roots);
    applyFileTreePathMapping(fullPath, newPath);
    showLayoutStatus(t('common.renamed', {oldName: currentName, newName: trimmed}));
    invalidateFileExplorerRoots([dirnameOf(fullPath), dirnameOf(newPath)]);
    await refreshFileExplorerTrees();
    return true;
  } catch (error) {
    statusErr(localizedHtml('status.renameFailed', {error}));
    return false;
  }
}

// Finder owns file moves at document capture, before pane-layout drop bridges.
// Keep one pending owner through confirmation and the operation receipt.
let fileTreeMovePending = false;
const fileTreeMovePaths = new Set();

function fileTreeMovePendingForPath(path) {
  return [...fileTreeMovePaths].some(root => path === root || path.startsWith(`${root}/`));
}

function finderMoveSources(dataTransfer, payload = null) {
  if (!dataTransfer || Array.from(dataTransfer.types || []).includes('Files') || dataTransfer.files?.length) {
    throw new Error(t('finder.move.desktopRejected'));
  }
  const raw = payload?.paths || (payload?.path ? [payload.path] : null);
  const lines = raw || String(dataTransfer.getData('text/uri-list') || dataTransfer.getData('text/plain') || '').split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  const paths = lines.map(line => {
    let path = String(line);
    if (/^file:/i.test(path)) {
      const url = new URL(path);
      if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost') || url.search || url.hash) throw new Error(t('finder.move.invalidPaths'));
      path = decodeURIComponent(url.pathname);
    }
    if (!path.startsWith('/') || /[\x00\r\n]/.test(path)) throw new Error(t('finder.move.invalidPaths'));
    return normalizeDirectoryPath(path);
  });
  const unique = [...new Set(paths)];
  if (!unique.length || unique.length > 64) throw new Error(t('finder.move.invalidPaths'));
  return unique.filter(path => !unique.some(parent => parent !== path && path.startsWith(`${parent}/`)));
}

function finderMoveDropTarget(event) {
  const tree = event.target?.closest?.('#fileExplorerTree, .file-explorer-tree-panel');
  if (!tree || tree.closest('.file-explorer-changes-panel, .file-explorer-differ, .file-explorer-tabber, .tabber-panel')) return null;
  const row = event.target.closest('.file-tree-row[data-path]');
  const path = row?.dataset.path;
  const isDirectory = row?.classList.contains('dir') || row?.dataset.kind === 'dir';
  return {element: row || tree, destination: path ? (isDirectory ? path : dirnameOf(path)) : currentFileExplorerRoot()};
}

function clearFinderMoveDropPreview() {
  document.querySelectorAll('.finder-move-drop-target').forEach(node => node.classList.remove('finder-move-drop-target'));
}


function finderMoveTargetPath(source, destination) {
  return `${destination === '/' ? '' : destination}/${basenameOf(source)}`;
}

function finderMovePathDiffHtml(source, target) {
  let commonPrefix = 0;
  while (commonPrefix < source.length && commonPrefix < target.length && source[commonPrefix] === target[commonPrefix]) commonPrefix += 1;
  let commonSuffix = 0;
  while (commonSuffix < source.length - commonPrefix && commonSuffix < target.length - commonPrefix
    && source[source.length - commonSuffix - 1] === target[target.length - commonSuffix - 1]) commonSuffix += 1;
  const render = path => {
    const changedEnd = path.length - commonSuffix;
    if (changedEnd === commonPrefix) return esc(path);
    const changed = path.slice(commonPrefix, changedEnd);
    const trailingSeparator = changed.endsWith('/');
    const emphasized = trailingSeparator ? changed.slice(0, -1) : changed;
    return `${esc(path.slice(0, commonPrefix))}<strong class="finder-move-diff">${esc(emphasized)}</strong>${trailingSeparator ? '/' : ''}${esc(path.slice(changedEnd))}`;
  };
  return {sourceHtml: render(source), targetHtml: render(target)};
}

function finderMoveKindLabel(kind) {
  if (kind === 'file') return t('popover.kind.file');
  const key = kind === 'dir' ? 'directory' : kind === 'symlink' ? 'symlink' : 'other';
  return t(`finder.move.kind.${key}`);
}

async function confirmFinderMove(paths, destination) {
  if (readOnlyMode || fileTreeMovePending) return false;
  fileTreeMovePending = true;
  let requestStarted = false;
  let outcomeKnown = false;
  let mappingsApplied = false;
  try {
    if (paths.some(path => destination === path || destination.startsWith(`${path}/`) || dirnameOf(path) === destination)) throw new Error(t('finder.move.invalidDestination'));
    for (const path of paths) {
      fileTreeMovePaths.add(path);
      fileTreeMovePaths.add(finderMoveTargetPath(path, destination));
    }
    for (const [path, owner] of fileEditorSaveOwners) {
      if (fileTreeMovePendingForPath(path) && (owner.active || owner.pending || owner.conflict)) throw new Error(t('finder.move.savePending'));
    }
    const targets = paths.map(path => finderMoveTargetPath(path, destination));
    for (const path of fileState.keys()) {
      if (targets.some(target => path === target || path.startsWith(`${target}/`))) throw new Error(t('finder.move.destinationOpen', {path}));
    }
    const comparisonHtml = paths.map(path => {
      const target = finderMoveTargetPath(path, destination);
      const {sourceHtml, targetHtml} = finderMovePathDiffHtml(path, target);
      return `<div class="finder-move-comparison">
        <div class="finder-move-from">${esc(t('finder.move.confirm'))}</div>
        <div class="finder-move-source">${sourceHtml}</div>
        <div class="finder-move-arrow">&#8595;</div>
        <div class="finder-move-target">${targetHtml}</div>
      </div>`;
    }).join('');
    const confirmation = await showFileEditorDecisionDialog({
      title: t('finder.move.title'),
      bodyHtml: comparisonHtml,
      actions: [
        {id: 'no', label: t('finder.move.no')},
        {id: 'yes', label: t('finder.move.yes')},
      ],
      focusSelector: '[data-dialog-action="no"]',
      className: 'finder-move-dialog',
    });
    if (confirmation !== 'yes') return false;
    // Flush pending surface edits into the canonical buffer without saving them.
    for (const path of fileState.keys()) if (fileTreeMovePendingForPath(path)) syncOpenFileContentFromPanels(path);
    showLayoutStatus(t('finder.move.progress'));
    requestStarted = true;
    const resolutions = {};
    let result;
    while (!result) {
      try {
        result = await apiFetchJson('/api/fs/move', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({paths, destination, resolutions}),
        });
      } catch (error) {
        const payload = error?.payload || error?.result || {};
        const errorCode = String(payload.error_code || payload.error?.code || '');
        const details = payload.error?.details || {};
        const target = String(payload.path || details.path || '');
        if (errorCode !== 'target_exists' || !target) throw error;
        const source = paths.find(path => path === details.source)
          || paths.find(path => finderMoveTargetPath(path, destination) === target && !resolutions[path])
          || paths.find(path => finderMoveTargetPath(path, destination) === target);
        if (!source) throw error;
        const {sourceHtml, targetHtml} = finderMovePathDiffHtml(source, target);
        const choice = await showFileEditorDecisionDialog({
          title: t('finder.move.conflictTitle'),
          bodyHtml: `<div class="finder-move-conflict-message">${esc(t('finder.move.conflictMessage', {name: basenameOf(target)}))}</div>
            <div class="finder-move-comparison">
              <div class="finder-move-source"><span class="finder-move-kind">${esc(finderMoveKindLabel(details.source_kind))}</span><span>${sourceHtml}</span></div>
              <div class="finder-move-arrow">&#8595;</div>
              <div class="finder-move-target"><span class="finder-move-kind">${esc(finderMoveKindLabel(details.target_kind))}</span><span>${targetHtml}</span></div>
            </div>
            ${paths.length > 1 ? `<label class="finder-move-apply-all"><input type="checkbox" data-move-apply-all> ${esc(t('finder.move.applyToAll'))}</label>` : ''}`,
          actions: [
            {id: 'keep_both', label: t('finder.move.keepBoth')},
            {id: 'stop', label: t('yoagent.stop')},
            {id: 'replace', label: t('common.replace'), variant: 'danger'},
          ],
          actionResult: (action, backdrop) => ({
            action,
            applyToAll: Boolean(backdrop.querySelector('[data-move-apply-all]')?.checked),
          }),
          focusSelector: '[data-dialog-action="stop"]',
          className: 'finder-move-dialog finder-move-conflict-dialog',
        });
        if (!choice || typeof choice !== 'object' || choice.action === 'stop' || choice.action === 'cancel') return false;
        if (choice.action === 'replace') {
          if (!details.replacement) throw error;
          if (choice.applyToAll) Object.assign(resolutions, details.replacements);
          resolutions[source] = details.replacement;
        } else if (choice.applyToAll) {
          for (const path of paths) resolutions[path] = choice.action;
        } else {
          resolutions[source] = choice.action;
        }
      }
    }
    outcomeKnown = true;
    const roots = new Set([destination]);
    for (const moved of result.moved || []) {
      applyFileTreePathMapping(moved.old_path, moved.path);
      roots.add(dirnameOf(moved.old_path));
    }
    mappingsApplied = true;
    markFileIndexRootsRefreshing(result.reindex_roots);
    invalidateFileExplorerRoots([...roots]);
    await refreshFileExplorerTrees();
    if (!result.complete) throw new Error(t('finder.move.partial', {count: result.moved?.length || 0, error: result.failed?.error || t('finder.move.failed')}));
    showLayoutStatus(t('finder.move.complete', {count: result.moved.length}));
    return true;
  } catch (error) {
    if (requestStarted && (!outcomeKnown || !mappingsApplied)) {
      // An unacknowledged move may have committed. Do not autosave into its old path.
      for (const [path, state] of fileState) {
        if (fileTreeMovePendingForPath(path)) state.externalError = fileErrorMessageSnapshot(error, 'finder.move.failed');
      }
    }
    statusErr(localizedHtml('finder.move.failure', {error}));
    return false;
  } finally {
    fileTreeMovePaths.clear();
    fileTreeMovePending = false;
    rescheduleAllFileAutosaves();
  }
}

// "name.png" when free, else the first free "name-2.png", "name-3.png", ...
function finderFreeFileName(name, taken) {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  for (let sequence = 2; ; sequence++) {
    const candidate = `${stem}-${sequence}${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

async function finderDirectoryNames(directory) {
  const payload = await apiFetchJson(`/api/fs/fast/list?path=${encodeURIComponent(directory)}`);
  return new Set((payload?.entries || []).map(entry => entry?.name).filter(Boolean));
}

// An editor picture dropped on a Finder folder is saved there as a new file (Save As). The suggested
// name is the picture's own, numbered when taken; the user may change it, and an existing file is never replaced.
// Every picture kind saves the same way: a file is copied byte for byte, an embedded data URI is
// decoded, an inline <svg> is saved from its own markup, and a web picture is downloaded.
async function editorImageSaveBytes(source) {
  const carried = fileEditorImageCarried(source);
  if (!carried) return {error: null};
  if (carried.kind === 'file') {
    const bytes = await fetchRawFileBlob(carried.path);
    return bytes.ok ? {blob: bytes.blob, name: carried.name} : {error: bytes.error};
  }
  if (carried.kind === 'svg') return {blob: new Blob([`${carried.svg}\n`], {type: 'image/svg+xml'}), name: carried.name};
  if (carried.kind === 'data') {
    const blob = dataImageBlob(carried.src);
    return blob ? {blob, name: carried.name} : {error: null};
  }
  try {
    const response = await fetch(carried.src, {mode: 'cors', credentials: 'omit'});
    return response.ok ? {blob: await response.blob(), name: carried.name} : {error: null};
  } catch (error) {
    return {error};
  }
}

function editorImageSavable(source) {
  return fileEditorImageCarriedList(source).length > 0;
}

// YOmux's own dialog, not window.prompt: a browser can silently suppress repeated prompts after the
// user ticks "prevent this page from creating additional dialogs", which turned Save As into a no-op.
async function finderSaveAsName(suggestion) {
  const result = await showFieldsDialog({
    title: t('dialog.newFileName'),
    fields: [{name: 'name', label: t('dialog.newFileName'), value: suggestion}],
    actions: [{id: 'cancel', label: t('common.cancel')}, {id: 'save', label: t('common.save'), primary: true}],
    className: 'finder-save-as-dialog',
  });
  return result?.action === 'save' ? String(result.values.name || '') : '';
}

// One picture opens Save As. Several selected pictures keep their names and ask only when a name is taken,
// as several files dropped in from the computer's file manager do.
async function saveEditorImageIntoFinder(source, destination) {
  const pictures = fileEditorImageSources(source).filter(picture => fileEditorImageCarried(picture));
  const saved = [];
  for (const picture of pictures) {
    const bytes = await editorImageSaveBytes(picture);
    if (!bytes.blob) {
      statusErr(localizedHtml('status.newFileFailed', {error: userMessageText(bytes.error, t('common.requestFailed'))}));
      continue;
    }
    const name = await saveBlobIntoFinder(bytes.blob, bytes.name, destination, {askName: pictures.length === 1});
    if (name) saved.push(name);
  }
  if (saved.length) await finishFinderSave(destination, saved);
  return saved.length > 0;
}

// Writes one blob into a Finder folder under an exact name; an existing file is never replaced.
// With askName the user confirms the name first; otherwise only a taken name opens the dialog,
// prefilled with the next free -2, -3 name. Returns the saved name, or '' when cancelled or failed.
async function saveBlobIntoFinder(blob, originalName, destination, options = {}) {
  const directory = normalizeDirectoryPath(destination);
  let taken = await finderDirectoryNames(directory);
  let suggestion = finderFreeFileName(originalName, taken);
  let ask = Boolean(options.askName) || suggestion !== originalName;
  for (;;) {
    const name = ask ? await finderSaveAsName(suggestion) : suggestion;
    const path = childNameToPath(directory, name);
    if (!path) return '';
    const formData = new FormData();
    formData.append('files', blob, basenameOf(path));
    try {
      await apiFetchJson(`/api/upload?base_dir=${encodeURIComponent(directory)}&exact_name=1`, {
        method: 'POST',
        credentials: 'same-origin',
        body: formData,
      });
    } catch (error) {
      if (error?.code !== 'target_exists' && Number(error?.status) !== 409) {
        statusErr(localizedHtml('status.newFileFailed', {error}));
        return '';
      }
      taken = await finderDirectoryNames(directory);
      suggestion = finderFreeFileName(basenameOf(path), taken);
      ask = true;
      continue;
    }
    return basenameOf(path);
  }
}

async function finishFinderSave(destination, names) {
  showLayoutStatus(t('status.created', {name: names.join(', ')}));
  invalidateFileExplorerRoots([normalizeDirectoryPath(destination)]);
  await refreshFileExplorerTrees();
}

// Files dragged in from the computer's own file manager are copied into the Finder folder.
// One file opens the Save As dialog like a dropped picture; several keep their names and ask
// only on a clash. Folders are refused because a browser drop does not carry them reliably.
async function saveDesktopFilesIntoFinder(dataTransfer, destination) {
  const items = Array.from(dataTransfer?.items || []).filter(item => item.kind === 'file');
  if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
    statusErr(t('finder.upload.foldersRejected'));
    return false;
  }
  const files = Array.from(dataTransfer?.files || []);
  if (!files.length) return false;
  const saved = [];
  for (const file of files) {
    const name = await saveBlobIntoFinder(file, file.name, destination, {askName: files.length === 1});
    if (name) saved.push(name);
  }
  if (saved.length) await finishFinderSave(destination, saved);
  return saved.length > 0;
}

// A press on an editor picture may start a drag toward Finder. Focusing the editor would make a
// following Finder re-root to the file's folder mid-gesture, so the folder under the pointer changed
// before the drop. Reveals requested during that press wait for its release or the drag's end.
const fileExplorerRevealGesture = {held: false, pending: new Map()};

// Returns true when the call was postponed; the latest request per kind runs once the press ends.
function deferFileExplorerRevealDuringPictureGesture(kind, run) {
  if (!fileExplorerRevealGesture.held) return false;
  fileExplorerRevealGesture.pending.set(kind, run);
  return true;
}

function releaseFileExplorerRevealGesture() {
  if (!fileExplorerRevealGesture.held) return;
  fileExplorerRevealGesture.held = false;
  const pending = [...fileExplorerRevealGesture.pending.values()];
  fileExplorerRevealGesture.pending.clear();
  for (const run of pending) run();
}

document.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !event.target?.closest?.('img')?.classList?.contains('prosemirror-image')) return;
  fileExplorerRevealGesture.held = true;
}, true);
for (const type of ['pointerup', 'dragend']) document.addEventListener(type, releaseFileExplorerRevealGesture, true);

// Pointer-driven drags (inline <svg> drawings) never fire HTML drag events, so the preview frame
// reports their moves and release here.
// The browser keeps a pressed pointer's events in the frame it started in, so callers may pass a
// page point instead of a page event; the Finder target is whatever sits under that point.
function finderImageSaveTargetAt(eventOrPoint) {
  const point = eventOrPoint?.target?.closest ? eventOrPoint : {target: document.elementFromPoint(eventOrPoint.x, eventOrPoint.y)};
  return point.target ? finderMoveDropTarget(point) : null;
}

function markFinderImageSaveTarget(event) {
  clearFinderMoveDropPreview();
  const target = finderImageSaveTargetAt(event);
  if (target && !readOnlyMode) target.element.classList.add('finder-move-drop-target');
  return Boolean(target);
}

function dropEditorImageOnFinder(event, id, source) {
  clearFinderMoveDropPreview();
  const target = finderImageSaveTargetAt(event);
  if (!target) return false;
  finishFileEditorImageMove(id);
  if (!readOnlyMode && editorImageSavable(source)) {
    saveEditorImageIntoFinder(source, target.destination).catch(error => statusErr(localizedHtml('status.newFileFailed', {error})));
  }
  return true;
}

for (const phase of ['dragover', 'drop']) {
  document.addEventListener(phase, event => {
    const target = finderMoveDropTarget(event);
    if (!target || hasYomuxDragData(event, 'session') || hasYomuxDragData(event, 'pane')) return;
    const imageDrag = typeof fileEditorImageMovePayload === 'function' ? fileEditorImageMovePayload(event) : null;
    if (imageDrag) {
      // The editor's own document-level drop owner must not also treat this as a cancelled move.
      event.preventDefault();
      event.stopImmediatePropagation();
      clearDropPreview();
      clearFinderMoveDropPreview();
      const allowed = !readOnlyMode && imageDrag.kind === 'internal' && editorImageSavable(imageDrag.source);
      if (phase === 'dragover') {
        event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
        if (allowed) target.element.classList.add('finder-move-drop-target');
        if (typeof clearFileEditorImageDropCaret === 'function') clearFileEditorImageDropCaret();
        return;
      }
      const source = imageDrag.source;
      finishFileEditorImageMove(imageDrag.id);
      cancelDragOperationState();
      if (allowed) {
        saveEditorImageIntoFinder(source, target.destination).catch(error => statusErr(localizedHtml('status.newFileFailed', {error})));
      }
      return;
    }
    const types = Array.from(event.dataTransfer?.types || []);
    const payload = fileDragPayload(event);
    if (!payload && !types.some(type => ['Files', 'text/plain', 'text/uri-list'].includes(type))) return;
    event.preventDefault();
    event.stopPropagation();
    clearDropPreview();
    clearFinderMoveDropPreview();
    if (phase === 'dragover') {
      const desktop = types.includes('Files');
      const allowed = !readOnlyMode && !fileTreeMovePending;
      event.dataTransfer.dropEffect = allowed ? (desktop ? 'copy' : 'move') : 'none';
      if (allowed) target.element.classList.add('finder-move-drop-target');
      return;
    }
    if (readOnlyMode || fileTreeMovePending) return;
    if (types.includes('Files')) {
      cancelDragOperationState();
      saveDesktopFilesIntoFinder(event.dataTransfer, target.destination).catch(error => statusErr(localizedHtml('status.newFileFailed', {error})));
      return;
    }
    try {
      const paths = finderMoveSources(event.dataTransfer, payload);
      cancelDragOperationState();
      confirmFinderMove(paths, target.destination).catch(error => statusErr(localizedHtml('finder.move.failure', {error})));
    }
    catch (error) { statusErr(localizedHtml('finder.move.failure', {error})); }
  }, true);
}
for (const type of ['dragend', 'drop']) document.addEventListener(type, clearFinderMoveDropPreview, true);
document.addEventListener('dragleave', event => {
  const tree = event.target?.closest?.('#fileExplorerTree, .file-explorer-tree-panel');
  if (tree && !tree.contains(event.relatedTarget)) clearFinderMoveDropPreview();
}, true);

async function refreshFileExplorerTrees(options = {}) {
  const refreshOptions = {preserveExpanded: true, preserveScroll: true, ...options};
  if (await refreshFileExplorerTreesInPlace(refreshOptions)) return;
  if (fileExplorerRoot) await openFileExplorerAt(fileExplorerRoot, refreshOptions);
  else await refreshFileExplorerPanelTrees(refreshOptions);
}

async function refreshFileExplorerPanelTrees(options = {}) {
  const panels = Array.from(document.querySelectorAll('.panel.file-explorer-panel'));
  if (!panels.length) return;
  const shouldRestore = options.restoreState !== false && (options.preserveExpanded || options.preserveScroll);
  const previousExpanded = shouldRestore && options.preserveExpanded ? Array.from(fileExplorerExpanded) : [];
  const scrollPositions = shouldRestore && options.preserveScroll ? captureFileExplorerScrollPositions() : null;
  await Promise.all(panels.map(panel => refreshFileExplorerPanelTree(panel, options)));
  if (previousExpanded.length) await restoreFileExplorerExpandedPaths(previousExpanded, currentFileExplorerRoot());
  if (scrollPositions) restoreFileExplorerScrollPositions(scrollPositions);
}

function fileExplorerQualifiedExpandedPaths(root, entriesByDir) {
  return qualifyFileExplorerDirectoryPaths(root, fileExplorerEffectiveExpandedPaths(root), entriesByDir, {
    preserveActiveGeneration: fileExplorerRootMode !== 'sync',
  });
}

async function fileExplorerEntriesByWatchedDirectory(root = currentFileExplorerRoot(), options = {}) {
  const normalizedRoot = normalizeDirectoryPath(root);
  const expandedPaths = fileExplorerEffectiveExpandedPaths(normalizedRoot);
  return fetchFileExplorerSyncListings([normalizedRoot, ...expandedPaths], {
    ...options,
    qualificationContext: {preserveActiveGeneration: true},
  });
}

async function refreshFileExplorerTreesInPlace(options = {}) {
  const root = normalizeDirectoryPath(options.root || currentFileExplorerRoot());
  const syncGeneration = fileExplorerSyncState.generation;
  const entriesByDir = options.entriesByDir instanceof Map
    ? options.entriesByDir
    : await fileExplorerEntriesByWatchedDirectory(root, options);
  const rootEntries = Array.isArray(options.entries) ? options.entries : entriesByDir.get(root);
  if (!rootEntries) return false;
  if (root !== normalizeDirectoryPath(currentFileExplorerRoot())
      || (fileExplorerRootMode === 'sync' && syncGeneration !== fileExplorerSyncState.generation)) return false;
  const publication = activeFileExplorerSyncPublication(root);
  if (publication) return publication.publish(new Map(entriesByDir).set(root, rootEntries));
  const scrollPositions = options.preserveScroll ? captureFileExplorerScrollPositions() : null;
  if (fileExplorerTree) {
    setFileExplorerPathDisplay(root);
    renderTreeChildren(fileExplorerTree, root, rootEntries, 0, {
      entriesByDir,
      renderTransaction: options.renderTransaction || fileExplorerSyncState.renderTransaction,
      view: 'finder',
      deferSessionFilesDiff: options.deferSessionFilesDiff === true,
    });
  }
  await refreshFileExplorerPanelTrees({
    ...options,
    root,
    entries: rootEntries,
    entriesByDir,
    restoreState: false,
  });
  if (scrollPositions) restoreFileExplorerScrollPositions(scrollPositions);
  updateFileExplorerCurrentFileHighlight();
  return true;
}

function fileExtensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

function filePreviewByteLimit(path) {
  return previewRendererForPath(path)?.maxBytes || MAX_FILE_PREVIEW_BYTES;
}

function previewMimeForPath(path) {
  return PREVIEW_MIME_BY_EXTENSION.get(fileExtensionOf(path)) || '';
}

function previewRendererForMime(mime) {
  return PREVIEW_RENDERER_BY_MIME.get(String(mime || '').toLowerCase()) || null;
}

function previewRendererForPath(path, state = null) {
  if (state?.kind === 'image') return PREVIEW_RENDERER_BY_ID.get('image') || PREVIEW_RENDERER_BY_ID.get('unsupported');
  if (state?.kind === 'media' && state.mediaKind) return PREVIEW_RENDERER_BY_ID.get(String(state.mediaKind)) || PREVIEW_RENDERER_BY_ID.get('unsupported');
  if (state?.kind === 'too-large' || state?.kind === 'error') return PREVIEW_RENDERER_BY_ID.get('unsupported');
  const ext = fileExtensionOf(path);
  const renderer = PREVIEW_RENDERER_BY_EXTENSION.get(ext);
  if (renderer) return renderer;
  if (HIGHLIGHTABLE_EXTENSIONS[ext]) return PREVIEW_RENDERER_BY_ID.get('text');
  if (state?.kind === 'text') return PREVIEW_RENDERER_BY_ID.get('text');
  return PREVIEW_RENDERER_BY_ID.get('unsupported');
}

function previewMediaKindForPath(path, state = null) {
  return previewRendererForPath(path, state)?.mediaKind || '';
}

function previewKindForPath(path, state = null) {
  return previewRendererForPath(path, state)?.kind || 'unsupported';
}

function previewRendererIsPreviewable(renderer) {
  return Boolean(renderer) && renderer.kind !== 'unsupported' && renderer.previewable !== false;
}

function previewPathIsPreviewable(path, state = null) {
  return previewRendererIsPreviewable(previewRendererForPath(path, state));
}

function previewKindIsTextBacked(kind) {
  return PREVIEW_RENDERERS.some(renderer => renderer.kind === kind && renderer.textBacked);
}

function defaultFileEditorViewModeForPath(path, kind) {
  if (kind !== 'text') return 'preview';
  return previewRendererForPath(path)?.defaultMode || 'edit';
}

function defaultFileEditorWrapForPath(path, kind) {
  if (kind !== 'text') return false;
  return previewRendererForPath(path)?.defaultWrap === true;
}

function openFileKindForPreviewPath(path) {
  const renderer = previewRendererForPath(path);
  const mediaKind = renderer?.mediaKind || '';
  if (mediaKind === 'image') return 'image';
  if (renderer?.raw && !renderer?.textBacked) return 'media';
  return 'text';
}

function fileIconFor(name) {
  const lowerName = String(name || '').toLowerCase();
  const ext = fileExtensionOf(lowerName);
  if (previewMediaKindForPath(lowerName) === 'image') return '🖼';
  if (ext === '.log') return '🪵';
  if (['.md', '.txt', '.rst'].includes(ext)) return '📝';
  if (['.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env'].includes(ext)) return '⚙';
  if (['.sh', '.bash', '.zsh', '.fish'].includes(ext)) return '🐚';
  if (['.py', '.js', '.ts', '.tsx', '.jsx', '.rs', '.go', '.c', '.h', '.cpp', '.hpp', '.rb', '.lua', '.sql'].includes(ext)) return '🧩';
  if (['.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz'].includes(ext)) return '🗜';
  if (['dockerfile', 'makefile'].includes(lowerName)) return '⚙';
  if (['.gitignore', 'license', 'readme'].includes(lowerName)) return '📝';
  return '📄';
}

function basenameOf(path) {
  if (!path) return '';
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1) || '/';
}

function dirnameOf(path) {
  if (!path || path === '/') return '/';
  const idx = path.lastIndexOf('/');
  if (idx <= 0) return '/';
  return path.slice(0, idx);
}

// resolve a relative href against a base dir, collapsing '.'/'..' segments. An absolute
// `rel` (leading '/') ignores the base. Used to open relative markdown-preview links in the editor.
function joinAndNormalize(base, rel) {
  const relStr = String(rel || '');
  const combined = relStr.startsWith('/') ? relStr : `${String(base || '/')}/${relStr}`;
  const isAbs = combined.startsWith('/');
  const out = [];
  for (const seg of combined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg);
  }
  return (isAbs ? '/' : '') + out.join('/');
}

function fileInspectionErrorMessage(error, path) {
  return userMessageText(error, t('preview.openFailed', {path}));
}

async function fetchFileEntry(path) {
  const result = await fetchFileEntryStatus(path);
  return result.entry;
}

async function fetchFileEntryStatus(path, options = {}) {
  const normalized = normalizeDirectoryPath(path);
  const fresh = options.fresh === true;
  if (!fresh) {
    const cached = freshCachedFileEntryStatus(normalized);
    if (cached) return cached;
  }

  const {record} = fileExplorerFsResourceRecord('status', normalized);
  if (!fresh && record.request) return record.request;
  const request = fetchFileEntryStatusUncached(normalized);
  record.request = request;
  try {
    return await request;
  } finally {
    if (record.request === request) record.request = null;
  }
}

async function fetchFileEntryStatusUncached(normalized) {
  const statusRecord = fileExplorerFsResourceRecords.get(fileExplorerFsBatchKey('status', normalized));
  const parentRecord = fileExplorerFsResourceRecords.get(fileExplorerFsBatchKey('list', dirnameOf(normalized)));
  const revisionsAtRequest = {
    status: Number(statusRecord?.revision) || 0,
    parent: Number(parentRecord?.revision) || 0,
    deleted: Number(fileExplorerDeletedPathRevisions.get(normalized)) || 0,
    isDeleted: fileExplorerDeletedPathTombstones.has(normalized),
  };
  const fetched = await fetchFileInfoStatus(normalized);
  const latestStatusRecord = fileExplorerFsResourceRecords.get(fileExplorerFsBatchKey('status', normalized));
  const latestParentRecord = fileExplorerFsResourceRecords.get(fileExplorerFsBatchKey('list', dirnameOf(normalized)));
  const latestDeletedRevision = Number(fileExplorerDeletedPathRevisions.get(normalized)) || 0;
  const isDeleted = fileExplorerDeletedPathTombstones.has(normalized);
  const tombstoneChanged = latestDeletedRevision !== revisionsAtRequest.deleted || isDeleted !== revisionsAtRequest.isDeleted;
  const superseded = Number(latestStatusRecord?.revision) > revisionsAtRequest.status
    || Number(latestParentRecord?.revision) > revisionsAtRequest.parent
    || tombstoneChanged;
  if (superseded) {
    if (tombstoneChanged && isDeleted) {
      return {entry: null, missing: true, error: null, network: false};
    }
    const latest = freshCachedFileEntryStatus(normalized);
    return latest || {entry: null, missing: false, error: null, network: false, superseded: true};
  }
  if (!fetched.info) {
    return {
      entry: null,
      missing: fetched.missing,
      error: fetched.missing
        ? fileErrorMessageSnapshot(null, 'common.pathNotFound', {path: normalized})
        : fetched.error,
      network: fetched.network,
    };
  }
  const info = fetched.info;
  const entry = {
    ...info,
    name: info.name || basenameOf(normalized),
    kind: info.kind || 'file',
    is_dir: info.kind === 'dir',
  };
  if (entry.kind !== 'file') {
    return {
      entry: null,
      missing: false,
      error: fileErrorMessageSnapshot(null, 'editor.fileLoadFailed'),
      network: false,
    };
  }
  clearFileExplorerDeletedPaths([normalized]);
  setFileExplorerFsResourceValue('status', normalized, entry);
  return {entry, missing: false, error: null, network: false};
}

function freshCachedFileEntryStatus(path) {
  const normalized = normalizeDirectoryPath(path);
  if (!normalized || fileExplorerDeletedPathTombstones.has(normalized)) return null;
  const ttl = fileExplorerFsCacheTtlMs();
  const statusRecord = fileExplorerFsResourceRecords.get(fileExplorerFsBatchKey('status', normalized));
  const statusFresh = statusRecord?.value?.kind === 'file'
    && ttl > 0
    && Date.now() - statusRecord.storedAt < ttl;
  const directory = dirnameOf(normalized);
  const key = fileExplorerFsBatchKey('list', directory);
  const record = fileExplorerFsResourceRecords.get(key);
  const directoryFresh = Array.isArray(record?.value)
    && ttl > 0
    && Date.now() - record.storedAt < ttl;
  if (statusFresh && (!directoryFresh || statusRecord.revision >= record.revision)) {
    const entry = cachedFileExplorerFsResourceValue('status', normalized);
    return {entry, missing: false, error: null, network: false};
  }
  if (directoryFresh) {
    const entries = cachedFileExplorerFsResourceValue('list', directory);
    const name = basenameOf(normalized);
    const entry = entries.find(candidate => candidate?.name === name) || null;
    if (entry?.kind === 'file') {
      setFileExplorerFsResourceValue('status', normalized, entry);
      return {entry, missing: false, error: null, network: false};
    }
  }
  return null;
}

async function fetchFileInfoStatus(path) {
  try {
    // Keep each open-file status independent; the shared /api/fs/batch handler settles its items serially.
    return {
      info: await apiFetchJson(`/api/fs/info?path=${encodeURIComponent(path)}`, {}, {quietStatuses: [404]}),
      error: null,
      missing: false,
      network: false,
    };
  } catch (error) {
    const status = Number(error?.status) || 0;
    return {
      info: null,
      error: fileErrorMessageSnapshot(error, 'editor.fileLoadFailed'),
      missing: status === 404,
      network: status === 0,
    };
  }
}

function fileEntryMtime(entry) {
  return Number(entry?.mtime_ns || entry?.mtime || 0);
}

function filePayloadMtime(payload) {
  return Number(payload?.mtime_ns || payload?.mtime || 0);
}

// Keep this in sync with tools.filesystem.MTIME_NS_CONFLICT_TOLERANCE. The file watcher compares
// mtimes returned by /api/fs/read and /api/fs/list, then decides whether to mark an open editor as stale.
// Current epoch nanosecond mtimes are larger than Number.MAX_SAFE_INTEGER, so the browser can round them;
// remote/synced filesystems can also report tiny mtime drift for unchanged content. A 10 ms window covers
// those precision/transport edge cases without turning the watcher into a broad race window where a real
// external write shortly after open is silently ignored.
const FILE_MTIME_NS_CHANGE_TOLERANCE = 10000000;
const FILE_MTIME_NS_MIN_VALUE = 1000000000000000;

function fileMtimesMatch(left, right) {
  const leftMtime = Number(left || 0);
  const rightMtime = Number(right || 0);
  if (leftMtime === rightMtime) return true;
  if (Math.max(Math.abs(leftMtime), Math.abs(rightMtime)) < FILE_MTIME_NS_MIN_VALUE) return false;
  return Math.abs(leftMtime - rightMtime) <= FILE_MTIME_NS_CHANGE_TOLERANCE;
}

function fileEntryChanged(state, entry) {
  if (!state || !entry) return true;
  if (state.fileId && entry.file_id && state.fileId !== entry.file_id) return true;
  const stateMtime = Number(state.mtime || 0);
  const entryMtime = fileEntryMtime(entry);
  if (!fileMtimesMatch(stateMtime, entryMtime)) return true;
  // equal mtimes but an UNKNOWN size on either side — do NOT assert "unchanged" (an
  // equal-mtime content change with no size would be missed); treat it as changed so the caller re-stats.
  if (state.size == null || entry.size == null) return true;
  return Number(state.size) !== Number(entry.size);
}

function fileEditorSelfWriteRecord(path, state = fileState.get(path)) {
  const ack = fileEditorSelfWriteAcks.get(path);
  if (!ack) return null;
  if (ack.expiresAt < Date.now() || !fileStateIsCurrent(path, ack.state)) {
    fileEditorSelfWriteAcks.delete(path);
    return null;
  }
  return ack.state === state ? ack : null;
}

function fileEditorSelfWriteAcknowledged(path, entry, state = fileState.get(path)) {
  const ack = fileEditorSelfWriteRecord(path, state);
  if (!ack) return false;
  const mtime = fileEntryMtime(entry);
  const size = entry?.size;
  const finalIdentityMatches = !ack.fileId || !entry?.file_id || ack.fileId === entry.file_id;
  const finalMatch = !ack.pending && finalIdentityMatches && fileMtimesMatch(mtime, ack.mtime) && Number(size) === Number(ack.size);
  const transientMatch = ack.pending === true && Number(size) === 0;
  if (!finalMatch && !transientMatch) return false;
  return true;
}

function fileEditorSelfWritePending(path, state = fileState.get(path)) {
  return Boolean(fileEditorSelfWriteRecord(path, state));
}

function filePanelItemsForPath(path) {
  const items = [];
  if (sharedImageViewerPath === path) items.push(imageViewerItemFor(path));
  items.push(...fileEditorTabItemsForPath(path));
  return items;
}

function fileEditorDiffPreviewItems() {
  const items = new Set();
  for (const state of fileState.values()) {
    normalizeFileStateRecord(state);
    for (const item of state.editorTabItems) {
      if (isFileEditorDiffPreviewItem(item)) items.add(item);
    }
  }
  for (const item of paneItems()) {
    if (isFileEditorDiffPreviewItem(item)) items.add(item);
  }
  return Array.from(items);
}

function reusableFileEditorDiffPreviewItem(path) {
  const nextItem = fileEditorDiffPreviewItemFor(path);
  addFileEditorTabItem(path, nextItem);
  const replacements = new Map();
  for (const oldItem of fileEditorDiffPreviewItems()) {
    if (oldItem === nextItem) continue;
    const oldPath = fileItemPath(oldItem);
    if (!oldPath) continue;
    const oldState = fileStateFor(oldPath);
    if (oldState?.dirty && fileEditorTabItemsForPath(oldPath).length <= 1) continue;
    replacements.set(oldItem, nextItem);
    removeFileEditorTabItem(oldPath, oldItem);
    fileEditorViewModesForPath(oldPath).delete(oldItem);
    forgetFileEditorViewState(oldItem);
    fileEditorDiffExpandOverrides.delete(oldItem);
    tabLastActivatedAt.delete(oldItem);
    tabActivationOrder.delete(oldItem);
    removePanelForItem(oldItem);
    if (!openFilePathHasOwner(oldPath) && !oldState?.dirty) deleteFileState(oldPath);
  }
  syncFileLayoutItems();
  if (replacements.size) {
    applyLayoutSlots(layoutWithReplacedItems(replacements), {focusSession: nextItem, prune: false});
  }
  return nextItem;
}

function openFilePathHasOwner(path) {
  return filePanelItemsForPath(path).length > 0;
}

function removeFilePanelOwner(path, item) {
  const state = fileStateFor(path);
  const panel = panelNodes.get(item);
  if (isImageViewerItem(item) && sharedImageViewerPath === path) sharedImageViewerPath = null;
  else removeFileEditorTabItem(path, item);
  if (state && state.contentOwnerPanel === panel) reassignFileContentOwnerPanel(path, panel);
  if (isHistoricalFileEditorItem(item)) deleteHistoricalFileState(item);
  fileEditorViewModesForPath(path).delete(item);
  // also drop the per-item CodeMirror scroll/selection state and the LRU timestamp on close
  // so these item-keyed maps don't grow unbounded as editor tabs open and close.
  forgetFileEditorViewState(item);
  fileEditorDiffExpandOverrides.delete(item);
  tabLastActivatedAt.delete(item);
  tabActivationOrder.delete(item);
  if (!openFilePathHasOwner(path)) state?.ownerSessions.clear();
}

function normalizedOpenFileOwnerSession(value) {
  const session = String(value || '').trim();
  return session && sessions.includes(session) ? session : '';
}

function rememberOpenFileOwner(path, ownerSession) {
  const session = normalizedOpenFileOwnerSession(ownerSession);
  if (!path || !session) return;
  ensureFileState(path)?.ownerSessions.add(session);
}

function openFileOwnerSessionsForPath(path) {
  return Array.from(fileStateFor(path)?.ownerSessions || [])
    .filter(session => sessions.includes(session))
    .sort((left, right) => sessions.indexOf(left) - sessions.indexOf(right) || left.localeCompare(right));
}

function removePanelForItem(item) {
  const panel = panelNodes.get(item);
  if (!panel) return;
  reassignFileContentOwnerPanel(fileEditorPanelPath(panel), panel);
  tabTypeForItem(item)?.cleanup?.(item, panel);
  panel.remove();
  panelNodes.delete(item);
}

function reassignFileContentOwnerPanel(path, panel) {
  const state = path ? fileState.get(path) : null;
  if (!state || state.contentOwnerPanel !== panel) return;
  const replacement = Array.from(state.editorTabItems || [])
    .map(item => panelNodes.get(item))
    .find(candidate => (
      candidate !== panel
      && candidate?.isConnected !== false
      && fileEditorPanelState(candidate)?.historical !== true
    ));
  if (replacement) state.contentOwnerPanel = replacement;
  else delete state.contentOwnerPanel;
}

// A language switch must repaint the Finder's toolbar chrome (root/dates/sort/new-file… labels), which
// createFileExplorerPanel() bakes in at creation time and caches in panelNodes. Re-rendering only the
// panel BODIES (rerenderForLocale's other calls) leaves that chrome stale, and the toolbar mixes direct
// and delegated click handlers — so relabel-and-rebind would be fragile. Instead evict the cached Finder
// panel and let renderPanels() rebuild it from the single source of truth, then repopulate the tree.
function relocalizeFileExplorerPanels() {
  const mounted = fileSurfaceItems.filter(item => panelNodes.has(item));
  if (!mounted.length) return;
  mounted.forEach(removePanelForItem);
  const remounted = typeof dockviewRemountPanel === 'function' && mounted.every(item => dockviewRemountPanel(item));
  if (!remounted) renderPanels(activePaneItems());
  if (mounted.includes(finderItemId)) refreshFileExplorerTrees({preserveExpanded: true, preserveScroll: true});
}

function setOpenFileOwner(path, item, options = {}) {
  let replacementSlots = null;
  rememberOpenFileOwner(path, options.ownerSession);
  if (isImageViewerItem(item)) {
    replacementSlots = replaceSharedImageViewerPath(path);
  } else {
    addFileEditorTabItem(path, item);
  }
  syncFileLayoutItems();
  return replacementSlots;
}

function replaceSharedImageViewerPath(path) {
  if (!path || sharedImageViewerPath === path) {
    sharedImageViewerPath = path || sharedImageViewerPath;
    return null;
  }
  const previousPath = sharedImageViewerPath;
  const previousItem = previousPath ? imageViewerItemFor(previousPath) : null;
  const nextItem = imageViewerItemFor(path);
  const nextSlots = previousItem && itemInLayout(previousItem)
    ? layoutWithReplacedItem(previousItem, nextItem)
    : null;
  if (previousItem) {
    removePanelForItem(previousItem);
    sharedImageViewerPath = null;
    if (!openFilePathHasOwner(previousPath)) {
      deleteFileState(previousPath);
    }
  }
  sharedImageViewerPath = path;
  return nextSlots;
}

function syncFileLayoutItems() {
  const previousItems = new Set(layoutItems.filter(item => !isTmuxSession(item)));
  layoutItems = computeLayoutItems();
  const registeredItems = layoutItems.filter(item => !isTmuxSession(item));
  if (panelNodes.has(tabberItemId) && (previousItems.size !== registeredItems.length || registeredItems.some(item => !previousItems.has(item)))) {
    scheduleTabberTreeLayoutStateSync({refreshTree: true});
  }
}

function showFileOpenError(path, message) {
  emitNotification('fileOpen', {title: t('editor.fileOpenFailedTitle'), lines: `${path}\n${message}`, className: 'attention-alert toast'});
}

function formatFileSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'];
  let amount = value;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  const decimals = amount >= 10 || index === 0 ? 0 : 1;
  return `${amount.toFixed(decimals)} ${units[index]}`;
}

function fileErrorMessageSnapshot(message, fallbackKey, fallbackParams = {}) {
  const source = message && typeof message === 'object' ? message : null;
  const fallback = source ? '' : String(message || '');
  return userMessageSnapshot(source, {key: fallbackKey, params: {...fallbackParams}, fallback});
}

function fileErrorText(error, fallbackKey, fallbackParams = {}) {
  const fallback = t(fallbackKey, fallbackParams);
  return error && typeof error === 'object' ? userMessageText(error, fallback) : String(error || fallback);
}

// HTTP 413 means "some limit was exceeded", not "this file is too big". The Git view raises it for
// its own object-store and deadline budgets, so a 21 KB file in a slow repository was being shown
// as "File is too large to preview". Only the server saying the file itself is oversized counts.
const FILE_TOO_LARGE_MESSAGE_KEY = 'fs.error.tooLarge';

function payloadReportsFileTooLarge(error) {
  // Only the server SAYING the file is oversized counts. A genuine content oversize always carries
  // this key (the native Finder size-limit producer), so an unlabelled 413 is some other limit and must
  // not be relabelled as an oversized file: doing that produced "File is too large to preview" with
  // an empty size, because there was no file size to report for a limit that was not about size.
  const key = String(userMessageSnapshot(error)?.user_message?.key || '');
  return key === FILE_TOO_LARGE_MESSAGE_KEY;
}

function tooLargeFileState(size = null, message = null, maxBytes = MAX_FILE_PREVIEW_BYTES) {
  return {
    mtime: 0,
    kind: 'too-large',
    original: '',
    content: '',
    dirty: false,
    size,
    maxBytes,
    // The detail template names both numbers, so it has to be given both. Passing none rendered the
    // literal text "{size}; limit is {limit}" to the user.
    error: message
      ? fileErrorMessageSnapshot(message, 'editor.fileTooLargeDetail', {
        size: size == null ? '' : formatFileSize(Number(size)),
        limit: formatFileSize(maxBytes),
      })
      : null,
  };
}

function oversizeOrErrorFileState(size, error) {
  return payloadReportsFileTooLarge(error) ? tooLargeFileState(size, error) : fileErrorState(error);
}

function rawPreviewFileState(path, entry = null, options = {}) {
  const renderer = options.renderer || previewRendererForPath(path);
  const mime = options.mime || previewMimeForPath(path);
  const mediaKind = renderer?.mediaKind || renderer?.id || 'unsupported';
  return {
    mtime: fileEntryMtime(entry),
    size: entry?.size ?? null,
    kind: 'media',
    mediaKind,
    mime,
    original: '',
    content: '',
    dirty: false,
  };
}

function rawPreviewFileStateFromMime(path, entry = null, mime = '') {
  const renderer = previewRendererForMime(mime);
  if (!renderer?.raw || renderer.textBacked) return null;
  return rawPreviewFileState(path, entry, {renderer, mime});
}

async function sniffedRawPreviewFileState(path, entry = null) {
  const fetched = await fetchFileInfoStatus(path);
  const info = fetched.info || {};
  const mime = info.preview_mime || info.mime || '';
  const state = rawPreviewFileStateFromMime(path, entry || info, mime);
  if (!state) return null;
  state.mtime = fileEntryMtime(entry || info);
  state.size = entry?.size ?? info.size ?? null;
  applyFileIdentityMetadata(state, info);
  return state;
}

function fileErrorState(message = null, fallbackKey = 'editor.fileLoadFailed', fallbackParams = {}) {
  return {
    mtime: 0,
    kind: 'error',
    original: '',
    content: '',
    dirty: false,
    error: fileErrorMessageSnapshot(message, fallbackKey, fallbackParams),
  };
}

function missingFileState(message = null) {
  const state = fileErrorState(message, 'dialog.missingOnDisk');
  state.externalMissing = true;
  state.externalMissingCheckedAt = Date.now();
  return state;
}

function openFileIsMissing(path) {
  return fileState.get(path)?.externalMissing === true;
}

function clearOpenFileMissingState(state) {
  if (!state) return state;
  delete state.externalMissing;
  delete state.externalMissingCheckedAt;
  return state;
}

function clearOpenFileExternalState(state) {
  if (!state) return state;
  clearOpenFileMissingState(state);
  delete state.externalChanged;
  delete state.externalError;
  delete state.externalChangeEditPrompted;
  delete state.externalReloadDeferred;
  return state;
}

function openFileStatus(state) {
  if (!state) return {message: '', level: ''};
  if (state.externalMissing) return {message: state.dirty ? `${t('dialog.missingOnDisk')} · ${t('dialog.unsavedChanges')}` : t('dialog.missingOnDisk'), level: 'warn'};
  if (state.externalError) return {message: `${t('dialog.unableLoadDisk')}: ${fileErrorText(state.externalError, 'editor.refreshFailed')}`, level: 'warn'};
  if (state.kind === 'text' && !fileEditorStateWritable(state)) return {message: state.writeReason || 'File is read-only', level: 'warn'};
  if (state.externalChanged) return {message: state.dirty ? t('dialog.staleStatus') : t('dialog.externalTitle'), level: 'warn'};
  if (state._shareActive && state._sharePaused) return {message: t('sharing.savingPaused', {reason: state._sharePaused}), level: 'error'};
  if (state.dirty) return {message: t('state.modified'), level: ''};
  if (state.diffUnavailable) return {message: t('editor.diffUnavailable', {error: state.diffError || t('common.unknown')}), level: 'warn'};
  if (state.kind === 'text') {
    if (state.lastSaveStatus && state.lastSaveStatus.content === state.original) {
      const {key, params} = state.lastSaveStatus;
      return {message: t(key, params), level: 'ok'};
    }
    const count = String(state.original ?? '').length;
    return {message: tPlural('editor.status.characters', count), level: ''};
  }
  if (state.kind === 'image') return {message: state.size ? formatFileSize(state.size) : '', level: ''};
  if (state.kind === 'media') return {message: [state.mime || state.mediaKind, state.size ? formatFileSize(state.size) : ''].filter(Boolean).join(' · '), level: ''};
  return {message: '', level: ''};
}

function fileEditorAutosaveDelayMs() {
  // Test servers may set a shorter delay than Preferences allows; real installs never send it.
  const testDelayMs = Number(bootstrap?.testAutosaveDelayMs);
  if (Number.isFinite(testDelayMs) && testDelayMs > 0) return testDelayMs;
  const seconds = Number(fileEditorAutosaveDelaySeconds || 6);
  const clamped = Math.max(0.5, Math.min(60, Number.isFinite(seconds) ? seconds : 6));
  return Math.round(clamped * 1000);
}

function clearFileAutosaveTimer(path) {
  const timer = fileEditorAutosaveTimers.get(path);
  if (timer) clearTimeout(timer);
  fileEditorAutosaveTimers.delete(path);
}

function updateOpenFileDirtyFlag(path) {
  const state = fileState.get(path);
  if (!state || state.kind !== 'text') return false;
  state.dirty = state.content !== state.original;
  return state.dirty;
}

function syncOpenFileContentFromPanel(path, panel) {
  if (fileEditorPanelState(panel)?.historical === true) return false;
  if (fileEditorPanelMode(panel) === 'diff') return false;
  const state = fileState.get(path);
  if (!fileEditorStateWritable(state) || state.kind !== 'text' || !panel) return false;
  if (state._shareActive) return flushCodeMirrorSource(panel, path);
  flushCodeMirrorSource(panel, path);
  const cmContent = codeMirrorPanelContent(panel);
  if (cmContent === null) return false;
  const preserveFinalNewline = state.original.endsWith('\n') && cmContent !== state.original && !cmContent.endsWith('\n');
  state.content = preserveFinalNewline ? `${cmContent}\n` : cmContent;
  updateOpenFileDirtyFlag(path);
  return true;
}

function syncOpenFileContentFromPanels(path, preferredPanel = null) {
  const panels = fileEditorPanelsForPath(path);
  // A copied editor can own native input that has not reached canonical state yet.
  const contentPanel = panels.find(panel => panel._cmSerializeTimer || panel._pmSerializeTimer) || preferredPanel;
  if (contentPanel?._pmView) flushProseMirrorSource(contentPanel, path);
  for (const panel of panels) {
    if (panel !== contentPanel && panel?._pmView) flushProseMirrorSource(panel, path);
  }
  if (syncOpenFileContentFromPanel(path, contentPanel)) return true;
  for (const panel of panels) {
    if (panel === contentPanel) continue;
    if (syncOpenFileContentFromPanel(path, panel)) return true;
  }
  updateOpenFileDirtyFlag(path);
  return false;
}

function openFileAutosaveReady(path, state = fileState.get(path)) {
  return fileEditorStateWritable(state)
    && !state?._shareActive
    && fileEditorAutosaveEnabled
    && state?.kind === 'text'
    && state.dirty
    && (!state.externalChanged || fileEditorSelfWritePending(path, state))
    && !state.externalMissing
    && !state.externalError;
}

function scheduleFileAutosave(path) {
  clearFileAutosaveTimer(path);
  const state = fileState.get(path);
  if (!openFileAutosaveReady(path, state)) return false;
  const timer = setTimeout(() => {
    fileEditorAutosaveTimers.delete(path);
    autoSaveFileEditor(path);
  }, fileEditorAutosaveDelayMs());
  fileEditorAutosaveTimers.set(path, timer);
  return true;
}

function rescheduleAllFileAutosaves() {
  for (const path of Array.from(fileEditorAutosaveTimers.keys())) clearFileAutosaveTimer(path);
  for (const [path, state] of fileState.entries()) {
    if (openFileAutosaveReady(path, state)) scheduleFileAutosave(path);
  }
}

async function autoSaveFileEditor(path) {
  const state = fileState.get(path);
  if (!openFileAutosaveReady(path, state)) return false;
  const contentOwner = state.contentOwnerPanel;
  const panel = contentOwner?.isConnected !== false && fileEditorPanelState(contentOwner) === state
    ? contentOwner
    : fileEditorPanelsForPath(path).find(candidate => candidate?._cmView) || fileEditorPanelsForPath(path)[0] || null;
  syncOpenFileContentFromPanels(path, panel);
  if (!openFileAutosaveReady(path, state)) return false;
  return saveFileEditor(path, panel, {autosave: true});
}

function truncateDialogText(text, maxChars = 20000) {
  const value = String(text || '');
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n${t('fileCompare.truncated', {count: value.length - maxChars})}`;
}

function diffDialogLines(text) {
  const lines = String(text ?? '').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.length ? lines : [''];
}

function lineDiffRows(leftText, rightText) {
  return diffRowsForLines(diffDialogLines(leftText), diffDialogLines(rightText));
}

function diffRowsForLines(left, right, {allowApproximate = true} = {}) {
  const cellCount = left.length * right.length;
  if (!allowApproximate && left.length + right.length > 100_000) return null;
  if (cellCount > 1_000_000) {
    if (!allowApproximate) return null;
    const max = Math.max(left.length, right.length);
    return Array.from({length: max}, (_, index) => {
      const same = left[index] === right[index];
      return {
        left: left[index] ?? '',
        right: right[index] ?? '',
        leftKind: same ? 'same' : (index < left.length ? 'added' : 'blank'),
        rightKind: same ? 'same' : (index < right.length ? 'removed' : 'blank'),
      };
    });
  }
  const dp = Array.from({length: left.length + 1}, () => new Uint16Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      rows.push({left: left[i], right: right[j], leftKind: 'same', rightKind: 'same'});
      i += 1;
      j += 1;
    } else if (j >= right.length || (i < left.length && dp[i + 1][j] >= dp[i][j + 1])) {
      rows.push({left: left[i], right: '', leftKind: 'added', rightKind: 'blank'});
      i += 1;
    } else {
      rows.push({left: '', right: right[j], leftKind: 'blank', rightKind: 'removed'});
      j += 1;
    }
  }
  return rows;
}

function fileMergeEdits(base, target) {
  let start = 0, baseEnd = base.length, targetEnd = target.length;
  while (start < baseEnd && start < targetEnd && base[start] === target[start]) start += 1;
  while (baseEnd > start && targetEnd > start && base[baseEnd - 1] === target[targetEnd - 1]) {
    baseEnd -= 1;
    targetEnd -= 1;
  }
  const rows = diffRowsForLines(base.slice(start, baseEnd), target.slice(start, targetEnd), {allowApproximate: false});
  if (!rows) return null;
  const edits = [];
  let position = start;
  let edit = null;
  for (const row of rows) {
    if (row.leftKind === 'same') {
      edit = null;
      position += 1;
      continue;
    }
    if (!edit) {
      edit = {from: position, to: position, lines: []};
      edits.push(edit);
    }
    if (row.leftKind === 'added') edit.to = ++position;
    if (row.rightKind === 'removed') edit.lines.push(row.right);
  }
  // Diff rows collect adjacent replacements together. Equal-length replacements have a line
  // on each side of every base position, so compare those lines independently.
  return edits.flatMap(edit => edit.to - edit.from === edit.lines.length
    ? edit.lines.flatMap((line, offset) => {
      const from = edit.from + offset;
      return line === base[from] ? [] : [{from, to: from + 1, lines: [line]}];
    })
    : [edit]);
}

function mergeOpenFileText(original, draft, disk) {
  if (draft === disk || disk === original) return {content: draft};
  if (draft === original) return {content: disk};
  const base = original.split('\n');
  const local = fileMergeEdits(base, draft.split('\n'));
  const remote = fileMergeEdits(base, disk.split('\n'));
  if (!local || !remote) return null;
  const localConflicts = new Set(), remoteConflicts = new Set(), duplicates = new Set();
  let needsManual = false;
  let firstRemote = 0;
  for (const own of local) {
    while (firstRemote < remote.length && remote[firstRemote].to < own.from) firstRemote += 1;
    for (let index = firstRemote; index < remote.length && remote[index].from <= own.to; index += 1) {
      const other = remote[index];
      const sameInsertion = own.from === own.to && other.from === other.to && own.from === other.from;
      // Inserting before or after a replacement commutes. Two inserts at one position do not.
      if (!sameInsertion && (own.to <= other.from || other.to <= own.from)) continue;
      if (own.from === other.from && own.to === other.to && own.lines.join('\n') === other.lines.join('\n')
          && own.lines.length === other.lines.length) {
        duplicates.add(other);
        continue;
      }
      localConflicts.add(own);
      remoteConflicts.add(other);
      // An unequal-length replacement cannot be split reliably at a partially overlapping
      // base position. Show both results for manual editing instead of dropping a whole block.
      if (own.from !== other.from || own.to !== other.to) needsManual = true;
    }
  }
  const apply = (own, other) => {
    const edits = [...own, ...other].sort((a, b) => a.from - b.from || a.to - b.to);
    // Filter empty chunks by line count rather than text so blank lines remain exact.
    const chunks = [];
    let position = 0;
    for (const edit of edits) {
      if (edit.from > position) chunks.push(base.slice(position, edit.from).join('\n'));
      if (edit.lines.length) chunks.push(edit.lines.join('\n'));
      position = edit.to;
    }
    if (position < base.length) chunks.push(base.slice(position).join('\n'));
    return chunks.join('\n');
  };
  const distinctRemote = remote.filter(edit => !duplicates.has(edit));
  const useDraft = apply(local, distinctRemote.filter(edit => !remoteConflicts.has(edit)));
  if (!localConflicts.size) return {content: useDraft};
  return {useDraft, useDisk: apply(local.filter(edit => !localConflicts.has(edit)), distinctRemote), needsManual};
}

function fileCompareLineHtml(kind, text) {
  return `<span class="file-compare-line ${esc(kind)}">${esc(text || ' ')}</span>`;
}

function fileConflictCompareHtml(editorText, diskText) {
  const rows = lineDiffRows(truncateDialogText(editorText), truncateDialogText(diskText));
  const editorHtml = rows.map(row => fileCompareLineHtml(row.leftKind, row.left)).join('');
  const diskHtml = rows.map(row => fileCompareLineHtml(row.rightKind, row.right)).join('');
  return `
    <div class="file-editor-conflict-compare">
      <section>
        <h4>${esc(t('conflict.unsaved'))}</h4>
        <pre data-file-compare-scroll>${editorHtml}</pre>
      </section>
      <section>
        <h4>${esc(t('conflict.onDisk'))}</h4>
        <pre data-file-compare-scroll>${diskHtml}</pre>
      </section>
    </div>`;
}

function bindFileConflictCompareScroll(root) {
  const panes = Array.from(root?.querySelectorAll?.('[data-file-compare-scroll]') || []);
  let syncing = false;
  for (const pane of panes) {
    pane.addEventListener('scroll', () => {
      if (syncing) return;
      syncing = true;
      for (const other of panes) {
        if (other === pane) continue;
        other.scrollTop = pane.scrollTop;
        other.scrollLeft = pane.scrollLeft;
      }
      syncing = false;
    });
  }
}

function showFileEditorDecisionDialog(options = {}) {
  const actions = Array.isArray(options.actions) && options.actions.length
    ? options.actions
    : [{id: 'cancel', label: t('common.cancel')}];
  return new Promise(resolve => {
    const previousFocus = document.activeElement;
    const backdrop = document.createElement('div');
    backdrop.className = `app-modal-overlay file-editor-dialog-backdrop ${options.className || ''}`.trim();
    const actionButtons = actions.map(action => (
      `<button type="button" class="file-editor-dialog-action ${esc(action.variant || '')}" data-dialog-action="${esc(action.id)}">${esc(action.label || action.id)}</button>`
    )).join('');
    const messageVariant = options.messageVariant === 'danger' ? ' danger' : '';
    const body = options.bodyHtml
      ? `<div class="file-editor-dialog-body custom">${options.bodyHtml}</div>`
      : `<div class="file-editor-dialog-body${messageVariant}">${esc(options.message || '')}</div>`;
    backdrop.innerHTML = `
      <section class="file-editor-dialog" role="dialog" aria-modal="true" aria-label="${esc(options.title || t('dialog.defaultTitle'))}">
        <div class="file-editor-dialog-title">${esc(options.title || t('dialog.defaultTitle'))}</div>
        ${body}
        <div class="file-editor-dialog-actions">${actionButtons}</div>
      </section>`;
    const finish = action => {
      document.removeEventListener('keydown', onKeydown, true);
      backdrop.remove();
      if (previousFocus?.isConnected) previousFocus.focus({preventScroll: true});
      resolve(options.actionResult ? options.actionResult(action, backdrop) : action);
    };
    const onKeydown = event => {
      if (backdrop !== [...document.querySelectorAll('.file-editor-dialog-backdrop')].at(-1)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        finish('cancel');
      } else if (event.key === 'Tab') {
        const controls = [...backdrop.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled, a[href], [tabindex="0"]')]
          .filter(control => control.getClientRects().length > 0);
        const index = controls.indexOf(document.activeElement);
        if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === controls.length - 1)) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      } else if (event.key === 'Enter' && event.target?.matches?.('[data-markdown-link-url-input]')) {
        event.preventDefault();
        finish('save');
      }
    };
    backdrop.addEventListener('input', event => {
      if (event.target?.matches?.('[data-markdown-link-url-input]')) options.onInput?.(event.target.value);
    });
    backdrop.addEventListener('click', event => {
      const button = event.target?.closest?.('[data-dialog-action]');
      if (button && backdrop.contains(button)) {
        event.preventDefault();
        finish(button.dataset.dialogAction || 'cancel');
        return;
      }
      if (event.target === backdrop) finish('cancel');
    });
    document.addEventListener('keydown', onKeydown, true);
    appOverlayRootElement().appendChild(backdrop);
    options.onMount?.(backdrop);
    const preferred = options.focusSelector
      ? backdrop.querySelector(options.focusSelector)
      : backdrop.querySelector('[data-dialog-action]:not(.danger)') || backdrop.querySelector('[data-dialog-action]');
    preferred?.focus?.({preventScroll: true});
  });
}

async function showFileConflictCompareDialog(path, panel = null, options = {}) {
  const state = options.state || fileState.get(path);
  if (!fileStateIsCurrent(path, state)) return false;
  const loaded = await openFileStateFromDisk(path);
  if (!fileStateIsCurrent(path, state)) return false;
  const diskState = loaded.state;
  const diskText = diskState?.kind === 'text' ? diskState.content : loaded.missing ? t('dialog.missingOnDisk') : fileErrorText(diskState?.error, 'dialog.unableLoadDisk');
  const action = await showFileEditorDecisionDialog({
    title: t('dialog.compareTitle', {name: basenameOf(path)}),
    bodyHtml: fileConflictCompareHtml(state?.content || '', diskText),
    actions: [
      {id: 'overwrite', label: t('dialog.overwriteDisk'), variant: 'danger'},
      {id: 'reload', label: t('dialog.keepDisk')},
      {id: 'cancel', label: t('common.cancel')},
    ],
    className: 'file-editor-compare-dialog',
    onMount: bindFileConflictCompareScroll,
  });
  if (!fileStateIsCurrent(path, state)) return false;
  const reloaded = action === 'reload' ? await reloadOpenFileFromDisk(path, {force: true, returnState: true}) : null;
  const result = action === 'overwrite'
    ? options.deferSave === true ? true : await saveFileEditor(path, panel, {force: true})
    : action === 'reload'
      ? reloaded?.result === true
      : false;
  return options.returnAction === true ? {action, result, state: reloaded?.state || state} : result;
}

async function showFileSaveConflictDialog(path, panel = null, options = {}) {
  const state = fileState.get(path);
  if (!state) return false;
  if (fileConflictDialogOpen(path)) return false;
  setFileConflictDialogOpen(path, true);
  try {
    if (state) {
      if (!state.externalChanged && !state.externalMissing) {
        state.externalChanged = {mtime: 0, size: null};
      }
      renderOpenFilePath(path);
    }
    const detail = options.message ? `\n\n${options.message}` : '';
    const action = await showFileEditorDecisionDialog({
      title: t('dialog.conflictTitle'),
      message: `${t('dialog.conflictMessage', {name: basenameOf(path)})}${detail}`,
      actions: [
        {id: 'overwrite', label: t('dialog.overwriteDisk'), variant: 'danger'},
        {id: 'reload', label: t('dialog.keepDisk')},
        {id: 'compare', label: t('dialog.compare')},
        {id: 'cancel', label: t('common.cancel')},
      ],
      className: 'file-editor-conflict-dialog',
    });
    if (!fileStateIsCurrent(path, state)) return false;
    const reloaded = action === 'reload' ? await reloadOpenFileFromDisk(path, {force: true, returnState: true}) : null;
    const result = action === 'overwrite'
      ? options.deferSave === true ? true : await saveFileEditor(path, panel, {force: true})
      : action === 'reload'
        ? reloaded?.result === true
        : action === 'compare'
          ? await showFileConflictCompareDialog(path, panel, {state, returnAction: true, deferSave: options.deferSave === true})
          : false;
    return options.returnAction === true
      ? {action, nestedAction: action === 'compare' ? result?.action || '' : '', result: action === 'compare' ? result?.result : result,
        state: action === 'compare' ? result?.state || state : reloaded?.state || state}
      : result;
  } finally {
    state.conflictDialogOpen = false;
  }
}

function applyOpenFileMerge(path, state, disk, content) {
  clearFileAutosaveTimer(path);
  state.original = disk.content;
  state.content = content;
  state.mtime = filePayloadMtime(disk);
  state.diskMtimeExact = disk.mtime_ns_exact;
  state.size = disk.size;
  applyFileIdentityMetadata(state, disk);
  clearOpenFileExternalState(state);
  if (updateOpenFileDirtyFlag(path)) delete state.lastCleanAt;
  else state.lastCleanAt = Date.now();
  bumpOpenFileContentGeneration(path);
  syncFileEditorNormalizedContentToPanels(path, content);
  renderOpenFilePath(path);
}

async function reconcileOpenFileEdits(path, state) {
  const result = await readOpenFileMerge(path, state);
  if (!result?.retry) return result;
  return readOpenFileMerge(path, state);
}

function readOpenFileMerge(path, state) {
  if (!fileStateIsCurrent(path, state) || fileEditorSelfWriteRecord(path, state)?.pending) {
    return Promise.resolve({retry: true});
  }
  if (!fileEditorStateWritable(state) || state.kind !== 'text'
      || state.externalMissing || !state.externalChanged) {
    return Promise.resolve(null);
  }
  const observation = state.externalChanged;
  if (state.externalMergeFlight?.observation === observation) return state.externalMergeFlight.promise;
  const load = captureOpenFileLoad(path, state);
  const stillCurrent = () => state.externalChanged === observation && !state.externalMissing
    && !fileEditorSelfWriteRecord(path, state)?.pending
    && openFileLoadStillCurrent(path, {...load, content: state.content, dirty: state.dirty});
  const flight = {observation, promise: null};
  flight.promise = (async () => {
    let disk;
    try {
      disk = await fetchFileReadPayload(path, {quietStatuses: [404, 409, 413, 415]});
    } catch (error) {
      return Number(error?.status) === 409 ? {retry: true} : {unavailable: true};
    }
    if (!stillCurrent()) return {retry: true};
    if (typeof disk?.content !== 'string' || !fileEditorStateWritable(state)) return {unavailable: true};
    syncOpenFileContentFromPanels(path);
    if (!stillCurrent()) return {retry: true};
    const merge = mergeOpenFileText(state.original, state.content, disk.content);
    if (!merge) return null;
    if (merge.content !== undefined) {
      applyOpenFileMerge(path, state, disk, merge.content);
      return {merged: true};
    }
    return {...merge, disk, observation, load: captureOpenFileLoad(path, state)};
  })().finally(() => {
    if (state.externalMergeFlight === flight) delete state.externalMergeFlight;
  });
  state.externalMergeFlight = flight;
  return flight.promise;
}

async function pickOpenFileMerge(path, state, merge) {
  const ownsDraft = () => state.externalChanged === merge.observation && openFileLoadStillCurrent(path, merge.load)
    && fileEditorStateWritable(state);
  if (!ownsDraft() || fileConflictDialogOpen(path)) return false;
  setFileConflictDialogOpen(path, true);
  try {
    const result = await showFileEditorDecisionDialog({
      title: t('dialog.compareTitle', {name: basenameOf(path)}),
      bodyHtml: fileConflictCompareHtml(merge.useDraft, merge.useDisk) + (merge.needsManual
        ? '<label class="file-editor-merge-draft">Edit the merged draft<textarea data-file-merge-draft spellcheck="false"></textarea></label>'
        : ''),
      actions: merge.needsManual ? [
        {id: 'merge-manual', label: 'Apply edited merge'},
        {id: 'cancel', label: t('common.cancel')},
      ] : [
        {id: 'merge-draft', label: 'Keep my edits in conflicts'},
        {id: 'merge-disk', label: 'Keep disk edits in conflicts'},
        {id: 'cancel', label: t('common.cancel')},
      ],
      className: 'file-editor-compare-dialog file-editor-merge-dialog',
      onMount(root) {
        bindFileConflictCompareScroll(root);
        const draft = root.querySelector('[data-file-merge-draft]');
        if (draft) draft.value = merge.useDraft;
      },
      actionResult: (action, root) => ({action, content: root.querySelector('[data-file-merge-draft]')?.value}),
    });
    const {action} = result;
    if (action === 'cancel' || !ownsDraft()) return false;
    let disk;
    try {
      disk = await fetchFileReadPayload(path);
    } catch {
      return false;
    }
    if (fileStateIsCurrent(path, state)) syncOpenFileContentFromPanels(path);
    if (!ownsDraft() || disk.content !== merge.disk.content
        || (disk.mtime_ns_exact || filePayloadMtime(disk)) !== (merge.disk.mtime_ns_exact || filePayloadMtime(merge.disk))
        || disk.file_id !== merge.disk.file_id) return false;
    const content = action === 'merge-manual' ? result.content : action === 'merge-draft' ? merge.useDraft : merge.useDisk;
    if (typeof content !== 'string') return false;
    applyOpenFileMerge(path, state, disk, content);
    return true;
  } finally {
    state.conflictDialogOpen = false;
  }
}

async function promptExternalChangeBeforeEditing(path, panel = null) {
  const state = fileState.get(path);
  const save = fileEditorSaveOwners.get(path);
  // Save flushes native input before resolving disk changes. Its owner also owns the decision.
  if (!state?.externalChanged || state.externalChangeEditPrompted || save?.active || save?.conflict) return false;
  // A clean editor can adopt the new disk baseline without a merge.
  if (!state.dirty) {
    await reloadOpenFileFromDisk(path, {force: true});
    return true;
  }
  state.externalChangeEditPrompted = true;
  const merge = await reconcileOpenFileEdits(path, state);
  if (merge?.merged) {
    scheduleFileAutosave(path);
    return true;
  }
  if (!fileStateIsCurrent(path, state) || !state.externalChanged) return false;
  if (merge?.disk) {
    if (!await pickOpenFileMerge(path, state, merge)) return false;
    scheduleFileAutosave(path);
    return true;
  }
  delete state.externalChangeEditPrompted;
  setFileEditorPanelStatus(panel, t('dialog.staleStatus'), 'warn');
  renderOpenFilePath(path);
  return false;
}

async function confirmDirtyFileClose(path, panel = null) {
  const state = fileState.get(path);
  if (!state?.dirty) return state;
  syncOpenFileContentFromPanels(path, panel);
  if (!state.dirty) return state;
  const savedCloseState = result => {
    if (result?.saved !== true || !fileStateIsCurrent(path, result.state)) return null;
    const owner = result.state.contentOwnerPanel;
    syncOpenFileContentFromPanels(path, owner?.isConnected !== false && fileEditorPanelState(owner) === result.state ? owner : null);
    return fileStateIsCurrent(path, result.state) && !result.state.dirty ? result.state : null;
  };
  if (fileEditorAutosaveEnabled) {
    const result = await saveFileEditor(path, panel, {autosave: true, closing: true, returnState: true});
    if (result?.saved === true) return savedCloseState(result);
    if (!fileStateIsCurrent(path, state)) return null;
    // autosave-on-close failed (transient error / on-disk conflict). Don't silently abort
    // the close with only a status line — fall through to the explicit save/discard/cancel dialog so
    // the user can retry, discard, or cancel.
  }
  const action = await showFileEditorDecisionDialog({
    title: t('dialog.closeTitle', {name: basenameOf(path)}),
    message: fileEditorAutosaveEnabled ? t('dialog.autosaveFailed') : t('dialog.unsavedChanges'),
    actions: [
      {id: 'save', label: t('common.save')},
      {id: 'discard', label: t('dialog.discard'), variant: 'danger'},
      {id: 'cancel', label: t('common.cancel')},
    ],
    className: 'file-editor-close-dialog',
  });
  if (!fileStateIsCurrent(path, state)) return null;
  if (action === 'save') return savedCloseState(await saveFileEditor(path, panel, {closing: true, returnState: true}));
  if (action === 'discard') return state;
  return null;
}

function renderOpenFilePath(path) {
  for (const item of filePanelItemsForPath(path)) {
    const slot = slotForSession(item);
    const panel = panelNodes.get(item);
    if (panel && slot && activeItemForSide(slot) === item) renderFileEditorPanel(panel, item);
  }
  renderSessionButtons();
  renderPaneTabStrips();
}

async function showFileEditorPaneForPath(path, options = {}) {
  const item = options.item || fileEditorItemFor(path);
  activeFile = path;
  const replacementSlots = setOpenFileOwner(path, item, options);
  syncFileLayoutItems();
  scheduleFileExplorerActiveFileReveal(path, {explicit: options.userInitiated === true});
  if (replacementSlots) applyLayoutSlots(replacementSlots, {focusSession: item, prune: false});
  const placement = openFileEditorPane(path, {...options, item});
  const visitGeneration = editorNav.visitGeneration;
  await placement;
  if (visitGeneration === editorNav.visitGeneration && options.userInitiated !== false && itemInLayout(item) && itemIsActivePaneTab(item)) {
    setFocusedPanelItem(item, {userInitiated: true});
    focusPanel(item, {focusContent: true});
    if (options.activationReceipt) Object.assign(options.activationReceipt, {visit: editorNav.visitGeneration, focus: tabSwitchHighlightGeneration});
  }
}

function openFilesSetAndShow(path, state, options = {}) {
  const item = options.item || fileEditorItemFor(path);
  const replacementSlots = setOpenFileOwner(path, item, options);
  setFileState(path, state);
  // A new tab has no file state until this point. Select its requested/default mode only after
  // installing that state, so Preview capability is evaluated against the real file type. An
  // ordinary reopen deliberately has no initialViewMode and keeps its existing per-tab choice.
  if (options.initialViewMode && !fileEditorViewModesForPath(path).has(editorViewModeKey(path, item))) {
    setFileEditorViewMode(path, options.initialViewMode, item);
  }
  // A freshly loaded editor payload is a newer render for this path; advance the content generation so a
  // stale in-flight missing-verdict 404 (from a racing directory listing) cannot overwrite it.
  if (openFileStateHasLoadedEditorPayload(state)) bumpOpenFileContentGeneration(path);
  renderOpenFilePath(path);
  syncFileLayoutItems();
  if (replacementSlots) applyLayoutSlots(replacementSlots, {focusSession: item, prune: false});
  return showFileEditorPaneForPath(path, {...options, item});
}

function openFileStateHasLoadedEditorPayload(state) {
  return Boolean(state?.kind && state.loading !== true && state.kind !== 'file' && state.kind !== 'error');
}

function captureOpenFileLoad(path, state = fileState.get(path), requireOwner = openFilePathHasOwner(path)) {
  return {state, requireOwner, relocationRevision: Number(state?.relocationRevision || 0), generation: openFileContentGeneration.get(path) || 0,
    content: state?.content, original: state?.original, dirty: state?.dirty, mtime: state?.mtime};
}

function openFileLoadStillCurrent(path, load) {
  const current = fileState.get(path);
  return current === load.state
    && Number(current?.relocationRevision || 0) === load.relocationRevision
    && (!load.requireOwner || openFilePathHasOwner(path))
    && openFileContentGenerationIsCurrent(path, load.generation)
    && current?.content === load.content && current?.original === load.original
    && current?.dirty === load.dirty && current?.mtime === load.mtime;
}

function completeOpenFileLoad(path, load, state, options = {}) {
  if (!state || !openFileLoadStillCurrent(path, load)) return false;
  clearFileAutosaveTimer(path);
  if (options.publish) options.publish(state);
  else {
    if (load.state?.recentReview) state.recentReview = load.state.recentReview;
    setFileState(path, state);
    bumpOpenFileContentGeneration(path);
  }
  if (state.kind === 'text' && options.includeGit !== true) void refreshOpenFileGitMetadata(path, state);
  return true;
}

function refreshOpenFileDiffDecorations(path) {
  for (const panel of fileEditorPanelsForPath(path)) {
    if (panel._cmView) panel._cmView.dispatch({});
  }
}

function existingPrimaryEditorItemForPath(path) {
  const items = fileEditorTabItemsForPath(path).filter(item => !isImageViewerItem(item) && !isHistoricalFileEditorItem(item));
  const activeItem = items.find(item => itemIsActivePaneTab(item)) || items.find(item => item === focusedPanelItem);
  return activeItem || items[0] || null;
}

function primaryEditorItemForPath(path, fallbackItem = null) {
  return existingPrimaryEditorItemForPath(path) || fallbackItem || fileEditorItemFor(path);
}

function foldDuplicateEditorItemsForPath(path, keepItem = null) {
  const items = fileEditorTabItemsForPath(path).filter(item => !isImageViewerItem(item) && !isHistoricalFileEditorItem(item));
  if (items.length <= 1) return null;
  const keeper = items.includes(keepItem) ? keepItem : primaryEditorItemForPath(path);
  let nextSlots = layoutSlots;
  let layoutChanged = false;
  for (const item of items) {
    if (item === keeper) continue;
    if (itemInLayout(item, nextSlots)) {
      nextSlots = layoutWithoutItemFromSlots(item, nextSlots, {preserveRemovedSlot: true});
      layoutChanged = true;
    }
    removeFilePanelOwner(path, item);
    removePanelForItem(item);
  }
  syncFileLayoutItems();
  if (layoutChanged) applyLayoutSlots(nextSlots, {focusSession: keeper, prune: false});
  return keeper;
}

function releaseFileEditorItem(path, item) {
  const nextSlots = itemInLayout(item)
    ? layoutWithoutItemFromSlots(item, layoutSlots, {preserveRemovedSlot: true})
    : null;
  removeFileEditorTabItem(path, item);
  fileEditorViewModesForPath(path).delete(item);
  forgetFileEditorViewState(item);
  fileEditorDiffExpandOverrides.delete(item);
  tabLastActivatedAt.delete(item);
  tabActivationOrder.delete(item);
  removePanelForItem(item);
  if (!openFilePathHasOwner(path) && !fileStateFor(path)?.dirty) deleteFileState(path);
  syncFileLayoutItems();
  if (nextSlots) applyLayoutSlots(nextSlots, {focusSession: focusedPanelItem, prune: false});
}

async function focusExistingPhysicalFileEditor(requestedPath, existingPath, options = {}) {
  if (!requestedPath || !existingPath) return null;
  const item = primaryEditorItemForPath(existingPath, options.item || null);
  foldDuplicateEditorItemsForPath(existingPath, item);
  if (options.viewMode) setFileEditorViewMode(existingPath, options.viewMode, item);
  const openOptions = {
    ...options,
    item,
    targetSlot: options.rehomeExisting === true ? options.targetSlot : null,
    targetZone: options.rehomeExisting === true ? options.targetZone : 'middle',
  };
  await showFileEditorPaneForPath(existingPath, openOptions);
  renderOpenFilePath(existingPath);
  const panel = panelNodes.get(item);
  if (panel && requestedPath !== existingPath) {
    setFileEditorPanelStatus(panel, t('editor.alreadyOpenAs', {name: basenameOf(existingPath)}), 'ok');
  }
  return item;
}

function openFileDiffAvailable(state) {
  if (!state?.diffLoaded) return false;
  const diff = String(state.diff || '');
  if (!diff && !state.diffWorkingMissing) return false;
  return Boolean(state.diff || state.diffWorkingMissing);
}

function fileStateCanRenderDiffView(path, state) {
  if (!state?.diffLoaded || state.diffUnavailable) return false;
  if (openFileDiffAvailable(state)) return true;
  return fileStateHasRepo(path, state) && fileStateHasUsefulGitHistory(state);
}

function applyOpenFileDiffPayload(state, payload) {
  state.diff = payload.diff || '';
  state.diffOriginal = payload.original || '';
  state.diffOriginalError = payload.original_error || '';
  state.diffWorking = payload.working || '';
  state.diffWorkingError = payload.working_error || '';
  state.diffRepo = payload.repo || '';
  if (!state.gitRoot && payload.repo) state.gitRoot = normalizeDirectoryPath(payload.repo);
  state.diffRelativePath = payload.relative_path || '';
  state.diffFromRef = payload.from_ref || '';
  state.diffToRef = payload.to_ref || '';
  state.diffWorkingMissing = payload.working_missing === true;
  if (!state.dirty && state.externalMissing && state.diffWorkingMissing) state.content = '';
  if (state.dirty && state.original.endsWith('\n') && !state.content.endsWith('\n')) state.content += '\n';
  state.untracked = payload.untracked === true;
  state.diffLoaded = true;
  state.diffUnavailable = false;
  state.diffError = '';
}

function markOpenFileDiffUnavailable(state, error) {
  state.diff = '';
  state.diffOriginal = '';
  state.diffWorking = '';
  state.diffLoaded = true;
  state.diffUnavailable = true;
  state.diffError = String(error || t('common.notAvailable'));
}

function ensureHistoricalDiffPayloadIdentity(state, payload) {
  if (state?.historical !== true) return;
  const expectedFromRef = String(state.diffPinnedFromRef || '');
  const expectedToRef = String(state.diffPinnedToRef || '');
  if (expectedFromRef && expectedToRef && payload?.from_ref === expectedFromRef && payload?.to_ref === expectedToRef) return;
  const error = new Error(t('gitDiff.staleSnapshot'));
  error.code = 'historical_ref_mismatch';
  throw error;
}

function applyRequestedWorkingDiffIdentity(state, options = {}) {
  if (!state || options.resetWorkingDiffRefs !== true) return state;
  const alreadyCurrent = state.diffLoaded === true && state.diffUnavailable !== true
    && state.diffFromRef === 'HEAD' && state.diffToRef === 'current';
  state.diffPinnedFromRef = 'HEAD';
  state.diffPinnedToRef = 'current';
  if (!alreadyCurrent) {
    state.diff = '';
    state.diffOriginal = '';
    state.diffWorking = '';
    state.diffLoaded = false;
    state.diffUnavailable = false;
    state.diffError = '';
  }
  return state;
}

async function refreshOpenFileDiff(path, options = {}) {
  const item = options.item || null;
  const state = options.state || fileEditorStateForItem(path, item);
  if (!state || state.kind !== 'text') return false;
  // Dedup concurrent triggers (renderFileEditorPanel + ensureCodeMirrorDiffPanel both ask): a second
  // caller awaits the SAME in-flight load instead of returning early, so the diff panel never renders
  // a MergeView against an un-loaded (empty) original (which showed an untracked file all-green).
  if (state.diffLoading && state._diffLoadingPromise) return state._diffLoadingPromise;
  const relocationRevision = Number(state.relocationRevision || 0);
  state.diffLoading = true;
  state._diffLoadingPromise = (async () => {
    try {
      // C6: diff the file against ITS repo's FROM/TO (not a global pair), so a per-repo selection applies.
      // When called from the Modified-files panel, explicit fromRef/toRef override the lookup so the diff
      // always matches exactly what the panel showed — even for repos not in diffRefsByRepo.
      const explicitFromRef = options.fromRef || '';
      const explicitToRef = options.toRef || '';
      if (explicitFromRef || explicitToRef) {
        state.diffPinnedFromRef = explicitFromRef || 'HEAD';
        state.diffPinnedToRef = explicitToRef || 'current';
      }
      const refString = (explicitFromRef || explicitToRef)
        ? `from=${encodeURIComponent(explicitFromRef || 'HEAD')}&to=${encodeURIComponent(explicitToRef || 'current')}`
        : (state.diffPinnedFromRef || state.diffPinnedToRef)
          ? `from=${encodeURIComponent(state.diffPinnedFromRef || 'HEAD')}&to=${encodeURIComponent(state.diffPinnedToRef || 'current')}`
          : diffRefQueryString(fileRepoForPath(path));
      const payload = await fetchFilesystemOperationPayload(
        `/api/fs/diff?path=${encodeURIComponent(path)}&${refString}`,
        'diff',
      );
      if (state.historical !== true && (!fileStateIsCurrent(path, state) || Number(state.relocationRevision || 0) !== relocationRevision)) return false;
      ensureHistoricalDiffPayloadIdentity(state, payload);
      applyOpenFileDiffPayload(state, payload);
      refreshPaneTabLabel(item || fileEditorItemFor(path));
      if (state.historical === true) {
        state.original = String(payload.working || '');
        state.content = String(payload.working || '');
        state.dirty = false;
        state.loading = false;
      }
      refreshOpenFileDiffDecorations(path);
      return true;
    } catch (error) {
      if (state.historical !== true && (!fileStateIsCurrent(path, state) || Number(state.relocationRevision || 0) !== relocationRevision)) return false;
      markOpenFileDiffUnavailable(state, error);
      if (!options.silent) {
        for (const panel of fileEditorPanelsForPath(path)) setFileEditorPanelStatus(panel, t('editor.diffUnavailable', {error: String(error)}), 'warn');
      }
      return false;
    } finally {
      if (state.historical === true || Number(state.relocationRevision || 0) === relocationRevision) {
        state.diffLoading = false;
        state._diffLoadingPromise = null;
        // Repaint after clearing diffLoading. Rendering while it is still true leaves the diff toolbar
        // disabled even though the MergeView has already been built, so the expand/collapse context button
        // ignores clicks until some unrelated render happens.
        if (options.updateControlsOnComplete !== false) {
          for (const panel of fileEditorPanelsForPath(path)) {
            const panelItem = panel.dataset.layoutItem || fileEditorItemFor(path);
            if (fileEditorStateForItem(path, panelItem) !== state) continue;
            updateFileEditorDiffButton(panel.querySelector('.file-editor-diff-panel'), path, state, panelItem);
            updateFileEditorDiffExpandButton(panel.querySelector('.file-editor-diff-expand-panel'), path, state, panelItem);
            if (options.renderOnComplete !== false && editorViewModeFor(path, panelItem) === 'diff') renderFileEditorPanel(panel, panelItem);
          }
        }
      }
    }
  })();
  return state._diffLoadingPromise;
}

async function refreshOpenFileGitMetadata(path, expectedState = null) {
  const state = fileState.get(path);
  if (!state || state.kind !== 'text' || (expectedState && state !== expectedState)) return false;
  const relocationRevision = Number(state.relocationRevision || 0);
  try {
    const payload = await fetchFileGitMetadataPayload(path);
    const current = fileState.get(path);
    if (current !== state || Number(state.relocationRevision || 0) !== relocationRevision || current.kind !== 'text' || (expectedState && current !== expectedState)) return false;
    applyFileGitMetadata(current, payload);
    renderOpenFilePath(path);
    return true;
  } catch (_error) {
    const current = fileState.get(path);
    if (current === state && Number(state.relocationRevision || 0) === relocationRevision && current.kind === 'text' && (!expectedState || current === expectedState)) {
      current.gitRoot = '';
      current.gitTracked = false;
      current.gitHistory = [];
      current.gitHasHistory = false;
      renderOpenFilePath(path);
    }
    return false;
  }
}

async function fetchFilesystemOperationPayload(url, operation, options = {}) {
  try {
    return await apiFetchJson(url, {}, {quietStatuses: options.quietStatuses});
  } catch (error) {
    if (!isApiPendingResponse(error)) throw error;
    return waitForApiOperationResult(error, {
      kind: 'filesystem_operation',
      operation,
      quietStatuses: options.quietStatuses,
    });
  }
}

async function fetchFileReadPayload(path, options = {}) {
  const url = `/api/fs/read?path=${encodeURIComponent(path)}${options.includeGit === true ? '&include_git=1' : ''}`;
  // The first content read is a browser-owned direct lifecycle: it paints into the already-open
  // tab and resolves to bytes or a typed file state without a batchd receipt. Git enrichment stays
  // on the retained-operation path because it may inspect repository history.
  if (options.includeGit !== true) {
    return apiFetchJson(url, {startupImmediate: true, ...(options.signal ? {signal: options.signal} : {})}, {
      quietStatuses: options.quietStatuses || [404, 413, 415],
    });
  }
  return fetchFilesystemOperationPayload(
    url,
    'read',
    options,
  );
}

function fetchFileGitMetadataPayload(path, options = {}) {
  return fetchFilesystemOperationPayload(
    `/api/fs/info?path=${encodeURIComponent(path)}&include_git=1`,
    'info',
    options,
  );
}

async function openFileInEditor(fullPath, entryOrName, options = {}) {
  if (fileTreeMovePendingForPath(fullPath)) {
    showLayoutStatus(t('finder.move.progress'));
    return null;
  }
  const entry = typeof entryOrName === 'object' && entryOrName ? entryOrName : null;
  const name = entry?.name || String(entryOrName || basenameOf(fullPath));
  rememberQuickOpenFile(fullPath);
  const kind = openFileKindForPreviewPath(name);
  const identityDedupe = kind === 'text';
  if (identityDedupe) {
    const pendingOpen = fileOpenPromiseFor(fullPath);
    if (pendingOpen) {
      if (fileState.has(fullPath)) return focusExistingPhysicalFileEditor(fullPath, fullPath, options);
      const visitGeneration = editorNav.visitGeneration;
      const focusGeneration = tabSwitchHighlightGeneration;
      await pendingOpen.catch(() => null);
      const existingAfterPending = openPathForPhysicalFile(fullPath, entry) || (fileState.has(fullPath) ? fullPath : '');
      if (existingAfterPending) {
        if (visitGeneration !== editorNav.visitGeneration || focusGeneration !== tabSwitchHighlightGeneration) return primaryEditorItemForPath(existingAfterPending);
        return focusExistingPhysicalFileEditor(fullPath, existingAfterPending, options);
      }
    }
    const existingIdentityPath = openPathForPhysicalFile(fullPath, entry);
    if (existingIdentityPath && existingIdentityPath !== fullPath) {
      return focusExistingPhysicalFileEditor(fullPath, existingIdentityPath, options);
    }
  }
  const defaultItem = kind === 'image' && imageOpenUsesSharedViewer(options)
    ? imageViewerItemFor(fullPath)
    : fileEditorItemFor(fullPath);
  const alreadyOpen = openFileStateHasLoadedEditorPayload(fileState.get(fullPath));
  const item = options.item || (identityDedupe && alreadyOpen
    ? primaryEditorItemForPath(fullPath, options.item || defaultItem)
    : defaultItem);
  const activationReceipt = {};
  const openOptions = {
    ...options,
    activationReceipt,
    item,
    ownerSession: options.ownerSession || normalizedOpenFileOwnerSession(entry?.session),
  };
  if (alreadyOpen) {
    if (options.viewMode) setFileEditorViewMode(fullPath, options.viewMode, item);
    applyRequestedWorkingDiffIdentity(fileStateFor(fullPath), options);
    if (options.canonical === true) addFileEditorTabItem(fullPath, item);
    foldDuplicateEditorItemsForPath(fullPath, item);
    await showFileEditorPaneForPath(fullPath, openOptions);
    renderOpenFilePath(fullPath);
    return item;
  }
  // A default is only for a new tab. Reopening an error/Loading tab may retry its read, but its
  // existing per-item view mode remains the user's choice unless this action requested a mode.
  openOptions.initialViewMode = options.viewMode || defaultFileEditorViewModeForPath(fullPath, kind);
  if (Number(entry?.size) > filePreviewByteLimit(fullPath)) {
    const state = tooLargeFileState(Number(entry.size), null, filePreviewByteLimit(fullPath));
    state.mtime = fileEntryMtime(entry);
    applyFileIdentityMetadata(state, entry);
    await openFilesSetAndShow(fullPath, state, openOptions);
    return item;
  }
  if (kind === 'image') {
    await openFilesSetAndShow(fullPath, applyFileIdentityMetadata({mtime: fileEntryMtime(entry), kind: 'image', original: '', content: '', dirty: false, size: entry?.size ?? null}, entry), openOptions);
    return item;
  }
  if (kind === 'media') {
    await openFilesSetAndShow(fullPath, applyFileIdentityMetadata(rawPreviewFileState(fullPath, entry), entry), openOptions);
    return item;
  }
  // Make the editor selection visible before the filesystem work begins.  The read completion
  // replaces this exact path state with text or a typed error, so a slow backend never makes the
  // user's Open action appear ignored.
  // Normalize retained relocation metadata before capturing the read's completion guard.
  const loadingState = setFileState(fullPath, applyFileIdentityMetadata({
    mtime: fileEntryMtime(entry),
    kind: 'text',
    original: '',
    content: '',
    dirty: false,
    loading: true,
  }, entry));
  const load = captureOpenFileLoad(fullPath, loadingState, true);
  const openPromise = (async () => {
    const payload = await fetchFileReadPayload(fullPath, options.includeGit === true ? {includeGit: true} : {});
    if (!openFileLoadStillCurrent(fullPath, load)) return null;
    if (identityDedupe) {
      const existingIdentityPath = openPathForPhysicalFile(fullPath, payload);
      if (existingIdentityPath && existingIdentityPath !== fullPath) {
        if (editorNav.focusedItem !== item || activationReceipt.visit !== editorNav.visitGeneration
            || activationReceipt.focus !== tabSwitchHighlightGeneration) {
          releaseFileEditorItem(fullPath, item);
          return primaryEditorItemForPath(existingIdentityPath);
        }
        return focusExistingPhysicalFileEditor(fullPath, existingIdentityPath, options);
      }
    }
    const state = applyRequestedWorkingDiffIdentity(textFileStateFromReadPayload(payload), options);
    if (Number(state.size) === 0 && previewKindForPath(fullPath, state) === 'markdown' && !options.viewMode) {
      setFileEditorViewMode(fullPath, 'edit', item);
    }
    if (!completeOpenFileLoad(fullPath, load, state, options)) return null;
    renderOpenFilePath(fullPath);
    return item;
  })();
  // renderLoadingEditor normally starts a loader for a restored tab. This open already owns the
  // read, so publish the same promise before rendering to prevent a duplicate request.
  loadingState.loadingPromise = openPromise;
  openFilesSetAndShow(fullPath, loadingState, openOptions);
  if (identityDedupe) setFileOpenPromise(fullPath, openPromise);
  try {
    return await openPromise;
  } catch (err) {
    const state = await fileStateFromReadError(fullPath, err, entry);
    if (!completeOpenFileLoad(fullPath, load, state)) return null;
    renderOpenFilePath(fullPath);
    return item;
  } finally {
    clearFileOpenPromise(fullPath, openPromise);
  }
}

async function openFileInAdditionalEditorTab(fullPath, entryOrName, options = {}) {
  const canonical = options.canonical === true;
  const item = options.item || (canonical ? primaryEditorItemForPath(fullPath, fileEditorItemFor(fullPath)) : fileEditorCopyItemFor(fullPath));
  const openedItem = await openFileInEditor(fullPath, entryOrName, {...options, item, canonical, forceNewTab: !canonical});
  if (openedItem && fileItemPath(openedItem) !== fullPath) {
    for (const duplicateItem of fileEditorTabItemsForPath(fullPath)) releaseFileEditorItem(fullPath, duplicateItem);
  }
  if (!openedItem || options.viewMode !== 'diff' || options.resetWorkingDiffRefs !== true) return openedItem;
  const openedPath = fileItemPath(openedItem) || fullPath;
  const state = fileEditorStateForItem(openedPath, openedItem);
  applyRequestedWorkingDiffIdentity(state, options);
  await refreshOpenFileDiff(openedPath, {
    item: openedItem,
    state,
    fromRef: 'HEAD',
    toRef: 'current',
    silent: true,
    renderOnComplete: false,
  });
  return openedItem;
}

async function openHistoricalFileInEditor(path, fromRef, toRef, options = {}) {
  const item = options.item || historicalFileEditorItemFor(path, fromRef, toRef);
  const identity = historicalFileEditorIdentity(item);
  if (!identity || identity.path !== path) return null;
  addFileEditorTabItem(path, item);
  const existingState = fileEditorStateForItem(path, item);
  const state = existingState || ensureHistoricalFileState(item, {
      mtime: 0,
      kind: 'text',
      original: '',
      content: '',
      dirty: false,
      loading: true,
      diffLoaded: false,
      diffUnavailable: false,
      diffError: '',
      gitRoot: normalizeDirectoryPath(options.repo || ''),
      gitTracked: true,
    });
  state.historicalComparisonKind = ['parent', 'root-empty-tree', 'merge-first-parent'].includes(options.historicalComparisonKind)
    ? options.historicalComparisonKind
    : 'parent';
  // Minimize returns a commit drill-down to its repository viewer; closure uses global recency.
  if (gitDiffItemPath(options.returnToItem)) state.closeReturnToItem = options.returnToItem;
  setFileEditorViewMode(path, 'diff', item);
  await showFileEditorPaneForPath(path, {
    ...options,
    item,
    userInitiated: options.userInitiated !== false,
  });
  renderOpenFilePath(path);
  if (existingState?.diffLoaded === true && existingState.diffUnavailable !== true) return item;
  await refreshOpenFileDiff(path, {
    item,
    state,
    fromRef: identity.fromRef,
    toRef: identity.toRef,
    silent: true,
    renderOnComplete: false,
    updateControlsOnComplete: false,
  });
  state.loading = false;
  renderOpenFilePath(path);
  return item;
}

async function fileStateFromReadError(path, error, entry = null) {
  const status = Number(error?.status) || 0;
  const sniffed = status === 415 ? await sniffedRawPreviewFileState(path, entry) : null;
  const state = sniffed || (status === 413
    ? oversizeOrErrorFileState(entry?.size ?? null, error)
    : status === 404 ? missingFileState(error)
      : fileErrorState(error, error?.code === 'deadline_expired' ? '' : 'editor.fileLoadFailed'));
  if (entry) {
    state.mtime = fileEntryMtime(entry);
    state.size = entry.size ?? state.size ?? null;
    applyFileIdentityMetadata(state, entry);
  }
  return state;
}

async function readTextFileState(path, entry = null, options = {}) {
  try {
    const payload = await fetchFileReadPayload(path, options);
    return textFileStateFromReadPayload(payload, options.previous);
  } catch (error) {
    return fileStateFromReadError(path, error, entry);
  }
}

function textFileStateFromReadPayload(payload, previous = null) {
  return preserveDeferredFileGitMetadata(applyFileGitMetadata({
    mtime: filePayloadMtime(payload),
    diskMtimeExact: payload.mtime_ns_exact,
    size: payload.size,
    kind: 'text',
    original: payload.content,
    content: payload.content,
    dirty: false,
  }, payload), previous, payload);
}

function preserveDeferredFileGitMetadata(state, previous, payload) {
  if (payload?.git_enrichment?.reason !== 'deferred' || !previous || !state) return state;
  state.gitRoot = previous.gitRoot || '';
  state.gitTracked = previous.gitTracked === true;
  state.gitHistory = Array.isArray(previous.gitHistory) ? previous.gitHistory : [];
  state.gitHasHistory = previous.gitHasHistory === true;
  // A direct reload deliberately skips Git work. Retain the last eligible diff while its refresh
  // is in flight so rendering cannot reinterpret a Differ tab as an ordinary editor between the
  // content read and the replacement diff payload.
  for (const key of ['diff', 'diffOriginal', 'diffOriginalError', 'diffWorking', 'diffWorkingError', 'diffRepo', 'diffRelativePath', 'diffFromRef', 'diffToRef', 'diffWorkingMissing', 'untracked', 'diffLoaded', 'diffUnavailable', 'diffError']) {
    if (Object.prototype.hasOwnProperty.call(previous, key)) state[key] = previous[key];
  }
  return state;
}

async function openFileStateFromDisk(path, entry = null, options = {}) {
  const fetched = entry ? {entry, missing: false, error: '', network: false} : await fetchFileEntryStatus(path);
  const fileEntry = fetched.entry;
  if (fetched.superseded) return {superseded: true};
  if (!fileEntry) {
    if (fetched.missing) return {missing: true};
    return {state: fileErrorState(fetched.error)};
  }
  if (Number(fileEntry.size) > filePreviewByteLimit(path)) {
    const state = tooLargeFileState(Number(fileEntry.size), null, filePreviewByteLimit(path));
    state.mtime = fileEntryMtime(fileEntry);
    return {state};
  }
  const kind = openFileKindForPreviewPath(fileEntry.name || basenameOf(path));
  if (kind === 'image') {
    return {state: {
      mtime: fileEntryMtime(fileEntry),
      size: fileEntry.size ?? null,
      kind: 'image',
      original: '',
      content: '',
      dirty: false,
    }};
  }
  if (kind === 'media') {
    return {state: rawPreviewFileState(path, fileEntry)};
  }
  return {state: await readTextFileState(path, fileEntry, options)};
}

function markOpenFileMissing(path) {
  syncOpenFileContentFromPanels(path);
  let state = fileState.get(path);
  clearFileAutosaveTimer(path);
  if (!state) state = setFileState(path, missingFileState());
  const retainLoadedDiff = !state.dirty && openFileDiffAvailable(state);
  if (state.dirty || retainLoadedDiff || openFileStateHasLoadedEditorPayload(state)) {
    state.externalMissing = true;
    state.externalMissingCheckedAt = Date.now();
    delete state.externalChanged;
    delete state.externalError;
    if (retainLoadedDiff) {
      state.diffWorking = '';
      state.diffWorkingMissing = true;
    }
  } else {
    state = setFileState(path, missingFileState());
  }
  renderOpenFilePath(path);
  if (retainLoadedDiff) void refreshOpenFileDiff(path, {silent: true});
}

// Per-path content generation. Bumped whenever a VALID (loaded, non-error) editor payload is applied
// for a path -- the open lane (openFilesSetAndShow), a disk reload (loadOpenFileStateFromDisk), or the
// render-driven load (loadFileEditorState in 92_codemirror_editor.js). Every non-authoritative "missing"
// producer captures this generation before its authoritative probe and re-checks it before marking an
// open editor missing, so a stale/late verdict cannot overwrite a newer valid render
// (last-writer-by-generation wins). This is the ONE fence shared by all four producers -- the two text
// reload lanes, the media load lane, and the command-palette tab validator.
const openFileContentGeneration = new Map();

function bumpOpenFileContentGeneration(path) {
  openFileContentGeneration.set(path, (openFileContentGeneration.get(path) || 0) + 1);
}

function openFileContentGenerationIsCurrent(path, generation) {
  return (openFileContentGeneration.get(path) || 0) === generation;
}

// The ONE shared guard for the TEXT "open editor is missing" verdict. A directory-listing OMISSION or
// tombstone is never proof an already-open file is gone: a stale or racing /api/fs/list can drop an
// entry whose exact-path /api/fs/read still returns its bytes, and letting that omission mark the editor
// missing clobbers loaded content and flops it to "(missing on disk)" (0.7.3 P0). Both text reload lanes
// -- the explicit/background reload (loadOpenFileStateFromDisk) and the ~1/sec visible-tab poll
// (refreshOpenFileFromFetchedStatus) -- route their omission-driven "missing" verdict through here.
// ONLY an authoritative exact-path /api/fs/read 404 (genuine deletion) may mark an open editor missing,
// and that 404 is fenced against newer per-path state: if a newer valid render landed while the read
// was in flight, the stale 404 is dropped. Returns:
//   {missing:true}  -- authoritative 404, still current: caller marks the editor missing
//   {state}         -- exact read returned bytes: caller may apply it as recovered content
//   null            -- inconclusive (non-404 error) or superseded by a newer render: keep loaded content
async function resolveOpenFileMissingVerdict(path) {
  const load = captureOpenFileLoad(path);
  let payload = null;
  try {
    // A 404 here is this confirmation probe's own deletion verdict, not an API failure: keep it quiet so
    // the strict browser error gate does not flag an expected-outcome probe.
    payload = await fetchFileReadPayload(path, {quietStatuses: [404]});
  } catch (error) {
    const status = Number(error?.status) || 0;
    if (status !== 404) return null;                                            // not proof of absence
    if (!openFileLoadStillCurrent(path, load)) return null; // newer render won
    return {missing: true};
  }
  if (!openFileLoadStillCurrent(path, load)) return null;   // newer render won
  if (openFileKindForPreviewPath(basenameOf(path)) !== 'text') return null;     // non-text: keep content
  return {state: textFileStateFromReadPayload(payload, load.state)};
}

// Media sibling of resolveOpenFileMissingVerdict, sharing the same fence and rule but a media-appropriate
// authoritative probe. Image/media editors are never read byte-for-byte to prove existence, so the
// authoritative exact-path check is /api/fs/info (a single-path stat), not a directory listing. A
// directory omission never marks a media editor missing; only an authoritative exact-path 404 (or the
// path no longer being a file) does, and only if no newer render landed while the probe was in flight.
// Returns:
//   {missing:true}  -- authoritative 404 / non-file, still current: caller marks missing
//   {state}         -- present: caller applies the rebuilt media/image/raw state
//   {error}         -- inconclusive probe (non-404 network/error): caller shows an error, not "missing"
//   null            -- superseded by a newer render: keep the newer content
async function resolveOpenMediaMissingVerdict(path) {
  const load = captureOpenFileLoad(path);
  let info = null;
  try {
    // A 404 here is this confirmation probe's own deletion verdict, not an API failure: keep it quiet.
    info = await apiFetchJson(`/api/fs/info?path=${encodeURIComponent(path)}`, {}, {quietStatuses: [404]});
  } catch (error) {
    if (!openFileLoadStillCurrent(path, load)) return null; // newer render won
    if (Number(error?.status) === 404) return {missing: true};                  // authoritative absence
    return {error};                                                             // inconclusive
  }
  if (!openFileLoadStillCurrent(path, load)) return null;    // newer render won
  if (String(info?.kind || '') !== 'file') return {missing: true};              // path is not a file anymore
  const built = await openFileStateFromDisk(path, info);
  if (!openFileLoadStillCurrent(path, load)) return null;                        // rebuild media/image/raw
  return built.missing ? {missing: true} : built;
}

async function recoverOpenFileAfterMissing(path, entry = null) {
  const state = fileState.get(path);
  if (!state?.externalMissing) return false;
  clearFileAutosaveTimer(path);
  if (state.dirty) {
    state.externalChanged = {mtime: fileEntryMtime(entry), size: entry?.size ?? null};
    clearOpenFileMissingState(state);
    delete state.externalError;
    delete state.externalReloadDeferred;
    delete state.externalChangeEditPrompted;
    renderOpenFilePath(path);
    return true;
  }
  return replaceOpenFileStateFromDisk(path, entry);
}

function markOpenFileExternalError(path, error, {network = false} = {}) {
  const state = fileState.get(path);
  if (!state) return;
  clearFileAutosaveTimer(path);
  state.externalError = fileErrorMessageSnapshot(error, 'editor.refreshFailed');
  // Only a change event or a reconnect asks for the file's status again. When the request never
  // reached the server, the file did not change, so neither may arrive: mark it for a re-check.
  if (network) state.externalError.network = true;
  renderOpenFilePath(path);
}

let openFileNetworkRecheckInFlight = false;

// Called once the server is reachable again: re-check every open file whose last status check
// failed on the network, so its "unable to load disk version" warning does not outlive the outage.
async function recheckNetworkFailedOpenFiles() {
  if (openFileNetworkRecheckInFlight) return false;
  const paths = [...fileState.entries()].filter(([, state]) => state?.externalError?.network === true).map(([path]) => path);
  if (!paths.length) return false;
  openFileNetworkRecheckInFlight = true;
  try {
    await refreshOpenFilesIfChanged({paths, fresh: true});
  } finally {
    openFileNetworkRecheckInFlight = false;
  }
  return true;
}

// One in-flight disk reload per open file. Every reload funnels through
// replaceOpenFileStateFromDisk() -- the explicit reloadOpenFileFromDisk(), the files_changed push
// refresh, and the visible-tab poll -- so this is the single place where two requests for one file
// can collapse into one /api/fs/read.
//
// The duplicate was always there; it was hidden by accident. Before filesystem reads had their own
// batchd lane, a read could not be dispatched while the explicit reload's directory batch held the
// single shared interactive worker, so the explicit reload's read always went first and the push
// refresh found nothing left to do. Once reads got a reserved lane the two ran concurrently and the
// same file was fetched twice. Serialization is not deduplication, so the dedup is explicit here.
const openFileReloadFlights = new Map();

async function replaceOpenFileStateFromDisk(path, entry = null, options = {}) {
  const load = captureOpenFileLoad(path);
  const flight = openFileReloadFlights.get(path);
  if (flight && flight.load.state === load.state) {
    const joined = await flight.promise;
    // A joined read may publish one new clean generation. Only that exact completion or the
    // invocation's unchanged buffer can authorize a follow-up read; waiting never renews a fence.
    if (!openFileLoadStillCurrent(path, load)
        && !(joined && flight.completed && openFileLoadStillCurrent(path, flight.completed))) return false;
    if (!entry || !fileEntryChanged(fileState.get(path), entry)) return options.returnState === true ? {result: joined, state: flight.completed?.state} : joined;
  }
  const nextFlight = {load, promise: null, completed: null};
  nextFlight.promise = loadOpenFileStateFromDisk(path, entry, completed => { nextFlight.completed = completed; }, options);
  openFileReloadFlights.set(path, nextFlight);
  try {
    const result = await nextFlight.promise;
    // Close decisions need the state this read actually applied, even if another editor opens before this await resumes.
    return options.returnState === true ? {result, state: nextFlight.completed?.state} : result;
  } finally {
    if (openFileReloadFlights.get(path) === nextFlight) openFileReloadFlights.delete(path);
  }
}

async function loadOpenFileStateFromDisk(path, entry = null, onApplied = null, options = {}) {
  const previous = fileState.get(path);
  const load = captureOpenFileLoad(path, previous);
  const loaded = await openFileStateFromDisk(path, entry, {previous});
  if (!openFileLoadStillCurrent(path, load) || loaded.superseded) return false;
  if (loaded.missing) {
    // A directory-listing omission is not proof of absence -- confirm through the shared guard, which
    // only reports missing on an authoritative exact-path 404 and fences it against a newer render.
    const verdict = await resolveOpenFileMissingVerdict(path);
    if (!verdict || !openFileLoadStillCurrent(path, load)) return false;                        // inconclusive/superseded: keep editor content
    if (verdict.missing) {
      markOpenFileMissing(path);
      return false;
    }
    loaded.state = verdict.state;                      // recovered exact-path bytes: apply as a normal load
  }
  if (options.background === true && fileStateIsCurrent(path, previous)) {
    syncOpenFileContentFromPanels(path);
    if (previous.dirty || !openFileLoadStillCurrent(path, load)) return false;
  }
  const viewStates = fileEditorTabItemsForPath(path).map(item => {
    const panel = panelNodes.get(item);
    if (panel) captureFileEditorPanelViewState(item, panel);
    return {item, mode: editorViewModeFor(path, item)};
  });
  if (!completeOpenFileLoad(path, load, loaded.state)) return false;
  if (onApplied) onApplied(captureOpenFileLoad(path));
  renderOpenFilePath(path);
  // Disk replacement changes bytes, not the user's selected editor mode. Rendering the fresh state
  // may briefly lack its asynchronous Git refresh, so restore every tab's mode after the replacement
  // before that transient capability check can turn a Differ tab into Edit.
  for (const {item, mode} of viewStates) setFileEditorViewMode(path, mode, item);
  for (const {item} of viewStates) {
    const panel = panelNodes.get(item);
    if (panel) restoreFileEditorPanelViewState(item, panel, {restoreFocused: true});
  }
  requestAnimationFrame(() => {
    for (const {item} of viewStates) {
      const panel = panelNodes.get(item);
      if (panel) restoreFileEditorPanelViewState(item, panel, {restoreFocused: true});
    }
  });
  if (loaded.state?.kind && typeof updateFilePreviewPopout === 'function' && editorPreviewModeAvailable(path, loaded.state)) {
    updateFilePreviewPopout(path, loaded.state.content || '');
  }
  if (previous?.diff !== undefined) {
    void refreshOpenFileDiff(path).then(diffReady => {
      const current = fileState.get(path);
      if (!diffReady || !current || current.kind !== 'text' || !fileStateCanRenderDiffView(path, current)) return;
      for (const {item, mode} of viewStates) {
        if (mode === 'diff') setFileEditorViewMode(path, 'diff', item);
      }
      renderOpenFilePath(path);
    });
  }
  return true;
}

function fileEditorPathHasFocus(path) {
  const active = document.activeElement;
  // A background browser window keeps its activeElement. Only the focused window is editing.
  if (!active || !document.hasFocus()) return false;
  return fileEditorPanelsForPath(path).some(panel => panel?.contains?.(active));
}

function openFileBackgroundReloadShouldDefer(path, state) {
  // A watched replacement after an exact missing verdict is recovery, not an ordinary background
  // overwrite.  Keep the missing tab visible only until the authoritative replacement event arrives;
  // applying the clean-file debounce here stranded Differ for its full delay after an inode swap.
  if (state?.externalMissing === true) return false;
  if (fileEditorPathHasFocus(path)) return true;
  return openFileBackgroundReloadDelay(state) > 0;
}

function openFileBackgroundReloadDelay(state) {
  return Math.max(0, (Number(state.lastCleanAt) || 0) + openFileBackgroundReloadDeferMs - Date.now());
}

function scheduleDeferredOpenFileReload(path) {
  const state = fileState.get(path);
  const deferred = state?.externalReloadDeferred;
  if (!deferred || deferred.timer != null) return;
  deferred.timer = setTimeout(() => {
    deferred.timer = null;
    if (!fileStateIsCurrent(path, state) || state.externalReloadDeferred !== deferred || fileEditorPathHasFocus(path)) return;
    void refreshOpenFilesIfChanged({paths: [path], fresh: true});
  }, openFileBackgroundReloadDelay(state));
}

function markOpenFileReloadDeferred(path, state, entry) {
  if (!state) return;
  state.externalChanged = {mtime: fileEntryMtime(entry), size: entry?.size ?? null};
  state.externalReloadDeferred ||= {timer: null};
  delete state.externalChangeEditPrompted;
  clearOpenFileMissingState(state);
  delete state.externalError;
  for (const panel of fileEditorPanelsForPath(path)) {
    updateFileEditorPanelChrome(panel, path);
    const status = openFileStatus(state);
    setFileEditorPanelStatus(panel, status.message, status.level);
  }
  scheduleDeferredOpenFileReload(path);
}

async function reloadOpenFileFromDisk(path, options = {}) {
  const state = fileState.get(path);
  if (!state) return false;
  if (state.dirty && options.force !== true) {
    const confirmed = window.confirm(t('dialog.externalMessage', {name: basenameOf(path)}));
    if (!confirmed) return false;
  }
  const result = await replaceOpenFileStateFromDisk(path, null, options);
  if (options.returnState === true ? result?.result : result) await refreshOpenMarkdownImages(path);
  return result;
}

function refreshOpenFileWriteAccess(path, state, metadata) {
  state.writeAccessRequest = null;
  if (typeof metadata.writable === 'boolean') state.writeAccessUnavailable = false;
  applyFileWriteMetadata(state, metadata);
  if (!fileEditorStateWritable(state)) clearFileAutosaveTimer(path);
  for (const panel of fileEditorPanelsForPath(path)) {
    updateFileEditorPanelChrome(panel, path);
    const status = openFileStatus(state);
    setFileEditorPanelStatus(panel, status.message, status.level);
  }
}

async function refreshOpenFileFromFetchedStatus(path, state, fetched, relocationRevision = Number(state?.relocationRevision || 0), options = {}) {
  if (state?.recentReview) void refreshRecentFileReview(path);
  const stillCurrent = () => fileStateIsCurrent(path, state) && Number(state.relocationRevision || 0) === relocationRevision;
  if (!stillCurrent() || fetched.superseded) return;
  const accessRequest = {};
  state.writeAccessRequest = accessRequest;
  const entry = fetched.entry;
  if (!entry) {
    if (fetched.missing) {
      if (state.externalMissing) return;
      // Same shared guard as the explicit reload lane: a directory omission alone must not mark an open
      // editor missing; only an authoritative exact-path 404 (fenced against a newer render) does.
      const verdict = await resolveOpenFileMissingVerdict(path);
      if (stillCurrent() && verdict && verdict.missing) {
        clearFileAutosaveTimer(path);
        markOpenFileMissing(path);
      }
      // verdict null (inconclusive/superseded) or {state} (file present) -> keep the loaded editor content.
    } else {
      markOpenFileExternalError(path, fetched.error, {network: fetched.network === true});
    }
    return;
  }
  if ((state.writeAccessUnavailable || (Number.isInteger(entry.mode) && entry.mode !== state.mode)) && typeof entry.writable !== 'boolean') {
    const status = await fetchFileInfoStatus(path);
    if (!stillCurrent() || state.writeAccessRequest !== accessRequest) return;
    if (status.info) refreshOpenFileWriteAccess(path, state, status.info);
    else {
      refreshOpenFileWriteAccess(path, state, {...entry, writable: false, write_reason: 'File permissions could not be checked'});
      state.writeAccessUnavailable = true;
    }
  } else {
    refreshOpenFileWriteAccess(path, state, entry);
  }
  if (state._shareActive) {
    // Sharing owns the content, but a status that loaded proves the disk is readable again.
    if (state.externalError) {
      delete state.externalError;
      renderOpenFilePath(path);
    }
    return;
  }
  if (fileEditorSelfWriteAcknowledged(path, entry, state)) return;
  if (!fileEntryChanged(state, entry)) {
    if (state.externalChanged || state.externalMissing || state.externalError) {
      clearOpenFileMissingState(state);
      delete state.externalError;
      if (!state.dirty) delete state.externalChanged;
      if (!state.dirty) delete state.externalReloadDeferred;
      if (!state.dirty) delete state.externalChangeEditPrompted;
      renderOpenFilePath(path);
    }
    if (state.dirty) scheduleFileAutosave(path);
    return;
  }
  syncOpenFileContentFromPanels(path);
  if (!stillCurrent()) return;
  if (state.dirty) {
    const externalChanged = {mtime: fileEntryMtime(entry), size: entry.size ?? null, fileId: entry.file_id || ''};
    if (state.externalChanged
      && state.externalChanged.mtime === externalChanged.mtime
      && state.externalChanged.size === externalChanged.size
      && state.externalChanged.fileId === externalChanged.fileId) {
      return;
    }
    state.externalChanged = externalChanged;
    delete state.externalReloadDeferred;
    delete state.externalChangeEditPrompted;
    clearOpenFileMissingState(state);
    delete state.externalError;
    clearFileAutosaveTimer(path);
    renderOpenFilePath(path);
    const merge = await reconcileOpenFileEdits(path, state);
    if (merge?.merged) scheduleFileAutosave(path);
    return;
  }
  if (!state.recentReview?.id && options.activated !== true && openFileBackgroundReloadShouldDefer(path, state)) {
    markOpenFileReloadDeferred(path, state, entry);
    return;
  }
  await replaceOpenFileStateFromDisk(path, entry, {background: true});
}

async function refreshOpenFilesIfChanged(options = {}) {
  const requestedPaths = new Set((Array.isArray(options.paths) ? options.paths : [])
    .map(path => String(path || ''))
    .filter(Boolean));
  const refreshes = [];
  const watchedFiles = new Set(visibleFileEditorWatchFiles());
  for (const [path, state] of Array.from(fileState.entries())) {
    const requested = requestedPaths.has(path);
    if (requestedPaths.size && !requested) continue;
    if (!state || state.loading) continue;
    // Dirty editors still need conflict detection when their consumers are hidden.
    if (!requested && !state.dirty && !watchedFiles.has(path)) continue;
    const relocationRevision = Number(state.relocationRevision || 0);
    refreshes.push((async () => {
      const fetched = await fetchFileEntryStatus(path, {fresh: requested && options.fresh === true});
      await refreshOpenFileFromFetchedStatus(path, state, fetched, relocationRevision, options);
    })());
  }
  await Promise.all(refreshes);
}

function watchedFileExplorerDirectories() {
  const root = currentFileExplorerRoot();
  if (!fileExplorerTreePaneIsVisible()) return [];
  const entriesByDir = new Map();
  for (const directory of [root, ...fileExplorerEffectiveExpandedPaths(root)]) {
    const entries = cachedFileExplorerFsResourceValue('list', directory);
    if (Array.isArray(entries)) entriesByDir.set(directory, entries);
  }
  return [root, ...fileExplorerQualifiedExpandedPaths(root, entriesByDir)];
}

function visibleFileEditorWatchFiles() {
  // YO!share displays background tabs as eligible files and needs their on-disk status.
  const items = itemIsActivePaneTab(shareItemId)
    ? [...activePaneItems(), ...layoutItems.filter(item => !isHistoricalFileEditorItem(item)
      && openFileStateHasLoadedEditorPayload(fileState.get(fileItemPath(item))))]
    : activePaneItems();
  return Array.from(new Set(items
    .filter(isFileEditorItem)
    .map(item => fileItemPath(item))
    .filter(path => path && path.startsWith('/'))))
    .sort();
}

function visibleFileEditorPreviewAssetWatchFiles() {
  const paths = new Set();
  const addResource = (source, documentPath) => {
    const resourcePath = previewAssetPathFromSource(source, documentPath);
    if (resourcePath.startsWith('/')) paths.add(normalizeDirectoryPath(resourcePath));
  };
  for (const item of activePaneItems()) {
    if (!isFileEditorItem(item)) continue;
    const path = fileItemPath(item);
    const panel = panelNodes.get(item);
    if (!path || !panel) continue;
    const markdownRoot = panel._pmView?.dom || panel;
    for (const image of markdownRoot.querySelectorAll('img.markdown-preview-image, .markdown-image-error[data-resolved-path]')) {
      addResource(image.dataset.resolvedPath || image.dataset.originalSrc || image.getAttribute('src'), path);
    }
    const frame = typeof htmlEditorPreviewFrame === 'function' ? htmlEditorPreviewFrame(panel) : null;
    const doc = frame?._htmlPreviewDocument;
    if (!doc) continue;
    for (const resource of doc.querySelectorAll('img[src], source[src], source[srcset], img[srcset], video[poster], use[href], use[xlink\\:href]')) {
      for (const attribute of ['src', 'href', 'xlink:href', 'poster']) {
        if (resource.hasAttribute(attribute)) addResource(resource.getAttribute(attribute), path);
      }
      for (const attribute of ['srcset']) {
        if (!resource.hasAttribute(attribute)) continue;
        for (const match of resource.getAttribute(attribute).matchAll(/(?:^|,)\\s*([^\\s,]+)/g)) addResource(match[1], path);
      }
    }
  }
  return Array.from(paths).sort();
}

function visibleFileEditorPreviewAssetWatchDirectories() {
  return Array.from(new Set(visibleFileEditorPreviewAssetWatchFiles().map(dirnameOf))).sort();
}

function backgroundFileEditorWatchFiles() {
  const visible = new Set(visibleFileEditorWatchFiles());
  return Array.from(new Set(paneItems()
    .filter(isFileEditorItem)
    .map(item => fileItemPath(item))
    .filter(path => path && path.startsWith('/') && !visible.has(path) && fileStateFor(path)?.dirty === true)))
    .sort();
}

const clientServerWatchRootSurfacesVersion = 2;
const clientServerWatchRootSurfaceNames = new Set([
  'finder',
  'modified-files-parent',
  'modified-files-repository',
  'preview-media',
]);

function addClientServerWatchRootSurface(rootSurfaces, path, surface) {
  const normalized = normalizeDirectoryPath(path);
  if (!normalized || !normalized.startsWith('/') || !clientServerWatchRootSurfaceNames.has(surface)) return;
  const surfaces = rootSurfaces.get(normalized) || new Set();
  surfaces.add(surface);
  rootSurfaces.set(normalized, surfaces);
}

function clientServerWatchRootDescriptor() {
  const rootSurfaces = new Map();
  for (const directory of watchedFileExplorerDirectories()) {
    addClientServerWatchRootSurface(rootSurfaces, directory, 'finder');
  }
  if (fileExplorerTreePaneIsVisible() || fileExplorerSessionFilesPaneIsVisible()) {
    const repoRoots = [];
    const payloads = [];
    const finderDirectories = new Set(watchedFileExplorerDirectories());
    for (const destination of ['finder', 'differ']) {
      const surface = sessionFilesSurfaceDescriptor(destination);
      const payload = surface.state.payload;
      if (!surface.visible || !surface.session || payload?.session !== surface.session) continue;
      // Finder metadata must not recursively subscribe hidden repositories mentioned in a transcript.
      // Differ owns its independently selected changed-file tree.
      payloads.push(destination === 'finder' ? {
        ...payload,
        repos: (payload.repos || []).filter(repo => finderDirectories.has(normalizeDirectoryPath(repo?.repo || repo?.root || ''))),
        files: (payload.files || []).filter(file => finderDirectories.has(dirnameOf(sessionFileAbsolutePath(file)))),
      } : payload);
    }
    for (const repo of payloads.flatMap(payload => payload?.repos || [])) {
      const path = normalizeDirectoryPath(repo?.repo || repo?.root || '');
      if (!path || path === '/') continue;
      addClientServerWatchRootSurface(rootSurfaces, path, 'modified-files-repository');
      repoRoots.push(path);
    }
    // Repository watches are recursive. Keep a parent only for a displayed non-repository file;
    // otherwise one Differ result row would redundantly declare one hot directory root.
    for (const file of payloads.flatMap(payload => payload?.files || [])) {
      const path = normalizeDirectoryPath(file?.abs_path || sessionFileAbsolutePath(file));
      if (!path || path === '/' || repoRoots.some(root => pathIsInsideDirectory(path, root))) continue;
      addClientServerWatchRootSurface(rootSurfaces, dirnameOf(path), 'modified-files-parent');
    }
  }
  for (const directory of visibleFileEditorPreviewAssetWatchDirectories()) {
    if (rootSurfaces.size >= 128 && !rootSurfaces.has(directory)) break;
    addClientServerWatchRootSurface(rootSurfaces, directory, 'preview-media');
  }
  const rows = Array.from(rootSurfaces, ([path, surfaces]) => ({path, surfaces: Array.from(surfaces).sort()}))
    .sort((left, right) => left.path.localeCompare(right.path));
  return {roots: rows.map(row => row.path), rootSurfaces: rows};
}

function transcriptPreviewPaneIsActive(session) {
  if (!isTmuxSession(session)) return false;
  const pane = document.getElementById(`transcript-pane-${session}`);
  const preview = document.getElementById(transcriptDomId(session));
  return Boolean(pane?.classList?.contains(CLS.active) && preview?.isConnected);
}

function transcriptContextWatchRequests() {
  return activeSessions
    .filter(transcriptPreviewPaneIsActive)
    .map(session => ({
      session,
      messages: transcriptPreviewMessages,
      pane_target: typeof terminalContextMenuPaneTargetForSession === 'function'
        ? terminalContextMenuPaneTargetForSession(session)
        : '',
    }));
}

function clientOpenFileWatchRegistrations() {
  return Array.from(fileState, ([path, state]) => ({path, state}))
    .filter(({path, state}) => path.startsWith('/') && state.fileId
      && filePanelItemsForPath(path).some(item => !isHistoricalFileEditorItem(item)))
    .map(({path, state}) => ({path, file_id: state.fileId || '',
      tracking_id: state.trackingId || '', revision: state.trackingRevision || 0}))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function applyOpenFileRelocation(payload, snapshot = false) {
  const oldPath = payload.old_path;
  const newPath = payload.new_path || payload.path;
  const state = fileStateFor(oldPath);
  if (!state || !openFilePathHasOwner(oldPath)) return false;
  const sameTracking = state.trackingId === payload.tracking_id;
  if (state.trackingId && !sameTracking
    && !(snapshot && state.fileId && state.fileId === payload.file_id)) return false;
  if (!state.trackingId && state.fileId && payload.file_id && state.fileId !== payload.file_id) return false;
  const revision = Number(payload.revision || 0);
  if (sameTracking && snapshot && oldPath !== newPath && revision === Number(state.trackingRevision || 0)) return false;
  if (sameTracking && (revision < Number(state.trackingRevision || 0)
    || (!snapshot && revision === Number(state.trackingRevision || 0)))) return false;
  if (oldPath !== newPath && renameOpenFilePath(oldPath, newPath) === false) return false;
  state.trackingId = payload.tracking_id;
  state.trackingRevision = revision;
  applyFileIdentityMetadata(state, {file_id: payload.file_id, realpath: newPath});
  return true;
}

function clientServerWatchState() {
  if (document.visibilityState === 'hidden') {
    return {
      client_id: String(browserClientId || ''),
      roots: [],
      search_roots: [],
      root_surfaces_version: clientServerWatchRootSurfacesVersion,
      root_surfaces: [],
      files: [],
      open_files: clientOpenFileWatchRegistrations(),
      background_files: [],
      context_items: [],
      activity_summary: {visible: false},
      session_files: [],
    };
  }
  const rootDescriptor = clientServerWatchRootDescriptor();
  const state = {
    // This is the existing client-event identity, not a filesystem path. The
    // server unions simultaneous tabs and releases this descriptor on SSE close.
    client_id: String(browserClientId || ''),
    roots: rootDescriptor.roots,
    search_roots: commandPaletteState.node && commandPaletteState.node.hidden === false ? Array.from(fileQuickOpenState.deltaRoots.keys()) : [],
    root_surfaces_version: clientServerWatchRootSurfacesVersion,
    root_surfaces: rootDescriptor.rootSurfaces,
    open_files: clientOpenFileWatchRegistrations(),
    files: visibleFileEditorWatchFiles(),
    background_files: backgroundFileEditorWatchFiles(),
    context_items: transcriptContextWatchRequests(),
    activity_summary: {visible: false},
  };
  if (activitySummaryEnabled && typeof activitySummaryIsVisible === 'function') {
    state.activity_summary = {
      visible: activitySummaryIsVisible(),
      locale: typeof i18nActiveLocaleId === 'function' ? i18nActiveLocaleId() : 'en',
      scope: 'all',
      hours: typeof infoSessionFileLookbackHours === 'number' ? infoSessionFileLookbackHours : 24,
    };
  }
  if ((fileExplorerTreePaneIsVisible() || fileExplorerSessionFilesPaneIsVisible()) && typeof clientSessionFilesWatchRequests === 'function') {
    state.session_files = clientSessionFilesWatchRequests();
  }
  return state;
}

function mergedServerWatchRootsOptions(options = {}) {
  const merged = {
    ...serverWatchRootsState.pendingOptions,
    ...options,
    force: serverWatchRootsState.pendingOptions.force === true || options.force === true,
    immediate: serverWatchRootsState.pendingOptions.immediate === true || options.immediate === true,
  };
  if (options.force === true) {
    merged.forceSourceOwner = String(options.forceSourceOwner || '');
    merged.forceSourceGeneration = String(options.forceSourceGeneration || '');
  }
  return merged;
}

function serverWatchRootsForceIdentity(options = {}) {
  if (options.force !== true) return null;
  const owner = String(options.forceSourceOwner || '');
  const generation = String(options.forceSourceGeneration || '');
  return owner && generation ? {owner, generation} : null;
}

function serverWatchRootsRequestKey(signature, options = {}) {
  if (options.force !== true) return JSON.stringify([signature, '', '']);
  const identity = serverWatchRootsForceIdentity(options);
  return identity ? JSON.stringify([signature, identity.owner, identity.generation]) : '';
}

function serverWatchRootsForceRequestCompleted(signature, options = {}) {
  const identity = serverWatchRootsForceIdentity(options);
  if (!identity) return false;
  return serverWatchRootsState.completedForceKeys.get(identity.owner) === serverWatchRootsRequestKey(signature, options);
}

function syncServerWatchRootsNow(options = {}) {
  syncFileIndexStatusPollInterval();
  if (serverWatchRootsState.retired) return null;
  if (readOnlyMode || (!clientPushCanSupplyData() && options.deactivate !== true)) return;
  const state = clientServerWatchState();
  const signature = JSON.stringify(state);
  const requestKey = serverWatchRootsRequestKey(signature, options);
  if (serverWatchRootsState.inFlight) {
    if ((options.force !== true && signature === serverWatchRootsState.signature)
      || (requestKey && requestKey === serverWatchRootsState.activeKey)) {
      return serverWatchRootsState.request;
    }
    serverWatchRootsState.pendingOptions = mergedServerWatchRootsOptions(options);
    return;
  }
  if (signature === serverWatchRootsState.rejectedSignature && options.user !== true) return;
  if (signature === serverWatchRootsState.signature && options.force !== true) return;
  if (serverWatchRootsForceRequestCompleted(signature, options)) return;
  const forceIdentity = serverWatchRootsForceIdentity(options);
  serverWatchRootsState.signature = signature;
  serverWatchRootsState.inFlight = true;
  serverWatchRootsState.activeKey = requestKey;
  serverWatchRootsState.registrationPending = true;
  serverWatchRootsState.registered = false;
  const submittedOpenFiles = new Map(state.open_files.map(file => [file.path,
    {state: fileState.get(file.path), fileId: file.file_id}]));
  const request = apiFetchJson('/api/watch/roots', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(state),
  }).then(payload => {
    for (const relocation of payload.open_files || []) {
      const submitted = submittedOpenFiles.get(relocation.old_path);
      if (!submitted || !fileStateIsCurrent(relocation.old_path, submitted.state)) continue;
      const current = submitted.state;
      // Atomic saves rotate the identity without advancing the tracking revision.
      if (current.fileId !== submitted.fileId && relocation.file_id !== current.fileId) continue;
      applyOpenFileRelocation(relocation, true);
    }
    serverWatchRootsState.openFileTrackingIds = new Set((payload.open_files || []).map(file => file.tracking_id));
    serverWatchRootsState.rejectedSignature = '';
    serverWatchRootsState.registrationPending = false;
    serverWatchRootsState.registered = true;
    serverWatchRootsState.syncedAt = Date.now();
    return ensureFileExplorerFilesystemWatchBaseline();
  }).then(result => {
    if (forceIdentity && requestKey) serverWatchRootsState.completedForceKeys.set(forceIdentity.owner, requestKey);
    return result;
  }).catch(error => {
    if ([400, 413, 422].includes(Number(error.status))) serverWatchRootsState.rejectedSignature = signature;
    serverWatchRootsState.registrationPending = false;
    serverWatchRootsState.signature = '';
    serverWatchRootsState.registered = false;
  }).finally(() => {
    serverWatchRootsState.registrationPending = false;
    serverWatchRootsState.inFlight = false;
    serverWatchRootsState.request = null;
    serverWatchRootsState.activeKey = '';
    if (Object.keys(serverWatchRootsState.pendingOptions).length) {
      syncServerWatchRoots({immediate: true});
    }
  });
  serverWatchRootsState.request = request;
  return request;
}

function ensureFileExplorerFilesystemWatchBaseline() {
  if (readOnlyMode || !fileExplorerTreePaneIsVisible() || fileExplorerFilesystemWatchToken) {
    return Boolean(fileExplorerFilesystemWatchToken);
  }
  if (serverWatchRootsState.watchBaselinePromise) return serverWatchRootsState.watchBaselinePromise;
  if (!serverWatchRootsState.registered) {
    syncServerWatchRoots({immediate: true});
    return false;
  }
  const baseline = (async () => {
    await refreshFileExplorerFromWatchDiff({full: true}, {full: true});
    return Boolean(fileExplorerFilesystemWatchToken);
  })();
  serverWatchRootsState.watchBaselinePromise = baseline;
  baseline.then(
    () => {
      if (serverWatchRootsState.watchBaselinePromise === baseline) serverWatchRootsState.watchBaselinePromise = null;
    },
    () => {
      if (serverWatchRootsState.watchBaselinePromise === baseline) serverWatchRootsState.watchBaselinePromise = null;
    },
  );
  return baseline;
}

function syncServerWatchRoots(options = {}) {
  if (serverWatchRootsState.retired) return null;
  const pendingOptions = mergedServerWatchRootsOptions(options);
  const signature = JSON.stringify(clientServerWatchState());
  const requestKey = serverWatchRootsRequestKey(signature, pendingOptions);
  if ((signature === serverWatchRootsState.rejectedSignature && pendingOptions.user !== true)
    || (signature === serverWatchRootsState.signature && pendingOptions.force !== true)) {
    if (serverWatchRootsState.timer) clearTimeout(serverWatchRootsState.timer);
    serverWatchRootsState.timer = null;
    serverWatchRootsState.timerDelay = null;
    serverWatchRootsState.debounceStartedAt = null;
    serverWatchRootsState.scheduledKey = '';
    serverWatchRootsState.pendingOptions = {};
    return;
  }
  if (serverWatchRootsForceRequestCompleted(signature, pendingOptions)) {
    if (serverWatchRootsState.timer) clearTimeout(serverWatchRootsState.timer);
    serverWatchRootsState.timer = null;
    serverWatchRootsState.timerDelay = null;
    serverWatchRootsState.debounceStartedAt = null;
    serverWatchRootsState.scheduledKey = '';
    serverWatchRootsState.pendingOptions = {};
    return;
  }
  serverWatchRootsState.pendingOptions = pendingOptions;
  if (serverWatchRootsState.timer && serverWatchRootsState.timerDelay === 0) {
    serverWatchRootsState.scheduledKey = requestKey;
    return;
  }
  const now = performance.now();
  if (serverWatchRootsState.debounceStartedAt === null) serverWatchRootsState.debounceStartedAt = now;
  const deadline = serverWatchRootsState.debounceStartedAt + serverWatchDebounceMaxDeferralMs;
  const delay = pendingOptions.immediate === true ? 0 : Math.max(0, Math.min(serverWatchDebounceMs, deadline - now));
  if (serverWatchRootsState.timer && serverWatchRootsState.scheduledKey === requestKey && serverWatchRootsState.timerDelay === delay) return;
  if (serverWatchRootsState.timer) clearTimeout(serverWatchRootsState.timer);
  serverWatchRootsState.timerDelay = delay;
  serverWatchRootsState.scheduledKey = requestKey;
  serverWatchRootsState.timer = setTimeout(() => {
    serverWatchRootsState.timer = null;
    serverWatchRootsState.timerDelay = null;
    serverWatchRootsState.debounceStartedAt = null;
    serverWatchRootsState.scheduledKey = '';
    const pending = serverWatchRootsState.pendingOptions;
    serverWatchRootsState.pendingOptions = {};
    syncServerWatchRootsNow(pending);
  }, delay);
}

async function refreshFileExplorerIfChanged(options = {}) {
  if (!fileExplorerTreePaneIsVisible()) return;
  let changed = false;
  const entriesByDir = await fileExplorerEntriesByWatchedDirectory(currentFileExplorerRoot(), {
    recordSignature: false,
    fresh: true,
    trigger: options.trigger,
  });
  if (!entriesByDir.size) return;
  const signaturesByDir = new Map();
  for (const [directory, entries] of entriesByDir) {
    const normalizedDirectory = normalizeDirectoryPath(directory);
    const signature = directoryEntriesSignature(entries);
    signaturesByDir.set(normalizedDirectory, signature);
    const previous = fileExplorerDirectoryRecord(normalizedDirectory)?.signature;
    if (previous !== undefined && previous !== signature) changed = true;
  }
  if (changed && fileExplorerUserIsActive()) {
    deferFileExplorerRefresh();
    return;
  }
  for (const [directory, signature] of signaturesByDir.entries()) {
    updateFileExplorerDirectoryRecord(directory, {signature});
  }
  if (changed) await refreshFileExplorerTrees({preserveExpanded: true, preserveScroll: true, entriesByDir});
}

async function refreshWatchedFilesystem(options = {}) {
  if (filesystemRefreshInFlight) return;
  filesystemRefreshInFlight = true;
  try {
    if (fileExplorerTreePaneIsVisible()) {
      if (options.full === true && typeof refreshFileExplorerFromWatchDiff === 'function') {
        if (fileExplorerFilesystemWatchToken) await refreshFileExplorerFromWatchDiff({full: true}, {full: true});
        else await ensureFileExplorerFilesystemWatchBaseline();
      } else {
        await refreshFileExplorerIfChanged();
      }
    }
    await refreshOpenFilesIfChanged();
    if (fileExplorerPaneIsOpen()) {
      refreshVisibleSessionFilesSurfaces({silent: true});
    }
    syncServerWatchRoots();
  } finally {
    filesystemRefreshInFlight = false;
  }
}

function slotForNewFileEditorTab() {
  const focusedSlot = isFileEditorItem(focusedPanelItem) ? slotForSession(focusedPanelItem) : null;
  if (focusedSlot) return focusedSlot;
  return layoutSlotKeys().find(slot => paneTabs(slot).some(isFileEditorItem)) || null;
}

function layoutColumnNode(slot) {
  return grid?.querySelector(`.layout-column[data-slot="${cssEscape(slot)}"]`) || null;
}

function largestPaneSlot(exclude = new Set()) {
  let best = null;
  for (const slot of layoutSlotKeys()) {
    if (exclude.has(slot) || !paneTabs(slot).length) continue;
    const rect = layoutColumnNode(slot)?.getBoundingClientRect();
    const area = rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
    if (!best || area > best.area) best = {slot, area};
  }
  return best?.slot || null;
}

function largestNonFileExplorerPaneSlot(exclude = new Set()) {
  let best = null;
  for (const slot of layoutSlotKeys()) {
    if (exclude.has(slot) || !paneTabs(slot).length || isFileExplorerItem(activeItemForSide(slot))) continue;
    const rect = layoutColumnNode(slot)?.getBoundingClientRect();
    const area = rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
    if (!best || area > best.area) best = {slot, area};
  }
  return best?.slot || null;
}

function largestPaneSlotForFileEditor(exclude = new Set()) {
  const excludedSlots = exclude instanceof Set ? exclude : new Set(Array.isArray(exclude) ? exclude : [exclude]);
  const filesSlot = slotForSession(fileExplorerItemId);
  const filesRect = filesSlot ? layoutColumnNode(filesSlot)?.getBoundingClientRect() : null;
  let fallback = null;
  let best = null;
  for (const slot of layoutSlotKeys()) {
    if (excludedSlots.has(slot) || slot === filesSlot || !paneTabs(slot).length) continue;
    const rect = layoutColumnNode(slot)?.getBoundingClientRect();
    const area = rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
    const candidate = {slot, area};
    if (!fallback || area > fallback.area) fallback = candidate;
    if (filesRect && rect && rect.left < filesRect.right - 1) continue;
    if (!best || area > best.area) best = candidate;
  }
  return (best || fallback)?.slot || null;
}

async function openFileEditorPane(path, options = {}) {
  const item = options.item || fileEditorItemFor(path);
  syncFileLayoutItems();
  if (!tabberIsAdvanced()) {
    if (itemInLayout(item)) return activatePaneTab(slotForItem(item), item, {userInitiated: true});
    return toggleTabberNormalPane(item);
  }
  compactCurrentLayoutSlots({focusSession: item});
  renderSessionButtons();
  const existingSlot = slotForSession(item);
  const targetSlot = options.targetSlot && layoutSlotKeys().includes(options.targetSlot) ? options.targetSlot : null;
  const targetZone = options.targetZone || 'middle';
  const targetIndex = Number.isFinite(Number(options.targetIndex)) ? Number(options.targetIndex) : null;
  if (existingSlot && options.rehomeExisting !== true) {
    activatePaneTab(existingSlot, item);
    return;
  }
  if (targetSlot && targetZone !== 'middle') {
    await splitSessionAtSlot(item, targetSlot, targetZone, existingSlot, options.pct || null);
    return;
  }
  if (targetSlot && !slotIsFileExplorerPane(targetSlot)) {
    await moveSessionToSlot(item, targetSlot, existingSlot, targetIndex ?? paneTabs(targetSlot).length);
    return;
  }
  if (existingSlot) {
    activatePaneTab(existingSlot, item);
    return;
  }
  const activationSlot = slotForTabActivation(item);
  if (activationSlot && !slotIsFileExplorerPane(activationSlot)) {
    await moveSessionToSlot(item, activationSlot, null, paneTabs(activationSlot).length);
    return;
  }
  const editorSlot = slotForNewFileEditorTab();
  if (editorSlot) {
    await moveSessionToSlot(item, editorSlot, null, paneTabs(editorSlot).length);
    return;
  }
  const largestSlot = largestPaneSlotForFileEditor();
  if (largestSlot) {
    await moveSessionToSlot(item, largestSlot, null, paneTabs(largestSlot).length);
    return;
  }
  const filesSlot = slotForSession(fileExplorerItemId);
  const fallbackSlot = layoutSlotKeys().find(slot => slot !== filesSlot) || filesSlot;
  if (fallbackSlot) {
    const zone = fallbackSlot === filesSlot ? 'right' : 'left';
    const pct = fallbackSlot === filesSlot ? sidePaneDefaultWidthPercent : defaultSplitPercent;
    await splitSessionAtSlot(item, fallbackSlot, zone, null, pct);
    return;
  }
  await moveSessionToSlot(item, slotForNewSession(), null);
}

function codeMirrorLanguageName(path) {
  const ext = fileExtensionOf(path);
  if (ext === '.html' || ext === '.htm') return 'html';
  const language = syntaxLanguageForPath(path);
  if (language === 'bash') return 'shell';
  if (language === 'ini') return 'toml';
  if (language === 'javascript' || language === 'typescript') return language;
  return language || '';
}

function codeMirrorApiIsUsable(api) {
  return Boolean(
    api?.EditorState?.create
    && api?.Compartment
    && api?.EditorState?.readOnly?.of
    && api?.EditorView?.theme
    && api?.EditorView?.editable?.of
    && (api?.EditorView?.lineWrapping || api?.EditorView?.contentAttributes?.of)
    && typeof api.layer === 'function'
    && typeof api.RectangleMarker?.forRange === 'function'
    && typeof api.EditorSelection?.range === 'function'
    && api?.keymap?.of
    && api?.drawSelection
    && api?.highlightActiveLine
    && api?.search
    && api?.openSearchPanel
    && api?.LanguageSupport
  );
}

// A slow link can need minutes for an editor bundle, so only a download that stops moving fails.
const lazyScriptStallMs = 20_000;

// XMLHttpRequest reports each received chunk, which is the progress signal the stall timer needs.
function downloadLazyScript(url) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    let stall = 0;
    const armStall = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        request.abort();
        reject(new Error(`no data for ${lazyScriptStallMs / 1000}s`));
      }, lazyScriptStallMs);
    };
    request.open('GET', url);
    request.responseType = 'text';
    request.onprogress = armStall;
    request.onload = () => {
      clearTimeout(stall);
      if (request.status >= 200 && request.status < 300) resolve(request.responseText);
      else reject(new Error(`HTTP ${request.status}`));
    };
    request.onerror = () => {
      clearTimeout(stall);
      reject(new Error('network error'));
    };
    armStall();
    request.send();
  });
}

// Run a downloaded bundle through a script element, so load and error events keep their meaning.
async function loadLazyScript(url) {
  const source = await downloadLazyScript(url);
  const blobUrl = URL.createObjectURL(new Blob([`${source}\n//# sourceURL=${new URL(url, location.href).href}\n`], {type: 'text/javascript'}));
  try {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.dataset.bundleUrl = url;
      script.src = blobUrl;
      script.onload = resolve;
      script.onerror = () => {
        script.remove();
        reject(new Error(`Unable to run ${url}`));
      };
      document.head.appendChild(script);
    });
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

function loadCodeMirrorBundleScript(options = {}) {
  if (!options.force && codeMirrorApiIsUsable(window.YOmuxCodeMirror)) return Promise.resolve(window.YOmuxCodeMirror);
  if (options.force || !codeMirrorBundlePromise) {
    const assetUrl = bootstrap.codeMirrorAssetUrl || '/static/codemirror.js';
    const separator = assetUrl.includes('?') ? '&' : '?';
    const url = options.force ? `${assetUrl}${separator}retry=${Date.now()}` : assetUrl;
    codeMirrorBundlePromise = loadLazyScript(url).then(
      () => window.YOmuxCodeMirror || null,
      error => { throw new Error(`${t('editor.codemirrorBundleLoadFailed', {url})} (${error.message})`, {cause: error}); },
    );
    const attempt = codeMirrorBundlePromise;
    void attempt.catch(() => {
      if (codeMirrorBundlePromise === attempt) codeMirrorBundlePromise = null;
    });
  }
  return codeMirrorBundlePromise;
}

// Download both editors while the page is idle, so the first ViewEdit does not wait on a slow link.
// A failed preload is only logged: opening an editor starts its own download.
let editorBundlePreloadPromise = null;
function scheduleEditorBundlePreload() {
  const preload = async () => {
    for (const [name, load] of [['CodeMirror', loadCodeMirrorApi], ['ProseMirror', loadProseMirrorApi]]) {
      try {
        await load();
      } catch (error) {
        recordJsDebugEvent('editor', {category: 'editor', ok: false, message: `${name} preload failed: ${error.message}`});
      }
    }
  };
  const start = () => { editorBundlePreloadPromise = preload(); };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(start, {timeout: 5000});
  else setTimeout(start, 1000);
}

async function loadCodeMirrorApi() {
  if (codeMirrorApiIsUsable(window.YOmuxCodeMirror)) return window.YOmuxCodeMirror;
  if (!codeMirrorApiPromise) {
    codeMirrorApiPromise = (async () => {
      let bundleError = null;
      try {
        let bundledApi = await loadCodeMirrorBundleScript();
        if (codeMirrorApiIsUsable(bundledApi)) return bundledApi;
        bundledApi = await loadCodeMirrorBundleScript({force: true});
        if (codeMirrorApiIsUsable(bundledApi)) return bundledApi;
        bundleError = new Error(t('editor.codemirrorBundleMissingExports'));
      } catch (err) {
        bundleError = err;
      }
      const detail = bundleError?.message || t('common.notAvailable');
      throw new Error(t('editor.codemirrorBundleUnavailable', {detail, path: '/static/codemirror.js'}));
    })();
  }
  try {
    return await codeMirrorApiPromise;
  } catch (error) {
    codeMirrorApiPromise = null;
    throw error;
  }
}

function codeMirrorMarkdownCodeLanguages(api) {
  if (!api?.LanguageDescription || !api?.LanguageSupport) return null;
  const stream = mode => safeCodeMirrorExtension('stream language', () => (
    mode && api.StreamLanguage ? new api.LanguageSupport(api.StreamLanguage.define(mode)) : null
  ));
  const languageEntries = [
    {name: 'JavaScript', alias: ['js', 'jsx', 'node'], support: () => api.javascript?.({jsx: true})},
    {name: 'TypeScript', alias: ['ts', 'tsx'], support: () => api.javascript?.({typescript: true, jsx: true})},
    {name: 'Python', alias: ['py'], support: () => api.python?.()},
    {name: 'Rust', alias: ['rs'], support: () => api.rust?.()},
    {name: 'JSON', alias: ['jsonc'], support: () => api.json?.()},
    {name: 'HTML', alias: ['htm'], support: () => api.html?.()},
    {name: 'CSS', alias: ['scss'], support: () => api.css?.()},
    {name: 'XML', alias: ['svg'], support: () => api.xml?.()},
    {name: 'YAML', alias: ['yml'], support: () => api.yaml?.()},
    {name: 'Shell', alias: ['sh', 'bash', 'zsh'], support: () => stream(api.shell)},
    {name: 'TOML', alias: ['ini'], support: () => stream(api.toml)},
  ];
  return languageEntries.flatMap(entry => {
    const support = safeCodeMirrorExtension(entry.name, () => entry.support?.());
    if (codeMirrorExtensionIsEmpty(support)) return [];
    const description = safeCodeMirrorExtension(entry.name, () => api.LanguageDescription.of({
        name: entry.name,
        alias: entry.alias,
        support,
      }));
    return codeMirrorExtensionIsEmpty(description) ? [] : [description];
  });
}

function codeMirrorExtensionIsEmpty(extension) {
  return !extension || (Array.isArray(extension) && extension.length === 0);
}

function safeCodeMirrorExtension(label, factory) {
  try {
    return factory?.() || [];
  } catch (error) {
    console.warn(`CodeMirror ${label} extension unavailable; using plain text`, error);
    return [];
  }
}

function codeMirrorLanguageExtension(api, path) {
  const language = codeMirrorLanguageName(path);
  if (language === 'javascript') return safeCodeMirrorExtension(language, () => api.javascript?.({jsx: true}));
  if (language === 'typescript') return safeCodeMirrorExtension(language, () => api.javascript?.({typescript: true, jsx: true}));
  if (language === 'python') return safeCodeMirrorExtension(language, () => api.python?.());
  if (language === 'rust') return safeCodeMirrorExtension(language, () => api.rust?.());
  if (language === 'json') return safeCodeMirrorExtension(language, () => api.json?.());
  if (language === 'html') return safeCodeMirrorExtension(language, () => api.html?.());
  if (language === 'xml') return safeCodeMirrorExtension(language, () => api.xml?.());
  if (language === 'css') return safeCodeMirrorExtension(language, () => api.css?.());
  if (language === 'markdown') {
    const codeLanguages = codeMirrorMarkdownCodeLanguages(api);
    return safeCodeMirrorExtension(language, () => (api.markdown?.({codeLanguages: codeLanguages || [], extensions: [api.markdownStrikethrough, api.markdownTable].filter(Boolean)})));
  }
  if (language === 'yaml') return safeCodeMirrorExtension(language, () => api.yaml?.());
  if (language === 'shell' && api.shell) return safeCodeMirrorExtension(language, () => api.StreamLanguage?.define(api.shell));
  if (language === 'toml' && api.toml) return safeCodeMirrorExtension(language, () => api.StreamLanguage?.define(api.toml));
  if (language === 'stex' && api.stex) return safeCodeMirrorExtension(language, () => api.StreamLanguage?.define(api.stex));
  return [];
}

function codeMirrorHighlightExtension(api) {
  if (!api?.syntaxHighlighting) return [];
  if (!api.HighlightStyle || !api.tags) {
    return api.defaultHighlightStyle ? safeCodeMirrorExtension('default highlight', () => api.syntaxHighlighting(api.defaultHighlightStyle, {fallback: true})) : [];
  }
  const t = api.tags;
  const palette = {
    text: 'var(--editor-scheme-fg)',
    muted: 'var(--code-comment)',
    keyword: 'var(--code-keyword)',
    control: 'var(--code-control)',
    atom: 'var(--code-atom)',
    string: 'var(--code-string)',
    number: 'var(--code-number)',
    variable: 'var(--code-variable)',
    function: 'var(--code-function)',
    type: 'var(--code-type)',
    property: 'var(--code-property)',
    tag: 'var(--code-tag)',
    heading: 'var(--markdown-heading)',
    headingBg: 'var(--markdown-heading-bg)',
    strong: 'var(--markdown-strong)',
    emphasis: 'var(--markdown-emphasis)',
    link: 'var(--markdown-link)',
    inlineCode: 'var(--code-inline)',
    inlineCodeBg: 'var(--code-inline-bg)',
    invalid: 'var(--code-invalid)',
  };
  const tags = (...items) => items.filter(Boolean);
  const headingStyle = {tag: tags(t.heading, t.heading1, t.heading2), color: palette.heading, fontWeight: '700'};
  if (palette.headingBg) headingStyle.backgroundColor = palette.headingBg;
  return safeCodeMirrorExtension('highlight', () => api.syntaxHighlighting(api.HighlightStyle.define([
    {tag: t.keyword, color: palette.keyword},
    {tag: tags(t.controlKeyword, t.operatorKeyword), color: palette.control || palette.keyword},
    {tag: tags(t.atom, t.bool, t.null), color: palette.atom},
    {tag: tags(t.string, t.special(t.string), t.regexp), color: palette.string},
    {tag: tags(t.number, t.integer, t.float), color: palette.number},
    {tag: tags(t.function(t.variableName), t.function(t.propertyName)), color: palette.function},
    {tag: tags(t.typeName, t.className, t.namespace), color: palette.type},
    {tag: tags(t.propertyName, t.attributeName), color: palette.property},
    {tag: tags(t.variableName, t.self, t.definition(t.variableName)), color: palette.variable},
    {tag: tags(t.tagName, t.angleBracket), color: palette.tag},
    {tag: tags(t.comment, t.meta), color: palette.muted},
    headingStyle,
    {tag: t.strong, fontWeight: '700', color: palette.strong},
    {tag: t.emphasis, fontStyle: 'italic', color: palette.emphasis},
    {tag: tags(t.link, t.url), color: palette.link, textDecoration: 'underline'},
    {tag: tags(t.monospace, t.processingInstruction), color: palette.inlineCode, backgroundColor: palette.inlineCodeBg},
    {tag: t.invalid, color: palette.invalid},
  ]), {fallback: true}));
}

function codeMirrorThemeExtension(api) {
  const scheme = activeEditorScheme();
  const cursorColor = editorCursorColorForScheme(scheme);
  return api.EditorView.theme({
    '&': {
      height: '100%',
      color: scheme.fg,
      backgroundColor: scheme.bg,
    },
    '.cm-scroller': {
      fontFamily: 'var(--editor-font)',
      fontSize: 'var(--editor-font-size)',
      lineHeight: 'var(--editor-line-height)',
    },
    '.cm-content': {
      caretColor: cursorColor,
      padding: '8px 10px',
    },
    '.cm-cursor': {
      borderLeftColor: cursorColor,
      borderLeftWidth: '2px',
    },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
      backgroundColor: scheme.selection,
      boxShadow: scheme.dark ? 'inset 0 0 0 1px rgba(191, 219, 254, 0.42)' : 'inset 0 0 0 1px rgba(29, 78, 216, 0.24)',
    },
    '.cm-content ::selection': {
      backgroundColor: 'transparent !important',
      color: 'inherit !important',
    },
    '.cm-content ::-moz-selection': {
      backgroundColor: 'transparent !important',
      color: 'inherit !important',
    },
    '.cm-activeLine': {
      backgroundColor: scheme.activeLine,
    },
    '.cm-activeLineGutter': {
      backgroundColor: scheme.activeLine,
      color: scheme.fg,
    },
    '.cm-gutters': {
      color: scheme.lineNo,
      backgroundColor: scheme.gutterBg,
      borderRightColor: scheme.line,
    },
    '.cm-panels': {
      // shared pane-chrome bar: the find/replace panel matches the tab-strip bar (bright when this pane
      // is focused, neutral gray when not) instead of a fixed gray — see --pane-bar-bg.
      color: scheme.fg,
      backgroundColor: 'var(--pane-bar-bg)',
    },
    '.cm-searchMatch': {
      color: scheme.dark ? '#0b1020' : '#111827',
      backgroundColor: scheme.dark ? 'rgba(255, 213, 74, 0.86)' : 'rgba(255, 204, 0, 0.86)',
      boxShadow: `inset 0 0 0 1px ${scheme.dark ? 'rgba(255, 244, 184, 0.95)' : 'rgba(132, 83, 0, 0.72)'}`,
      borderRadius: '2px',
      fontWeight: '700',
    },
    '.cm-searchMatch-selected': {
      color: scheme.dark ? '#111827' : '#111827',
      backgroundColor: 'var(--editor-cursor)',
      boxShadow: `inset 0 0 0 2px ${scheme.bg}, 0 0 0 1px var(--editor-cursor)`,
      borderRadius: '2px',
      fontWeight: '800',
    },
  }, {dark: scheme.dark});
}

function codeMirrorWrapMarkerRowsForBlock(block, lineHeight, textBlockType = 0) {
  if (!block) return 1;
  if (block.type !== undefined && block.type !== textBlockType) return 1;
  if (block.widget) return 1;
  const rowHeight = Math.max(1, Number(lineHeight) || 1);
  const height = Number(block.height);
  const measuredHeight = Number.isFinite(height) && height > 0 ? height : rowHeight;
  return Math.max(1, Math.round(measuredHeight / rowHeight));
}

function codeMirrorWrapMarkerExtension(api) {
  if (!api.ViewPlugin) return [];
  const scheme = activeEditorScheme();
  const textBlockType = Number.isFinite(Number(api.BlockType?.Text)) ? Number(api.BlockType.Text) : 0;
  return api.ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.frame = 0;
      this.layer = document.createElement('div');
      this.layer.className = 'cm-wrap-marker-layer';
      view.scrollDOM.appendChild(this.layer);
      this.queue();
    }

    update(update) {
      if (update.docChanged || update.viewportChanged || update.geometryChanged) this.queue();
    }

    queue() {
      if (this.frame) cancelAnimationFrame(this.frame);
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.render();
      });
    }

    render() {
      const view = this.view;
      const lineHeight = view.defaultLineHeight || Number.parseFloat(getComputedStyle(view.contentDOM).lineHeight) || editorFontSize;
      const line = view.contentDOM.querySelector('.cm-line') || view.contentDOM;
      const lineStyle = getComputedStyle(line);
      const paddingLeft = Number.parseFloat(lineStyle.paddingLeft) || 0;
      const markerWidth = Math.max(12, Math.min(28, lineHeight * 0.9));
      const markerLeft = Math.max(0, view.contentDOM.offsetLeft + Math.max(0, paddingLeft - markerWidth));
      const blocks = Array.from(view.viewportLineBlocks || []);
      const nodes = [];
      for (const block of blocks) {
        const rows = codeMirrorWrapMarkerRowsForBlock(block, lineHeight, textBlockType);
        for (let row = 1; row < rows; row += 1) {
          const marker = document.createElement('span');
          marker.className = 'cm-wrap-marker';
          marker.textContent = '↪';
          marker.style.left = `${markerLeft}px`;
          marker.style.top = `${Math.round(block.top + lineHeight * row)}px`;
          marker.style.height = `${Math.round(lineHeight)}px`;
          marker.style.width = `${Math.round(markerWidth)}px`;
          nodes.push(marker);
        }
      }
      this.layer.replaceChildren(...nodes);
    }

    destroy() {
      if (this.frame) cancelAnimationFrame(this.frame);
      this.layer.remove();
    }
  }, {dark: scheme.dark});
}

// inline git blame. Lazily fetch the /api/blame payload into the path's fileState record.
// dedup concurrent fetches (multiple open panels for one path share a single request).
async function fetchEditorBlame(path) {
  return dedupeInflight(editorBlameFetches, path, true, () => (async () => {
    try {
      const data = await apiFetchJson(`/api/batch/blame?path=${encodeURIComponent(path)}`);
      setEditorBlameForPath(path, data);
      return data;
    } catch (_error) {
      return null;
    }
  })());
}

// when a text editor opens/renders with blame already ON but its blame isn't cached yet
// (the common case: enable blame, THEN open a new file), fetch it and nudge the open editors so the
// blame ViewPlugin recomputes its decoration against the now-populated cache — no manual toggle needed.
async function ensureEditorBlameForPath(path) {
  if (!fileEditorBlameEnabled || !path || hasEditorBlameForPath(path)) return;
  await fetchEditorBlame(path);
  if (!fileEditorBlameEnabled || !hasEditorBlameForPath(path)) return;
  for (const panel of fileEditorPanelsForPath(path)) {
    const view = panel?._cmView;
    if (!view) continue;
    // A selection-preserving transaction has selectionSet=true, which is what the blame ViewPlugin
    // listens for — so it rebuilds the current-line annotation now that the data is present.
    try { view.dispatch({selection: view.state.selection}); } catch (_) {}
  }
}

function blameAnnotationText(info) {
  const author = info.author || '';
  const rel = info.time ? relativeTimeFormat(Math.max(0, Math.floor(Date.now() / 1000) - info.time)) : '';
  const pr = info.pr ? ` (#${info.pr})` : '';
  return `${author}, ${rel} • ${info.summary || ''}${pr}`.trim();
}

function blameHoverText(info) {
  const author = info.author || '';
  const abs = info.time ? localizedExactDateTimeFormat(info.time) : '';
  const sha = info.sha && !/^0+$/.test(info.sha) ? ` [${info.sha.slice(0, 8)}]` : '';
  return `${author} • ${abs}${sha}\n${info.summary || ''}`.trim();
}

// Decorate the CURSOR's current line with the dim blame annotation (rendered via a CSS ::after that
// flows after the line text — the bundle exposes no WidgetType). The dim color comes from the editor
// scheme's --code-comment token (theme-aware), and the full commit is the line's native title tooltip.
function codeMirrorBlameExtension(api, path) {
  if (!fileEditorBlameEnabled || !api.ViewPlugin || !api.Decoration) return [];
  if (!fileStateHasUsefulGitHistory(fileStateFor(path))) return [];
  const lineDeco = info => api.Decoration.line({attributes: {'data-blame': blameAnnotationText(info), title: blameHoverText(info)}});
  const build = view => {
    const blame = editorBlameForPath(path);
    if (!blame || !blame.lines) return api.Decoration.none;
    // annotate EVERY visible line when fileEditorBlameAllLines is on, else just the cursor line
    // (the Popular IDE default). Viewport-scoped so a huge file only decorates what's on screen.
    if (fileEditorBlameAllLines) {
      const ranges = [];
      const visible = view.visibleRanges?.length ? view.visibleRanges : [{from: 0, to: view.state.doc.length}];
      for (const {from, to} of visible) {
        let pos = from;
        while (pos <= to) {
          const line = view.state.doc.lineAt(pos);
          const info = blame.lines[String(line.number)];
          if (info) ranges.push(lineDeco(info).range(line.from));
          if (line.to + 1 <= pos) break;   // guard against a zero-length advance
          pos = line.to + 1;
        }
      }
      return ranges.length ? api.Decoration.set(ranges, true) : api.Decoration.none;
    }
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    const info = blame.lines[String(line.number)];
    if (!info) return api.Decoration.none;
    return api.Decoration.set([lineDeco(info).range(line.from)]);
  };
  return api.ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = build(view); }
    update(update) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) this.decorations = build(update.view);
    }
  }, {decorations: plugin => plugin.decorations});
}

function codeMirrorHtmlSemanticEmphasisExtension(api, path) {
  if (codeMirrorLanguageName(path) !== 'html' || !api.ViewPlugin || !api.Decoration) return [];
  const palette = activeEditorScheme().syntax;
  const strongMark = api.Decoration.mark({
    attributes: {style: `font-weight:700;color:${palette.strong}`},
  });
  const emphasisMark = api.Decoration.mark({
    attributes: {style: `font-style:italic;color:${palette.emphasis}`},
  });
  const semanticTagPattern = /<(strong|b|em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  return api.ViewPlugin.fromClass(class {
    constructor(view) {
      this.decorations = this.build(view);
    }

    update(update) {
      if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
    }

    build(view) {
      const ranges = [];
      const visibleRanges = view.visibleRanges?.length ? view.visibleRanges : [{from: 0, to: view.state.doc.length}];
      for (const visible of visibleRanges) {
        const text = view.state.doc.sliceString(visible.from, visible.to);
        semanticTagPattern.lastIndex = 0;
        let match;
        while ((match = semanticTagPattern.exec(text))) {
          const openTagEnd = match[0].indexOf('>') + 1;
          if (openTagEnd <= 0) continue;
          const from = visible.from + match.index + openTagEnd;
          const to = from + match[2].length;
          if (to <= from) continue;
          const mark = /^(?:strong|b)$/i.test(match[1]) ? strongMark : emphasisMark;
          ranges.push(mark.range(from, to));
        }
      }
      return api.Decoration.set(ranges, true);
    }
  }, {
    decorations: plugin => plugin.decorations,
  });
}

function codeMirrorMarkdownStrongExtension(api, path) {
  if (codeMirrorLanguageName(path) !== 'markdown' || !api.ViewPlugin || !api.Decoration) return [];
  const palette = activeEditorScheme().syntax;
  const strongMark = api.Decoration.mark({
    attributes: {style: `font-weight:700;color:${palette.strong}`},
  });
  const strongPattern = /(\*\*[^*\n](?:.|\n)*?\*\*|__[^_\n](?:.|\n)*?__)/g;
  return api.ViewPlugin.fromClass(class {
    constructor(view) {
      this.decorations = this.build(view);
    }

    update(update) {
      if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
    }

    build(view) {
      const ranges = [];
      const visibleRanges = view.visibleRanges?.length ? view.visibleRanges : [{from: 0, to: view.state.doc.length}];
      for (const visible of visibleRanges) {
        const text = view.state.doc.sliceString(visible.from, visible.to);
        strongPattern.lastIndex = 0;
        let match;
        while ((match = strongPattern.exec(text))) {
          const from = visible.from + match.index;
          const to = from + match[0].length;
          if (to > from) ranges.push(strongMark.range(from, to));
        }
      }
      return api.Decoration.set(ranges, true);
    }
  }, {
    decorations: plugin => plugin.decorations,
  });
}

function codeMirrorMarkdownFallbackSyntaxExtension(api, path) {
  if (codeMirrorLanguageName(path) !== 'markdown' || !api.ViewPlugin || !api.Decoration) return [];
  const markByClass = new Map();
  const mark = className => {
    if (!markByClass.has(className)) markByClass.set(className, api.Decoration.mark({class: className}));
    return markByClass.get(className);
  };
  const addMarkRange = (ranges, className, from, to) => {
    if (to > from) ranges.push(mark(className).range(from, to));
  };
  const fenceMatch = lineText => String(lineText || '').match(/^\s*(```|~~~)\s*([A-Za-z0-9_+#.-]*)/);
  const fenceStateBeforeLine = (doc, lineNo) => {
    let inFence = false;
    let language = '';
    for (let scanLineNo = 1; scanLineNo < lineNo; scanLineNo += 1) {
      const match = fenceMatch(doc.line(scanLineNo).text);
      if (!match) continue;
      if (inFence) {
        inFence = false;
        language = '';
      } else {
        inFence = true;
        language = match[2] || '';
      }
    }
    return {inFence, language};
  };
  const addFenceTokenMarks = (ranges, language, lineText, lineFrom) => {
    if (typeof simpleCodeSyntaxTokens !== 'function') return;
    for (const token of simpleCodeSyntaxTokens(language, lineText)) {
      if (!token?.className || token.to <= token.from) continue;
      addMarkRange(ranges, token.className, lineFrom + token.from, lineFrom + token.to);
    }
  };
  const addInlineMarks = (ranges, lineText, lineFrom) => {
    const inlinePatterns = [
      ['md-code', /`[^`\n]+`/g],
      ['md-bold', /\*\*[^*\n]+\*\*|__[^_\n]+__/g],
      ['md-link', /\[[^\]\n]+\]\([^)]+\)/g],
      ['md-html', /<\/?[A-Za-z][^>\n]*?>/g],
      ['md-italic', /(^|[^\w*])(\*[^*\s\n][^*\n]*\*|_[^_\s\n][^_\n]*_)/g, 2],
    ];
    for (const [className, pattern, groupIndex] of inlinePatterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(lineText))) {
        const text = groupIndex ? match[groupIndex] : match[0];
        if (!text) continue;
        const groupOffset = groupIndex ? match[0].indexOf(text) : 0;
        const from = lineFrom + match.index + groupOffset;
        const to = from + text.length;
        addMarkRange(ranges, className, from, to);
      }
    }
  };
  return api.ViewPlugin.fromClass(class {
    constructor(view) {
      this.decorations = this.build(view);
    }

    update(update) {
      if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
    }

    build(view) {
      const ranges = [];
      const doc = view.state.doc;
      const visibleRanges = view.visibleRanges?.length ? view.visibleRanges : [{from: 0, to: doc.length}];
      for (const visible of visibleRanges) {
        const startLine = doc.lineAt(visible.from).number;
        const endLine = doc.lineAt(Math.max(visible.from, visible.to)).number;
        let {inFence, language: fenceLanguage} = fenceStateBeforeLine(doc, startLine);
        for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
          const line = doc.line(lineNo);
          const text = line.text;
          const fence = fenceMatch(text);
          if (fence) {
            addMarkRange(ranges, 'md-fence', line.from, line.to);
            if (inFence) {
              inFence = false;
              fenceLanguage = '';
            } else {
              inFence = true;
              fenceLanguage = fence[2] || '';
            }
            continue;
          }
          if (inFence) {
            addMarkRange(ranges, 'md-codeblock', line.from, line.to);
            addFenceTokenMarks(ranges, fenceLanguage, text, line.from);
            continue;
          }
          const heading = text.match(/^(\s{0,3})(#{1,6})(\s+.*)$/);
          if (heading) {
            addMarkRange(ranges, `md-heading md-heading-${heading[2].length}`, line.from, line.to);
            continue;
          }
          if (/^\s*>\s?/.test(text)) addMarkRange(ranges, 'md-blockquote', line.from, line.to);
          const list = text.match(/^\s*(?:[-*+]|\d+\.)\s+/);
          if (list) addMarkRange(ranges, 'md-list-marker', line.from, line.from + list[0].length);
          addInlineMarks(ranges, text, line.from);
        }
      }
      ranges.sort((left, right) => left.from - right.from || (left.startSide || 0) - (right.startSide || 0) || left.to - right.to);
      return api.Decoration.set(ranges, true);
    }
  }, {
    decorations: plugin => plugin.decorations,
  });
}

// parseUnifiedDiffLineClasses + codeMirrorDiffLineExtension were removed. The edit view no
  // longer paints inline diff decorations (cm-yomux-diff-add / deletion markers); changes are shown
// ONLY in the explicit diff VIEW (the MergeView built by ensureCodeMirrorDiffPanel, with its own
// .cm-changedLine/.cm-insertedChunk styling). The per-file cached diff-line class map is gone too.

function escapeRegExpLiteral(text) {
  return String(text || '').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

function codeMirrorSearchCheckboxState(panel) {
  const checkboxes = Array.from(panel?.querySelectorAll?.('input[type="checkbox"]') || []);
  return {
    caseSensitive: Boolean(checkboxes[0]?.checked),
    regexp: Boolean(checkboxes[1]?.checked),
    wholeWord: Boolean(checkboxes[2]?.checked),
  };
}

function isSearchWordChar(char) {
  return /[A-Za-z0-9_]/.test(char || '');
}

function codeMirrorSearchMatches(text, query, options = {}) {
  if (!query) return [];
  const source = String(text || '');
  const flags = options.caseSensitive ? 'g' : 'gi';
  let pattern;
  try {
    pattern = options.regexp ? new RegExp(query, flags) : new RegExp(escapeRegExpLiteral(query), flags);
  } catch (_) {
    return [];
  }
  const matches = [];
  let match;
  while ((match = pattern.exec(source))) {
    const from = match.index;
    const to = from + match[0].length;
    if (to === from) {
      pattern.lastIndex += 1;
      continue;
    }
    if (options.wholeWord && (isSearchWordChar(source[from - 1]) || isSearchWordChar(source[to]))) continue;
    matches.push({from, to});
  }
  return matches;
}

function codeMirrorSearchMatchSummary(text, query, selection = {}, options = {}) {
  const matches = codeMirrorSearchMatches(text, query, options);
  if (!query) return {current: 0, total: 0, text: ''};
  if (!matches.length) return {current: 0, total: 0, text: '0/0'};
  const from = Number(selection.from);
  const to = Number(selection.to);
  const head = Number.isFinite(Number(selection.head)) ? Number(selection.head) : from;
  let index = matches.findIndex(match => match.from === from && match.to === to);
  if (index < 0) {
    index = matches.findIndex(match => match.from <= head && match.to >= head);
  }
  if (index < 0) {
    index = matches.findIndex(match => match.from >= head);
  }
  if (index < 0) index = matches.length - 1;
  return {current: index + 1, total: matches.length, text: `${index + 1}/${matches.length}`};
}

// Find owns the selected result, but the viewport is the user's current navigation surface when
// they scroll manually. Keep the selected match while it remains visible; once it leaves the
// viewport, adopt the first visible match without requesting another scroll.
function codeMirrorSearchVisibleMatchIndex(matches, selection = {}, visibleRanges = []) {
  if (!matches.length) return -1;
  const selectionFrom = Number(selection.from);
  const selectionTo = Number(selection.to);
  const selectedIndex = matches.findIndex(match => match.from === selectionFrom && match.to === selectionTo);
  if (selectedIndex < 0) return -1;
  const visible = matches.filter(match => visibleRanges.some(range => (
    match.from < Number(range?.to) && match.to > Number(range?.from)
  )));
  if (!visible.length) return selectedIndex;
  const selected = matches[selectedIndex];
  if (visible.some(match => match === selected)) return selectedIndex;
  return matches.indexOf(visible[0]);
}

function codeMirrorPhraseValues() {
  return {
    Find: t('common.find'),
    Replace: t('common.replace'),
    next: t('preview.find.next'),
    previous: t('preview.find.previous'),
    all: t('editor.search.all'),
    'match case': t('editor.search.matchCase'),
    regexp: t('editor.search.regexp'),
    'by word': t('editor.search.wholeWord'),
    'whole word short': t('editor.search.wholeWordShort'),
    replace: t('common.replace'),
    'replace all': t('editor.search.replaceAll'),
    close: t('preview.find.close'),
  };
}

function codeMirrorLocaleExtensions(api, panel) {
  const extension = safeCodeMirrorExtension('localized phrases', () => api.EditorState.phrases.of(codeMirrorPhraseValues()));
  if (!panel || !api.Compartment) return extension;
  panel._cmLocaleCompartment = panel._cmLocaleCompartment || new api.Compartment();
  return panel._cmLocaleCompartment.of(extension);
}

// When you navigate search matches, CodeMirror's default scrollIntoView lands on a far-right horizontal
// position if the document has any long line (e.g. a padded locale JSON, 276-char line): a match on a
// SHORT line then sits off-screen left and the editor looks "scrolled all the way to the right" (blank).
// Re-center the match horizontally on every search-driven selection change — for a short line that
// reveals the line start; for a long line it keeps the match comfortably in view. (Deferred to a rAF
// because dispatch() is not allowed inside an update listener.)
function codeMirrorSearchScrollFix(api) {
  if (!api.EditorView?.updateListener || !api.EditorView?.scrollIntoView) return [];
  return api.EditorView.updateListener.of(update => {
    if (!update.selectionSet) return;
    if (!update.transactions.some(tr => tr.isUserEvent?.('select.search'))) return;
    const head = update.state.selection.main.head;
    const view = update.view;
    const scrollTop = view.scrollDOM?.scrollTop || 0;
    const scrollLeft = view.scrollDOM?.scrollLeft || 0;
    requestAnimationFrame(() => {
      // Find keeps focus in its panel, so a manual scroll between the search
      // selection and this deferred centering pass is newer user navigation.
      if (!view.dom?.isConnected || view.state.selection.main.head !== head) return;
      if (Math.abs((view.scrollDOM?.scrollTop || 0) - scrollTop) > 1 || Math.abs((view.scrollDOM?.scrollLeft || 0) - scrollLeft) > 1) return;
      try {
        view.dispatch({effects: api.EditorView.scrollIntoView(head, {x: 'center', y: 'nearest'})});
      } catch (_) {}
    });
  });
}

function codeMirrorSearchPanelEnhancementExtension(api) {
  if (!api.ViewPlugin) return [];
  return api.ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.frame = 0;
      this.panel = null;
      this.onPanelEvent = () => this.queue();
      this.queue();
    }

    update(update) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.geometryChanged) this.queue();
    }

    queue() {
      if (this.frame) cancelAnimationFrame(this.frame);
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.render();
      });
    }

    bindPanel(panel) {
      if (panel === this.panel) return;
      this.panel?.removeEventListener?.('input', this.onPanelEvent, true);
      this.panel?.removeEventListener?.('change', this.onPanelEvent, true);
      this.panel?.removeEventListener?.('click', this.onPanelEvent, true);
      this.panel?.removeEventListener?.('keyup', this.onPanelEvent, true);
      this.panel = panel;
      panel?.addEventListener?.('input', this.onPanelEvent, true);
      panel?.addEventListener?.('change', this.onPanelEvent, true);
      panel?.addEventListener?.('click', this.onPanelEvent, true);
      panel?.addEventListener?.('keyup', this.onPanelEvent, true);
    }

    render() {
      const panel = this.view.dom?.querySelector?.('.cm-search');
      this.bindPanel(panel);
      syncCodeMirrorFindButtonForView(this.view);
      refreshCodeMirrorFindOverview(this.view.dom?.closest?.('.file-editor-panel'));
      if (!panel) return;
      const phrases = codeMirrorPhraseValues();
      const next = panel.querySelector?.('.cm-button[name="next"]');
      const previous = panel.querySelector?.('.cm-button[name="prev"]');
      if (next) {
        const title = `${phrases.next} (Enter)`;
        next.title = title;
        next.setAttribute('aria-label', title);
      }
      if (previous) {
        const title = `${phrases.previous} (Shift+Enter)`;
        previous.title = title;
        previous.setAttribute('aria-label', title);
      }
      for (const button of panel.querySelectorAll?.('.cm-button[name="select"], .cm-button[name="replaceAll"]') || []) {
        button.dataset.searchLabel = phrases.all;
      }
      const wordLabel = panel.querySelector?.('label:has(input[name="word"])');
      if (wordLabel) wordLabel.dataset.searchLabel = phrases['whole word short'];
      let count = panel.querySelector?.('.cm-search-count');
      if (!count) {
        count = document.createElement('span');
        count.className = 'cm-search-count';
        count.setAttribute('aria-live', 'polite');
        const anchor = panel.querySelector?.('.cm-button[name="replaceAll"]') || panel.querySelector?.('.cm-button[name="select"]');
        anchor?.insertAdjacentElement?.('afterend', count) || panel.appendChild(count);
      }
      const query = panel.querySelector?.('input[name="search"]')?.value || '';
      const selection = this.view.state?.selection?.main || {};
      const matches = codeMirrorSearchMatches(
        this.view.state?.doc?.toString?.() || '',
        query,
        codeMirrorSearchCheckboxState(panel),
      );
      const visibleMatchIndex = codeMirrorSearchVisibleMatchIndex(matches, selection, this.view.visibleRanges || []);
      if (visibleMatchIndex >= 0 && visibleMatchIndex !== matches.findIndex(match => (
        match.from === Number(selection.from) && match.to === Number(selection.to)
      ))) {
        const match = matches[visibleMatchIndex];
        this.view.dispatch({selection: {anchor: match.from, head: match.to}});
        return;
      }
      count.textContent = codeMirrorSearchMatchSummary(
        this.view.state?.doc?.toString?.() || '',
        query,
        selection,
        codeMirrorSearchCheckboxState(panel),
      ).text;
    }

    destroy() {
      if (this.frame) cancelAnimationFrame(this.frame);
      this.bindPanel(null);
    }
  });
}

function codeMirrorSearchPanelForHost(host = null) {
  if (!host) return null;
  return host._cmView?.dom?.querySelector?.('.cm-search') || host.querySelector?.('.cm-search') || null;
}

function codeMirrorSearchPanelOpenForHost(host = null) {
  return Boolean(codeMirrorSearchPanelForHost(host));
}

function syncCodeMirrorFindButtonForView(view) {
  const panel = view?.dom?.closest?.('.file-editor-panel');
  const button = panel?.querySelector?.('.file-editor-find-panel');
  if (button) button.setAttribute('aria-pressed', codeMirrorSearchPanelOpenForHost(panel) ? 'true' : 'false');
}

function openCodeMirrorFindForView(api, view) {
  if (!api?.openSearchPanel || !view) return false;
  view.focus?.();
  return api.openSearchPanel(view);
}

function updateCodeMirrorCursorStatus(panel, updateCount = true) {
  const view = panel?._cmView;
  const status = panel?.querySelector?.('.file-editor-cursor-status');
  if (updateCount) updateFileEditorCountStatus(panel);
  if (!status) return;
  if (!view) {
    status.textContent = '';
    return;
  }
  const main = view.state.selection.main;
  const line = view.state.doc.lineAt(main.head);
  const column = main.head - line.from + 1;
  const selectedChars = view.state.selection.ranges.reduce((sum, range) => sum + Math.abs(range.to - range.from), 0);
  const selections = view.state.selection.ranges.length;
  const selectionText = selectedChars
    ? ` · ${tPlural('editor.status.selections', selections)} · ${tPlural('editor.status.selectedChars', selectedChars)}`
    : '';
  status.textContent = `${line.number}:${column}${selectionText}`;
}

function fileEditorTextMetrics(text) {
  const value = String(text ?? '');
  const words = (value.trim().match(/\S+/g) || []).length;
  return {
    lines: value ? value.split('\n').length : 1,
    words,
    characters: value.length,
  };
}

function fileEditorCountStatusText(text) {
  return t('editor.status.counts', fileEditorTextMetrics(text));
}

function fileEditorStatusSourceText(panel) {
  const viewText = panel?._cmView?.state?.doc?.toString?.();
  if (viewText !== undefined && viewText !== null) return viewText;
  const path = panel?.dataset?.filePath || '';
  const item = panel?.dataset?.layoutItem || fileEditorItemFor(path);
  const state = fileEditorStateForItem(path, item);
  return state?.kind === 'text' ? state.content || '' : '';
}

function updateFileEditorCountStatus(panel) {
  const status = panel?.querySelector?.('.file-editor-count-status');
  if (!status) return;
  const path = panel?.dataset?.filePath || '';
  const item = panel?.dataset?.layoutItem || fileEditorItemFor(path);
  const state = path ? fileEditorStateForItem(path, item) : null;
  const text = fileEditorStatusSourceText(panel);
  status.textContent = state?.kind === 'text' || panel?._cmView ? fileEditorCountStatusText(text) : '';
}

function codeMirrorExtensions(api, panel, path, options = {}) {
  const state = options.state || fileState.get(path);
  const save = options.save || (() => saveFileEditor(path, panel));
  const saveKeymap = api.keymap.of([{
    key: 'Mod-s',
    run() {
      save();
      return true;
    },
  }]);
  const findKeymap = api.openSearchPanel ? api.keymap.of([{
    key: 'Mod-f',
    run(view) {
      return openCodeMirrorFindForView(api, view);
    },
  }]) : [];
  const powerKeymap = api.keymap.of([
    api.openSearchPanel ? {
      key: 'Mod-h',
      run(view) {
        return openCodeMirrorFindForView(api, view);
      },
    } : null,
    api.gotoLine ? {
      key: 'Mod-g',
      run(view) {
        return api.gotoLine(view);
      },
    } : null,
    api.toggleComment ? {
      key: 'Mod-/',
      run(view) {
        return api.toggleComment(view);
      },
    } : null,
    api.indentLess ? {
      key: 'Shift-Tab',
      run(view) {
        return api.indentLess(view);
      },
    } : null,
    api.indentMore ? {
      key: 'Tab',
      run(view) {
        return api.indentMore(view);
      },
    } : null,
  ].filter(Boolean));
  return [
    codeMirrorRecentReviewExtension(api, panel),
    codeMirrorLocaleExtensions(api, panel),
    api.history(),
    api.drawSelection(),
    codeMirrorContextMenuSelectionExtension(api),
    api.dropCursor(),
    api.rectangularSelection(),
    api.crosshairCursor(),
    api.indentOnInput(),
    api.bracketMatching(),
    api.foldGutter(),
    api.highlightActiveLine(),
    codeMirrorEditorOptionCompartmentExtensions(api, panel, {...options, path, state}),
    api.search({top: true}),
    codeMirrorSearchPanelEnhancementExtension(api),
    codeMirrorSearchScrollFix(api),
    api.highlightSelectionMatches(),
    saveKeymap,
    findKeymap,
    powerKeymap,
    api.keymap.of([api.indentWithTab, ...api.defaultKeymap, ...api.historyKeymap, ...api.searchKeymap]),
    codeMirrorBlameCompartmentExtensions(api,panel,path),
    codeMirrorFileAccessExtensions(api, panel, path),
    codeMirrorSplitSyncExtension(api, panel, path),
    ...(options.plain ? [codeMirrorThemeOnlyExtensions(api, panel)] : [codeMirrorLanguageExtension(api, path), codeMirrorThemedExtensions(api, panel, path)]),
  ];
}

async function removeOpenFile(path, options = {}) {
  const confirmDirty = options.confirmDirty !== false;
  const shouldRender = options.render !== false;
  if (!path) return;
  const requestedItem = options.item && fileItemPath(options.item) === path ? options.item : null;
  if (!requestedItem && !fileState.has(path)) return;
  let state = requestedItem ? fileEditorStateForItem(path, requestedItem) : fileStateFor(path);
  const closePanel = requestedItem ? panelNodes.get(requestedItem) : fileEditorPanelsForPath(path)[0];
  if (closePanel?._pmView) flushProseMirrorSource(closePanel, path);
  if (closePanel?._cmView) flushCodeMirrorSource(closePanel, path);
  if (confirmDirty && state?.historical !== true && state?.dirty) {
    const focusBeforeClose = focusedPanelItem || editorNav.focusedItem;
    const visitGeneration = editorNav.visitGeneration;
    const confirmed = await confirmDirtyFileClose(path, closePanel);
    if (!confirmed) {
      if (visitGeneration === editorNav.visitGeneration && editorNav.focusedItem === focusBeforeClose) {
        focusEditorNavItem(focusBeforeClose);
        scheduleEditorNavContentFocus(focusBeforeClose);
      }
      return false;
    }
    state = confirmed;
    if (visitGeneration === editorNav.visitGeneration && editorNav.focusedItem === focusBeforeClose) {
      editorNav.pendingFocus = {item: focusBeforeClose, generation: nextTabSwitchHighlightGeneration()};
    }
  }
  if ((requestedItem ? fileEditorStateForItem(path, requestedItem) : fileStateFor(path)) !== state) return false;
  const items = requestedItem ? [requestedItem] : filePanelItemsForPath(path);
  if (!items.length) return false;
  if (items.some(item => !isHistoricalFileEditorItem(item))) clearFileAutosaveTimer(path);
  const previousFocus = focusedPanelItem || editorNav.focusedItem;
  let nextSlots = layoutSlots;
  let wasInLayout = false;
  for (const item of items) {
    if (itemInLayout(item, nextSlots)) {
      nextSlots = layoutWithoutItemFromSlots(item, nextSlots, {preserveRemovedSlot: true});
      wasInLayout = true;
    }
    removeFilePanelOwner(path, item);
    removePanelForItem(item);
  }
  if (!openFilePathHasOwner(path)) {
    deleteFileState(path);
  }
  syncFileLayoutItems();
  if (activeFile === path && !openFilePathHasOwner(path)) {
    const remaining = Array.from(fileState.keys());
    activeFile = remaining[remaining.length - 1] || null;
  }
  updateFileExplorerCurrentFileHighlight();
  if (wasInLayout) applyLayoutSlots(nextSlots, {previousFocus});
  const focusAfterClose = reconcileEditorNav(previousFocus, items);
  if (focusAfterClose && !paneItems(layoutSlots).includes(focusAfterClose) && !tabberIsAdvanced() && !tabberSidebarSinglePane) {
    storeTabberNormalSelections([focusAfterClose], {syncLayout: false});
    applyLayoutSlots(normalTabberLayoutSlotsForSelections([focusAfterClose], focusAfterClose), {focusSession: focusAfterClose});
  }
  if (shouldRender) renderSessionButtons();
  return true;
}

function historicalFileReturnItem(item, slots = layoutSlots) {
  if (!isHistoricalFileEditorItem(item)) return '';
  const state = fileEditorStateForItem(fileItemPath(item), item);
  const returnItem = state?.historical === true ? String(state.closeReturnToItem || '') : '';
  return gitDiffItemPath(returnItem) && itemInLayout(returnItem, slots) ? returnItem : '';
}

function closeFileTab(path, options = {}) {
  return removeOpenFile(path, options);
}

function closeLayoutTabItem(item, options = {}) {
  if (isFileEditorItem(item)) return closeFileTab(fileItemPath(item), {...options, item});
  if (gitDiffItemPath(item)) {
    if (!retireDynamicLayoutItem(item)) return false;
    if (!itemInLayout(item)) {
      syncFileLayoutItems();
      renderSessionButtons();
      return true;
    }
  }
  return removeSessionFromLayout(item);
}

function layoutWithReplacedItem(oldItem, newItem) {
  return layoutWithReplacedItems(new Map([[oldItem, newItem]]));
}

function layoutWithReplacedItems(replacements) {
  const next = emptyLayoutSlots();
  next[layoutTreeKey] = layoutSlots[layoutTreeKey];
  for (const side of layoutSlotKeys()) {
    if (paneIsPlaceholder(side)) {
      next[side] = emptyPlaceholderPaneState();
      continue;
    }
    const tabs = paneTabs(side).map(item => replacements.get(item) || item);
    const activeItem = activeItemForSide(side);
    const active = replacements.get(activeItem) || activeItem;
    // Replacements rename an item; they do not change where its pane lives.  Looking the role up
    // in `next` here loses a side pane's role because `next` is still being assembled, and the
    // later canonicalizer then relocates side-allowed tabs such as YO!stats into a generic pane.
    next[side] = paneStateWithTabsForSlot(side, tabs, active, layoutSlots);
  }
  return compactLayoutSlots(next);
}

function renameOpenFilePath(oldPath, newPath) {
  if (!oldPath || !newPath || oldPath === newPath || !fileState.has(oldPath)) return false;
  const items = filePanelItemsForPath(oldPath);
  if (items.length && items.every(isHistoricalFileEditorItem)) return true;
  const previousFocusedItem = focusedPanelItem;
  // Native editor updates may still be waiting for their serialization timer.
  syncOpenFileContentFromPanels(oldPath);
  if (fileState.has(newPath)) {
    syncOpenFileContentFromPanels(newPath);
    // Keep both documents when consolidation could lose either client's buffer.
    const destination = fileStateFor(newPath);
    const source = fileStateFor(oldPath);
    if (destination.dirty || (destination.fileId && source.fileId && destination.fileId !== source.fileId)) {
      source.externalMissing = true;
      source.externalError = `Moved to ${newPath}; an open destination buffer prevents following`;
      clearFileAutosaveTimer(oldPath);
      for (const panel of fileEditorPanelsForPath(oldPath)) updateFileEditorPanelChrome(panel, oldPath);
      return false;
    }
  }
  const state = fileStateFor(oldPath);
  const historicalOwner = {editorTabItems: new Set(), viewMode: new Map(), previewZoom: new Map()};
  for (const item of state.editorTabItems) {
    if (!isHistoricalFileEditorItem(item)) continue;
    historicalOwner.editorTabItems.add(item);
    state.editorTabItems.delete(item);
    for (const key of ['viewMode', 'previewZoom']) {
      if (state[key].has(item)) historicalOwner[key].set(item, state[key].get(item));
      state[key].delete(item);
    }
  }
  state.relocationRevision = Number(state.relocationRevision || 0) + 1;
  const replacements = new Map();
  for (const item of filePanelItemsForPath(oldPath)) {
    if (isHistoricalFileEditorItem(item)) continue;
    replacements.set(item, item.slice(0, -oldPath.length) + newPath);
    const panel = panelNodes.get(item);
    if (panel) captureFileEditorPanelViewState(item, panel);
  }
  const oldItem = fileEditorItemFor(oldPath);
  const newItem = fileEditorItemFor(newPath);
  if (!replacements.size) replacements.set(oldItem, newItem);
  replaceEditorNavItems(replacements);
  const saveOwner = fileEditorSaveOwners.get(oldPath);
  if (saveOwner) {
    fileEditorSaveOwners.delete(oldPath);
    fileEditorSaveOwners.set(newPath, saveOwner);
    saveOwner.path = newPath;
    for (const request of [saveOwner.active, saveOwner.pending]) {
      if (!request) continue;
      request.options.statePath = newPath;
      request.options.item = replacements.get(request.options.item) || request.options.item;
      if (request === saveOwner.pending) {
        request.path = newPath;
        request.panel = null;
      }
    }
  }
  const selfWrite = fileEditorSelfWriteAcks.get(oldPath);
  if (selfWrite?.state === state) {
    fileEditorSelfWriteAcks.delete(oldPath);
    fileEditorSelfWriteAcks.set(newPath, selfWrite);
  }
  clearFileAutosaveTimer(oldPath);
  const wasInLayout = Array.from(replacements.keys()).some(item => itemInLayout(item));
  const destination = fileStateFor(newPath);
  if (destination && destination !== state) {
    for (const item of destination.editorTabItems) state.editorTabItems.add(item);
    for (const [item, mode] of destination.viewMode) {
      if (!state.viewMode.has(item)) state.viewMode.set(item, mode);
    }
  }
  deleteFileState(oldPath);
  if (historicalOwner.editorTabItems.size) setFileState(oldPath, historicalOwner);
  setFileState(newPath, state);
  if (state.recentReview) {
    if (!state.recentReview.busy) state.recentReview.sequence = (state.recentReview.sequence || 0) + 1;
    state.recentReview.path = newPath;
    saveRecentFileReview(oldPath, null);
    saveRecentFileReview(newPath, state.recentReview);
  }
  if (sharedImageViewerPath === oldPath) registerImageViewerLayoutItem(newPath);
  for (const [oldKey, newKey] of replacements) {
    if (state.editorTabItems.delete(oldKey)) state.editorTabItems.add(newKey);
    for (const map of [state.viewMode, state.previewZoom, fileEditorViewState, fileEditorDiffExpandOverrides, tabLastActivatedAt, tabActivationOrder]) {
      if (!map.has(oldKey)) continue;
      map.set(newKey, map.get(oldKey));
      map.delete(oldKey);
    }
    removePanelForItem(oldKey);
  }
  if (state.viewMode.has(oldPath)) {
    state.viewMode.set(newPath, state.viewMode.get(oldPath));
    state.viewMode.delete(oldPath);
  }
  state.blame = null;
  delete state.diff;
  state.diffLoading = false;
  state._diffLoadingPromise = null;
  delete state.gitRoot;
  state.realpath = newPath;
  delete state.contentOwnerPanel;
  delete state.loadingPromise;
  delete state.openPromise;
  clearOpenFileExternalState(state);
  if (activeFile === oldPath) activeFile = newPath;
  syncFileLayoutItems();
  setPinnedTabItems(pinnedTabItems.map(item => replacements.get(item) || item));
  if (wasInLayout) applyLayoutSlots(layoutWithReplacedItems(replacements), {focusSession: replacements.get(previousFocusedItem) || previousFocusedItem});
  else {
    renderSessionButtons();
    renderPaneTabStrips();
    updateFileExplorerCurrentFileHighlight();
  }
  const popout = filePreviewPopouts.get(oldPath);
  if (popout) {
    bumpFilePreviewPopoutGeneration(oldPath);
    filePreviewPopouts.delete(oldPath);
    filePreviewPopouts.set(newPath, popout);
    if (popout.window && !popout.window.closed) {
      writeFilePreviewPopoutDocument(newPath, popout.window, renderedPreviewSnapshot(newPath, state.content));
      updateFilePreviewPopout(newPath, state.content);
    }
  }
  if (wasInLayout && state.kind === 'text') void refreshOpenFileGitMetadata(newPath, state);
  if (state.dirty) scheduleFileAutosave(newPath);
  syncServerWatchRoots();
  return true;
}
