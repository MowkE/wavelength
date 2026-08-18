// Listen Along — tiny helper that runs in the page's own JS world (manifest "world": "MAIN")
// so it can talk to YouTube's player API, which the isolated content script can't see.
//
//   • Publishes the *currently playing* song (works on Home/Explore/playlist pages where the
//     URL has no ?v=, and reports the real song even while an ad is playing) via a DOM attribute.
//   • Switches songs in-app (no page reload) when the content script asks.

(() => {
  if (window.__listenAlongPage) return;
  window.__listenAlongPage = true;

  const ATTR = 'data-la-player';
  let last = '';

  function read() {
    const p = document.querySelector('#movie_player');
    if (!p || typeof p.getVideoData !== 'function') return null;
    try {
      const d = p.getVideoData() || {};
      return { id: d.video_id || null, title: d.title || '', author: d.author || '' };
    } catch {
      return null;
    }
  }

  setInterval(() => {
    const d = read();
    if (!d) return;
    const s = JSON.stringify(d);
    if (s !== last) { last = s; document.documentElement.setAttribute(ATTR, s); }
  }, 300);

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const m = e.data;
    if (!m || m.type !== 'la-navigate' || typeof m.videoId !== 'string') return;
    const app = document.querySelector('ytmusic-app');
    if (!app) return;
    const watchEndpoint = { videoId: m.videoId };
    if (typeof m.list === 'string' && m.list) watchEndpoint.playlistId = m.list;
    try {
      app.dispatchEvent(new CustomEvent('yt-navigate', {
        bubbles: true, composed: true, detail: { endpoint: { watchEndpoint } },
      }));
    } catch {}
  });
})();
