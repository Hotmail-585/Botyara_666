import { config } from './config.js';
import { initApi, currentSession, ref, get, update } from './fb.js';
import { LIMITS, CMD_CD, ALIASES_MAX, validateCommandName, validateMessageText, validateCmdOptions, parseAliasList, validateInterval } from './validation.js';

const $ = (id) => document.getElementById(id);
const DEFAULTS = { theme: 'ember', accent: '' };
let twitchReady = false;
let viewerRole = '';
let importPreview = null;
let importChannel = null;

initApi([config.apiUrl, ...(config.apiUrls || [])]);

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

function wizeRows(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).map(([name, row]) => typeof row === 'string' ? { name, text: row } : { name, ...(row || {}) });
}

function wizeField(row, names) {
  for (const name of names) if (row && row[name] !== undefined && row[name] !== null) return row[name];
  return '';
}

function wizeText(value) {
  return String(value || '').replace(/\$\(\s*nick\s*\)/gi, '{user}').replace(/\$arg\(\s*1\s*\)/gi, '{touser}').replace(/\$\(\s*channel\s*\)/gi, '{channel}');
}

function wizePermission(value) {
  const v = String(value || 'all').trim().toLowerCase();
  if (!v || /^(all|viewer|user|everyone|public|0)$/.test(v)) return 'all';
  if (/^(vip|vip\+|subscriber|subscriber\+|sub|sub\+)$/.test(v)) return v.startsWith('vip') ? 'vip' : 'sub';
  if (/^(mod|moderator|moderators)$/.test(v)) return 'mod';
  return null;
}

async function loadImportChannel() {
  const session = currentSession();
  if (!session?.login) {
    $('wizeAuthStatus').textContent = 'Чтобы применить импорт, сначала войдите в кабинет бота в этой вкладке браузера.';
    $('wizeLoginLink').hidden = false;
    return null;
  }
  try {
    const snapshot = await get(ref(null, `channels/${session.login}`));
    const channel = snapshot.val();
    if (!channel || typeof channel !== 'object') throw new Error('channel_missing');
    importChannel = { login: session.login, data: channel };
    $('wizeAuthStatus').textContent = `Подключён канал ${session.login}.`;
    $('wizeLoginLink').hidden = true;
    return importChannel;
  } catch {
    importChannel = null;
    $('wizeAuthStatus').textContent = 'Не удалось прочитать настройки канала. Войдите в кабинет Twitch как владелец канала и вернитесь сюда.';
    $('wizeLoginLink').hidden = false;
    return null;
  }
}

function prepareWizeSettings(raw, channel) {
  const root = raw?.settings && typeof raw.settings === 'object' ? raw.settings : raw;
  const commandData = root?.commands ?? root?.custom_commands ?? root?.customCommands;
  const timerData = root?.timers ?? root?.announces ?? root?.auto_messages ?? root?.autoMessages;
  const issues = [];
  const commands = [];
  if (commandData === undefined && timerData === undefined) return { commands, timers: [], issues: ['В JSON не найдены разделы commands и timers.'] };
  const existingCommands = channel.commands && typeof channel.commands === 'object' ? channel.commands : {};
  const existingAliases = channel.aliases && typeof channel.aliases === 'object' ? channel.aliases : {};
  const claimed = new Set([...Object.keys(existingCommands), ...Object.keys(existingAliases)]);
  let aliasesTotal = Object.keys(existingAliases).length;
  let operationCount = 0;
  for (const row of wizeRows(commandData)) {
    const rawName = wizeField(row, ['name', 'command', 'cmd', 'trigger', 'command_name']);
    const nameResult = validateCommandName(rawName);
    if (!nameResult.ok) { issues.push(`Команда «${rawName || '?'}»: ${nameResult.error}`); continue; }
    const name = nameResult.value;
    if (claimed.has(name)) { issues.push(`${name}: такая команда или алиас уже есть, пропущено.`); continue; }
    const text = wizeText(wizeField(row, ['text', 'response', 'message', 'content', 'value', 'command_text']));
    if (/\$\([^)]+\)|\$arg\([^)]*\)|\$twitch\([^)]*\)|#viewer_name#/i.test(text)) { issues.push(`${name}: переменные WizeBot нужно заменить вручную; команда пропущена.`); continue; }
    const validText = validateMessageText(text);
    if (!validText.ok) { issues.push(`${name}: ${validText.error}`); continue; }
    const permission = wizePermission(wizeField(row, ['permission', 'perm', 'role', 'access']));
    if (permission === null) { issues.push(`${name}: право доступа нельзя точно перенести.`); continue; }
    const cdRaw = wizeField(row, ['cooldown', 'global_cooldown', 'globalCooldown', 'cooldown_global', 'cd']);
    const cdNumber = cdRaw === '' ? '' : Number(cdRaw);
    const cd = cdRaw === '' || !Number.isFinite(cdNumber) ? (cdRaw === '' ? '' : 'invalid') : String(Math.max(0, Math.floor(cdNumber)));
    const options = validateCmdOptions(permission, cd);
    if (!options.ok) { issues.push(`${name}: ${options.error}`); continue; }
    const aliasesRaw = wizeField(row, ['aliases', 'alias']);
    const parsedAliases = parseAliasList(Array.isArray(aliasesRaw) ? aliasesRaw.join(' ') : aliasesRaw, name);
    if (!parsedAliases.ok) { issues.push(`${name}: ${parsedAliases.error}`); continue; }
    const aliases = [];
    for (const alias of parsedAliases.value) {
      if (claimed.has(alias)) issues.push(`${name}: алиас ${alias} занят и пропущен.`);
      else if (aliasesTotal + aliases.length >= ALIASES_MAX) issues.push(`${name}: превышен общий лимит алиасов.`);
      else aliases.push(alias);
    }
    if (operationCount + 2 + aliases.length > 50) { issues.push('Достигнут предел размера импорта; оставшиеся команды пропущены.'); break; }
    claimed.add(name); aliases.forEach((alias) => claimed.add(alias));
    aliasesTotal += aliases.length;
    operationCount += 2 + aliases.length;
    commands.push({ name, text: validText.value, perm: options.value.perm, cd: options.value.cd, aliases });
  }
  const currentTimers = Object.values(channel.timers || {});
  const timers = [];
  const timerSource = Array.isArray(timerData) ? timerData : Object.values(timerData || {});
  for (const item of timerSource) {
    const valid = validateMessageText(typeof item === 'string' ? item : wizeField(item, ['text', 'message', 'content', 'announce']));
    if (!valid.ok) { issues.push(`Авто-сообщение: ${valid.error}`); continue; }
    if (currentTimers.includes(valid.value) || timers.includes(valid.value)) { issues.push('Повторяющееся авто-сообщение пропущено.'); continue; }
    if (currentTimers.length + timers.length >= LIMITS.timersMax) { issues.push(`Достигнут лимит в ${LIMITS.timersMax} авто-сообщений; остаток пропущен.`); break; }
    timers.push(valid.value);
  }
  let interval = null;
  const intervalRaw = wizeField(root, ['timerInterval', 'timer_interval', 'announce_interval', 'interval']);
  if (intervalRaw !== '') {
    const parsed = validateInterval(String(intervalRaw));
    if (parsed.ok) interval = parsed.value;
    else issues.push(`Интервал авто-сообщений не перенесён: ${parsed.error}`);
  }
  return { commands, timers, interval, issues };
}

