// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Preferences panel choices, rendering, and binding.

function editorSchemePreferenceChoices(options = {}) {
  const preferredOrder = [
    'dark',
    'popular-ide-dark-plus',
    'one-dark',
    'dracula',
    'monokai',
    'nord',
    'popular-ide-light-plus',
    'yomux-light',
    'github-light',
    'github-light-cream',
    'one-light',
    'solarized-light',
    'solarized-light-paper',
  ];
  const ids = [...preferredOrder, ...EDITOR_SCHEME_IDS.filter(id => !preferredOrder.includes(id))];
  return ids
    .filter(id => options.dark === undefined || EDITOR_SCHEMES[id]?.dark === options.dark)
    .map(id => {
      const scheme = EDITOR_SCHEMES[id];
      return {value: id, label: scheme.label, group: scheme.dark ? t('common.theme.dark') : t('common.theme.light')};
    });
}

function globalThemePreferenceChoices() {
  return [
    {value: 'system', label: t('common.theme.system')},
    {value: 'dark', label: t('pref.appearance.theme.dark')},
    {value: 'light', label: t('pref.appearance.theme.light')},
  ];
}

function layoutModePreferenceChoices() {
  return layoutModeValues.map(value => ({value, label: t(`menu.view.layout.${value}`)}));
}

function activeColorPreferenceChoice(value, label) {
  const dark = uiColorVisualPreset(value, false);
  const light = uiColorVisualPreset(value, true);
  const swatches = dark && light ? [dark.bright, light.bright] : ['#86d600', '#4f9e3a'];
  return {value, label, swatches, joinedSwatches: true};
}

function activeColorPreferenceChoices() {
  return UI_COLOR_CHOICES.map(value => activeColorPreferenceChoice(value, t(UI_COLOR_PRESETS[value].labelKey)));
}

function editorCursorBlinkDelayChoices() {
  const current = Number(initialSetting('editor.cursor_blink_delay_ms', 600));
  return [...new Set([0, 300, 500, 600, 800, 1000, 1500, 2000, current])]
    .sort((left, right) => left - right)
    .map(value => ({value, label: value === 0 ? t('pref.editor.cursor_blink_delay_ms.static') : `${value} ms`}));
}

function cursorColorPreferenceChoice(value) {
  const preset = UI_COLOR_PRESETS[value];
  const light = resolvedGlobalThemeMode() === 'light';
  const labelKey = light
    ? `pref.appearance.editor_cursor_color.dark-${value.replace(/^neon-/, '')}`
    : preset?.cursorLabelKey;
  const label = value === 'theme'
    ? t('pref.appearance.inverse_global_theme_color')
    : labelKey ? t(labelKey) : preferenceChoiceLabel(value);
  if (value === 'theme') return {value, label};
  const color = cursorColorForPreset(value, light);
  return color ? {value, label, swatches: [color]} : {value, label};
}

function cursorColorPreferenceChoices() {
  const choices = Array.isArray(clientSettingsPayload?.choices?.['appearance.editor_cursor_color'])
    ? clientSettingsPayload.choices['appearance.editor_cursor_color']
    : CURSOR_COLOR_CHOICES;
  return ['theme', ...UI_COLOR_CHOICES.map(normalizeEditorCursorColor)]
    .filter(value => choices.includes(value))
    .map(cursorColorPreferenceChoice);
}

function separatorColorPreferenceChoice(value) {
  if (value === 'theme') return {value, label: t('pref.appearance.inverse_global_theme_color')};
  const color = uiColorVisualPreset(value, resolvedGlobalThemeMode() === 'light').bright;
  return {value, label: t(UI_COLOR_PRESETS[value].plainLabelKey), swatches: [color]};
}

function separatorColorPreferenceChoices() {
  const choices = Array.isArray(clientSettingsPayload?.choices?.['appearance.separator_color'])
    ? clientSettingsPayload.choices['appearance.separator_color']
    : SEPARATOR_COLOR_CHOICES;
  return choices
    .filter(value => value === 'theme' || UI_COLOR_PRESETS[value])
    .map(separatorColorPreferenceChoice);
}

function refreshPreferenceColorChoices() {
  for (const control of document.querySelectorAll('[data-setting-path="appearance.editor_cursor_color"], [data-setting-path="appearance.separator_color"]')) {
    const choice = control.dataset.settingPath === 'appearance.separator_color'
      ? separatorColorPreferenceChoice(control.value)
      : cursorColorPreferenceChoice(control.value);
    const label = control.closest('.preferences-radio');
    if (!label) continue;
    label.lastElementChild.textContent = choice.label;
    const swatches = label.querySelectorAll('.preferences-radio-swatch');
    choice.swatches?.forEach((color, index) => swatches[index]?.style.setProperty('--preferences-radio-swatch', color));
  }
}

function updateNotifyLevelPreferenceChoices() {
  const choices = Array.isArray(clientSettingsPayload?.choices?.['updates.notify_level'])
    ? clientSettingsPayload.choices['updates.notify_level']
    : ['major', 'minor', 'patch', 'none'];
  return choices.map(value => ({value, label: t(`pref.updates.notify_level.${value}`)}));
}

const YOAGENT_CLAUDE_MODEL_LABELS = {
  'claude-fable-5-1': 'Claude Fable 5.1',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
};

const YOAGENT_CODEX_MODEL_LABELS = {
  'gpt-6.1-sol': 'GPT-6.1-Sol',
  'gpt-6-astra': 'GPT-6-Astra',
  'gpt-6-sol': 'GPT-6-Sol',
  'gpt-6-luna': 'GPT-6-Luna',
  'gpt-5.6-sol': 'GPT-5.6-Sol',
};

function settingCatalogEntry(path) {
  const catalog = clientSettingsPayload?.catalog || {};
  return catalog && typeof catalog[path] === 'object' ? catalog[path] : {};
}

function preferenceSettingLocaleKeys(path) {
  const localeKeys = settingCatalogEntry(path).locale_keys;
  const deferredKeys = clientSettingsPayload?.localeKeyOverrides?.[path];
  const source = localeKeys && typeof localeKeys === 'object'
    ? localeKeys
    : (deferredKeys && typeof deferredKeys === 'object' ? deferredKeys : {});
  return {
    label: String(source.label || `pref.${path}.label`),
    help: String(source.description || `pref.${path}.help`),
  };
}

function preferenceSettingItem(path, options = {}) {
  const localeKeys = preferenceSettingLocaleKeys(path);
  const {label: explicitLabel, help: explicitHelp, labelParams = {}, helpParams = {}, ...itemOptions} = options;
  return {
    path,
    label: explicitLabel ?? t(localeKeys.label, labelParams),
    ...itemOptions,
    help: explicitHelp ?? t(localeKeys.help, helpParams),
  };
}

function settingChoiceLabels(path) {
  const labels = settingCatalogEntry(path).choice_labels || {};
  return labels && typeof labels === 'object' ? labels : {};
}

function settingChoiceMetadata(path) {
  const metadata = settingCatalogEntry(path).choice_metadata || {};
  return metadata && typeof metadata === 'object' ? metadata : {};
}

function modelPreferenceChoices(path, fallbackValues, fallbackLabels) {
  const choices = Array.isArray(clientSettingsPayload?.choices?.[path])
    ? clientSettingsPayload.choices[path]
    : fallbackValues;
  const catalogLabels = settingChoiceLabels(path);
  return choices.map(value => ({value, label: catalogLabels[value] || fallbackLabels[value] || preferenceChoiceLabel(value)}));
}

function yoagentClaudeModelPreferenceChoices() {
  return modelPreferenceChoices('yoagent.claude_model', Object.keys(YOAGENT_CLAUDE_MODEL_LABELS), YOAGENT_CLAUDE_MODEL_LABELS);
}

function yoagentCodexModelPreferenceChoices() {
  return modelPreferenceChoices('yoagent.codex_model', Object.keys(YOAGENT_CODEX_MODEL_LABELS), YOAGENT_CODEX_MODEL_LABELS);
}

function descriptionModelBackend(model) {
  return String(model || '').startsWith('claude-') ? 'claude' : 'codex';
}

function descriptionModelPreferenceChoices() {
  const labels = {...YOAGENT_CODEX_MODEL_LABELS, ...YOAGENT_CLAUDE_MODEL_LABELS};
  return modelPreferenceChoices('tabber.codex_model', Object.keys(labels), labels)
    .filter(choice => choice.value !== 'gpt-5.6-sol')
    .map(choice => ({...choice, disabled: !yoagentBackendUsable(descriptionModelBackend(choice.value))}));
}

function syncDescriptionModelAvailability() {
  for (const option of document.querySelectorAll('[data-setting-path="tabber.codex_model"] option')) {
    option.disabled = !yoagentBackendUsable(descriptionModelBackend(option.value));
  }
}

