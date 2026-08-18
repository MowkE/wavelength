// Wavelength — background service worker
// ---------------------------------------------------------------
// Owns the WebSocket connection to the relay server so it survives
// YouTube Music page reloads. Relays player state between the server
// and the "player tab" (the YouTube Music tab you're actually using),
// and answers questions from the popup.

const DEFAULT_SERVER = 'ws://localhost:8787';
const PING_MS = 20_000;          // keeps the service worker alive (Chrome ≥116 extends SW life for active sockets)
const MAX_RECONNECT_MS = 15_000;
const YTM_URL = 'https://music.youtube.com/*';

let ws = null;
let pingTimer = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let intentionalClose = false;
let onOpenQueue = [];

// Session state. Mirrored to chrome.storage.session so it survives the
// service worker being put to sleep and woken up again.
let S = {
  server: DEFAULT_SERVER,
  name: '',
  room: null,          // room code when in a room
  me: null,            // my member id
  leader: null,        // member id whose heartbeats are authoritative
  members: [],         // [{id, name}]
  state: null,         // last known room state {videoId, list, position, playing, title, artist, art, updatedAt}
  serverTime: 0,       // server clock when `state` was received
  receivedAt: 0,       // local clock when `state` was received
  status: 'idle',      // idle | connecting | connected | reconnecting | error
  error: '',
  playerTabId: null,
};

let loadPromise = null;
function load() {
  if (!loadPromise) {
    loadPromise = (async () => {
      const { S: saved } = await chrome.storage.session.get('S');
      if (saved) S = { ...S, ...saved };
      const { name, server } = await chrome.storage.sync.get(['name', 'server']);
      if (name && !S.name) S.name = name;
      S.server = server || DEFAULT_SERVER;
      // A freshly woken worker has no socket, whatever the saved status said.
      if (!ws) S.status = S.room ? 'reconnecting' : 'idle';
    })();
  }
  return loadPromise;
}
function save() {
  return chrome.storage.session.set({ S }).catch(() => {});
}

// ---------- helpers ----------

const isYtmUrl = (u) => /^https:\/\/music\.youtube\.com\//.test(u || '');

// Is the current player tab still a live YouTube Music tab?
async function playerTabAlive() {
  if (S.playerTabId == null) return false;
  try {
    const t = await chrome.tabs.get(S.playerTabId);
    if (isYtmUrl(t.url) || isYtmUrl(t.pendingUrl)) return true;
  } catch {}
  S.playerTabId = null;
  return false;
}

async function hasPlayerTab() {
  if (await playerTabAlive()) return true;
  const tabs = await chrome.tabs.query({ url: YTM_URL });
  if (tabs.length) { S.playerTabId = tabs[0].id; return true; }
  return false;
}

function roomStateFor(tabId) {
  return {
    inRoom: !!S.room,
    isPlayer: tabId != null && tabId === S.playerTabId,
    room: S.room,
    me: S.me,
    leader: S.leader,
    members: S.members,
    state: S.state,
    serverTime: S.serverTime,
    receivedAt: S.receivedAt,
    name: S.name,
  };
}

async function summary() {
  return {
    status: S.status,
    error: S.error,
    server: S.server,
    name: S.name,
    room: S.room,
    me: S.me,
    leader: S.leader,
    members: S.members,
    state: S.state,
    hasPlayerTab: await hasPlayerTab(),
  };
}

async function notifyPopup() {
  save();
  try {
    await chrome.runtime.sendMessage({ type: 'summary', summary: await summary() });
  } catch { /* popup not open — fine */ }
}

function sendToPlayer(msg) {
  if (S.playerTabId == null) return;
  chrome.tabs.sendMessage(S.playerTabId, msg).catch(() => {});
}

function syncPayload(reason, extra = {}) {
  return {
    type: 'sync',
    reason,
    state: S.state,
    serverTime: S.serverTime,
    receivedAt: S.receivedAt,
    me: S.me,
    leader: S.leader,
    members: S.members,
    ...extra,
  };
}

