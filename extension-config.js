const $ = (id) => document.getElementById(id);
const PRESETS = {
  ember: { background: '#0e0e10', surface: '#131316', raised: '#1b1b20', text: '#f4f4f5', muted: '#a8a8b3', accent: '#ff4d3d' },
  twitch: { background: '#0e0e10', surface: '#15121c', raised: '#211b2c', text: '#f5f0ff', muted: '#b7acc9', accent: '#9147ff' },
  ocean: { background: '#071217', surface: '#0d1d24', raised: '#152b35', text: '#e9f8fc', muted: '#a5c1cb', accent: '#24a8d8' },
  light: { background: '#f5f5f8', surface: '#ffffff', raised: '#ececf1', text: '#202027', muted: '#656573', accent: '#db4034' },
};
const DEFAULTS = {
  theme: 'ember', colors: { ...PRESETS.ember }, fontScale: 100, density: 100, roundness: 12,
  showHeader: true, showSummary: true, showPodium: true, showAvatars: true,
  showFollowers: true, showMessages: true, showFooter: true,
};
let twitchReady = false;
let viewerRole = '';

function showStatus(message, error = false) {
  $('configStatus').textContent = message;
  $('configStatus').classList.toggle('error', error);
}

function validColor(value, fallback) {
  return /^#[\da-f]{6}$/i.test(value || '') ? value.toLowerCase() : fallback;
}

function cleanSettings(input = {}) {
  const theme = Object.hasOwn(PRESETS, input.theme) ? input.theme : 'ember';
  const base = PRESETS[theme];
  const oldAccent = input.accent || '';
  const colors = {};
  for (const key of Object.keys(base)) colors[key] = validColor(input.colors?.[key], key === 'accent' ? validColor(oldAccent, base[key]) : base[key]);
  const bounded = (value, min, max, fallback) => Math.max(min, Math.min(max, Number.isFinite(Number(value)) ? Number(value) : fallback));
  return {
    theme, colors,
    fontScale: bounded(input.fontScale, 85, 125, DEFAULTS.fontScale),
    density: bounded(input.density, 70, 140, DEFAULTS.density),
    roundness: bounded(input.roundness, 0, 24, DEFAULTS.roundness),
    showHeader: input.showHeader !== false,
    showSummary: input.showSummary !== false,
    showPodium: input.showPodium !== false,
    showAvatars: input.showAvatars !== false,
    showFollowers: input.showFollowers !== false,
    showMessages: input.showMessages !== false,
    showFooter: input.showFooter !== false,
  };
}

function paint(input) {
  const settings = cleanSettings(input);
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.style.setProperty('--page-bg', settings.colors.background);
  root.style.setProperty('--surface', settings.colors.surface);
  root.style.setProperty('--surface-raised', settings.colors.raised);
  root.style.setProperty('--text', settings.colors.text);
  root.style.setProperty('--muted', settings.colors.muted);
  root.style.setProperty('--accent', settings.colors.accent);
  root.style.setProperty('--accent-text', settings.colors.accent);
  root.style.setProperty('--accent-soft', `${settings.colors.accent}26`);
  root.style.setProperty('--custom-font-size', `${14 * settings.fontScale / 100}px`);
  root.style.setProperty('--spacing-scale', String(settings.density / 100));
  root.style.setProperty('--panel-radius', `${settings.roundness}px`);

  const fields = {
    backgroundColor: settings.colors.background, surfaceColor: settings.colors.surface,
    raisedColor: settings.colors.raised, textColor: settings.colors.text,
    mutedColor: settings.colors.muted, accentColor: settings.colors.accent,
  };
  for (const [id, value] of Object.entries(fields)) $(id).value = value;
  $('themeSelect').value = settings.theme;
  $('fontScale').value = String(settings.fontScale);
  $('fontScaleValue').value = `${settings.fontScale}%`;
  $('density').value = String(settings.density);
  $('densityValue').value = `${settings.density}%`;
  $('roundness').value = String(settings.roundness);
  $('roundnessValue').value = `${settings.roundness} px`;
  for (const key of ['showHeader', 'showSummary', 'showPodium', 'showAvatars', 'showFollowers', 'showMessages', 'showFooter']) $(key).checked = settings[key];
}

