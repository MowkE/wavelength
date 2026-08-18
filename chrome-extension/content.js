// Wavelength — content script for music.youtube.com
// ---------------------------------------------------------------
// Watches the YouTube Music <video> element and:
//   • broadcasts a snapshot {videoId, position, playing, ...} when YOU do something
//   • applies snapshots from friends (seek / play / pause / switch track)
// The background service worker owns the server connection.

(() => {
  if (window.__listenAlongLoaded) return;
  window.__listenAlongLoaded = true;

  const TICK_MS = 400;
  const HEARTBEAT_MS = 5000;
  const SUPPRESS_MS = 900;          // ignore our own player events for this long after applying a remote change
  const DEBOUNCE_MS = 250;          // coalesce bursts of player events into one snapshot
  const SEEK_THRESHOLD = 0.75;      // seconds of drift tolerated on explicit actions
  const HEARTBEAT_THRESHOLD = 2.0;  // seconds of drift tolerated on periodic heartbeats
  const AUTO_ADVANCE_WINDOW = 4000; // a track change this soon after "ended" is YouTube's autoplay, not a click

  // ----- state -----
  let inRoom = false;
  let me = null;
  let leader = null;
  let members = [];
  let ready = false;                // true once we've caught up with the room; only then do we broadcast
  let suppressUntil = 0;
  let lastLocalActionAt = 0;
  let lastEndedAt = 0;
  let lastVideoId = getVideoId();
  let trackChange = null;           // { since, fromId } while a track switch is settling
  let pendingSync = null;           // a remote snapshot we couldn't apply yet (player not ready)
  let lastApplied = null;           // { target, at } — the last position we seeked to on someone's behalf
  let broadcastTimer = null;
  let broadcastReason = null;
  let navigatingTo = null;
  let navigatingAt = 0;
  let spaNav = null;                // { id, at } while we wait for an in-app song switch we asked for
  let remoteTrackId = null;         // song we're switching to on a friend's behalf (don't re-broadcast it)
  let mismatchSince = 0;            // first heartbeat that showed us on a different song than the leader
  let toastTimer = null;
  let resumeArmed = false;
  let wasAd = false;
  let adEndedAt = 0;
  let needResync = false;
  const wired = new WeakSet();

  // ----- DOM helpers -----
  const $video = () => document.querySelector('video.html5-main-video') || document.querySelector('video');
  // YouTube marks the player while an ad plays. Positions/pauses during ads mean nothing to friends.
  const isAd = () => {
    const mp = document.querySelector('#movie_player');
    return !!mp && (mp.classList.contains('ad-showing') || mp.classList.contains('ad-interrupting'));
  };

  function urlParam(name) {
    try { return new URL(location.href).searchParams.get(name) || null; } catch { return null; }
  }
  // What page.js (running in the page's world) reads from YouTube's player: {id, title, author}.
  function playerInfo() {
    try { const s = document.documentElement.getAttribute('data-la-player'); return s ? JSON.parse(s) : null; } catch { return null; }
  }
  // The song that's actually playing — from the player when it's up (correct on Home/Explore
  // pages, and during ads), else from the URL (right after a page load).
  function getVideoId() {
    const p = playerInfo();
    return (p && p.id) || urlParam('v');
  }
  function getList() { return urlParam('list'); }
  function getMeta() {
    const bar = document.querySelector('ytmusic-player-bar');
    const p = playerInfo();
    const title = bar?.querySelector('.content-info-wrapper .title, .title')?.textContent?.trim()
      || (p && p.title) || document.title.replace(/\s*-\s*YouTube Music$/, '');
    const byline = bar?.querySelector('.byline')?.textContent?.trim() || '';
    const artist = byline.split('•')[0].trim() || (p && p.author) || '';
    const art = bar?.querySelector('img.image, img')?.src || '';
    const artOk = /^https:\/\/([a-z0-9-]+\.)*(googleusercontent\.com|ytimg\.com|ggpht\.com)\//i.test(art);
    return { title, artist, art: artOk ? art : '' };
  }
  function snapshot() {
    const v = $video();
    return {
      videoId: getVideoId(),
      list: getList(),
      position: v ? (v.currentTime || 0) : 0,
      playing: !!v && !v.paused && !v.ended,
      ...getMeta(),
    };
  }
  const isLeader = () => !!me && me === leader;
  const suppressed = () => Date.now() < suppressUntil;
  function suppress(ms = SUPPRESS_MS) { suppressUntil = Date.now() + ms; }

  // ----- messaging -----
  function send(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined); // extension was reloaded; this copy of the script is orphaned
    }
  }

  // ----- pill / toasts -----
  const pill = document.createElement('div');
  pill.className = 'la-pill';
  pill.hidden = true;
  (document.body || document.documentElement).appendChild(pill);
  pill.addEventListener('click', () => { if (resumeArmed) tryResume(); });

  function pillBase() {
    clearTimeout(toastTimer);
    pill.classList.remove('la-toast', 'la-action');
    if (!inRoom) { pill.hidden = true; return; }
    if (resumeArmed) { showResumePrompt(); return; }
    const n = members.length;
    pill.textContent = n <= 1 ? '🎧 Waiting for friends to tune in…' : `🎧 ${n} on your wavelength`;
    pill.hidden = false;
  }
  function toast(text, ms = 3500) {
    if (!inRoom) return;
    clearTimeout(toastTimer);
    pill.hidden = false;
    pill.classList.add('la-toast');
    pill.classList.remove('la-action');
    pill.textContent = text;
    toastTimer = setTimeout(pillBase, ms);
  }
  function showResumePrompt() {
    resumeArmed = true;
    clearTimeout(toastTimer);
    pill.hidden = false;
    pill.classList.add('la-action');
    pill.classList.remove('la-toast');
    pill.textContent = '▶ Click here to get back on the wavelength';
    document.addEventListener('click', tryResume, { capture: true, once: true });
    document.addEventListener('keydown', tryResume, { capture: true, once: true });
  }
  function tryResume() {
    if (!resumeArmed) return;
    const v = $video();
    resumeArmed = false;
    if (v && v.paused) {
      suppress();
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    }
    pillBase();
  }
  function safePlay(v) {
    const p = v.play();
    if (p && p.catch) {
      p.catch((err) => {
        if (err && err.name === 'NotAllowedError') showResumePrompt();
      });
    }
  }

  // ----- local player events → snapshots -----
  function wire(v) {
    if (!v || wired.has(v)) return;
    wired.add(v);
    v.addEventListener('play', () => onLocal('play'));
    v.addEventListener('pause', () => {
      if (v.ended || v.readyState === 0) return;                          // end of track / source swap, not the user
      if (v.duration && v.currentTime >= v.duration - 1.5) { lastEndedAt = Date.now(); return; }
      onLocal('pause');
    });
    v.addEventListener('seeked', () => onLocal('seek'));
    v.addEventListener('ended', () => { lastEndedAt = Date.now(); });
    v.addEventListener('emptied', beginTrackChange);   // YouTube swaps the media source per track
    v.addEventListener('loadstart', beginTrackChange);
  }

  function beginTrackChange() {
    if (!trackChange) trackChange = { since: Date.now(), fromId: lastVideoId };
  }

  function onLocal(reason) {
    if (!inRoom || !ready) return;
    if (suppressed()) return;
    if (trackChange) return; // the track-change flow will send one clean snapshot
    if (isAd() || Date.now() - adEndedAt < 1000) return; // ads: nothing to share
    lastLocalActionAt = Date.now();
    scheduleBroadcast(reason);
  }

  function scheduleBroadcast(reason) {
    broadcastReason = reason;
    clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (!inRoom || !ready) return;
      if (trackChange || suppressed()) return;
      const s = snapshot();
      if (broadcastReason === 'seek' && lastApplied && Date.now() - lastApplied.at < 5000) {
        // This "seek" is just our own player finishing a seek we did on a friend's behalf.
        const expected = lastApplied.target + (s.playing ? (Date.now() - lastApplied.at) / 1000 : 0);
        if (Math.abs(s.position - expected) < 2) return;
      }
      broadcastNow(broadcastReason, s);
    }, DEBOUNCE_MS);
  }

  function broadcastNow(reason, s = snapshot()) {
    if (!inRoom) return;
    send({ type: 'local-state', state: s, reason });
  }

  // ----- periodic tick: track changes, pending syncs, heartbeat -----
  setInterval(tick, TICK_MS);
  setInterval(() => {
    if (!inRoom || !ready || !isLeader()) return;
    if (isAd() || trackChange || Date.now() - adEndedAt < 3000) return;
    const v = $video();
    const s = snapshot();
    if (!s.videoId || !v || v.readyState < 1) return;
    send({ type: 'local-state', state: s, reason: 'heartbeat' });
  }, HEARTBEAT_MS);

  function tick() {
    const v = $video();
    wire(v);

    const ad = isAd();
    if (wasAd && !ad) {
      adEndedAt = Date.now();
      if (trackChange) trackChange.since = Date.now(); // give the real song a moment to start
      else needResync = true;                          // catch up with wherever friends are now
    }
    wasAd = ad;

    const id = getVideoId();
    if (id !== lastVideoId) {
      const from = lastVideoId;
      lastVideoId = id;
      if (id && !trackChange) trackChange = { since: Date.now(), fromId: from };
    }

    // In-app song switch we asked for: did it happen? If not, fall back to a full page load.
    if (spaNav) {
      if (id === spaNav.id) spaNav = null;
      else if (Date.now() - spaNav.at > 4000) { const { id: sid, list } = spaNav; spaNav = null; hardNavigate(sid, list); }
    }

    if (trackChange && !ad) {
      const elapsed = Date.now() - trackChange.since;
      const playingNow = !!v && !v.paused && v.readyState >= 2 && v.currentTime > 0.05;
      if ((playingNow && id) || elapsed > 4000) {
        const changed = !!id && id !== trackChange.fromId;
        const auto = lastEndedAt && trackChange.since - lastEndedAt < AUTO_ADVANCE_WINDOW && trackChange.since >= lastEndedAt - 500;
        trackChange = null;
        if (!inRoom || !ready) {
          // not syncing (yet) — nothing to announce
        } else if (changed && id === remoteTrackId) {
          remoteTrackId = null; // we switched to this song because a friend did — nothing to announce
        } else if (changed) {
          if (auto && !isLeader()) {
            // YouTube autoplayed the next song for us. The leader's copy of that decision wins.
          } else if (!suppressed()) {
            lastLocalActionAt = Date.now();
            broadcastNow('track');
          }
        } else {
          needResync = true; // same song reloaded (e.g. after an ad) — line back up with friends
        }
      }
    }

    if (needResync && !ad && !trackChange && inRoom) { needResync = false; resync(); }
    // Apply a held-back state once the player is settled (not mid-ad, not mid-song-switch).
    if (pendingSync && !ad && !trackChange && !spaNav) applySync(pendingSync);
  }

  async function resync() {
    const r = await send({ type: 'get-room-state' });
    if (!r || !r.inRoom || !r.isPlayer) return;
    me = r.me; leader = r.leader; members = r.members || members;
    // If the freshest state in the room is our own (we're the leader, or alone), there's nothing
    // to catch up with — re-applying our own stale position would e.g. break repeat-one.
    if (r.state && r.state.by && r.state.by === me) return;
    applySync({ reason: 'resync', state: r.state, serverTime: r.serverTime, receivedAt: r.receivedAt });
  }

  // ----- applying remote snapshots -----
  function markReady() {
    if (!ready) { ready = true; }
  }

  function applySync(msg) {
    if (msg.me !== undefined) { me = msg.me; leader = msg.leader ?? null; members = msg.members || members; }
    const st = msg.state;
    if (!st || !st.videoId) { pendingSync = null; markReady(); pillBase(); return; }

    const myId = getVideoId();
    const heartbeat = msg.reason === 'heartbeat';
    if (st.videoId !== myId) {
      // Already on our way to that song? Just remember the freshest state to apply on arrival.
      const heading = (spaNav && spaNav.id === st.videoId) || (navigatingTo === st.videoId && Date.now() - navigatingAt < 8000);
      if (heading) { pendingSync = { ...msg, receivedAt: msg.receivedAt || Date.now() }; return; }
      // A friend explicitly changed songs → follow right away. Heartbeats are gentler: if we
      // have *nothing* playing, follow; if we're on a different song, give a track change that
      // may already be in flight (e.g. autoplay at the end of a song) a few seconds first.
      if (heartbeat && myId) {
        if (!mismatchSince) mismatchSince = Date.now();
        if (Date.now() - mismatchSince < 6000) { pendingSync = null; return; }
      }
      mismatchSince = 0;
      navigateTo(st, msg);
      return;
    }
    mismatchSince = 0;

    const v = $video();
    if (!v || v.readyState < 1 || !Number.isFinite(v.duration) || isAd()) {
      pendingSync = { ...msg, receivedAt: msg.receivedAt || Date.now() }; // apply once the player (or ad) is ready
      return;
    }
    pendingSync = null;

    const receivedAt = msg.receivedAt || Date.now();
    const sinceUpdate = Math.max(0, ((msg.serverTime || receivedAt) - (st.updatedAt || msg.serverTime || receivedAt)) / 1000);
    const elapsed = st.playing ? sinceUpdate + (Date.now() - receivedAt) / 1000 : 0;
    const target = Math.max(0, Math.min(st.position + elapsed, v.duration || Infinity));

    if (heartbeat && Date.now() - lastLocalActionAt < 3000) { markReady(); return; } // don't fight a fresh local action
    const threshold = heartbeat ? HEARTBEAT_THRESHOLD : SEEK_THRESHOLD;

    // Only ignore our own player events when we actually change something — otherwise a
    // heartbeat that changes nothing would swallow the user's next click for a moment.
    if (Math.abs(v.currentTime - target) > threshold) {
      suppress();
      v.currentTime = target;
      lastApplied = { target, at: Date.now() };
    }
    if (st.playing && v.paused) { suppress(); safePlay(v); }
    else if (!st.playing && !v.paused) { suppress(); v.pause(); }
    else if (st.playing && resumeArmed) { resumeArmed = false; pillBase(); }

    markReady();
    if (!heartbeat && msg.fromName) toastFor(msg);
  }

  function toastFor(msg) {
    const who = msg.fromName;
    const st = msg.state || {};
    switch (msg.reason) {
      case 'play':  toast(`▶ ${who} pressed play`); break;
      case 'pause': toast(`⏸ ${who} paused`); break;
      case 'seek':  toast(`⏩ ${who} jumped to ${fmt(st.position)}`); break;
      case 'track': toast(`🎵 ${who} put on ${st.title || 'a new song'}`); break;
    }
  }
  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }

  function navigateTo(st, msg) {
    const now = Date.now();
    if (navigatingTo === st.videoId && now - navigatingAt < 8000) {
      if (msg) pendingSync = { ...msg, receivedAt: msg.receivedAt || now };
      return;
    }
    navigatingTo = st.videoId;
    navigatingAt = now;
    remoteTrackId = st.videoId;
    if (msg) pendingSync = { ...msg, receivedAt: msg.receivedAt || now }; // apply position/play state once we're there
    toast(`🎵 Switching to ${st.title || 'the song your friends are on'}…`);
    // Ask page.js to switch songs inside the app (no reload). tick() falls back to a real
    // navigation if nothing happens within a few seconds.
    spaNav = { id: st.videoId, list: st.list || null, at: now };
    try { window.postMessage({ type: 'la-navigate', videoId: st.videoId, list: st.list || null }, location.origin); } catch {}
  }

  function hardNavigate(videoId, list) {
    remoteTrackId = null;
    const u = new URL('https://music.youtube.com/watch');
    u.searchParams.set('v', videoId);
    if (list) u.searchParams.set('list', list);
    try { sessionStorage.setItem('la-own-nav', videoId); } catch {} // so the next page load knows we did this
    location.assign(u.toString());
  }

  // ----- messages from the background -----
  chrome.runtime.onMessage.addListener((msg) => {
    switch (msg.type) {
      case 'sync':
        inRoom = true;
        me = msg.me ?? me; leader = msg.leader ?? leader; members = msg.members || members;
        if (msg.reason === 'join') { ready = false; toast('🎧 Tuned in — you’re on the wavelength!'); }
        applySync(msg);
        if (msg.reason === 'join') pillBase();
        break;
      case 'room-info':
        inRoom = true;
        me = msg.me ?? me; leader = msg.leader ?? leader; members = msg.members || members;
        if (msg.event?.kind === 'joined' && msg.event.name) toast(`👋 ${msg.event.name} joined`);
        else if (msg.event?.kind === 'left' && msg.event.name) toast(`👋 ${msg.event.name} left`);
        else pillBase();
        break;
      case 'left':
        inRoom = false; ready = false; me = null; leader = null; members = []; pendingSync = null; spaNav = null; remoteTrackId = null; mismatchSince = 0;
        pillBase();
        break;
    }
  });

  // ----- boot -----
  async function hello() {
    // Invite links look like https://music.youtube.com/?wave=ABC123
    let inviteCode = null;
    try {
      const u = new URL(location.href);
      inviteCode = u.searchParams.get('wave');
      if (inviteCode) {
        u.searchParams.delete('wave');
        history.replaceState(history.state, '', u.toString());
      }
    } catch {}

    const r = await send({ type: 'hello' });
    if (r && r.inRoom && r.isPlayer) {
      inRoom = true;
      me = r.me; leader = r.leader; members = r.members || [];
      const myId = getVideoId();
      const roomId = r.state?.videoId || null;
      const navType = performance.getEntriesByType('navigation')[0]?.type; // navigate | reload | back_forward
      let ownNav = null;
      try { ownNav = sessionStorage.getItem('la-own-nav'); sessionStorage.removeItem('la-own-nav'); } catch {}
      if (myId && roomId && myId !== roomId && navType === 'navigate' && ownNav !== myId) {
        // You deliberately opened a different song (pasted a link, opened it in this tab…):
        // put it on for everyone once it starts, rather than yanking you back.
        ready = true;
        trackChange = { since: Date.now(), fromId: null };
        pillBase();
      } else {
        applySync({ reason: 'join', state: r.state, serverTime: r.serverTime, receivedAt: r.receivedAt });
        pillBase();
      }
    } else {
      // Not in a room, or a different YouTube Music tab is the synced one. Stay quiet until told otherwise.
      ready = true;
    }
    if (inviteCode) send({ type: 'join-from-link', room: inviteCode });
  }

  // If we never manage to catch up (e.g. player never appears), don't stay mute forever.
  setTimeout(() => { if (!ready) ready = true; }, 15000);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hello, { once: true });
  else hello();
})();
