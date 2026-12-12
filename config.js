const $ = (id) => document.getElementById(id);
const DEFAULTS = { theme: 'ember', accent: '' };
let twitchReady = false;
let viewerRole = '';

function showStatus(message, error = false) {
  $('configStatus').textContent = message;
  $('configStatus').classList.toggle('error', error);
}

function cleanSettings(input = {}) {
  const themes = ['ember', 'twitch', 'ocean', 'light'];
  return {
    theme: themes.includes(input.theme) ? input.theme : DEFAULTS.theme,
    accent: /^#[\da-f]{6}$/i.test(input.accent || '') ? input.accent : '',
  };
}

function paint(settings) {
  const value = cleanSettings(settings);
  document.documentElement.dataset.theme = value.theme;
  if (value.accent) {
    document.documentElement.style.setProperty('--accent', value.accent);
    document.documentElement.style.setProperty('--accent-text', value.accent);
    document.documentElement.style.setProperty('--accent-soft', `${value.accent}26`);
  } else {
    document.documentElement.style.removeProperty('--accent');
    document.documentElement.style.removeProperty('--accent-text');
    document.documentElement.style.removeProperty('--accent-soft');
  }
}

function readForm() {
  return cleanSettings({ theme: $('themeSelect').value, accent: $('accentColor').value.toLowerCase() });
}

function updateForm(settings) {
  const value = cleanSettings(settings);
  $('themeSelect').value = value.theme;
  $('accentColor').value = value.accent || '#ff4d3d';
  paint(value);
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

$('themeSelect').addEventListener('change', () => paint(readForm()));
$('accentColor').addEventListener('input', () => paint(readForm()));
$('settingsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveSettings(readForm());
});
$('resetSettings').addEventListener('click', () => {
  updateForm(DEFAULTS);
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
    if (!saved?.content) {
      updateForm(DEFAULTS);
      return;
    }
    try { updateForm(JSON.parse(saved.content)); }
    catch { updateForm(DEFAULTS); }
  });
} else {
  setControlsEnabled(true);
  showStatus('Предпросмотр настроек. Сохранение доступно внутри Twitch.', false);
}
