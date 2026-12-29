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
      borderRadius: 6 / scale + 'px'
    };
    const atDisc = { transform: 'none', borderRadius: getComputedStyle(disc).borderTopLeftRadius };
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

  // ---------- home shelves: cards slide in when you scroll to them ----------
  function initShelves() {
    const home = $('view-home');
    if (!home || typeof IntersectionObserver !== 'function') return;
    const scroller = $('view-viewport');
    const known = new WeakSet();
    const watcher = new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting }) => {
      if (!isIntersecting || !target.children.length) return;
      watcher.unobserve(target);
      if (!scroller?.scrollTop || !canAnimate()) return; // not reached by scrolling: the page intro covers it
      Array.from(target.children).slice(0, 5).forEach((card, i) => card.animate(
        [{ opacity: 0, transform: 'translateX(48px)' }, { opacity: 1, transform: 'none' }],
        { duration: 520, delay: i * 60, easing: EASE, fill: 'backwards' }
      ));
    }));
    const find = () => home.querySelectorAll('.home-shelf-row, .top-playlists-list').forEach(row => {
      if (known.has(row)) return;
      known.add(row);
      watcher.observe(row);
    });
    new MutationObserver(find).observe(home, { childList: true, subtree: true });
    find();
  }

  // ---------- covers fade in the first time they load ----------
  const shownCovers = new Set();
  document.addEventListener('load', e => {
    const img = e.target;
    if (img.tagName !== 'IMG' || !img.closest('.view-viewport') || shownCovers.has(img.src)) return;
    shownCovers.add(img.src);
    if (canAnimate()) img.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 320, easing: 'ease-out' });
  }, true);

  // ---------- rooms: people pop in as they join ----------
  function initRoomMembers() {
    const row = $('room-members-row');
    if (!row) return;
    let before = new Set();
    new MutationObserver(() => {
      const chips = Array.from(row.children);
      const fresh = chips.filter(chip => !before.has(chip.title));
      before = new Set(chips.map(chip => chip.title));
      if (!canAnimate()) return;
      fresh.slice(0, 8).forEach((chip, i) => chip.animate(
        [{ opacity: 0, transform: 'scale(0.5)' }, { opacity: 1, transform: 'none' }],
        { duration: 420, delay: i * 60, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)', fill: 'backwards' }
      ));
    }).observe(row, { childList: true });
  }

  // ---------- liquid glass ----------
  // Bends the page at the rim of the floating bars, like thick glass. The filter image has to match
  // the bar's size. Only Chromium can use an SVG filter here; elsewhere the bars keep their plain blur.
  function initGlass() {
    if (!window.chrome && !/Chrome\//.test(navigator.userAgent)) return;
    if ((navigator.deviceMemory || 4) < 4 || typeof ResizeObserver !== 'function') return; // keep small phones smooth
    const holder = document.createElement('div');
    holder.setAttribute('aria-hidden', 'true');
    holder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    document.body.append(holder);
    for (const id of ['bottom-nav', 'mini-player']) {
      const bar = $(id);
      if (!bar) continue;
      const box = document.createElement('div');
      holder.append(box);
      let last = '';
      const draw = () => {
        const w = bar.offsetWidth, h = bar.offsetHeight;
        if (!w || !h) return;
        if (h > 200) { bar.style.removeProperty('--bend'); last = ''; return; } // the computer sidebar is frosted
        const r = Math.min(parseFloat(getComputedStyle(bar).borderTopLeftRadius) || 0, h / 2);
        const size = `${w}x${h}x${r}`;
        if (size === last) return;
        last = size;
        // Red moves the picture sideways, blue up and down; the grey middle leaves it alone
        const map = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="x"><stop stop-color="#f00"/><stop offset="1" stop-color="#000"/></linearGradient><linearGradient id="y" x2="0" y2="1"><stop stop-color="#00f"/><stop offset="1" stop-color="#000"/></linearGradient><filter id="s" x="-20%" y="-50%" width="140%" height="200%"><feGaussianBlur stdDeviation="6"/></filter></defs><rect width="${w}" height="${h}" fill="url(#x)"/><rect width="${w}" height="${h}" fill="url(#y)" style="mix-blend-mode:screen"/><rect x="9" y="9" width="${w - 18}" height="${h - 18}" rx="${Math.max(r - 9, 0)}" fill="#800080" filter="url(#s)"/></svg>`;
        box.innerHTML = `<svg width="0" height="0"><filter id="bend-${id}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feImage x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" href="data:image/svg+xml,${encodeURIComponent(map)}" result="map"/><feDisplacementMap in="SourceGraphic" in2="map" scale="46" xChannelSelector="R" yChannelSelector="B"/></filter></svg>`;
        bar.style.setProperty('--bend', `url(#bend-${id})`);
      };
      new ResizeObserver(draw).observe(bar);
      draw();
    }
  }

  function init() {
    initGlass();
    initDock();
    initShelves();
    initRoomMembers();
  }

  window.musiqoraMotion = {
    tabChanged, playlistShown, trackChanged, liked, playStateChanged,
    sheetOpening: () => flyArtwork(true),
    sheetClosing: () => flyArtwork(false)
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