function readForm() {
  return cleanSettings({
    theme: $('themeSelect').value,
    colors: {
      background: $('backgroundColor').value, surface: $('surfaceColor').value,
      raised: $('raisedColor').value, text: $('textColor').value,
      muted: $('mutedColor').value, accent: $('accentColor').value,
    },
    fontScale: Number($('fontScale').value), density: Number($('density').value), roundness: Number($('roundness').value),
    showHeader: $('showHeader').checked, showSummary: $('showSummary').checked,
    showPodium: $('showPodium').checked, showAvatars: $('showAvatars').checked,
    showFollowers: $('showFollowers').checked, showMessages: $('showMessages').checked, showFooter: $('showFooter').checked,
  });
}

function setControlsEnabled(enabled) {
  $('saveSettings').disabled = !enabled;
  $('resetSettings').disabled = !enabled;
}

function saveSettings(settings) {
  if (!twitchReady || viewerRole !== 'broadcaster') {
    showStatus('Откройте настройки под аккаунтом владельца канала.', true);
    return false;
  }
  const api = window.Twitch?.ext?.configuration;
  if (!api?.set) {
    showStatus('Twitch не разрешил сохранить настройки. Обновите страницу и попробуйте снова.', true);
    return false;
  }
  api.set('broadcaster', '1', JSON.stringify(cleanSettings(settings)));
  showStatus('Настройки сохранены для канала. Перезагрузите панель Twitch, чтобы увидеть изменения.');
  return true;
}

function preview() { paint(readForm()); }
for (const id of ['backgroundColor', 'surfaceColor', 'raisedColor', 'textColor', 'mutedColor', 'accentColor', 'fontScale', 'density', 'roundness', 'showHeader', 'showSummary', 'showPodium', 'showAvatars', 'showFollowers', 'showMessages', 'showFooter']) {
  $(id).addEventListener('input', preview);
  $(id).addEventListener('change', preview);
}
$('themeSelect').addEventListener('change', () => {
  const preset = PRESETS[$('themeSelect').value] || PRESETS.ember;
  for (const [key, id] of Object.entries({ background: 'backgroundColor', surface: 'surfaceColor', raised: 'raisedColor', text: 'textColor', muted: 'mutedColor', accent: 'accentColor' })) $(id).value = preset[key];
  preview();
});
$('settingsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveSettings(readForm());
});
$('resetSettings').addEventListener('click', () => {
  paint(DEFAULTS);
  saveSettings(DEFAULTS);
});

if (window.Twitch?.ext) {
  window.Twitch.ext.onContext(() => {
    viewerRole = String(window.Twitch.ext.viewer?.role || '').toLowerCase();
    setControlsEnabled(twitchReady && viewerRole === 'broadcaster');
  });
  window.Twitch.ext.onAuthorized(() => {
    twitchReady = true;
    viewerRole = String(window.Twitch.ext.viewer?.role || viewerRole).toLowerCase();
    setControlsEnabled(viewerRole === 'broadcaster');
    showStatus(viewerRole === 'broadcaster' ? 'Вы вошли как владелец канала.' : 'Настройки может менять только владелец канала.', viewerRole !== 'broadcaster');
  });
  window.Twitch.ext.configuration?.onChanged(() => {
    const saved = window.Twitch.ext.configuration.broadcaster;
    if (!saved?.content) { paint(DEFAULTS); return; }
    try { paint(JSON.parse(saved.content)); }
    catch { paint(DEFAULTS); }
  });
} else {
  paint(DEFAULTS);
  setControlsEnabled(true);
  showStatus('Предпросмотр настроек. Сохранение доступно внутри Twitch.', false);
}