function showWizePreview(preview) {
  const list = $('wizePreview');
  list.replaceChildren();
  const add = (text, issue = false) => {
    const item = document.createElement('li');
    item.textContent = text;
    if (issue) item.className = 'issue';
    list.append(item);
  };
  preview.commands.forEach((command) => add(`Команда ${command.name}: ${command.text}`));
  preview.timers.forEach((timer) => add(`Авто-сообщение: ${timer}`));
  preview.issues.forEach((issue) => add(`Пропуск/проверьте: ${issue}`, true));
  list.hidden = list.childElementCount === 0;
  const total = preview.commands.length + preview.timers.length;
  $('wizeImportStatus').textContent = `Будет добавлено команд: ${preview.commands.length}, авто-сообщений: ${preview.timers.length}. Замечаний: ${preview.issues.length}.`;
  $('wizeApply').disabled = !importChannel || (!total && !preview.interval);
}

async function previewWizeSettings() {
  $('wizeApply').disabled = true;
  const channel = await loadImportChannel();
  if (!channel) return;
  try {
    const file = $('wizeFile').files?.[0];
    const source = file ? await file.text() : $('wizeJson').value;
    importPreview = prepareWizeSettings(JSON.parse(source), channel.data);
    showWizePreview(importPreview);
  } catch {
    importPreview = null;
    $('wizeImportStatus').textContent = 'Не удалось прочитать JSON. Проверьте файл или вставленный текст.';
  }
}

function downloadWizeTemplate() {
  const data = { commands: [{ name: '!discord', text: 'Наш Discord: {user}', aliases: ['!ds'], permission: 'all', cooldown: 10 }], timers: ['Не забудьте подписаться!'] };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'botyara-settings-template.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function applyWizeSettings() {
  if (!importPreview || !importChannel) return;
  const data = importChannel.data;
  const changes = {};
  for (const command of importPreview.commands) {
    changes[`commands/${command.name}`] = command.text;
    changes[`cmdOpts/${command.name}`] = command.perm === 'all' && command.cd === CMD_CD.def ? null : { perm: command.perm, cd: command.cd };
    command.aliases.forEach((alias) => { changes[`aliases/${alias}`] = command.name; });
  }
  if (importPreview.timers.length) {
    const timers = [...Object.values(data.timers || {}), ...importPreview.timers];
    changes.timers = Object.fromEntries(timers.map((text, index) => [String(index), text]));
  }
  if (importPreview.interval) changes.timerInterval = importPreview.interval;
  $('wizeApply').disabled = true;
  try {
    await update(ref(null, `channels/${importChannel.login}`), changes);
    $('wizeImportStatus').textContent = `Импортировано команд: ${importPreview.commands.length}, авто-сообщений: ${importPreview.timers.length}.`;
    importPreview = null;
    $('wizePreview').replaceChildren();
    $('wizePreview').hidden = true;
  } catch {
    $('wizeImportStatus').textContent = 'Не удалось сохранить импорт. Проверьте вход в кабинет бота и повторите попытку.';
    $('wizeApply').disabled = false;
  }
}

$('wizeTemplate').addEventListener('click', downloadWizeTemplate);
$('wizePreviewButton').addEventListener('click', previewWizeSettings);
$('wizeFile').addEventListener('change', previewWizeSettings);
$('wizeApply').addEventListener('click', applyWizeSettings);
$('wizeJson').addEventListener('input', () => { importPreview = null; $('wizeApply').disabled = true; $('wizePreview').hidden = true; });
loadImportChannel();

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
