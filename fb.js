// Клиент API бота. Заменяет Firebase: тот же стиль вызовов (ref, onValue, set, update, runTransaction),
// но данные приходят с сервера бота по WebSocket (а если WebSocket не работает, по SSE).
// Вход: токен Twitch меняется на сессию бота, сессия хранится в localStorage.

const SESSION_KEY = 'bot_session';

const BASE_KEY = 'bot_api_base';
let apiUrl = '';
let bases = [];               // все известные адреса бота (основной и запасные через прокси)
let baseFails = 0;
let probed = false;           // уже выбирали рабочий адрес из нескольких
let probing = false;
let session = null;           // { session, uid, login, exp }
let playerKey = '';           // ключ плеера (ссылка для OBS): даёт доступ к musicPlayer/{ключ} без входа
let ws = null;                // активный транспорт: { send(msg), close() }
let state = 'idle';           // idle | connecting | open
let everOpened = false;
let wsFails = 0;
let useSse = false;
let backoff = 1000;
let reconnectTimer = null;
let serverOffset = 0;
let seq = 0;
const subs = new Map();       // id -> { path, cb, errCb, offset }
const pending = new Map();    // rid -> { resolve, reject, timer }
const openWaiters = [];
const authListeners = new Set();

function storeGet() { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; } }
function storeSet(v) { try { if (v) localStorage.setItem(SESSION_KEY, JSON.stringify(v)); else localStorage.removeItem(SESSION_KEY); } catch { /* не страшно */ } }

function apiError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

function nextId(p) { seq += 1; return `${p}${seq}`; }

// ---------- Транспорты ----------
function openWebSocket(onMsg, onOpen, onClose) {
  const url = apiUrl.replace(/^http/, 'ws');
  const sock = new WebSocket(url);
  let opened = false;
  sock.onopen = () => { opened = true; onOpen(); };
  sock.onmessage = (ev) => { try { onMsg(JSON.parse(ev.data)); } catch { /* */ } };
  sock.onclose = () => onClose(opened);
  sock.onerror = () => { /* onclose придёт следом */ };
  return { send: (m) => { if (sock.readyState === 1) sock.send(JSON.stringify(m)); }, close: () => { try { sock.close(); } catch { /* */ } } };
}