function effortPreferenceLabel(value) {
  return ['low', 'medium', 'high'].includes(value)
    ? t(`common.effort.${value}`)
    : preferenceChoiceLabel(value);
}

function effortPreferenceChoices(path, fallbackValues) {
  const choices = Array.isArray(clientSettingsPayload?.choices?.[path])
    ? clientSettingsPayload.choices[path]
    : fallbackValues;
  return choices.map(value => ({value, label: effortPreferenceLabel(value)}));
}

function yoagentClaudeEffortPreferenceChoices() {
  return effortPreferenceChoices('yoagent.claude_effort', ['low', 'medium', 'high']);
}

function codexEffortPreferenceChoices(modelPath = 'yoagent.codex_model') {
  const selectedModel = String(preferenceValue(modelPath) || '').trim();
  const modelMetadata = settingChoiceMetadata(modelPath)[selectedModel] || {};
  const options = Array.isArray(modelMetadata.effort_options) && modelMetadata.effort_options.length
    ? modelMetadata.effort_options
    : ['low', 'medium', 'high', 'xhigh'];
  return options.map(value => ({value, label: effortPreferenceLabel(value)}));
}

function costPricingProfileChoices(path) {
  const choices = Array.isArray(clientSettingsPayload?.choices?.[path])
    ? clientSettingsPayload.choices[path]
    : ['default', 'subscription'];
  const catalogLabels = settingChoiceLabels(path);
  return choices.map(value => ({
    value,
    label: value === 'default'
      ? t('pref.cost.pricing_profile.default')
      : value === 'subscription'
        ? t('pref.cost.pricing_profile.subscription')
        : catalogLabels[value] || preferenceChoiceLabel(value),
  }));
}

// The offered cleanup times come from the server (prune_schedule owns the list);
// the client never spells its own copy of them.
function statsPruneLocalTimeChoices() {
  const payloadChoices = clientSettingsPayload?.choices?.['stats.prune_at_local_time'];
  const catalogChoices = settingCatalogEntry('stats.prune_at_local_time').choices;
  const values = Array.isArray(payloadChoices) && payloadChoices.length
    ? payloadChoices
    : Array.isArray(catalogChoices) ? catalogChoices : [];
  return values.map(value => ({value, label: value}));
}

function yoagentModelPreferenceChoicesForBackend(backend) {
  return backend === 'claude' ? yoagentClaudeModelPreferenceChoices() : backend === 'codex' ? yoagentCodexModelPreferenceChoices() : [];
}

function yoagentEffortPreferenceChoicesForBackend(backend) {
  return backend === 'claude' ? yoagentClaudeEffortPreferenceChoices() : backend === 'codex' ? codexEffortPreferenceChoices() : [];
}

function preferencesStatusPulseExampleMarkerHtml(state, group) {
  const tabBall = group === 'tab';
  const acknowledging = group === 'acknowledgement';
  const subwindow = !tabBall;
  const label = state === 'attention' ? AGENT_WINDOW_ASK_LABEL : t(acknowledging ? 'pref.performance.statusSample.acknowledged' : 'pref.performance.statusSample.pulse');
  const sampleOptions = {surface: subwindow ? 'subwindow' : 'tab', pulse: !acknowledging, acknowledging, label};
  const item = agentWindowStatusSampleItem(state, sampleOptions);
  const activityClasses = [
    'agent-window-activity',
    subwindow ? 'agent-window-activity--subwindow' : '',
    agentWindowActivityToneWrapperClass(state),
    acknowledging ? 'agent-window-activity--acknowledging' : '',
    'agent-window-activity--status-only',
  ].filter(Boolean).join(' ');
  const style = agentWindowActivityStyleAttribute(agentWindowActivityTone(state), item, {
    subwindowGlyphPulse: subwindow,
    acknowledgementPreview: acknowledging,
  });
  const dotHtml = agentWindowStatusDotHtmlForTone(state, sampleOptions);
  const activityHtml = `<span class="${esc(activityClasses)}" title="${esc(label)}" aria-label="${esc(label)}"${style}>${dotHtml}</span>`;
  const surfaceClass = tabBall
    ? 'session-agent-activity-marker'
    : 'tmux-window-button keyboard-legend-status-glyph';
  return `<span class="${surfaceClass} preferences-status-pulse-marker" data-status-pulse-example-group="${esc(group)}" data-status-pulse-example-state="${esc(state)}" aria-hidden="true">${activityHtml}</span>`;
}

// Each distinct status mark appears once, in reading order: working spinner, done dot, needs-input
// pause, and the red unavailable dot. Attention and blocked share the pause, so only one is shown.
const PREFERENCES_STATUS_PULSE_EXAMPLE_STATES = Object.freeze([STATE_KEY.working, 'cooldown', 'attention', 'unavailable']);

function preferencesStatusPulseExampleHtml() {
  const markers = PREFERENCES_STATUS_PULSE_EXAMPLE_STATES.map(state => preferencesStatusPulseExampleMarkerHtml(state, 'tab')).join('');
  return `<span class="preferences-status-pulse-example"><span class="preferences-status-pulse-example-group" data-status-pulse-example="tab">${markers}</span></span>`;
}

function orderedPreferenceSections(sections) {
  const orderedIds = [
    PREFERENCE_SECTION_IDS.general,
    PREFERENCE_SECTION_IDS.colors,
    PREFERENCE_SECTION_IDS.sizes,
    PREFERENCE_SECTION_IDS.terminal,
    PREFERENCE_SECTION_IDS.editorOptions,
    PREFERENCE_SECTION_IDS.notifications,
    ...FILE_MENU_PREFERENCE_SECTION_ORDER.flatMap(id => (
      id === PREFERENCE_SECTION_IDS.fileExplorer ? [id, PREFERENCE_SECTION_IDS.uploads] : [id]
    )),
    PREFERENCE_SECTION_IDS.github,
    PREFERENCE_SECTION_IDS.cost,
    PREFERENCE_SECTION_IDS.yolo,
  ];
  const rank = new Map(orderedIds.map((id, index) => [id, index]));
  return sections
    .map((section, index) => ({section, index}))
    .sort((left, right) => (rank.get(left.section.id) ?? orderedIds.length) - (rank.get(right.section.id) ?? orderedIds.length) || left.index - right.index)
    .map(({section}) => section);
}

