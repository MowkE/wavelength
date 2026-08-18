// Listen Along relay server
// ---------------------------------------------------------------
// A very small WebSocket relay. It knows nothing about YouTube; it just
// keeps a list of rooms, who is in them, and the last known player state
// ({videoId, position, playing, ...}) so newcomers can catch up.
//
//   npm install
//   npm start            -> ws://localhost:8787
//
// Set PORT to change the port (hosting providers set it for you).

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_LENGTH = 6;
const MAX_MEMBERS = 25;
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000; // keep empty rooms 10 min so people can rejoin
// A member whose socket drops (Wi-Fi blip, laptop lid, extension worker restart) keeps their seat,
// name, id and leader status for this long; if they reconnect with `resume: <id>` nobody notices.
const RESUME_GRACE_MS = Number(process.env.RESUME_GRACE_MS) || 45 * 1000;

/** @type {Map<string, Room>} */
const rooms = new Map();

/**
 * @typedef {Object} Member
 * @property {string} id
 * @property {string} name
 * @property {import('ws').WebSocket|null} ws   null while the member is disconnected (within grace)
 * @property {number|null} droppedAt
 *
 * @typedef {Object} Room
 * @property {string} code
 * @property {Map<string, Member>} members
 * @property {string|null} leader   id of the member whose heartbeats are authoritative
 * @property {Object|null} state    last known player state
 * @property {number|null} emptySince
 */

// ---------- helpers ----------

function randomCode() {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return rooms.has(s) ? randomCode() : s;
}

function randomId() {
  return Math.random().toString(36).slice(2, 10);
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj, exceptId) {
  for (const m of room.members.values()) {
    if (m.id !== exceptId) send(m.ws, obj);
  }
}

function membersOf(room) {
  return [...room.members.values()].map((m) => ({ id: m.id, name: m.name, away: !m.ws }));
}

function cleanName(n) {
  return String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 24) || 'Guest';
}

function cleanCode(c) {
  const s = String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length >= 4 && s.length <= 8 ? s : null;
}

function cleanState(s) {
  if (!s || typeof s !== 'object') return null;
  return {
    videoId: typeof s.videoId === 'string' && s.videoId ? s.videoId.slice(0, 32) : null,
    list: typeof s.list === 'string' && s.list ? s.list.slice(0, 128) : null,
    position: Number.isFinite(s.position) ? Math.max(0, s.position) : 0,
    playing: !!s.playing,
    title: String(s.title ?? '').slice(0, 200),
    artist: String(s.artist ?? '').slice(0, 200),
    art: typeof s.art === 'string' && /^https:\/\//.test(s.art) ? s.art.slice(0, 500) : '',
  };
}

function createRoom(code) {
  const room = { code, members: new Map(), leader: null, state: null, emptySince: Date.now() };
  rooms.set(code, room);
  return room;
}

function roomSummary(room) {
  return { members: membersOf(room), leader: room.leader };
}

// ---------- room membership ----------

function joinRoom(ws, room, name, resumeId) {
  if (ws.meta.room) leaveRoom(ws, 'switched rooms');

  // Reconnecting within the grace period? Slip back into the same seat, silently.
  const seat = resumeId ? room.members.get(resumeId) : null;
  if (seat && !seat.ws) {
    seat.ws = ws;
    seat.droppedAt = null;
    seat.name = name || seat.name;
    ws.meta.id = seat.id;
    ws.meta.room = room.code;
    ws.meta.name = seat.name;
    room.emptySince = null;
    send(ws, { type: 'joined', room: room.code, you: seat.id, ...roomSummary(room), state: room.state, serverTime: Date.now(), resumed: true });
    broadcast(room, { type: 'members', ...roomSummary(room), event: null, serverTime: Date.now() }, seat.id);
    log(`${seat.name} (${seat.id}) resumed ${room.code}`);
    return;
  }

  if (room.members.size >= MAX_MEMBERS) {
    return send(ws, { type: 'error', code: 'room-full', message: 'That room is full.' });
  }
  const member = { id: ws.meta.id, name, ws, droppedAt: null };
  room.members.set(member.id, member);
  room.emptySince = null;
  if (!room.leader) room.leader = member.id;
  ws.meta.room = room.code;
  ws.meta.name = name;

  send(ws, {
    type: 'joined',
    room: room.code,
    you: member.id,
    ...roomSummary(room),
    state: room.state,
    serverTime: Date.now(),
  });
  broadcast(room, {
    type: 'members',
    ...roomSummary(room),
    event: { kind: 'joined', id: member.id, name },
    serverTime: Date.now(),
  }, member.id);
  log(`${name} (${member.id}) joined ${room.code} — ${room.members.size} in room`);
}