function setState(state, serverTime) {
  S.state = state || null;
  S.serverTime = serverTime || Date.now();
  S.receivedAt = Date.now();
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

// ---------- socket lifecycle ----------

function connect(afterOpen) {
  if (ws && ws.readyState === WebSocket.OPEN) { afterOpen?.(); return; }
  if (afterOpen) onOpenQueue.push(afterOpen);
  if (ws && ws.readyState === WebSocket.CONNECTING) return;

  clearTimeout(reconnectTimer);
  intentionalClose = false;
  S.status = S.room ? 'reconnecting' : 'connecting';
  S.error = '';
  notifyPopup();

  let socket;
  try {
    socket = new WebSocket(S.server);
  } catch (e) {
    S.status = 'error';
    S.error = 'That server URL is not valid.';
    onOpenQueue = [];
    notifyPopup();
    return;
  }
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    S.status = 'connected';
    S.error = '';
    reconnectDelay = 1000;
    startPing();
    if (S.room) wsSend({ type: 'join', room: S.room, name: S.name, allowCreate: true, resume: S.me || undefined });
    const q = onOpenQueue; onOpenQueue = [];
    q.forEach((fn) => { try { fn(); } catch {} });
    notifyPopup();
  };

  socket.onmessage = (ev) => {
    if (ws !== socket) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    onServerMessage(msg);
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    S.error = 'Could not connect to the server. Is it running, and is the URL right?';
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    stopPing();
    if (intentionalClose) return;
    if (S.room) {
      S.status = 'reconnecting';
      scheduleReconnect();
    } else {
      S.status = 'error';
      S.error = S.error || 'Connection closed.';
      onOpenQueue = [];
    }
    notifyPopup();
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect(), reconnectDelay);
  reconnectDelay = Math.min(MAX_RECONNECT_MS, reconnectDelay * 2);
}

function disconnect() {
  intentionalClose = true;
  clearTimeout(reconnectTimer);
  stopPing();
  onOpenQueue = [];
  if (ws) { try { ws.close(); } catch {} }
  ws = null;
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    wsSend({ type: 'ping' });
    // Any extension API call resets the service worker's idle timer (Chrome ≥110); the socket
    // traffic alone doesn't reliably keep us alive, and dying means a reconnect + rejoin churn.
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, PING_MS);
}
function stopPing() {
  clearInterval(pingTimer);
  pingTimer = null;
}

async function ensureConnected() {
  await load();
  if (S.room && (!ws || ws.readyState > WebSocket.OPEN)) connect();
}

// ---------- messages from the server ----------

function onServerMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      S.room = msg.room;
      S.me = msg.you;
      S.members = msg.members || [];
      S.leader = msg.leader || null;
      S.status = 'connected';
      S.error = '';
      setState(msg.state, msg.serverTime);
      sendToPlayer(syncPayload('join'));
      notifyPopup();
      break;
    }
    case 'members': {
      S.members = msg.members || [];
      S.leader = msg.leader || null;
      sendToPlayer({ type: 'room-info', me: S.me, leader: S.leader, members: S.members, event: msg.event || null });
      notifyPopup();
      break;
    }
    case 'state': {
      setState(msg.state, msg.serverTime);
      sendToPlayer(syncPayload(msg.reason || 'update', { fromName: msg.fromName || '' }));
      notifyPopup();
      break;
    }
    case 'error': {
      S.error = msg.message || 'Something went wrong.';
      if (!S.room) {
        S.status = 'error';
        disconnect();
      }
      notifyPopup();
      break;
    }
    case 'pong':
      break;
  }
}

// ---------- invite links ----------
// https://music.youtube.com/?wave=ABC123 — opened by a friend who has the extension.
let pendingJoin = null;

async function joinFromLink(rawRoom, tabId) {
  const room = String(rawRoom || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!room) return { ok: false };
  if (tabId != null) S.playerTabId = tabId; // that tab is clearly the one they want synced
  if (S.room === room || pendingJoin === room) { save(); return { ok: true, already: true }; }
  pendingJoin = room;
  S.name = S.name || 'Guest ' + Math.floor(100 + Math.random() * 900);
  await chrome.storage.sync.set({ name: S.name });
  if (S.room) wsSend({ type: 'leave' });
  S.room = null; S.me = null; S.members = []; S.leader = null; setState(null);
  S.error = '';
  connect(() => { pendingJoin = null; wsSend({ type: 'join', room, name: S.name }); });
  setTimeout(() => { if (pendingJoin === room) pendingJoin = null; }, 10_000);
  return { ok: true };
}

function inviteCodeFromUrl(url) {
  try { return new URL(url).searchParams.get('wave'); } catch { return null; }
}

// ---------- messages from popup & content script ----------