function preferenceSections() {
  const sections = [
    {id: PREFERENCE_SECTION_IDS.general, title: t('pref.section.general'), items: [
      // #51: Language is the FIRST General preference.
      preferenceSettingItem('general.language', {type: 'select', choices: i18nLocaleChoices()}),
      preferenceSettingItem('general.auto_focus', {type: 'boolean'}),
      preferenceSettingItem('general.startup_tips', {type: 'boolean'}),
      preferenceSettingItem('general.default_layout', {type: 'radio', choices: layoutModePreferenceChoices()}),
      preferenceSettingItem('general.default_tabber_mode', {
        type: 'radio',
        choices: modelPreferenceChoices('general.default_tabber_mode', ['normal', 'advanced'], {
          normal: t('pref.general.default_tabber_mode.normal'),
          advanced: t('pref.general.default_tabber_mode.advanced'),
        }),
      }),
      preferenceSettingItem('tabber.automatic_descriptions', {type: 'boolean'}),
      preferenceSettingItem('tabber.codex_model', {type: 'select', choices: descriptionModelPreferenceChoices()}),
      preferenceSettingItem('tabber.codex_effort', {type: 'radio', choices: descriptionModelBackend(preferenceValue('tabber.codex_model')) === 'claude'
        ? yoagentClaudeEffortPreferenceChoices() : codexEffortPreferenceChoices('tabber.codex_model')}),
      preferenceSettingItem('tabber.description_interval_minutes', {type: 'number', min: 5, max: 60, step: 1, suffix: 'min'}),
      preferenceSettingItem('appearance.date_time_hour_cycle', {type: 'radio', choices: [
        {value: '24', label: t('pref.appearance.date_time_hour_cycle.24')},
        {value: '12', label: t('pref.appearance.date_time_hour_cycle.12')},
      ]}),
    ]},
    {id: PREFERENCE_SECTION_IDS.colors, title: t('pref.section.colors'), items: [
      preferenceSettingItem('appearance.theme', {type: 'radio', choices: globalThemePreferenceChoices()}),
      preferenceSettingItem('appearance.active_color', {type: 'radio', choices: activeColorPreferenceChoices()}),
      preferenceSettingItem('appearance.terminal_theme', {type: 'radio', choices: [
        {value: 'follow-app', label: t('pref.appearance.terminal_theme.follow-app')},
        {value: 'dark', label: t('common.theme.dark')},
        {value: 'light', label: t('common.theme.light')},
      ]}),
      preferenceSettingItem('appearance.editor_cursor_color', {type: 'radio', choices: cursorColorPreferenceChoices()}),
      preferenceSettingItem('appearance.editor_dark_color_scheme', {type: 'select', choices: editorSchemePreferenceChoices({dark: true})}),
      preferenceSettingItem('appearance.editor_light_color_scheme', {type: 'select', choices: editorSchemePreferenceChoices({dark: false})}),
      preferenceSettingItem('appearance.separator_color', {type: 'radio', choices: separatorColorPreferenceChoices()}),
      preferenceSettingItem('appearance.pane_ring_opacity', {type: 'range', min: 5, max: 100, step: 5, suffix: '%'}),
      preferenceSettingItem('appearance.pane_spacing', {type: 'number', min: 0, max: 20, step: 1, suffix: 'px'}),
      preferenceSettingItem('appearance.inactive_pane_dim_opacity', {type: 'range', min: 0, max: 100, step: 1, suffix: '%'}),
    ]},
    {id: PREFERENCE_SECTION_IDS.sizes, title: t('pref.section.sizes'), items: [
      preferenceSettingItem('appearance.sync_font_sizes', {type: 'boolean'}),
      preferenceSettingItem('appearance.global_font_size', {type: 'number', min: 6, max: 25, step: 1, suffix: 'px', whenSyncFontSizes: true}),
      preferenceSettingItem('appearance.ui_font_size', {type: 'number', min: 6, max: 30, step: 1, suffix: 'px', whenSyncFontSizes: false}),
      preferenceSettingItem('appearance.terminal_font_size', {type: 'number', min: 6, max: 28, step: 1, suffix: 'px', whenSyncFontSizes: false}),
      preferenceSettingItem('appearance.file_explorer_font_size', {type: 'number', min: 1, max: 24, step: 1, suffix: 'px', labelParams: {name: fileExplorerLabel()}, whenSyncFontSizes: false}),
      preferenceSettingItem('appearance.editor_font_size', {type: 'number', min: 6, max: 28, step: 1, suffix: 'px', whenSyncFontSizes: false}),
      preferenceSettingItem('appearance.preview_font_size', {type: 'number', min: 6, max: 28, step: 1, suffix: 'px', whenSyncFontSizes: false}),
      preferenceSettingItem('appearance.tab_width', {type: 'number', min: 120, max: 420, step: 5, suffix: 'px'}),
      preferenceSettingItem('appearance.max_tabs_per_pane', {type: 'number', min: 2, max: 30, step: 1}),
    ]},
    {id: PREFERENCE_SECTION_IDS.terminal, title: t('pref.section.terminal'), colorSettingsLink: true, items: [
      preferenceSettingItem('appearance.tmux_status_bar', {type: 'radio', choices: [
        {value: 'off', label: t('pref.appearance.tmux_status_bar.off')},
        {value: 'top', label: t('pref.appearance.tmux_status_bar.top')},
        {value: 'bottom', label: t('pref.appearance.tmux_status_bar.bottom')},
      ]}),
      preferenceSettingItem('terminal_editor.scrollback', {type: 'number', min: 1000, max: 50000, step: 500, suffix: t('unit.line.other')}),
    ]},
    {id: PREFERENCE_SECTION_IDS.editorOptions, title: t('pref.section.editor_options'), colorSettingsLink: true, items: [
      preferenceSettingItem('appearance.editor_cursor_style', {type: 'radio', choices: [
        {value: 'block', label: t('pref.appearance.editor_cursor_style.block'), exampleHtml: '<span class="preferences-cursor-example block" aria-hidden="true"></span>'},
        {value: 'line', label: t('pref.appearance.editor_cursor_style.line'), exampleHtml: '<span class="preferences-cursor-example line" aria-hidden="true"></span>'},
      ]}),
      preferenceSettingItem('editor.cursor_blink_delay_ms', {type: 'select', choices: editorCursorBlinkDelayChoices()}),
      preferenceSettingItem('terminal_editor.word_wrap', {type: 'boolean'}),
      preferenceSettingItem('terminal_editor.line_numbers', {type: 'boolean'}),
      preferenceSettingItem('editor.autosave', {type: 'boolean'}),
      preferenceSettingItem('editor.autosave_delay_seconds', {type: 'number', min: 0.5, max: 60, step: 0.5, suffix: 's'}),
      preferenceSettingItem('editor.blame_all_lines', {type: 'boolean'}),
      preferenceSettingItem('editor.trim_trailing_whitespace_on_save', {type: 'boolean'}),
      preferenceSettingItem('editor.ensure_final_newline_on_save', {type: 'boolean'}),
    ]},
    {id: PREFERENCE_SECTION_IDS.notifications, title: t('pref.section.notifications'), items: [
      ...notificationDeliveryDescriptors().map(({channel, label, help}) => ({type: 'notification-delivery', channel, label, help})),
      preferenceSettingItem('notifications.notify_working_attention', {type: 'boolean'}),
      preferenceSettingItem('notifications.notify_working_done', {type: 'boolean'}),
      preferenceSettingItem('notifications.toast_duration_ms', {type: 'number', min: 1000, max: 60000, step: 500, suffix: 'ms'}),
      preferenceSettingItem('updates.notify_level', {type: 'radio', choices: updateNotifyLevelPreferenceChoices()}),
      preferenceSettingItem('notifications.notify_transitions', {type: 'list'}),
      preferenceSettingItem('notifications.throttle_seconds', {type: 'number', min: 0, max: 600, step: 5, suffix: 's'}),
      preferenceSettingItem('performance.agent_status_pulse_period_ms', {type: 'number', min: 250, max: 10000, step: 250, suffix: 'ms', exampleHtml: preferencesStatusPulseExampleHtml}),
      preferenceSettingItem('performance.workflow_transition_glow_seconds', {type: 'number', min: 0, max: 300, step: 1, suffix: 's'}),
      preferenceSettingItem('general.reload_on_update', {type: 'boolean'}),
      preferenceSettingItem('general.reload_on_update_auto', {type: 'boolean'}),
    ]},
    {id: PREFERENCE_SECTION_IDS.chat, title: t('brand.tab.chat'), items: [
      preferenceSettingItem('chat.retention_days', {type: 'number', min: 1, max: 365, step: 1}),
    ]},
    {id: PREFERENCE_SECTION_IDS.fileExplorer, title: fileExplorerLabel(), items: [
      preferenceSettingItem('file_explorer.root_mode', {type: 'radio', choices: [
        {value: 'fixed', label: t('pref.file_explorer.root_mode.fixed')},
        {value: 'sync', label: t('finder.toolbar.syncLabel')},
      ]}),
      preferenceSettingItem('file_explorer.image_open_mode', {type: 'radio', choices: [
        {value: 'same-tab', label: t('pref.file_explorer.image_open_mode.sameTab')},
        {value: 'new-tab', label: t('pref.file_explorer.image_open_mode.newTab')},
      ]}),
      preferenceSettingItem('file_explorer.image_preview_max_px', {type: 'number', min: 120, max: 1200, step: 20, suffix: 'px'}),
      preferenceSettingItem('file_explorer.indexed_dirs', {type: 'list'}),
      preferenceSettingItem('file_explorer.index_exclude_paths', {type: 'list', wide: true, rows: 20, autosize: true}),
      preferenceSettingItem('file_explorer.index_max_files', {type: 'number', min: 1000, max: 1000000, step: 1000}),
      preferenceSettingItem('file_explorer.index_refresh_seconds', {type: 'number', min: 0, max: 3600, step: 10, suffix: 's'}),
      preferenceSettingItem('file_explorer.companion_dirs', {type: 'list'}),
      preferenceSettingItem('file_explorer.dir_cache_ms', {type: 'number', min: 0, max: 10000, step: 100, suffix: 'ms'}),
      preferenceSettingItem('file_explorer.new_entry_highlight_ms', {type: 'number', min: 0, max: 600000, step: 1000, suffix: 'ms'}),
    ]},
    {id: PREFERENCE_SECTION_IDS.uploads, title: t('pref.section.uploads'), items: [
      preferenceSettingItem('uploads.max_bytes', {type: 'number', min: 1, max: 512, step: 1, suffix: 'MB', scale: 1048576}),
      preferenceSettingItem('uploads.filename_template', {type: 'text', wide: true}),
      preferenceSettingItem('uploads.retention_days', {type: 'number', min: 1, max: 365, step: 1}),
      preferenceSettingItem('uploads.show_suggestions', {type: 'boolean'}),
      preferenceSettingItem('uploads.suggestion_autorun', {type: 'boolean'}),
      preferenceSettingItem('uploads.image_action_order', {type: 'list', wide: true, rows: 7, maxItems: 9, autosize: true}),
      preferenceSettingItem('uploads.custom_actions', {type: 'list', wide: true}),
    ]},
    {id: PREFERENCE_SECTION_IDS.performance, title: t('pref.section.performance'), items: [
      preferenceSettingItem('performance.server_event_poll_ms', {type: 'number', min: 0.25, max: 60, step: 0.05, suffix: 's', scale: 1000, displayDecimals: 3}),
      preferenceSettingItem('performance.server_background_file_event_poll_ms', {type: 'number', min: 0.25, max: 60, step: 0.05, suffix: 's', scale: 1000, displayDecimals: 3}),
      preferenceSettingItem('performance.server_directory_event_poll_ms', {type: 'number', min: 0.25, max: 60, step: 0.05, suffix: 's', scale: 1000, displayDecimals: 3}),
      preferenceSettingItem('performance.latency_refresh_ms', {type: 'number', min: 1, max: 30, step: 0.1, suffix: 's', scale: 1000}),
      preferenceSettingItem('performance.event_log_refresh_ms', {type: 'number', min: 1, max: 60, step: 0.1, suffix: 's', scale: 1000}),
      preferenceSettingItem('performance.tabber_activity_refresh_ms', {type: 'number', min: 1, max: 60, step: 0.5, suffix: 's', scale: 1000}),
      preferenceSettingItem('performance.popover_show_delay_ms', {type: 'number', min: 0, max: 3000, step: 50, suffix: 'ms'}),
      preferenceSettingItem('performance.popover_hide_delay_ms', {type: 'number', min: 0, max: 1000, step: 20, suffix: 'ms'}),
      preferenceSettingItem('performance.remote_resize_delay_ms', {type: 'number', min: 50, max: 2000, step: 10, suffix: 'ms'}),
      preferenceSettingItem('performance.static_cache_mb', {type: 'number', min: 0, max: 1024, step: 16, suffix: 'MB'}),
      preferenceSettingItem('stats.prune_at_local_time', {type: 'select', choices: statsPruneLocalTimeChoices()}),
    ]},
    {id: PREFERENCE_SECTION_IDS.cost, title: t('pref.section.cost'), items: [
      preferenceSettingItem('cost.openai_pricing_profile', {type: 'radio', choices: costPricingProfileChoices('cost.openai_pricing_profile')}),
      preferenceSettingItem('cost.anthropic_pricing_profile', {type: 'radio', choices: costPricingProfileChoices('cost.anthropic_pricing_profile')}),
    ]},
    {id: PREFERENCE_SECTION_IDS.github, title: t('pref.section.github'), items: [
      preferenceSettingItem('github.watched_prs', {type: 'list', wide: true}),
    ]},
    {id: PREFERENCE_SECTION_IDS.yoagent, title: t('brand.tab.agent'), items: [
      preferenceSettingItem('yoagent.backend', {type: 'radio', choices: [
        {value: 'auto', label: t('pref.yoagent.backend.auto')},
        {value: 'codex', label: t('pref.yoagent.backend.codex')},
        {value: 'claude', label: t('pref.yoagent.backend.claude')},
      ]}),
      preferenceSettingItem('yoagent.invocation', {type: 'radio', choices: [
        {value: 'cli', label: t('pref.yoagent.invocation.cli')},
      ]}),
      preferenceSettingItem('yoagent.claude_model', {type: 'select', choices: yoagentClaudeModelPreferenceChoices()}),
      preferenceSettingItem('yoagent.claude_effort', {type: 'radio', choices: yoagentClaudeEffortPreferenceChoices()}),
      preferenceSettingItem('yoagent.codex_model', {type: 'select', choices: yoagentCodexModelPreferenceChoices()}),
      preferenceSettingItem('yoagent.codex_effort', {type: 'radio', choices: codexEffortPreferenceChoices()}),
      preferenceSettingItem('yoagent.system_prompt', {type: 'textarea', alwaysEnableReset: true}),
      preferenceSettingItem('yoagent.intro', {type: 'textarea', alwaysEnableReset: true}),
      preferenceSettingItem('yoagent.format', {type: 'textarea', alwaysEnableReset: true}),
    ]},
    {id: PREFERENCE_SECTION_IDS.yolo, title: t('brand.yolo'), items: [
      preferenceSettingItem('performance.auto_approve_interval_seconds', {type: 'number', min: 0.1, max: 10, step: 0.1, suffix: 's'}),
      preferenceSettingItem('yolo.rule_file_path', {type: 'text', action: 'open-yolo-rule', wide: true}),
      preferenceSettingItem('yolo.dry_run', {type: 'boolean'}),
      preferenceSettingItem('yolo.prompt_source', {type: 'radio', choices: [
        {value: 'hybrid', label: t('pref.yolo.prompt_source.hybrid')},
        {value: 'pane', label: t('pref.yolo.prompt_source.pane')},
      ]}),
    ]},
  ];
  return [...orderedPreferenceSections(sections), {
    id: 'experimental', title: t('pref.section.experimental'), items: [
      preferenceSettingItem('general.enable_experimental_features', {type: 'boolean'}),
    ],
  }];
}