function leaveRoom(ws, why = 'left') {
  const code = ws.meta.room;
  if (!code) return;
  const room = rooms.get(code);
  ws.meta.room = null;
  if (!room) return;
  removeMember(room, ws.meta.id, why);
}

// Socket dropped without an explicit leave: hold the seat for RESUME_GRACE_MS.
function dropMember(ws) {
  const code = ws.meta.room;
  if (!code) return;
  const room = rooms.get(code);
  ws.meta.room = null;
  if (!room) return;
  const m = room.members.get(ws.meta.id);
  if (!m || m.ws !== ws) return;
  m.ws = null;
  m.droppedAt = Date.now();
  log(`${m.name} (${m.id}) dropped from ${code} — holding seat ${RESUME_GRACE_MS / 1000}s`);
  setTimeout(() => {
    const room2 = rooms.get(code);
    const still = room2 && room2.members.get(m.id);
    if (still && !still.ws) removeMember(room2, m.id, 'timed out of');
  }, RESUME_GRACE_MS).unref();
}

function removeMember(room, id, why) {
  const m = room.members.get(id);
  if (!m) return;
  room.members.delete(id);
  log(`${m.name} (${id}) ${why} ${room.code} — ${room.members.size} in room`);
  if (room.members.size === 0) {
    room.leader = null;
    room.emptySince = Date.now();
    return;
  }
  if (room.leader === id) {
    // Oldest remaining *connected* member leads; fall back to anyone.
    const next = [...room.members.values()].find((x) => x.ws) || room.members.values().next().value;
    room.leader = next.id;
  }
  broadcast(room, {
    type: 'members',
    ...roomSummary(room),
    event: { kind: 'left', id, name: m.name },
    serverTime: Date.now(),
  });
}

// ---------- message handling ----------

function onMessage(ws, msg) {
  switch (msg.type) {
    case 'ping':
      return send(ws, { type: 'pong', serverTime: Date.now() });

    case 'create': {
      const room = createRoom(randomCode());
      return joinRoom(ws, room, cleanName(msg.name));
    }

    case 'join': {
      const code = cleanCode(msg.room);
      if (!code) return send(ws, { type: 'error', code: 'bad-code', message: 'That room code doesn’t look right.' });
      let room = rooms.get(code);
      if (!room) {
        // allowCreate is used by clients that are *re*-joining after a disconnect,
        // so a room that expired can be revived under the same code.
        if (msg.allowCreate) room = createRoom(code);
        else return send(ws, { type: 'error', code: 'no-room', message: 'Room not found. Check the code with your friend.' });
      }
      const resume = typeof msg.resume === 'string' ? msg.resume.slice(0, 16) : null;
      return joinRoom(ws, room, cleanName(msg.name), resume);
    }

    case 'leave':
      return leaveRoom(ws);

    case 'state': {
      const room = rooms.get(ws.meta.room);
      if (!room) return;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 16) : 'update';
      // Only the leader's heartbeats count, so two people can't fight over drift correction.
      if (reason === 'heartbeat' && room.leader !== ws.meta.id) return;
      const state = cleanState(msg.state);
      if (!state) return;
      room.state = { ...state, updatedAt: Date.now(), by: ws.meta.id };
      return broadcast(room, {
        type: 'state',
        from: ws.meta.id,
        fromName: ws.meta.name,
        reason,
        state: room.state,
        serverTime: Date.now(),
      }, ws.meta.id);
    }

    default:
      return send(ws, { type: 'error', code: 'unknown', message: `Unknown message type "${msg.type}"` });
  }
}

// ---------- server ----------

const server = http.createServer((req, res) => {
  const active = [...rooms.values()].filter((r) => [...r.members.values()].some((m) => m.ws)).length;
  const people = [...rooms.values()].reduce((n, r) => n + [...r.members.values()].filter((m) => m.ws).length, 0);
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Listen Along relay is running.\nActive rooms: ${active}\nPeople listening: ${people}\n`);
});

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

wss.on('connection', (ws) => {
  ws.meta = { id: randomId(), name: 'Guest', room: null };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    try { onMessage(ws, msg); } catch (e) { log('handler error', e); }
  });
  ws.on('close', () => dropMember(ws));
  ws.on('error', () => {});
});

// Detect dead sockets (laptop lid closed, network drop) so rooms don't fill with ghosts.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30 * 1000).unref();

// Forget rooms that have been empty for a while.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.members.size === 0 && room.emptySince && now - room.emptySince > EMPTY_ROOM_TTL_MS) {
      rooms.delete(code);
      log(`room ${code} expired`);
    }
  }
}, 60 * 1000).unref();

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

server.listen(PORT, () => {
  log(`Listen Along relay listening on port ${PORT}`);
  log(`Extension server URL: ws://localhost:${PORT}  (use wss:// when deployed)`);
});