function openSse(onMsg, onOpen, onClose) {
  const base = apiUrl;
  const cid = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const es = new EventSource(`${base}/events?cid=${cid}`);
  let opened = false;
  es.onopen = () => { opened = true; onOpen(); };
  es.onmessage = (ev) => { try { onMsg(JSON.parse(ev.data)); } catch { /* */ } };
  es.onerror = () => { try { es.close(); } catch { /* */ } onClose(opened); };
  return {
    send: (m) => { fetch(`${base}/rpc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cid, msg: m }) }).catch(() => {}); },
    close: () => { try { es.close(); } catch { /* */ } },
  };
}

// ---------- Соединение ----------
function connect() {
  if (state !== 'idle' || !apiUrl || probing) return;
  if (bases.length > 1 && !probed) {
    // Адресов несколько: сначала быстро выбираем тот, что отвечает (страницы OBS не читают настройки сами)
    probed = true;
    probing = true;
    getPublicConfig().catch(() => {}).then(() => { probing = false; connect(); });
    return;
  }
  state = 'connecting';
  const opener = useSse ? openSse : openWebSocket;
  let transport = null;
  const handle = (m) => onServer(m);
  transport = opener(handle, () => {
    ws = transport;
    state = 'open';
    everOpened = true;
    wsFails = 0;
    baseFails = 0;
    backoff = 1000;
    if (session) ws.send({ t: 'auth', token: session.session });
    if (playerKey) ws.send({ t: 'key', key: playerKey });
    for (const [id, s] of subs) ws.send({ t: 'sub', id, path: s.path });
    for (const w of openWaiters.splice(0)) w();
  }, (wasOpen) => {
    if (ws === transport || state === 'connecting') {
      ws = null;
      state = 'idle';
    }
    for (const [rid, p] of pending) { clearTimeout(p.timer); p.reject(apiError('unavailable', 'Нет связи с сервером')); pending.delete(rid); }
    if (!wasOpen && !everOpened && !useSse) {
      wsFails += 1;
      if (wsFails >= 2) { useSse = true; wsFails = 0; }
    }
    if (!wasOpen) {
      // Адрес не отвечает несколько раз подряд: пробуем следующий запасной
      baseFails += 1;
      if (bases.length > 1 && baseFails >= 3) { nextBase(); baseFails = 0; wsFails = 0; useSse = false; }
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 20000);
  });
}

function waitOpen(ms = 8000) {
  if (state === 'open') return Promise.resolve();
  connect();
  return new Promise((resolve, reject) => {
    const w = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { const i = openWaiters.indexOf(w); if (i >= 0) openWaiters.splice(i, 1); reject(apiError('unavailable', 'Нет связи с сервером')); }, ms);
    openWaiters.push(w);
  });
}

function onServer(m) {
  switch (m.t) {
    case 'hello': serverOffset = Number(m.now) - Date.now(); for (const s of subs.values()) if (s.path === '.info/serverTimeOffset') s.cb({ val: () => serverOffset }); break;
    case 'authed': break;
    case 'autherr':
      if (session) { session = null; storeSet(null); for (const f of authListeners) f(null); }
      break;
    case 'val': {
      const s = subs.get(m.id);
      if (s) {
        // Ошибка в обработчике больше не глушится молча: она видна в консоли (F12)
        try { s.cb({ val: () => (m.value === undefined ? null : m.value), exists: () => m.value != null }); }
        catch (e) { console.error('Ошибка обработки данных', s.path, e); }
      }
      break;
    }
    case 'err': { const s = subs.get(m.id); if (s) { subs.delete(m.id); if (s.errCb) s.errCb(apiError(m.code || 'error')); } break; }
    case 'ok': case 'fail': {
      const p = pending.get(m.rid);
      if (!p) break;
      pending.delete(m.rid);
      clearTimeout(p.timer);
      if (m.t === 'ok') p.resolve(m); else p.reject(apiError(m.code || 'error', m.message));
      break;
    }
    default:
  }
}

async function request(msg) {
  await waitOpen();
  const rid = nextId('r');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(rid); reject(apiError('unavailable', 'Сервер не ответил')); }, 15000);
    pending.set(rid, { resolve, reject, timer });
    ws.send({ ...msg, rid });
  });
}

// ---------- Публичный интерфейс (как у Firebase) ----------
const cleanUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

function rememberBase(b) {
  try { localStorage.setItem(BASE_KEY, b); } catch { /* не страшно */ }
}

function nextBase() {
  const i = bases.indexOf(apiUrl);
  apiUrl = bases[(i + 1) % bases.length];
  rememberBase(apiUrl);
}

// url: один адрес или список (основной первым). Запомненный рабочий адрес пробуется первым.
export function initApi(url) {
  bases = [...new Set((Array.isArray(url) ? url : [url]).map(cleanUrl).filter(Boolean))];
  apiUrl = bases[0] || '';
  try {
    const saved = cleanUrl(localStorage.getItem(BASE_KEY));
    if (saved && bases.includes(saved)) apiUrl = saved;
  } catch { /* */ }
  session = storeGet();
  if (session && session.exp < Date.now()) { session = null; storeSet(null); }
}

export function startConnection() { connect(); }

// Адрес бота, который сейчас используется (для запросов вне этого файла).
export function apiBase() { return apiUrl; }
export function apiBases() { return bases.slice(); }

// Одноразово передаёт WizeBot API key серверу бота; ключ не попадает в localStorage.
export async function importWizeBotStats(apiKey) {
  if (!session || !session.session) throw apiError('unauthorized', 'Сначала войдите через Twitch');
  let lastError = null;
  for (const base of [apiUrl, ...bases.filter((b) => b !== apiUrl)]) {
    try {
      const res = await fetch(`${base}/stats/import-wizebot`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: session.session, apiKey: String(apiKey || '').trim() }),
      });
      let data = null;
      try { data = await res.json(); } catch { /* ответ не JSON */ }
      if (!res.ok) throw apiError((data && data.error) || `http_${res.status}`, 'Не удалось перенести статистику WizeBot');
      if (base !== apiUrl && state !== 'open') { apiUrl = base; rememberBase(base); }
      return data;
    } catch (e) { lastError = e; if (e && e.code) throw e; }
  }
  throw lastError || apiError('unavailable', 'Нет связи с сервером бота');
}

export function currentSession() { return session ? { uid: session.uid, login: session.login } : null; }

export function onSessionChange(fn) { authListeners.add(fn); return () => authListeners.delete(fn); }

// Меняет токен Twitch (из адресной строки после входа) на сессию бота.
export async function loginWithTwitch(accessToken) {
  let res = null;
  const order = [apiUrl, ...bases.filter((b) => b !== apiUrl)];
  for (const b of order) {
    try {
      res = await fetch(`${b}/auth/twitch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken }) });
      if (b !== apiUrl && state !== 'open') { apiUrl = b; rememberBase(b); }
      break;
    } catch (e) { /* пробуем следующий адрес */ }
  }
  if (!res) throw apiError('unavailable', 'Нет связи с сервером бота');
  let body = null;
  try { body = await res.json(); } catch { /* */ }
  if (!res.ok || !body || !body.session) throw apiError((body && body.error) || `http_${res.status}`, 'Вход не удался');
  session = body;
  storeSet(body);
  if (state === 'open') ws.send({ t: 'auth', token: body.session });
  for (const f of authListeners) f(currentSession());
  return currentSession();
}

export function logoutSession() {
  session = null;
  storeSet(null);
  if (ws) { try { ws.close(); } catch { /* */ } }
  for (const f of authListeners) f(null);
}

export function ref(_db, path = '') { return { path: String(path).replace(/^\/+|\/+$/g, '') }; }

export function serverTimestamp() { return { '.sv': 'timestamp' }; }