async function handleMessage(msg, sender) {
  await load();
  const tabId = sender.tab?.id;

  switch (msg.type) {
    // ----- popup -----
    case 'get-summary':
      return summary();

    case 'set-name': {
      S.name = String(msg.name || '').trim().slice(0, 24);
      await chrome.storage.sync.set({ name: S.name });
      return { ok: true };
    }

    case 'set-server': {
      let url = String(msg.server || '').trim() || DEFAULT_SERVER;
      if (!/^wss?:\/\//i.test(url)) url = 'ws://' + url;
      S.server = url;
      await chrome.storage.sync.set({ server: url });
      disconnect();                 // drop any socket to the old server
      if (S.room) connect();        // …and rejoin the room on the new one
      else S.status = 'idle';
      await notifyPopup();
      return { ok: true };
    }

    case 'create':
    case 'join': {
      S.name = String(msg.name || S.name || '').trim().slice(0, 24) || 'Guest';
      await chrome.storage.sync.set({ name: S.name });
      const room = msg.type === 'join' ? String(msg.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '') : null;
      if (msg.type === 'join' && !room) return { ok: false, error: 'Enter a frequency first.' };
      // Leave whatever we're in, then create/join on the (re)opened socket.
      if (S.room) { wsSend({ type: 'leave' }); }
      S.room = null; S.me = null; S.members = []; S.leader = null; setState(null);
      S.error = '';
      connect(() => {
        if (msg.type === 'create') wsSend({ type: 'create', name: S.name });
        else wsSend({ type: 'join', room, name: S.name });
      });
      return { ok: true };
    }

    case 'leave': {
      wsSend({ type: 'leave' });
      disconnect();
      S.room = null; S.me = null; S.members = []; S.leader = null; setState(null);
      S.status = 'idle'; S.error = '';
      sendToPlayer({ type: 'left' });
      await notifyPopup();
      return { ok: true };
    }

    case 'open-ytm': {
      if (await hasPlayerTab()) {
        await chrome.tabs.update(S.playerTabId, { active: true });
      } else {
        const tab = await chrome.tabs.create({ url: 'https://music.youtube.com/' });
        S.playerTabId = tab.id;
      }
      save();
      return { ok: true };
    }

    // ----- content script -----
    case 'hello': {
      // A YouTube Music tab just loaded. It becomes the synced "player tab" unless another
      // live YouTube Music tab already holds that role (so a second tab you open to browse
      // doesn't get hijacked). Closing the player tab hands the role to the next one.
      if (tabId != null && (S.playerTabId === tabId || !(await playerTabAlive()))) S.playerTabId = tabId;
      save();
      if (S.room) ensureConnected();
      return roomStateFor(tabId);
    }

    case 'get-room-state':
      return roomStateFor(tabId);

    case 'local-state': {
      if (tabId == null || tabId !== S.playerTabId) return { ok: false, reason: 'not-player-tab' };
      if (!S.room) return { ok: false, reason: 'not-in-room' };
      const sent = wsSend({ type: 'state', state: msg.state, reason: msg.reason || 'update' });
      if (!sent) ensureConnected();
      // Keep our own copy fresh so the popup (and this tab after a reload) know what's playing.
      setState({ ...msg.state, updatedAt: Date.now(), by: S.me }, Date.now());
      notifyPopup();
      return { ok: sent };
    }

    case 'join-from-link':
      return joinFromLink(msg.room, tabId);

    default:
      return { ok: false, error: 'unknown message' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
  return true; // async response
});

// ---------- tab bookkeeping ----------

async function playerTabGone() {
  S.playerTabId = null;
  if (S.room && await hasPlayerTab()) sendToPlayer(syncPayload('join')); // hand the role to another YTM tab
  save();
}

chrome.tabs.onRemoved.addListener(async (closedId) => {
  await load();
  if (closedId === S.playerTabId) playerTabGone();
});

chrome.tabs.onUpdated.addListener(async (id, info) => {
  if (!info.url) return;
  await load();
  // Invite link? We see the URL here before YouTube Music's router rewrites it.
  const code = isYtmUrl(info.url) ? inviteCodeFromUrl(info.url) : null;
  if (code) joinFromLink(code, id);
  if (id === S.playerTabId && !isYtmUrl(info.url)) playerTabGone();
});

// ---------- lifecycle ----------

chrome.runtime.onInstalled.addListener(async () => {
  chrome.alarms.create('la-keepalive', { periodInMinutes: 0.5 });
  // Inject into YouTube Music tabs that were already open before install/update.
  try {
    const tabs = await chrome.tabs.query({ url: YTM_URL });
    for (const t of tabs) {
      chrome.scripting.insertCSS({ target: { tabId: t.id }, files: ['content.css'] }).catch(() => {});
      chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['page.js'], world: 'MAIN' }).catch(() => {});
      chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] }).catch(() => {});
    }
  } catch {}
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('la-keepalive', { periodInMinutes: 0.5 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'la-keepalive') ensureConnected();
});

// Worker just (re)started — reconnect if we were in a room.
ensureConnected();