function preferenceItemByPath(path) {
  for (const section of preferenceSections()) {
    const item = section.items.find(candidate => candidate.path === path);
    if (item) return item;
  }
  return null;
}

function preferenceValue(path) {
  if (path === 'appearance.editor_cursor_color') return normalizeEditorCursorColor(initialSetting(path, DEFAULT_CURSOR_COLOR));
  if (path === 'file_explorer.index_exclude_paths') return quickOpenExclusionEntries(clientSettings);
  if (path === 'appearance.preview_font_size') return nestedSetting(clientSettings, 'appearance.editor_font_size', 14);
  return nestedSetting(clientSettings, path, nestedSetting(clientSettingsDefaults, path, ''));
}

function preferenceDefault(path) {
  if (path === 'file_explorer.index_exclude_paths') return quickOpenExclusionEntries(clientSettingsDefaults);
  return nestedSetting(clientSettingsDefaults, path, '');
}

function quickOpenExclusionEntries(settings) {
  const names = nestedSetting(settings, 'file_explorer.index_exclude_dir_names', []);
  const rules = nestedSetting(settings, 'file_explorer.index_exclude_paths', []);
  return Array.from(new Set([
    ...(Array.isArray(names) ? names : []),
    ...(Array.isArray(rules) ? rules : []),
  ].map(value => String(value || '').trim()).filter(Boolean)));
}

function quickOpenExclusionSettingPatch(entries) {
  const names = [];
  const rules = [];
  for (const rawEntry of Array.isArray(entries) ? entries : []) {
    const entry = String(rawEntry || '').trim();
    if (!entry) continue;
    const isDirectoryName = !entry.startsWith('glob:')
      && !entry.startsWith('regex:')
      && !entry.startsWith('~')
      && !entry.includes('/')
      && !entry.includes('\\')
      && entry !== '.'
      && entry !== '..';
    (isDirectoryName ? names : rules).push(entry);
  }
  return {file_explorer: {
    index_exclude_dir_names: Array.from(new Set(names)),
    index_exclude_paths: Array.from(new Set(rules)),
  }};
}

function preferenceStatusText() {
  if (clientSettingsPayload.error) return t('pref.status.settingsError', {error: userMessageText(clientSettingsPayload, clientSettingsPayload.error)});
  if (yoloRulesPayload.error) return t('pref.status.rulesError', {error: userMessageText(yoloRulesPayload, yoloRulesPayload.error)});
  return settingsLoadedAgeText();
}

function settingsLoadedAgeText(nowMs = Date.now()) {
  const loadedMs = Number(clientSettingsPayload.mtime_ns || 0) / 1000000;
  if (!Number.isFinite(loadedMs) || loadedMs <= 0) return t('pref.status.loaded');
  const ageSeconds = Math.max(0, Math.floor((Number(nowMs) - loadedMs) / 1000));
  if (ageSeconds < 60) return t('pref.status.loadedSeconds', {count: ageSeconds});
  const ageMinutes = Math.floor(ageSeconds / 60);
  if (ageMinutes < 60) return t('pref.status.loadedMinutes', {count: ageMinutes});
  const ageHours = Math.floor(ageMinutes / 60);
  if (ageHours < 24) return t('pref.status.loadedHours', {count: ageHours});
  const ageDays = Math.floor(ageHours / 24);
  return tPlural('pref.status.loadedDays', ageDays);
}

function preferencesPathRowsHtml() {
  const settingsPath = settingsConfigPath();
  const authPath = authConfigPath();
  return `
    <div class="preferences-path-row">
      <span class="preferences-path-label">settings.yaml</span><span class="preferences-path-value">${esc(settingsPath)} ${esc(settingsLoadedAgeText())}</span>${pathCopyButtonHtml(settingsPath, {className: 'preferences-path-copy', title: t('pref.path.copySettings')})}
    </div>
    <div class="preferences-path-row">
      <span class="preferences-path-label">auth.yaml</span><span class="preferences-path-value">${esc(authPath)}</span>${pathCopyButtonHtml(authPath, {className: 'preferences-path-copy', title: t('contextmenu.copyPath')})}
    </div>
    <div class="preferences-path-help" role="note"><span>${esc(t('auth.passwordChangeHelp'))} <code>yomux passwd</code>.</span></div>`;
}