export function onValue(r, cb, errCb) {
  let once = false;
  if (errCb && typeof errCb === 'object') { once = errCb.onlyOnce === true; errCb = undefined; }
  if (once) {
    let off = () => {};
    let done = false;
    off = onValue(r, (snap) => { if (done) return; done = true; Promise.resolve().then(() => off()); cb(snap); });
    return () => { done = true; off(); };
  }
  const id = nextId('s');
  const entry = { path: r.path, cb, errCb };
  if (r.path === '.info/serverTimeOffset') {
    subs.set(id, entry);
    connect();
    if (state === 'open') cb({ val: () => serverOffset });
    return () => subs.delete(id);
  }
  subs.set(id, entry);
  if (state === 'open') ws.send({ t: 'sub', id, path: r.path });
  else connect();
  return () => {
    if (subs.delete(id) && state === 'open') ws.send({ t: 'unsub', id });
  };
}

export function set(r, value) { return request({ t: 'set', path: r.path, value: value === undefined ? null : value }).then(() => undefined); }

export function update(r, values) { return request({ t: 'update', path: r.path, value: values }).then(() => undefined); }

// Транзакция: читаем текущее значение, считаем новое, записываем только если за это время значение не изменилось.
export async function runTransaction(r, mutator) {
  let current = (await request({ t: 'get', path: r.path })).value;
  for (let attempt = 0; attempt < 5; attempt++) {
    const next = mutator(current === undefined ? null : current);
    if (next === undefined) return { committed: false };
    const res = await request({ t: 'tx', path: r.path, expected: current === undefined ? null : current, value: next });
    if (res.committed) return { committed: true };
    current = res.current === undefined ? null : res.current;
  }
  return { committed: false };
}

// Один раз прочитать значение.
export async function get(r) {
  const res = await request({ t: 'get', path: r.path });
  const v = res.value === undefined ? null : res.value;
  return { val: () => v, exists: () => v != null };
}

export async function remove(r) { return set(r, null); }

// Как push() в Firebase: ключ создаётся на клиенте и сортируется по времени.
const PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
let lastPush = 0;
let lastRand = [];
function pushId() {
  let t = Date.now() + serverOffset;
  const dup = t === lastPush;
  lastPush = t;
  let head = '';
  for (let i = 0; i < 8; i++) { head = PUSH_CHARS.charAt(t % 64) + head; t = Math.floor(t / 64); }
  if (!dup) lastRand = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b % 64);
  else { let i = 11; for (; i >= 0 && lastRand[i] === 63; i--) lastRand[i] = 0; if (i >= 0) lastRand[i] += 1; }
  return head + lastRand.map((n) => PUSH_CHARS.charAt(n)).join('');
}
export function push(r, value) {
  const child = { path: r.path ? `${r.path}/${pushId()}` : pushId() };
  child.key = child.path.split('/').pop();
  const p = value === undefined ? Promise.resolve() : set(child, value);
  const out = p.then(() => child);
  out.key = child.key;
  out.path = child.path;
  return out;
}

// Ключ плеера для OBS-страниц (без входа через Twitch).
export function setPlayerKey(k) {
  playerKey = String(k || '');
  if (state === 'open' && playerKey) ws.send({ t: 'key', key: playerKey });
}

// Публичные настройки, которые бот сам отдаёт сайту (Client ID Twitch, ник бота, ключ YouTube).
// Если адресов несколько, спрашиваем их все почти одновременно (запасные с небольшой задержкой)
// и берём тот, что ответил первым. Выбранный адрес запоминается.
async function fetchConfigFrom(base, ms, signalList) {
  const ctl = new AbortController();
  signalList.push(ctl);
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(`${base}/public-config`, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) throw apiError(`http_${res.status}`, 'Бот не отдал настройки');
    const body = await res.json();
    return { base, body };
  } finally { clearTimeout(timer); }
}

export async function getPublicConfig() {
  probed = true;
  if (bases.length < 2) {
    const r = await fetchConfigFrom(apiUrl, 10000, []);
    return r.body;
  }
  const order = [apiUrl, ...bases.filter((b) => b !== apiUrl)];
  const ctls = [];
  let done = false;
  const tries = order.map((b, i) => new Promise((resolve, reject) => {
    setTimeout(() => { if (done) { reject(apiError('cancelled')); return; } fetchConfigFrom(b, 8000, ctls).then(resolve, reject); }, i === 0 ? 0 : 1200 * i);
  }));
  const winner = await new Promise((resolve, reject) => {
    let left = tries.length;
    let lastErr = null;
    for (const t of tries) {
      t.then(resolve, (e) => { lastErr = e; left -= 1; if (left === 0) reject(lastErr); });
    }
  });
  done = true;
  for (const c of ctls) { try { c.abort(); } catch { /* */ } }
  // Адрес меняем только пока соединение не открыто, чтобы не разорвать рабочее
  if (state !== 'open') apiUrl = winner.base;
  rememberBase(winner.base);
  return winner.body;
}
