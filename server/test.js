// Quick end-to-end protocol test for the relay server. Run: npm test
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 8799;
const GRACE = 1500;
const srv = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, RESUME_GRACE_MS: GRACE }, stdio: ['ignore', 'pipe', 'inherit'] });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(cond, label) { console.log(`${cond ? '  ✔' : '  ✘'} ${label}`); if (!cond) failed++; }

function client(name) {
  const ws = new WebSocket(`ws://localhost:${PORT}`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (d) => { const m = JSON.parse(d); inbox.push(m); waiters.splice(0).forEach((w) => w()); });
  const send = (o) => ws.send(JSON.stringify(o));
  const next = async (type, timeout = 1500) => {
    const t0 = Date.now();
    for (;;) {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return inbox.splice(i, 1)[0];
      if (Date.now() - t0 > timeout) throw new Error(`${name}: timed out waiting for "${type}"`);
      await new Promise((r) => { waiters.push(r); setTimeout(r, 50); });
    }
  };
  const none = async (type, ms = 400) => { await wait(ms); return !inbox.some((m) => m.type === type); };
  return new Promise((res) => ws.on('open', () => res({ ws, send, next, none, inbox, name })));
}

(async () => {
  await new Promise((r) => srv.stdout.on('data', (d) => { if (String(d).includes('listening')) r(); }));
  try {
    console.log('create / join');
    const a = await client('A'), b = await client('B'), c = await client('C');
    a.send({ type: 'create', name: 'Alice' });
    const aj = await a.next('joined');
    check(/^[A-Z0-9]{6}$/.test(aj.room), `room code looks right (${aj.room})`);
    check(aj.leader === aj.you, 'creator is leader');
    check(aj.state === null, 'fresh room has no state');

    b.send({ type: 'join', room: aj.room.toLowerCase(), name: '  Bob  ' });
    const bj = await b.next('joined');
    check(bj.room === aj.room, 'join is case-insensitive');
    check(bj.members.length === 2 && bj.members[1].name === 'Bob', 'name is trimmed, both members listed');
    const am = await a.next('members');
    check(am.event.kind === 'joined' && am.event.name === 'Bob', 'A told that Bob joined');

    console.log('bad joins');
    c.send({ type: 'join', room: 'NOPE99', name: 'Cat' });
    const ce = await c.next('error');
    check(ce.code === 'no-room', 'unknown room rejected');
    c.send({ type: 'join', room: '!!', name: 'Cat' });
    check((await c.next('error')).code === 'bad-code', 'bad code rejected');

    console.log('state broadcast');
    a.send({ type: 'state', reason: 'pause', state: { videoId: 'abc', position: 42.5, playing: false, title: 'Song', artist: 'Band', art: 'https://x/y.jpg', junk: 1 } });
    const bs = await b.next('state');
    check(bs.from === aj.you && bs.fromName === 'Alice' && bs.reason === 'pause', 'B receives A\'s state with sender info');
    check(bs.state.videoId === 'abc' && bs.state.position === 42.5 && bs.state.playing === false && bs.state.junk === undefined, 'state is sanitized');
    check(typeof bs.state.updatedAt === 'number' && typeof bs.serverTime === 'number', 'timestamps present');
    check(await a.none('state'), 'sender does not get its own state echoed');

    console.log('newcomer catches up');
    c.send({ type: 'join', room: aj.room, name: 'Cat' });
    const cj = await c.next('joined');
    check(cj.state && cj.state.videoId === 'abc', 'C gets last known state on join');
    await a.next('members'); await b.next('members');

    console.log('heartbeat gating');
    b.send({ type: 'state', reason: 'heartbeat', state: { videoId: 'abc', position: 50, playing: true } });
    check(await a.none('state') && await c.none('state'), 'non-leader heartbeat ignored');
    a.send({ type: 'state', reason: 'heartbeat', state: { videoId: 'abc', position: 50, playing: true } });
    check((await b.next('state')).reason === 'heartbeat' && (await c.next('state')).reason === 'heartbeat', 'leader heartbeat relayed');

    console.log('leader handoff');
    a.send({ type: 'leave' });
    const bm = await b.next('members');
    check(bm.leader === bj.you && bm.event.kind === 'left' && bm.event.name === 'Alice', 'B becomes leader when A leaves');
    await c.next('members');
    b.ws.close();
    check(await c.none('members', 600), 'a dropped socket does not announce "left" right away (seat held)');
    const cm = await c.next('members', GRACE + 2000);
    check(cm.leader === cj.you && cm.event.kind === 'left', 'C becomes leader once B\'s grace period runs out');

    console.log('resume after a blip');
    const e = await client('E');
    e.send({ type: 'join', room: aj.room, name: 'Eve' });
    const ej = await e.next('joined');
    await c.next('members');
    e.ws.close();
    await wait(300);
    const e2 = await client('E2');
    e2.send({ type: 'join', room: aj.room, name: 'Eve', resume: ej.you });
    const e2j = await e2.next('joined');
    check(e2j.resumed === true && e2j.you === ej.you, 'reconnecting with resume keeps the same member id');
    const cm2 = await c.next('members');
    check(cm2.event === null && cm2.members.some((m) => m.id === ej.you && !m.away), 'others get a quiet roster refresh, no left/joined event');
    e2.send({ type: 'leave' });
    await c.next('members');

    console.log('rejoin revives room');
    c.send({ type: 'leave' });
    await wait(100);
    const d = await client('D');
    d.send({ type: 'join', room: aj.room, name: 'Dan', allowCreate: true });
    const dj = await d.next('joined');
    check(dj.room === aj.room && dj.leader === dj.you, 'empty room can be rejoined and D leads');
    check(dj.state && dj.state.videoId === 'abc', 'state kept while room was empty');

    console.log('ping');
    d.send({ type: 'ping' });
    check((await d.next('pong')).type === 'pong', 'pong');

    [a, b, c, d, e, e2].forEach((x) => { try { x.ws.close(); } catch {} });
  } catch (e) {
    console.error('TEST ERROR', e); failed++;
  } finally {
    srv.kill();
    console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
    process.exit(failed ? 1 : 0);
  }
})();