function preferencesYoloRulesPathHtml() {
  const rulesPath = yoloRulePath();
  const rulesDetail = yoloRulesPayload.source ? ` · ${yoloRuleStatusDetail()}` : '';
  return `
    <div class="preferences-path-row preferences-path-row--section">
      <span class="preferences-path-label">${esc(t('brand.yoloRules'))}</span><span class="preferences-path-value">${esc(rulesPath)}${esc(rulesDetail)}</span>${pathCopyButtonHtml(rulesPath, {className: 'preferences-path-copy', title: t('pref.path.copyRules')})}
    </div>`;
}

function preferenceSearchNeedle() {
  return preferencesSearchText.trim().toLowerCase();
}

const preferenceSearchAliasGroups = [
  ['large', 'larger', 'big', 'bigger', 'huge', 'small', 'smaller', 'tiny', 'text', 'scale', 'zoom', 'font', 'size'],
  ['wide', 'narrow', 'width'],
  ['duration', 'timeout', 'time', 'timing', 'ms', 'millisecond', 'milliseconds', 'second', 'seconds', 'speed', 'fast', 'slow', 'quick', 'lag', 'wait', 'debounce', 'period', 'rate', 'frequency', 'often', 'delay', 'refresh', 'interval'],
  ['refresh', 'reload', 'update', 'poll', 'polling', 'sync', 'live'],
  ['tooltip', 'popup', 'popover', 'peek', 'flyout', 'hover'],
  ['animation', 'animate', 'blink', 'flash', 'pulse', 'spin', 'glow', 'attention', 'reminder', 'red'],
  ['color', 'colour', 'theme', 'dark', 'light', 'background', 'bg', 'contrast', 'style', 'look'],
  ['shell', 'history', 'buffer', 'backlog', 'lines', 'scrollback', 'terminal'],
  ['code', 'edit', 'editor', 'codemirror', 'monaco'],
  ['wrap', 'wrapping', 'softwrap'],
  ['numbers', 'number', 'gutter'],
  ['notify', 'notification', 'notifications', 'alert', 'alerts', 'toast', 'message', 'banner', 'sound', 'ding', 'ping', 'bell', 'beep', 'desktop', 'dismiss'],
  ['throttle', 'mute', 'quiet', 'spam', 'cooldown'],
  ['finder', 'file', 'files', 'explorer', 'tree', 'sidebar', 'browser', 'directory', 'folder', 'navigator'],
  ['root', 'home', 'base', 'cwd'],
  ['shortcuts', 'bookmarks', 'favorites', 'pinned', 'jump'],
  ['yolo', 'autoapprove', 'approve', 'approval', 'permission', 'permissions', 'accept', 'confirm', 'rules', 'policy', 'safe', 'danger', 'dangerous'],
  ['yoagent', 'yo agent', 'assistant', 'chat', 'summary', 'activity', 'prompt', 'backend', 'claude', 'codex'],
  ['dry', 'simulate', 'test'],
  ['startup', 'launch', 'open', 'start', 'split', 'grid', 'layout'],
];
const preferenceSearchAliasMap = new Map();
for (const group of preferenceSearchAliasGroups) {
  for (const term of group) preferenceSearchAliasMap.set(term, group);
}

function preferenceSearchTokens(query) {
  return String(query || '').toLowerCase().match(/[\p{L}\p{M}\p{N}_./-]+/gu) || [];
}

function preferenceSearchAliasesForToken(token) {
  return preferenceSearchAliasMap.get(token) || [token];
}

function preferenceSearchKeywordsForItem(item) {
  const path = String(item?.path || '');
  const label = String(item?.label || '').toLowerCase();
  const keywords = [];
  const add = terms => keywords.push(...terms);
  if (path.includes('font_size') || path === 'appearance.tab_width') add(['large', 'larger', 'big', 'bigger', 'huge', 'small', 'smaller', 'tiny', 'text', 'scale', 'zoom', 'wide', 'narrow']);
  if (/(_ms|_seconds|_delay|_refresh|_interval|duration|period|pulse|rotate|throttle|resize)/.test(path)) add(['duration', 'timeout', 'time', 'timing', 'milliseconds', 'seconds', 'speed', 'fast', 'slow', 'quick', 'lag', 'wait', 'debounce', 'period', 'rate', 'frequency', 'often']);
  if (path.includes('_refresh_ms')) add(['reload', 'update', 'poll', 'polling', 'sync', 'live', 'auto']);
  if (path.includes('popover') || path.includes('hover')) add(['tooltip', 'popup', 'peek', 'flyout']);
  if (path.includes('red_reminder') || path.includes('yolo_rotate') || path.includes('badge_pulse')) add(['animation', 'animate', 'blink', 'flash', 'glow', 'attention', 'reminder']);
  if (path.startsWith('appearance.')) add(['color', 'colour', 'theme', 'dark', 'light', 'background', 'bg', 'contrast', 'style', 'look']);
  if (path === 'appearance.date_time_hour_cycle') add(['date', 'time', 'clock', 'hour', 'hours', '12', '24', 'am', 'pm']);
  if (path === 'terminal_editor.scrollback' || path === 'appearance.terminal_font_size' || path === 'appearance.terminal_theme' || path === 'appearance.tmux_status_bar') add(['shell', 'history', 'buffer', 'backlog', 'lines', 'terminal', 'tui', 'ansi', 'xterm', 'tmux', 'status', 'codex', 'claude']);
  if (path.startsWith('editor.') || path.includes('editor_') || path.startsWith('terminal_editor.')) add(['code', 'edit', 'codemirror', 'monaco']);
  if (path === 'terminal_editor.word_wrap') add(['softwrap', 'wrapping']);
  if (path === 'terminal_editor.line_numbers') add(['numbers', 'gutter']);
  if (path.startsWith('notifications.')) add(['notify', 'alert', 'toast', 'message', 'banner', 'sound', 'ding', 'ping', 'bell', 'beep', 'desktop', 'dismiss']);
  if (path.startsWith('updates.')) add(['notify', 'notification', 'alert', 'update', 'version', 'major', 'minor', 'patch', 'release', 'origin', 'main']);
  if (path.includes('throttle')) add(['mute', 'quiet', 'spam', 'cooldown', 'rate limit']);
  if (path.startsWith('file_explorer.')) add(['finder', 'files', 'tree', 'sidebar', 'browser', 'directory', 'folder', 'navigator']);
  if (path.startsWith('uploads.')) add(['upload', 'paste', 'drop', 'filename', 'template', 'file']);
  if (path.startsWith('cost.')) add(['cost', 'price', 'pricing', 'api', 'list', 'subscription', 'marginal', 'codex', 'claude', 'openai', 'anthropic', 'tokens']);
  if (path === 'file_explorer.root_mode') add(['root', 'home', 'base', 'working', 'cwd', 'follow', 'track']);
  if (path === 'file_explorer.indexed_dirs') add(['index', 'indexed', 'quick open', 'quick-open', 'search', 'scan', 'directories', 'folders']);
  if (path === 'file_explorer.index_exclude_paths') add(['index', 'exclude', 'excluded', 'ignore', 'ignored', 'skip', 'names', 'git', 'ssh', 'pycache', 'node_modules', 'glob', 'regex', 'pattern', 'performance', 'quick open', 'quick-open', 'search', 'scan', 'generated', 'build', 'cache', 'directories', 'folders', 'backup']);
  if (path === 'file_explorer.index_max_files') add(['index', 'limit', 'cap', 'maximum', 'partial', 'quick-open']);
  if (path === 'file_explorer.index_refresh_seconds') add(['index', 'refresh', 'auto', 'rebuild', 'background', 'quick-open', 'interval', 'stale']);
  if (path === 'file_explorer.companion_dirs') add(['companion', 'repos', 'sibling', 'extra', 'always', 'dirty', 'branch', 'status', 'parser-toolkits']);
  if (path === 'file_explorer.image_preview_max_px') add(['image', 'picture', 'photo', 'preview', 'thumbnail', 'hover', 'popup', 'large', 'small', 'size']);
  if (path === 'file_explorer.new_entry_highlight_ms') add(['new file', 'recent']);
  if (path.startsWith('yolo.')) add(['auto approve', 'approve', 'approval', 'permission', 'accept', 'confirm', 'rules', 'policy', 'safe', 'danger']);
  if (path.startsWith('yoagent.')) add(['assistant', 'chat', 'summary', 'activity', 'prompt', 'backend', 'claude', 'codex']);
  if (path === 'yolo.dry_run') add(['test', 'simulate', 'what would']);
  if (path === 'yolo.rule_file_path') add(['yaml', 'config']);
  if (path === 'general.auto_focus') add(['click', 'focus', 'hover', 'menu', 'dropdown', 'select pane', 'terminal', 'editor', 'finder', 'file explorer', 'preferences', 'everything']);
  if (path === 'general.default_layout') add(['startup', 'launch', 'open', 'start', 'split', 'grid']);
  if (label.includes('quick')) add(['shortcuts', 'bookmarks', 'favorites']);
  return keywords;
}

