// Wavelength — popup
const $ = (s) => document.querySelector(s);
let summary = null;
let hasPlayerTab = false;

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => undefined);

const AVATAR_COLORS = ['#e53935', '#8e24aa', '#3949ab', '#039be5', '#00897b', '#7cb342', '#fb8c00', '#6d4c41'];
const colorFor = (s) => AVATAR_COLORS[[...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % AVATAR_COLORS.length];

function render() {
  if (!summary) return;
  const inRoom = !!summary.room;
  $('#view-lobby').hidden = inRoom;
  $('#view-room').hidden = !inRoom;

  $('#server-label').textContent = (summary.server || '').replace(/^wss?:\/\//, '');

  // status pill
  const st = $('#status');
  st.className = 'status ' + summary.status;
  st.querySelector('.label').textContent = ({
    idle: 'Offline', connecting: 'Connecting…', connected: 'Connected', reconnecting: 'Reconnecting…', error: 'Error',
  })[summary.status] || summary.status;

  if (!inRoom) {
    if (document.activeElement !== $('#name')) $('#name').value = summary.name || '';
    if (document.activeElement !== $('#server')) $('#server').value = summary.server || '';
    const err = $('#lobby-error');
    err.hidden = !summary.error;
    err.textContent = summary.error || '';
    const busy = summary.status === 'connecting';
    $('#create').disabled = busy;
    $('#join').disabled = busy;
    $('#create').textContent = busy ? 'Connecting…' : 'Start a wavelength';
    return;
  }

  $('#room-code').textContent = summary.room;

  // now playing
  const s = summary.state;
  const np = $('#now-playing');
  if (s && s.videoId) {
    np.hidden = false;
    $('#np-title').textContent = s.title || 'Now playing';
    $('#np-artist').textContent = s.artist || '';
    $('#np-state').textContent = s.playing ? '▶' : '⏸';
    const art = $('#np-art');
    if (s.art) { art.src = s.art; art.hidden = false; } else { art.removeAttribute('src'); art.hidden = true; }
  } else {
    np.hidden = true;
  }

  // members
  const list = $('#members');
  list.textContent = '';
  const members = summary.members || [];
  $('#member-count').textContent = String(members.length);
  if (!members.length) {
    const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'Just you so far — share the frequency!';
    list.appendChild(li);
  }
  for (const m of members) {
    const li = document.createElement('li');
    if (m.away) li.classList.add('away');
    const av = document.createElement('span');
    av.className = 'avatar'; av.style.background = colorFor(m.id); av.textContent = (m.name || '?').trim()[0]?.toUpperCase() || '?';
    const name = document.createElement('span'); name.className = 'mname'; name.textContent = m.name || 'Guest';
    li.append(av, name);
    if (m.id === summary.me) { const y = document.createElement('span'); y.className = 'you'; y.textContent = 'you'; li.appendChild(y); }
    else if (m.away) { const a = document.createElement('span'); a.className = 'you'; a.textContent = 'reconnecting…'; li.appendChild(a); }
    if (m.id === summary.leader) { const l = document.createElement('span'); l.className = 'lead'; l.title = 'Keeps everyone in time'; l.textContent = '★'; li.appendChild(l); }
    list.appendChild(li);
  }

  hasPlayerTab = !!summary.hasPlayerTab;
  $('#tab-warning').hidden = hasPlayerTab;
  $('#open-ytm').textContent = hasPlayerTab ? 'Go to YouTube Music' : 'Open YouTube Music';

  const err = $('#room-error');
  err.hidden = !summary.error;
  err.textContent = summary.error || '';
}

async function refresh() {
  summary = await send({ type: 'get-summary' });
  render();
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'summary') { summary = msg.summary; render(); }
});

// ----- lobby actions -----
$('#name').addEventListener('change', () => send({ type: 'set-name', name: $('#name').value }));

$('#create').addEventListener('click', async () => {
  const name = $('#name').value.trim();
  if (!name) { $('#name').focus(); shake($('#name')); return; }
  await send({ type: 'create', name });
  refresh();
});

async function joinRoom() {
  const name = $('#name').value.trim();
  const code = $('#code').value.trim();
  if (!name) { $('#name').focus(); shake($('#name')); return; }
  if (!code) { $('#code').focus(); shake($('#code')); return; }
  const r = await send({ type: 'join', name, room: code });
  if (r && r.ok === false && r.error) { $('#lobby-error').hidden = false; $('#lobby-error').textContent = r.error; }
  refresh();
}
$('#join').addEventListener('click', joinRoom);
$('#code').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
$('#name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#create').click(); });

$('#save-server').addEventListener('click', async () => {
  await send({ type: 'set-server', server: $('#server').value });
  const btn = $('#save-server'); const t = btn.textContent; btn.textContent = 'Saved'; setTimeout(() => (btn.textContent = t), 1200);
  refresh();
});

// ----- room actions -----
$('#copy-code').addEventListener('click', () => copy(summary?.room || '', $('#copy-code')));
$('#copy-link').addEventListener('click', () => copy(`https://music.youtube.com/?wave=${summary?.room || ''}`, $('#copy-link'), 'Link copied!'));
$('#open-ytm').addEventListener('click', () => send({ type: 'open-ytm' }));
$('#leave').addEventListener('click', async () => { await send({ type: 'leave' }); refresh(); });

async function copy(text, btn, done = 'Copied!') {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
  }
  const t = btn.textContent; btn.textContent = done; setTimeout(() => (btn.textContent = t), 1200);
}
function shake(el) {
  el.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(0)' }], { duration: 220 });
}

refresh();
