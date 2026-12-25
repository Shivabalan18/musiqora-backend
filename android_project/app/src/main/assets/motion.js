// Motion that CSS can't do alone. app.js calls these through window.musiqoraMotion?.x(),
// so the app keeps working if this file is missing.
(function () {
  const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const canAnimate = () => !reduced.matches && typeof Element.prototype.animate === 'function';
  const $ = id => document.getElementById(id);

  // ---------- dock pill ----------
  function initDock() {
    const nav = $('bottom-nav');
    if (!nav) return;
    const pill = document.createElement('span');
    pill.className = 'dock-pill';
    pill.setAttribute('aria-hidden', 'true');
    nav.prepend(pill);
    nav.classList.add('has-pill');

    const place = () => {
      const tab = nav.querySelector('.nav-tab.active');
      if (!tab || !tab.offsetWidth) {
        pill.style.opacity = '0';
        return;
      }
      const wasHidden = pill.style.opacity !== '1';
      if (wasHidden) pill.classList.remove('ready'); // appear in place, don't slide from afar
      pill.style.width = tab.offsetWidth + 'px';
      pill.style.height = tab.offsetHeight + 'px';
      pill.style.transform = `translate(${tab.offsetLeft}px, ${tab.offsetTop}px)`;
      if (wasHidden) void pill.offsetWidth;
      pill.classList.add('ready');
      pill.style.opacity = '1';
    };
    const watcher = new MutationObserver(place);
    nav.querySelectorAll('.nav-tab').forEach(t => watcher.observe(t, { attributes: true, attributeFilter: ['class'] }));
    window.addEventListener('resize', place);
    document.fonts?.ready.then(place);
    place();
  }

  // ---------- lists ----------
  function staggerIn(rows) {
    if (!canAnimate()) return;
    Array.from(rows).slice(0, 12).forEach((row, i) => {
      row.animate(
        [{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }],
        { duration: 420, delay: i * 35, easing: EASE, fill: 'backwards' }
      );
    });
  }

  // Tracklists are re-rendered often (likes, sync); only animate a playlist when it is newly shown.
  let shownPlaylist = null;
  function playlistShown() {
    const view = $('view-playlist');
    const rows = view ? view.querySelectorAll('.song-row') : [];
    if (!rows.length || !view.classList.contains('active')) return;
    const key = rows[0].dataset.id + '|' + (view.querySelector('.hero-title')?.textContent || '');
    if (key === shownPlaylist) return;
    shownPlaylist = key;
    staggerIn(rows);
  }

  function tabChanged(target) {
    if (target === 'playlist') return playlistShown();
    shownPlaylist = null;
    if (target === 'library') staggerIn(document.querySelectorAll('#view-library .lib-playlist-row'));
  }

  // ---------- artwork flight between mini player and disc ----------
  let endFlight = null;
  function flyArtwork(opening) {
    endFlight?.();
    const sheet = $('now-playing-sheet');
    const disc = $('sheet-disc-wrap');
    const thumb = $('mini-thumb');
    if (!canAnimate() || !sheet || !disc || !thumb || !thumb.offsetWidth) return;

    const mini = thumb.getBoundingClientRect();
    const d = disc.getBoundingClientRect();
    // Where the disc sits once the sheet is fully open, wherever the sheet is right now.
    const top = d.top - sheet.getBoundingClientRect().top;
    const img = document.createElement('img');
    img.className = 'art-flight';
    img.alt = '';
    img.src = opening ? thumb.src : ($('sheet-artwork')?.src || thumb.src);
    Object.assign(img.style, { left: d.left + 'px', top: top + 'px', width: d.width + 'px', height: d.height + 'px' });
    document.body.appendChild(img);

    const scale = mini.width / d.width;
    const atMini = {
      transform: `translate(${mini.left - d.left}px, ${mini.top - top}px) scale(${scale})`,
      borderRadius: 12 / scale + 'px'
    };
    const atDisc = { transform: 'none', borderRadius: d.width / 2 + 'px' };
    const hidden = opening ? disc : thumb;
    hidden.style.visibility = 'hidden';
    const anim = img.animate(opening ? [atMini, atDisc] : [atDisc, atMini], { duration: 380, easing: EASE, fill: 'both' });
    const done = () => {
      if (endFlight !== done) return;
      endFlight = null;
      hidden.style.visibility = '';
      anim.cancel();
      img.remove();
    };
    endFlight = done;
    anim.onfinish = done;
  }

  // ---------- new track: text and art settle in ----------
  let lastTrack = null;
  function trackChanged(track) {
    const key = track && (track.id || track.title);
    if (!key || key === lastTrack) return;
    lastTrack = key;
    if (!canAnimate()) return;
    ['mini-title', 'mini-artist', 'sheet-title-card', 'sheet-artist-card'].forEach((id, i) => {
      $(id)?.animate(
        [{ opacity: 0, transform: 'translateX(18px)' }, { opacity: 1, transform: 'none' }],
        { duration: 380, delay: (i % 2) * 50, easing: EASE, fill: 'backwards' }
      );
    });
    $('mini-thumb')?.animate(
      [{ opacity: 0.2, transform: 'scale(0.8)' }, { opacity: 1, transform: 'none' }],
      { duration: 380, easing: EASE }
    );
  }

  // ---------- like burst, from the heart that was tapped ----------
  let lastPress = null;
  document.addEventListener('pointerdown', e => { lastPress = e.target; }, { capture: true, passive: true });

  function liked() {
    const btn = lastPress?.closest?.('#btn-sheet-like, #btn-mini-like, .track-like-btn');
    if (!btn || !canAnimate()) return;
    const r = btn.getBoundingClientRect();
    for (let i = 0; i < 10; i++) {
      const angle = (i / 10) * Math.PI * 2;
      const dist = i % 2 ? 34 : 24;
      const dot = document.createElement('span');
      dot.className = 'like-spark';
      dot.style.left = r.left + r.width / 2 + 'px';
      dot.style.top = r.top + r.height / 2 + 'px';
      if (i % 2) dot.style.background = 'var(--gold-light)';
      document.body.appendChild(dot);
      dot.animate(
        [
          { transform: 'scale(0.4)', opacity: 1 },
          { transform: `translate(${Math.cos(angle) * dist}px, ${Math.sin(angle) * dist}px) scale(1)`, opacity: 1, offset: 0.6 },
          { transform: `translate(${Math.cos(angle) * dist * 1.25}px, ${Math.sin(angle) * dist * 1.25}px) scale(0)`, opacity: 0 }
        ],
        { duration: 560, easing: EASE }
      ).onfinish = () => dot.remove();
    }
  }

  // ---------- play/pause icon ----------
  let wasPlaying = null;
  function playStateChanged(playing) {
    if (playing === wasPlaying) return;
    wasPlaying = playing;
    if (!canAnimate()) return;
    ['mini-play-icon', 'sheet-play-icon'].forEach(id => $(id)?.animate(
      [{ transform: 'scale(0.5) rotate(-45deg)', opacity: 0.3 }, { transform: 'none', opacity: 1 }],
      { duration: 280, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' }
    ));
  }

  window.musiqoraMotion = {
    tabChanged, playlistShown, trackChanged, liked, playStateChanged,
    sheetOpening: () => flyArtwork(true),
    sheetClosing: () => flyArtwork(false)
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initDock);
  else initDock();
})();