function preferenceSearchHaystack(item) {
  const choices = Array.isArray(item.choices) ? item.choices.map(choice => [preferenceChoiceValue(choice), preferenceChoiceLabel(choice), preferenceChoiceGroup(choice)]).flat() : [];
  return [item.label, item.path, item.help, item.text, item.suffix, item.keywords, choices, preferenceSearchKeywordsForItem(item)]
    .flat(Infinity)
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function textMatchesPreferenceQuery(value, query) {
  const haystack = String(value || '').toLowerCase();
  const normalized = String(query || '').trim().toLowerCase();
  if (!normalized) return true;
  if (haystack.includes(normalized)) return true;
  const tokens = preferenceSearchTokens(normalized);
  return tokens.length > 0 && tokens.every(token => (
    preferenceSearchAliasesForToken(token).some(alias => haystack.includes(alias))
  ));
}

function preferenceItemMatches(item, query) {
  if (!query) return true;
  return textMatchesPreferenceQuery(preferenceSearchHaystack(item), query);
}

function preferenceSectionMatches(section, query) {
  if (!query) return true;
  return textMatchesPreferenceQuery(section.title, query) || section.items.some(item => preferenceItemMatches(item, query));
}

function preferenceChoiceValue(choice) {
  return typeof choice === 'object' && choice !== null ? choice.value : choice;
}

function preferenceChoiceLabel(choice) {
  if (typeof choice === 'object' && choice !== null) return choice.label || choice.value;
  return String(choice || '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, match => match.toUpperCase());
}

function preferenceChoiceGroup(choice) {
  return typeof choice === 'object' && choice !== null ? (choice.group || '') : '';
}

function preferenceSelectOptionsHtml(item, value) {
  const choices = Array.isArray(item.choices) ? item.choices : [];
  const groups = [];
  const groupLookup = new Map();
  const optionHtml = choice => {
    const choiceValue = String(preferenceChoiceValue(choice));
    return `<option value="${esc(choiceValue)}"${choiceValue === String(value) ? ' selected' : ''}${choice.disabled ? ' disabled' : ''}>${esc(preferenceChoiceLabel(choice))}</option>`;
  };
  const looseOptions = [];
  for (const choice of choices) {
    const group = preferenceChoiceGroup(choice);
    if (!group) {
      looseOptions.push(optionHtml(choice));
      continue;
    }
    if (!groupLookup.has(group)) {
      groupLookup.set(group, []);
      groups.push(group);
    }
    groupLookup.get(group).push(optionHtml(choice));
  }
  return [
    ...looseOptions,
    ...groups.map(group => `<optgroup label="${esc(group)}">${groupLookup.get(group).join('')}</optgroup>`),
  ].join('');
}

function preferenceControlHtml(item, query = '') {
  if (!preferenceItemMatches(item, query)) return '';
  if (item.whenSyncFontSizes === false && boolSetting('appearance.sync_font_sizes', true)) return '';
  if (item.type === 'notification-delivery') {
    const checked = notificationDeliveryEnabled(item.channel) ? ' checked' : '';
    return `<div class="preferences-setting-row"><label class="preferences-setting-label" for="preference-notification-${esc(item.channel)}">${esc(item.label)}<span class="preferences-setting-help">${esc(item.help)}</span></label><span class="preferences-setting-control"><input type="checkbox" id="preference-notification-${esc(item.channel)}" data-notification-delivery="${esc(item.channel)}"${checked}></span></div>`;
  }
  if (item.type === 'note') {
    return `<div class="preferences-setting-row preferences-setting-note">${esc(item.text || '')}</div>`;
  }
  const value = preferenceValue(item.path);
  const defaultValue = preferenceDefault(item.path);
  const preferencesReadOnlyVisual = readOnlyMode;
  const disabled = preferencesReadOnlyVisual ? ' disabled' : '';
  const controlId = `preference-${item.path.replace(/[^A-Za-z0-9_-]+/g, '-')}`;
  const minAttr = item.min !== undefined ? ` data-setting-min="${esc(item.min)}"` : '';
  const maxAttr = item.max !== undefined ? ` data-setting-max="${esc(item.max)}"` : '';
  const baseAttrs = `id="${esc(controlId)}" data-setting-path="${esc(item.path)}" data-setting-type="${esc(item.type)}"${minAttr}${maxAttr}${disabled}`;
  let control = '';
  if (item.type === 'boolean') {
    control = `<input type="checkbox" ${baseAttrs}${value ? ' checked' : ''}>`;
  } else if (item.type === 'number') {
    control = `<input type="number" ${baseAttrs} inputmode="decimal" value="${esc(preferenceNumberDisplayValue(item, value))}" min="${esc(item.min)}" max="${esc(item.max)}" step="${esc(item.step || 1)}">`;
  } else if (item.type === 'range') {
    const rangeValue = preferenceNumberDisplayValue(item, value);
    control = `<input type="range" ${baseAttrs} value="${esc(rangeValue)}" min="${esc(item.min)}" max="${esc(item.max)}" step="${esc(item.step || 1)}"><output class="preferences-range-value" for="${esc(controlId)}">${esc(rangeValue)}</output>`;
  } else if (item.type === 'select') {
    control = `<select ${baseAttrs}>${preferenceSelectOptionsHtml(item, value)}</select>`;
  } else if (item.type === 'radio') {
    // #260: plain radio-button group (replaced the macOS-style theme-cards). One input + label per
    // choice; each input carries data-setting-path so the shared change handler -> savePreferenceControl
    // persists it (and live-applies appearance.theme). The current value is checked.
    const choices = item.choices || [];
    const groupHasSwatches = choices.some(choice => Array.isArray(choice?.swatches));
    const radios = choices.map(choice => {
      const choiceValue = String(preferenceChoiceValue(choice));
      const selected = String(value) === choiceValue;
      const radioId = `${controlId}-${choiceValue.replace(/[^A-Za-z0-9_-]+/g, '-')}`;
      const swatches = Array.isArray(choice?.swatches)
        ? `<span class="preferences-radio-swatches${choice.joinedSwatches ? ' joined' : ''}" aria-hidden="true">${choice.swatches.map(color => `<span class="preferences-radio-swatch" style="--preferences-radio-swatch:${esc(color)}"></span>`).join('')}</span>`
        : '';
      return `<label class="preferences-radio${swatches ? ' has-swatches' : ''}" for="${esc(radioId)}">
        <input type="radio" id="${esc(radioId)}" name="${esc(controlId)}" value="${esc(choiceValue)}" data-setting-path="${esc(item.path)}" data-setting-type="radio"${selected ? ' checked' : ''}${disabled}>
        ${swatches}${choice.exampleHtml || ''}<span>${esc(preferenceChoiceLabel(choice))}</span>
      </label>`;
    }).join('');
    control = `<div class="preferences-radio-group${groupHasSwatches ? ' has-swatches' : ''}" role="radiogroup" aria-label="${esc(item.label)}">${radios}</div>`;
  } else if (item.type === 'list') {
    const text = Array.isArray(value) ? value.join('\n') : String(value || '');
    const rows = Number.isFinite(Number(item.rows)) ? Math.max(1, Math.min(20, Math.floor(Number(item.rows)))) : 3;
    const maxItems = Number.isFinite(Number(item.maxItems)) ? Math.max(1, Math.floor(Number(item.maxItems))) : 0;
    const autosize = item.autosize ? ' data-setting-autosize="true"' : '';
    const maxItemsAttr = maxItems ? ` data-setting-max-items="${esc(maxItems)}"` : '';
    control = `<textarea ${baseAttrs}${autosize}${maxItemsAttr} rows="${esc(rows)}">${esc(text)}</textarea>`;
  } else if (item.type === 'textarea') {
    control = `<textarea ${baseAttrs} rows="3" data-setting-autosize="true">${esc(String(value || ''))}</textarea>`;
  } else {
    control = `<input type="text" ${baseAttrs} value="${esc(value)}">`;
  }
  const resetDisabled = preferencesReadOnlyVisual || (!item.alwaysEnableReset && JSON.stringify(value) === JSON.stringify(defaultValue)) ? ' disabled' : '';
  const extraControl = item.action === 'open-yolo-rule'
    ? `<button type="button" class="preferences-inline-action" data-action="preferences-yolo-rule-open" data-yolo-rule-open${preferencesReadOnlyVisual ? ' disabled' : ''}>${esc(t('common.open'))}</button>`
    : '';
  const suffix = item.suffix ? `<span class="preferences-setting-suffix">${esc(item.suffix)}</span>` : '';
  const help = item.help ? `<span class="preferences-setting-help">${esc(item.help)}</span>` : '';
  const example = typeof item.exampleHtml === 'function' ? item.exampleHtml(value) : String(item.exampleHtml || '');
  const advisory = preferenceAdvisoryHtml(item, value);
  const rowClass = item.type === 'textarea' || item.wide ? ' preferences-setting-row--wide' : '';
  return `<div class="preferences-setting-row${rowClass}"><label class="preferences-setting-label" for="${esc(controlId)}">${esc(item.label)}${help}${example}</label><span class="preferences-setting-control setting-type-${esc(item.type)}">${control}${suffix}${extraControl}<button type="button" class="preferences-reset" data-action="preferences-setting-reset" data-setting-reset="${esc(item.path)}"${resetDisabled}>${esc(t('common.reset'))}</button></span>${advisory}</div>`;
}

function preferenceItemIsVisible(item, query = '') {
  return preferenceItemMatches(item, query)
    && (item.whenSyncFontSizes === undefined || item.whenSyncFontSizes === boolSetting('appearance.sync_font_sizes', true));
}

function preferenceNumberDisplayValue(item, value) {
  const scale = Number(item.scale) || 1;
  const raw = scale !== 1 ? Number(value) / scale : value;
  const clamped = Number(clampPreferenceNumber(item, raw));
  if (!Number.isFinite(clamped)) return clampPreferenceNumber(item, raw);
  if (Number.isFinite(Number(item.displayDecimals))) return clamped.toFixed(Number(item.displayDecimals));
  return clamped;
}

function uploadRsyncExampleCommand() {
  const host = serverHostname || '<host>';
  const destination = homePath || '~';
  return `rsync -avz <local-path> ${host}:${destination}/`;
}

function preferenceAdvisoryHtml(item, value) {
  if (item.path !== 'uploads.max_bytes' || Number(value) <= uploadRsyncRecommendationBytes) return '';
  const command = uploadRsyncExampleCommand();
  return `<div class="preferences-setting-advisory">
    <span>${esc(t('pref.advisory.upload', {size: formatFileSize(uploadRsyncRecommendationBytes)}))}</span>
    <code>${esc(command)}</code>
    <button type="button" class="preferences-inline-action" data-action="preferences-copy-text" data-copy-text="${esc(command)}">${esc(t('pref.advisory.copyRsync'))}</button>
  </div>`;
}

function preferencesPanelHtml() {
  const query = preferenceSearchNeedle();
  const allSections = preferenceSections();
  setCollapsedPreferenceSections(collapsedPreferenceSections, {sections: allSections, persist: true});
  const sections = allSections
    .filter(section => preferenceSectionMatches(section, query))
    .map(section => {
      const titleMatches = textMatchesPreferenceQuery(section.title, query);
       const visibleItems = section.items.filter(item => preferenceItemIsVisible(item, query) && (titleMatches || preferenceItemMatches(item, query)));
      const collapsed = !query && collapsedPreferenceSections.has(section.id);
      const sectionIntro = section.colorSettingsLink
        ? `<div class="preferences-setting-row preferences-setting-note"><span>${esc(t('pref.colorsSectionHint', {section: '__COLORS_LINK__'})).replace('__COLORS_LINK__', `<a href="#preferences-colors" data-action="preferences-section-open" data-preference-section-target="${esc(PREFERENCE_SECTION_IDS.colors)}">${esc(t('pref.section.colors'))}</a>`)}</span></div>`
        : section.id === PREFERENCE_SECTION_IDS.yolo && (!query || textMatchesPreferenceQuery('yolo rules rule file yaml auto approve approval', query))
        ? preferencesYoloRulesPathHtml()
        : '';
      const rows = `${sectionIntro}${visibleItems.map(item => preferenceControlHtml(item)).join('')}`;
      const count = visibleItems.length;
      return `
        <section class="preferences-section${collapsed ? ' collapsed' : ''}" data-preference-section="${esc(section.id)}">
          <button type="button" class="preferences-section-toggle" data-action="preferences-section-toggle" data-preference-section-toggle="${esc(section.id)}" aria-expanded="${collapsed ? 'false' : 'true'}">
            ${disclosureTriangleHtml(!collapsed, 'preferences-section-caret')}
            <span class="preferences-section-title">${esc(section.title)}</span>
            <span class="preferences-section-count">${count}</span>
          </button>
          <div class="preferences-settings"${collapsed ? ' hidden' : ''}>${rows}</div>
        </section>`;
    }).join('');
  const readonly = readOnlyMode ? `<span class="preferences-readonly">${esc(t('pref.readonly'))}</span>` : '';
  const resetDisabled = readOnlyMode ? ' disabled' : '';
  const resetTitle = preferencesResetConfirmVisible ? t('pref.reset.confirmTitle') : t('pref.reset.title');
  const resetWarning = preferencesResetConfirmVisible
    ? t('pref.reset.confirmWarning')
    : t('pref.reset.warning', {name: fileExplorerLabel()});
  const resetAction = preferencesResetConfirmVisible ? `
      <div class="preferences-reset-confirm">
        <button type="button" class="preferences-reset-continue" data-action="preferences-reset-confirm" data-preferences-reset-confirm${resetDisabled}>${esc(t('pref.reset.continue'))}</button>
        <button type="button" class="preferences-reset-cancel" data-action="preferences-reset-cancel" data-preferences-reset-cancel>${esc(t('common.cancel'))}</button>
      </div>` : `<button type="button" class="preferences-reset-all" data-action="preferences-reset-all" data-preferences-reset-all${resetDisabled}>${esc(t('pref.reset.all'))}</button>`;
  const resetBlock = `
    <div class="preferences-global-reset${preferencesResetConfirmVisible ? ' confirming' : ''}" role="group" aria-label="${esc(t('pref.reset.aria'))}">
      <div>
        <div class="preferences-global-reset-title">${resetTitle}</div>
        <div class="preferences-global-reset-warning">${resetWarning}</div>
      </div>
      ${resetAction}
    </div>`;
  return `
    <div class="preferences-search-row">
      <input type="search" class="preferences-search" data-preferences-search value="${esc(preferencesSearchText)}" placeholder="${esc(t('pref.searchPlaceholder'))}" aria-label="${esc(t('pref.searchPlaceholder'))}">
      <button type="button" class="preferences-search-button" data-action="preferences-search" data-preferences-search-action>${esc(t('common.search'))}</button>
    </div>
    <div class="preferences-path-rows">${preferencesPathRowsHtml()}${readonly}</div>
    <div class="preferences-sections">${sections}</div>
    ${resetBlock}`;
}
function createPreferencesPanel() {
  return createFramedPanel({
    item: prefsItemId,
    className: 'panel preferences-panel',
    frame: {
      headClass: 'preferences-panel-head',
      controlsHtml: virtualPanelInnerControlsHtml(prefsItemId),
      afterHeadHtml: `<div class="pane-info-bar panel-detail-row">
        <div class="pane-info-bar-copy panel-copy">
          <div id="panel-tab-${prefsItemId}" class="panel-session-label"><span class="session-button-dir">${esc(t('common.preferences'))}</span></div>
          <div id="meta-${prefsItemId}" class="pane-info-bar-meta meta">${esc(preferenceStatusText())}</div>
        </div>
        <button type="button" class="panel-detail-close" data-detail-toggle="${esc(prefsItemId)}" title="${esc(t('pane.details.hide'))}" aria-label="${esc(t('pane.details.hide'))}"></button>
      </div>`,
      bodyClass: 'preferences-body',
      bodyHtml: `<div class="preferences-scroll">${preferencesPanelHtml()}</div>`,
    },
    bind: bindPreferencesPanel,
  });
}

function focusPreferencesSearch(panel = null, options = {}) {
  // never steal focus into the search box while a tab is being dragged — focus() during a
  // drag (and the re-render it triggers) aborts the native drag.
  if (dragState.item != null) return false;
  return focusPanelSearchInput(panel, '[data-preferences-search]', {panelSelector: '.preferences-panel', ...options});
}

function preferencesScrollIsActive(now = Date.now()) {
  return Number(now) < preferencesScrollActiveUntil;
}

function schedulePreferencesScrollFlush() {
  if (preferencesScrollFlushTimer) clearTimeout(preferencesScrollFlushTimer);
  preferencesScrollFlushTimer = setTimeout(() => {
    preferencesScrollFlushTimer = null;
    if (!pendingPreferencesRender) return;
    if (preferencesScrollIsActive()) {
      schedulePreferencesScrollFlush();
      return;
    }
    pendingPreferencesRender = false;
    renderPreferencesPanels();
  }, preferencesScrollRenderDeferMs);
}

function notePreferencesScrollActivity(now = Date.now()) {
  preferencesScrollActiveUntil = Math.max(preferencesScrollActiveUntil, Number(now) + preferencesScrollRenderDeferMs);
  schedulePreferencesScrollFlush();
}

function renderPreferencesPanels(options = {}) {
  // defer Preferences re-render while a tab drag is in flight; rebuilding the dragged tab
  // node aborts the native HTML5 drag.
  if (dragState.item != null) { pendingPreferencesRender = true; return; }
  scheduleDeferredSettingsMetadataRefresh();
  if (options.force !== true && preferencesScrollIsActive()) {
    pendingPreferencesRender = true;
    schedulePreferencesScrollFlush();
    return;
  }
  for (const panel of document.querySelectorAll('.preferences-panel')) {
    const body = panel.querySelector('.preferences-body');
    const meta = panel.querySelector(`#meta-${cssEscape(prefsItemId)}`);
    if (meta) meta.textContent = preferenceStatusText();
    if (body) {
      const activeControl = activePreferenceControl(panel);
      const shouldKeepDom = activeControl && options.force !== true;
      // the scroller is the inner .preferences-scroll, not the overlay-root body.
      const scroller = () => body.querySelector('.preferences-scroll') || body;
      if (shouldKeepDom) {
        const pathRows = body.querySelector('.preferences-path-rows');
        if (pathRows) {
          pathRows.innerHTML = `${preferencesPathRowsHtml()}${readOnlyMode ? `<span class="preferences-readonly">${esc(t('pref.readonly'))}</span>` : ''}`;
          normalizeAppOwnedControls(pathRows);
        }
      } else {
        reconcilePanelBody({
          body,
          html: `${panelToastStackHtml(prefsItemId)}<div class="preferences-scroll">${preferencesPanelHtml()}</div>`,
          anchors: options.focusSearch === true ? [] : [elementScrollAnchor('.preferences-scroll', true)],
        });
      }
    }
    bindPreferencesPanel(panel);
    autosizePreferenceTextareas(panel);
    if (options.focusSearch) focusPreferencesSearch(panel);
  }
}

function autosizePreferenceTextarea(textarea) {
  if (!textarea || textarea.dataset.settingAutosize !== 'true') return;
  const maxRows = Number(textarea.dataset.settingMaxItems || textarea.getAttribute('rows') || 0);
  let maxHeight = Number.POSITIVE_INFINITY;
  if (Number.isFinite(maxRows) && maxRows > 0) {
    const style = window.getComputedStyle?.(textarea);
    const lineHeight = Number.parseFloat(style?.lineHeight || '');
    const paddingTop = Number.parseFloat(style?.paddingTop || '0') || 0;
    const paddingBottom = Number.parseFloat(style?.paddingBottom || '0') || 0;
    const borderTop = Number.parseFloat(style?.borderTopWidth || '0') || 0;
    const borderBottom = Number.parseFloat(style?.borderBottomWidth || '0') || 0;
    if (Number.isFinite(lineHeight) && lineHeight > 0) {
      maxHeight = Math.ceil((lineHeight * maxRows) + paddingTop + paddingBottom + borderTop + borderBottom);
    }
  }
  conversationAutosizeTextarea(textarea, maxHeight);
}

function clampPreferenceListControl(control) {
  const maxItems = Number(control?.dataset?.settingMaxItems || 0);
  if (!Number.isFinite(maxItems) || maxItems <= 0) return;
  const lines = String(control.value || '').split('\n');
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (line.trim()) {
      if (used >= maxItems) continue;
      used += 1;
    }
    kept.push(line);
  }
  const next = kept.join('\n');
  if (next !== control.value) control.value = next;
}

function autosizePreferenceTextareas(root) {
  root.querySelectorAll?.('textarea[data-setting-autosize="true"]').forEach(autosizePreferenceTextarea);
}

function setPreferencesSearchState(value) {
  preferencesSearchText = value || '';
  preferencesResetConfirmVisible = false;
}

function bindPreferencesPanel(panel) {
  if (!panel) return null;
  return bindOnce(panel, 'preferences-panel', () => {
    const scope = createLifecycleScope();
    scope.ownEvent('input', panel, 'input', event => {
    const search = event.target.closest('[data-preferences-search]');
    if (search && panel.contains(search)) {
      setPreferencesSearchState(search.value);
      renderPreferencesPanels({force: true, focusSearch: true});
      return;
    }
    const control = event.target.closest('[data-setting-path]');
    if (!control || !panel.contains(control)) return;
    if (control.dataset.settingAutosize === 'true') {
      if (control.dataset.settingType === 'list') clampPreferenceListControl(control);
      autosizePreferenceTextarea(control);
    }
    if (control.dataset.settingType === 'number') {
      validatePreferenceNumberControl(control);
      return;
    }
    if (control.dataset.settingType === 'range') {
      const value = valueFromPreferenceControl(control);
      const output = control.parentElement?.querySelector('.preferences-range-value');
      if (output) output.textContent = String(control.value);
      if (control.dataset.settingPath === 'appearance.inactive_pane_dim_opacity') applyInactivePaneOpacity(value);
      if (control.dataset.settingPath === 'appearance.pane_ring_opacity') applyPaneRingOpacity(value);
    }
  });
    scope.ownEvent('change', panel, 'change', event => {
    const delivery = event.target.closest('[data-notification-delivery]');
    if (delivery && panel.contains(delivery)) {
      setNotificationDelivery(delivery.dataset.notificationDelivery, delivery.checked);
      renderPreferencesPanels({force: true});
      return;
    }
    const control = event.target.closest('[data-setting-path]');
    if (!control || !panel.contains(control)) return;
    savePreferenceControl(control);
  });
    scope.ownEvent('wheel', panel, 'wheel', event => {
    if (event.target.closest?.('.preferences-scroll')) notePreferencesScrollActivity();
  }, {passive: true});
    scope.ownEvent('touchmove', panel, 'touchmove', event => {
    if (event.target.closest?.('.preferences-scroll')) notePreferencesScrollActivity();
  }, {passive: true});
    scope.ownEvent('scroll', panel, 'scroll', event => {
    if (event.target?.classList?.contains('preferences-scroll')) notePreferencesScrollActivity();
  }, true);
    scope.ownEvent('focusout', panel, 'focusout', () => {
    setTimeout(() => {
      if (!activePreferenceControl(panel)) renderPreferencesPanels();
    }, 0);
  });
    const disposeActions = bindActionDispatcher(panel, {
    'preferences-search': () => {
      setPreferencesSearchState(preferencesSearchText);
      renderPreferencesPanels({force: true});
      focusPreferencesSearch(panel);
    },
    'preferences-reset-all': () => {
      preferencesResetConfirmVisible = true;
      renderPreferencesPanels({force: true});
      setTimeout(() => {
        const confirm = document.querySelector('[data-preferences-reset-confirm]');
        confirm?.scrollIntoView?.({block: 'nearest', inline: 'nearest'});
        confirm?.focus?.();
      }, 0);
    },
    'preferences-reset-confirm': () => {
      setPreferencesSearchState(preferencesSearchText);
      resetAllPreferences();
    },
    'preferences-reset-cancel': () => {
      setPreferencesSearchState(preferencesSearchText);
      renderPreferencesPanels({force: true});
    },
    'preferences-copy-text': (_event, target) => {
      void copyTextWithFeedback(target.dataset.copyText || '', {button: target, statusText: t('status.copiedText')});
    },
    'preferences-yolo-rule-open': () => {
      setPreferencesSearchState(preferencesSearchText);
      openYoloRuleFile();
    },
    'preferences-section-open': (event, target) => {
      event.preventDefault();
      const sectionId = target.dataset.preferenceSectionTarget;
      setPreferencesSearchState('');
      collapsedPreferenceSections.delete(sectionId);
      writeStoredCollapsedPreferenceSections();
      renderPreferencesPanels({force: true});
      const heading = panel.querySelector(`[data-preference-section="${sectionId}"] .preferences-section-toggle`);
      heading?.focus({preventScroll: true});
      heading?.scrollIntoView({block: 'start'});
    },
    'preferences-section-toggle': (_event, sectionToggle) => {
      setPreferencesSearchState(preferencesSearchText);
      const sectionId = sectionToggle.dataset.preferenceSectionToggle || '';
      if (collapsedPreferenceSections.has(sectionId)) collapsedPreferenceSections.delete(sectionId);
      else collapsedPreferenceSections.add(sectionId);
      writeStoredCollapsedPreferenceSections();
      const section = sectionToggle.closest('[data-preference-section]');
      const collapsed = collapsedPreferenceSections.has(sectionId);
      if (section) {
        section.classList.toggle(CLS.collapsed, collapsed);
        sectionToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        setDisclosureTriangleElement(sectionToggle.querySelector('.preferences-section-caret'), !collapsed);
        const settings = section.querySelector('.preferences-settings');
        if (settings) settings.hidden = collapsed;
      } else {
        renderPreferencesPanels({force: true});
      }
    },
    'preferences-setting-reset': (_event, target) => resetPreference(target.dataset.settingReset || ''),
    });
    scope.replace('actions', disposeActions, dispose => dispose?.());
    return () => scope.dispose('preferences-panel-unbound');
  });
}
