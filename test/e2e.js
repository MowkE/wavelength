// Wavelength end-to-end test: two Chromium profiles with the extension loaded, syncing on the real
// YouTube Music site through a local relay server.
//
//   cd test && npm install && npx playwright install chromium
//   npm test              (headless)      HEADFUL=1 npm test  (watch it happen)
//
// Free YouTube Music shows pre-roll ads. The test skips them when it can and waits them
// out otherwise, so a run takes anywhere from ~2 to ~8 minutes depending on ad luck.
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'chrome-extension');
const SERVER_DIR = path.join(ROOT, 'server');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
const HEADLESS = !process.env.HEADFUL;
const SONG_A = 'dQw4w9WgXcQ';
const SONG_B = 'kJQP7kiw5Fk';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0; let skipper = null;
const check = (c, l) => { console.log(`${c ? '  ✔' : '  ✘'} ${l}`); if (!c) failed++; };

async function until(fn, ms = 20000, every = 300) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch { v = undefined; }
    if (v) return v;
    if (Date.now() - t0 > ms) return v;
    await wait(every);
  }
}

async function launch(profile) {
  const dir = path.join(__dirname, '.profiles', profile);
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(dir, {
    channel: HEADLESS ? 'chromium' : undefined,
    headless: HEADLESS,
    userAgent: UA,
    viewport: { width: 1200, height: 800 },
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run', '--no-default-browser-check',
    ],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  const installLog = (w) => w.evaluate(() => { const o = wsSend; self.__sent = []; wsSend = (m) => { if (m.type === 'state') self.__sent.push({ at: new Date().toISOString().slice(11, 19), reason: m.reason, id: m.state.videoId, pos: +(m.state.position || 0).toFixed(1), playing: m.state.playing }); return o(m); }; }).catch(() => {});
  await installLog(sw);
  const X = { ctx, sw, id, dir, restarts: 0 };
  // If Chrome ever restarts the extension's service worker, keep pointing at the live one.
  // (YouTube Music registers its own service worker too — ignore that one.)
  ctx.on('serviceworker', (w) => { if (w.url().startsWith(`chrome-extension://${id}/`)) { X.sw = w; X.restarts++; installLog(w); } });
  return X;
}

const vid = (page) => page.evaluate(() => {
  const v = document.querySelector('video');
  const mp = document.querySelector('#movie_player');
  const ad = !!mp && (mp.classList.contains('ad-showing') || mp.classList.contains('ad-interrupting'));
  // help the test along: skip ads as soon as YouTube allows it
  if (ad) {
    const cands = [...document.querySelectorAll('#movie_player [class*="skip"], #movie_player button, #movie_player [role=button]')]
      .filter((b) => /skip/i.test(b.textContent || '') || /skip/i.test(b.className) || /skip/i.test(b.getAttribute('aria-label') || ''));
    for (const b of cands) { const r = b.getBoundingClientRect(); if (r.width > 0 && r.height > 0) b.click(); }
  }
  let realId = null;
  try { realId = JSON.parse(document.documentElement.getAttribute('data-la-player') || 'null')?.id || null; } catch {}
  const urlId = new URL(location.href).searchParams.get('v');
  return v ? { t: v.currentTime, paused: v.paused, ready: v.readyState, ad, id: realId || urlId, urlId }
           : { t: 0, paused: true, ready: 0, ad, id: realId || urlId, urlId, novideo: true };
}).catch(() => null);
// Compare positions only when neither side is inside an ad; endless ads are a YouTube
// mood, not a sync bug, so a stuck ad soft-skips instead of failing the check.
async function posCheck(pa, pb, label, tol = 3) {
  const clear = await noAds(pa, pb);
  if (!clear) { console.log(`  ⚠ ${label}: still in ads after 400s — skipping position comparison`); return; }
  await wait(4000);
  const x = await vid(pa), y = await vid(pb);
  console.log(`     positions  A=${x && x.t.toFixed(1)}  B=${y && y.t.toFixed(1)}`);
  check(x && y && Math.abs(x.t - y.t) < tol, `${label} (Δ=${x && y ? Math.abs(x.t - y.t).toFixed(2) : '?'})`);
}
const diag = (page) => page.evaluate(() => ({ url: location.href, title: document.title, text: document.body.innerText.slice(0, 160).replace(/\n+/g, ' | ') })).catch((e) => String(e));
const noAds = async (a, b) => until(async () => { const x = await vid(a), y = await vid(b); return x && y && !x.ad && !y.ad; }, 400000, 500);
// keep clicking "skip ad" in the background on both pages
const adSkipper = (pages) => setInterval(() => pages.forEach((p) => vid(p)), 700);
const bgState = (X) => X.sw.evaluate(() => ({ room: S.room, status: S.status, members: S.members.length, me: S.me, leader: S.leader, state: S.state && { videoId: S.state.videoId, playing: S.state.playing, position: S.state.position }, tab: S.playerTabId })).catch(() => ({}));

(async () => {
  const srv = spawn(process.execPath, ['server.js'], { cwd: SERVER_DIR, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.on('data', (d) => { if (String(d).includes('listening')) r(); }));
  srv.stdout.on('data', (d) => process.stdout.write('   [server] ' + d));

  const A = await launch('alice');
  const B = await launch('bob');
  console.log('extension ids', A.id, B.id);
  const logs = [];
  const tap = (page, tag) => page.on('console', (m) => { if (/Listen|la-|Error/.test(m.text())) logs.push(`[${tag}] ${m.text()}`); });

  try {
    console.log('\n1. Alice creates a room from the popup');
    const popA = await A.ctx.newPage(); tap(popA, 'popA');
    await popA.goto(`chrome-extension://${A.id}/popup.html`);
    await popA.fill('#name', 'Alice');
    await popA.click('#create');
    const code = await until(async () => { const t = await popA.textContent('#room-code'); return /^[A-Z0-9]{6}$/.test(t) && !(await popA.locator('#view-room').isHidden()) ? t : null; }, 8000);
    check(!!code, `room created, code = ${code}`);
    check((await popA.textContent('#status .label')) === 'Connected', 'popup shows Connected');

    console.log('\n2. Alice opens a song on YouTube Music');
    const ytA = await A.ctx.newPage(); tap(ytA, 'ytA');
    skipper = adSkipper([ytA]);
    await ytA.goto(`https://music.youtube.com/watch?v=${SONG_A}`, { waitUntil: 'domcontentloaded' });
    const playingA = await until(async () => { const s = await vid(ytA); return s && !s.novideo && !s.paused && !s.ad && s.t > 1 ? s : null; }, 400000, 500);
    check(!!playingA, `Alice's player is playing (${JSON.stringify(playingA)})`);
    if (!playingA) console.log('     diag A:', JSON.stringify(await diag(ytA)), JSON.stringify(await vid(ytA)));
    const stA = await until(async () => { const s = await bgState(A); return s.state && s.state.videoId === SONG_A ? s : null; }, 30000);
    check(!!stA, `Alice's background knows the current song (${JSON.stringify(stA && stA.state)})`);

    console.log('\n3. Bob joins with the code and opens YouTube Music home');
    const popB = await B.ctx.newPage(); tap(popB, 'popB');
    await popB.goto(`chrome-extension://${B.id}/popup.html`);
    await popB.fill('#name', 'Bob');
    await popB.fill('#code', code.toLowerCase());
    await popB.click('#join');
    const joined = await until(async () => (await bgState(B)).room === code, 8000);
    check(joined, 'Bob joined the room');
    const bgB = await bgState(B);
    check(bgB.members === 2, `Bob sees 2 members (${bgB.members})`);
    check(bgB.state && bgB.state.videoId === SONG_A, 'Bob received the room state on join');
    const memberNames = await until(async () => { const n = await popA.locator('#members li .mname').allTextContents(); return n.length === 2 ? n : null; }, 5000);
    check(!!memberNames && memberNames.includes('Bob'), `Alice's popup lists both members (${memberNames})`);

    const ytB = await B.ctx.newPage(); tap(ytB, 'ytB');
    clearInterval(skipper); skipper = adSkipper([ytA, ytB]);
    await ytB.goto('https://music.youtube.com/', { waitUntil: 'domcontentloaded' });
    const followed = await until(async () => { const s = await vid(ytB), a = await vid(ytA); return s && a && s.id && s.id === a.id && !s.paused && !s.ad && s.t > 1 ? s : null; }, 320000, 500);
    check(!!followed, `Bob's tab navigated to the song Alice is on and is playing (${JSON.stringify(followed)})`);
    if (!followed) console.log('     diag B:', JSON.stringify(await diag(ytB)), JSON.stringify(await vid(ytB)), JSON.stringify(await bgState(B)));
    await posCheck(ytA, ytB, 'positions within 3s');
    let sa, sb;

    console.log('\n4. Alice pauses → Bob pauses');
    await noAds(ytA, ytB); await wait(2000);
    await ytA.evaluate(() => document.querySelector('video').pause());
    const bPaused = await until(async () => { const s = await vid(ytB); return s && s.paused; }, 10000, 200);
    check(bPaused, 'Bob paused');
    await wait(1500);
    check((await vid(ytA)).paused, 'Alice is still paused (no echo un-pause)');

    console.log('\n5. Alice seeks to 60s → Bob seeks');
    await ytA.evaluate(() => { document.querySelector('video').currentTime = 60; });
    const bSeek = await until(async () => { const s = await vid(ytB); return s && Math.abs(s.t - 60) < 3 ? s : null; }, 8000, 200);
    check(!!bSeek, `Bob is near 60s (${bSeek && bSeek.t.toFixed(1)})`);

    console.log('\n6. Bob presses play → Alice plays (bidirectional)');
    await noAds(ytA, ytB); await wait(2000);
    await ytB.evaluate(() => document.querySelector('video').play());
    const aPlays = await until(async () => { const s = await vid(ytA); return s && !s.paused; }, 6000, 200);
    check(aPlays, 'Alice is playing again');
    await posCheck(ytA, ytB, 'both playing, within 3s');

    console.log('\n7. Bob switches song → Alice follows');
    await ytB.goto(`https://music.youtube.com/watch?v=${SONG_B}`, { waitUntil: 'domcontentloaded' });
    const aFollow = await until(async () => { const s = await vid(ytA); return s && s.id === SONG_B && !s.paused && !s.ad && s.t > 0.5 ? s : null; }, 320000, 500);
    check(!!aFollow, `Alice navigated to Bob's new song and is playing (${JSON.stringify(aFollow)})`);
    if (!aFollow) console.log('     diag A:', JSON.stringify(await diag(ytA)), JSON.stringify(await vid(ytA)), JSON.stringify(await bgState(A)), JSON.stringify(await bgState(B)));
    await posCheck(ytA, ytB, 'positions within 3s after track change');

    console.log('\n7b. Song ends → YouTube auto-advances → everyone lands on the same next song');
    await noAds(ytA, ytB); await wait(1000);
    const durB = await ytB.evaluate(() => document.querySelector('video').duration);
    // Bob is NOT the leader (Alice created the room). Jump near the end from Bob's side; the leader's next song should win.
    await ytB.evaluate((d) => { document.querySelector('video').currentTime = d - 6; }, durB);
    const aNear = await until(async () => { const s = await vid(ytA); return s && s.t > durB - 8; }, 8000, 200);
    check(aNear, `Alice followed the seek toward the end (dur=${durB.toFixed(0)}s)`);
    const advanced = await until(async () => {
      const a = await vid(ytA), b = await vid(ytB);
      return a && b && a.id && a.id !== SONG_B && b.id === a.id && !a.ad && !b.ad && !a.paused && !b.paused ? { a, b } : null;
    }, 240000, 500);
    check(!!advanced, `both auto-advanced to the same next song (${advanced ? advanced.a.id : 'timeout'})`);
    if (!advanced) console.log('     diag:', JSON.stringify(await vid(ytA)), JSON.stringify(await vid(ytB)), JSON.stringify(await bgState(A)));
    await posCheck(ytA, ytB, 'positions within 3s after auto-advance');

    console.log('\n7c. Second YouTube Music tab stays dormant, takes over when the first closes');
    const ytB2 = await B.ctx.newPage();
    await ytB2.goto('https://music.youtube.com/', { waitUntil: 'domcontentloaded' });
    await wait(6000);
    const b2 = await vid(ytB2);
    check(b2 && !b2.id, `second tab was left alone on the home page (id=${b2 && b2.id})`);
    const curId = (await vid(ytA)).id;
    await ytB.close();
    const tookOver = await until(async () => { const s = await vid(ytB2); return s && s.id === curId ? s : null; }, 60000, 500);
    check(!!tookOver, 'after closing the first tab, the second tab took over and navigated to the room\'s song');
    clearInterval(skipper); skipper = adSkipper([ytA, ytB2]);

    console.log('\n8. Steady state: no ping-pong (positions stay close, nobody flips pause)');
    await noAds(ytA, ytB2);
    let flips = 0; let prevA = (await vid(ytA)).paused;
    for (let i = 0; i < 5; i++) { await wait(1000); const s = await vid(ytA); if (s.paused !== prevA) flips++; prevA = s.paused; }
    sa = await vid(ytA); sb = await vid(ytB2);
    check(flips === 0 && Math.abs(sa.t - sb.t) < 3, `no pause flips (${flips}), Δ=${Math.abs(sa.t - sb.t).toFixed(2)}s`);

    console.log('\n9. In-page pill shows member count on both');
    const pillA = await ytA.textContent('.la-pill').catch(() => null);
    const pillB = await ytB2.textContent('.la-pill').catch(() => null);
    check(pillA && pillB && /2 on your wavelength/.test(pillA) && /2 on your wavelength/.test(pillB), `pills: "${pillA}" / "${pillB}"`);

    console.log('\n10. Bob leaves → Alice sees 1 member');
    await popB.click('#leave');
    const oneLeft = await until(async () => (await bgState(A)).members === 1, 5000);
    check(oneLeft, 'Alice now alone in room');
    check((await bgState(B)).room === null, 'Bob is out of the room');
    await wait(1000);
    check(await ytB2.locator('.la-pill').isHidden().catch(() => true), 'Bob\'s in-page pill disappeared after leaving');

    console.log('\n11. Bob rejoins via invite link (music.youtube.com/?wave=CODE)');
    await ytB2.goto(`https://music.youtube.com/?wave=${code.toLowerCase()}`, { waitUntil: 'domcontentloaded' });
    const rejoined = await until(async () => { const s = await bgState(B); return s.room === code && s.members === 2 ? s : null; }, 20000);
    check(!!rejoined, 'Bob is back in the room via the link');
    const curId2 = (await vid(ytA)).id;
    const followedAgain = await until(async () => { const s = await vid(ytB2); return s && s.id === curId2 ? s : null; }, 60000, 500);
    check(!!followedAgain, `Bob's tab jumped to the room's song (${curId2}) after joining by link`);
    const laGone = await ytB2.evaluate(() => !location.search.includes('wave=')).catch(() => false);
    check(laGone, 'invite parameter was cleaned from the URL');
  } catch (e) {
    console.error('TEST ERROR', e); failed++;
  } finally {
    try { clearInterval(skipper); } catch {}
    for (const [tag, X] of [['A', A], ['B', B]]) {
      const sent = await X.sw.evaluate(() => self.__sent || []).catch(() => []);
      console.log(`\n${tag}: ${sent.length} state msgs sent (since last worker start), worker restarts: ${X.restarts}`);
      if (failed) sent.slice(0, 40).forEach((s) => console.log('   ', JSON.stringify(s)));
    }
    if (logs.length) { console.log('\nrelevant page console:'); logs.slice(0, 30).forEach((l) => console.log('   ' + l)); }
    await A.ctx.close().catch(() => {}); await B.ctx.close().catch(() => {});
    srv.kill();
    console.log(failed ? `\n${failed} check(s) FAILED` : '\nALL E2E CHECKS PASSED');
    process.exit(failed ? 1 : 0);
  }
})();
