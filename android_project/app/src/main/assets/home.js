/*
 * Musiqora home screen: real content in place of the original design mock-up.
 *
 * - "Top chart" card: today's top chart in the user's languages
 * - "Top playlists": the server's featured playlists
 * - "New releases" and "Charts" shelves (side-scrolling)
 * - Filter pills: All / Charts / New releases / Playlists
 * - Bell: a dot when there are new releases the user hasn't seen
 * - Artist photos that no longer exist on JioSaavn are looked up again
 *
 * Everything is shown from a local copy first (instant start) and refreshed
 * from the server in the background.
 */
(function () {
  'use strict';

  const REFRESH_AFTER_MS = 30 * 60 * 1000;
  const TOP_PLAYLISTS_SHORT = 4;
  const TOP_PLAYLISTS_LONG = 12;
  const SEEN_RELEASE_KEY = 'musiqora_seen_new_release';

  let lastLoadedAt = 0;
  let lastLanguages = '';
  let showAllPlaylists = false;
  let latest = { charts: [], newReleases: [], featured: [] };

  const app = () => window.app || null;

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function capitalize(word) {
    const w = String(word || '');
    return w ? w.charAt(0).toUpperCase() + w.slice(1) : '';
  }

  function userLanguages() {
    try {
      const a = app();
      const profile = (a && a.tasteProfile) || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
      const langs = (profile && Array.isArray(profile.languages) ? profile.languages : [])
        .map(l => String(l).toLowerCase().trim()).filter(Boolean).slice(0, 3);
      if (langs.length) return langs.join(',');
    } catch (_) { }
    return 'tamil,hindi,english';
  }

  function readCache(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { return null; }
  }

  function writeCache(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { }
  }

  /** Calls onData with the saved copy at once, then with the fresh server copy. */
  async function loadList(url, cacheKey, onData) {
    const cached = readCache(cacheKey);
    if (Array.isArray(cached) && cached.length) onData(cached);
    try {
      const res = await fetch(url);
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data) && data.length) {
        writeCache(cacheKey, data);
        onData(data);
      }
    } catch (_) {
      // Offline or server asleep: the saved copy stays on screen.
    }
  }

  // ---------- opening things ----------

  function openItem(item, autoPlay) {
    const a = app();
    if (!a || !item) return;
    if (item.type === 'album') {
      Promise.resolve(a.loadAlbumIntoView(item.id)).then(() => {
        if (autoPlay && a.currentPlaylistSongs && a.currentPlaylistSongs.length) a.playTrackAtIndex(0);
      }).catch(() => a.showToast('Could not open this album'));
    } else if (item.type === 'song') {
      fetch(`/api/online/song/${encodeURIComponent(item.id)}`)
        .then(r => (r.ok ? r.json() : Promise.reject()))
        .then(song => a.playSingleSong(song))
        .catch(() => a.showToast('This song is not available right now'));
    } else {
      a.openOnlinePlaylist(item.id, !!autoPlay);
    }
  }

  // ---------- rendering ----------

  function chartSubtitle(item) {
    if (item.track_count) return `♫ ${item.track_count} songs`;
    if (item.language) return `${capitalize(item.language)} chart`;
    return 'Chart';
  }

  function renderTopChart(charts) {
    const card = document.getElementById('trending-featured-card');
    const top = charts && charts[0];
    if (!card || !top) return;
    const wrap = card.querySelector('.trending-card-thumb-wrap');
    const img = document.getElementById('trending-card-thumb');
    let backdrop = card.querySelector('.trending-card-backdrop');
    if (!backdrop && wrap) {
      backdrop = document.createElement('img');
      backdrop.className = 'trending-card-backdrop';
      backdrop.alt = '';
      backdrop.setAttribute('aria-hidden', 'true');
      wrap.insertBefore(backdrop, wrap.firstChild);
    }
    if (img) {
      img.src = top.cover_url || 'icon.png';
      img.alt = top.title;
      img.style.visibility = '';
    }
    if (backdrop) backdrop.src = top.cover_url || 'icon.png';
    if (wrap) wrap.classList.add('has-art');
    card.classList.remove('is-loading');
    const title = document.getElementById('trending-card-title');
    const sub = document.getElementById('trending-card-sub');
    if (title) title.textContent = top.title;
    if (sub) sub.textContent = chartSubtitle(top);
    card.dataset.itemId = top.id;
  }

  function renderTopPlaylists(featured) {
    const list = document.getElementById('top-playlists-list');
    if (!list || !Array.isArray(featured) || !featured.length) return;
    const count = showAllPlaylists ? TOP_PLAYLISTS_LONG : TOP_PLAYLISTS_SHORT;
    list.innerHTML = featured.slice(0, count).map((pl, idx) => {
      const sub = pl.subtitle || (pl.track_count ? `${pl.track_count} songs` : 'Playlist');
      return `
        <div class="top-playlist-item" data-idx="${idx}">
          <div class="top-pl-avatar-wrap">
            <img class="top-pl-avatar" src="${esc(pl.cover_url || 'icon.png')}" alt="" loading="lazy" onerror="this.src='icon.png'">
          </div>
          <div class="top-pl-info">
            <h4 class="top-pl-title">${esc(pl.title)}</h4>
            <p class="top-pl-sub">${esc(sub)}</p>
          </div>
          <button type="button" class="top-pl-play-btn" aria-label="Play ${esc(pl.title)}">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </button>
        </div>`;
    }).join('');
    const seeAll = document.getElementById('btn-see-all-playlists');
    if (seeAll) seeAll.textContent = showAllPlaylists ? 'Show less' : 'See all';
  }

  function renderShelf(sectionId, rowId, items) {
    const section = document.getElementById(sectionId);
    const row = document.getElementById(rowId);
    if (!section || !row) return;
    if (!Array.isArray(items) || !items.length) {
      section.style.display = 'none';
      return;
    }
    section.style.display = 'block';
    row.innerHTML = items.map((item, idx) => `
      <div class="recent-card home-browse-card" data-idx="${idx}" role="button" tabindex="0">
        <img class="recent-card-thumb" src="${esc(item.cover_url || 'icon.png')}" alt="" loading="lazy" onerror="this.src='icon.png'">
        <div class="recent-card-title">${esc(item.title)}</div>
        <div class="recent-card-artist">${esc(item.type === 'playlist' ? chartSubtitle(item) : item.subtitle)}</div>
      </div>`).join('');
  }

  function updateBell(newReleases) {
    const dot = document.getElementById('home-bell-dot');
    if (!dot) return;
    const newest = newReleases && newReleases[0] && newReleases[0].id;
    const seen = localStorage.getItem(SEEN_RELEASE_KEY);
    dot.style.display = newest && newest !== seen ? 'block' : 'none';
  }

  // ---------- filters ----------

  function applyFilter(filter) {
    document.querySelectorAll('#home-filter-pills-row .cat-pill').forEach(p => {
      p.classList.toggle('active', p.dataset.filter === filter);
    });
    document.querySelectorAll('#view-home [data-home-group]').forEach(el => {
      const show = filter === 'all' || el.dataset.homeGroup === filter;
      el.classList.toggle('home-filter-hidden', !show);
    });
    const view = document.getElementById('view-home');
    if (view && filter !== 'all') {
      const pills = document.getElementById('home-filter-pills-row');
      if (pills) pills.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }

  // ---------- loading ----------

  function refresh(force) {
    const languages = userLanguages();
    if (!force && languages === lastLanguages && Date.now() - lastLoadedAt < REFRESH_AFTER_MS) return;
    lastLanguages = languages;
    lastLoadedAt = Date.now();
    const q = encodeURIComponent(languages);

    loadList(`/api/online/browse?section=charts&languages=${q}`, `musiqora_home_charts_${languages}`, charts => {
      latest.charts = charts;
      renderTopChart(charts);
      renderShelf('home-charts-section', 'home-charts-row', charts.slice(1, 16));
    });
    loadList(`/api/online/browse?section=new_releases&languages=${q}`, `musiqora_home_new_${languages}`, items => {
      latest.newReleases = items;
      renderShelf('home-new-releases-section', 'home-new-releases-row', items.slice(0, 16));
      updateBell(items);
    });
    loadList(`/api/online/featured?languages=${q}`, `musiqora_home_featured_${languages}`, featured => {
      latest.featured = featured;
      renderTopPlaylists(featured);
    });
  }

  function bindEvents() {
    const card = document.getElementById('trending-featured-card');
    card?.addEventListener('click', e => {
      const top = latest.charts[0];
      if (top) openItem(top, !!e.target.closest('#btn-trending-play'));
    });

    document.getElementById('btn-see-all-trending')?.addEventListener('click', () => applyFilter('charts'));

    document.getElementById('btn-see-all-playlists')?.addEventListener('click', () => {
      showAllPlaylists = !showAllPlaylists;
      renderTopPlaylists(latest.featured);
    });

    document.getElementById('top-playlists-list')?.addEventListener('click', e => {
      const row = e.target.closest('.top-playlist-item');
      const pl = row && latest.featured[Number(row.dataset.idx)];
      if (pl) openItem({ ...pl, type: 'playlist' }, !!e.target.closest('.top-pl-play-btn'));
    });

    const shelfClick = (rowId, getItems) => {
      document.getElementById(rowId)?.addEventListener('click', e => {
        const cardEl = e.target.closest('.home-browse-card');
        const item = cardEl && getItems()[Number(cardEl.dataset.idx)];
        if (item) openItem(item, false);
      });
    };
    shelfClick('home-charts-row', () => latest.charts.slice(1, 16));
    shelfClick('home-new-releases-row', () => latest.newReleases.slice(0, 16));

    document.getElementById('home-filter-pills-row')?.addEventListener('click', e => {
      const pill = e.target.closest('.cat-pill');
      if (!pill) return;
      app()?.triggerHaptic?.(10);
      applyFilter(pill.dataset.filter || 'all');
    });

    document.getElementById('btn-home-notifications')?.addEventListener('click', () => {
      const newest = latest.newReleases[0];
      if (newest) localStorage.setItem(SEEN_RELEASE_KEY, newest.id);
      updateBell(latest.newReleases);
      if (latest.newReleases.length) {
        applyFilter('new');
      } else {
        app()?.showToast?.('No new releases yet — check back later');
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refresh(false);
    });
  }

  // ---------- artist photos ----------

  const artistImageRequests = {};

  /** onerror handler for artist photos: looks up the artist's current photo once. */
  function artistImageFallback(img) {
    if (!img || img.dataset.fallbackTried) {
      if (img) { img.onerror = null; img.src = 'icon.png'; }
      return;
    }
    img.dataset.fallbackTried = '1';
    const name = img.dataset.artist || img.alt || '';
    const cacheKey = 'musiqora_artist_img_' + name.toLowerCase();
    const cached = localStorage.getItem(cacheKey);
    if (cached) { img.src = cached; return; }
    img.src = 'icon.png';
    if (!name) return;
    artistImageRequests[name] = artistImageRequests[name] ||
      fetch(`/api/online/artist-image?name=${encodeURIComponent(name)}`)
        .then(r => (r.ok ? r.json() : {}))
        .then(d => d && d.image ? d.image : '')
        .catch(() => '');
    artistImageRequests[name].then(url => {
      if (!url) return;
      try { localStorage.setItem(cacheKey, url); } catch (_) { }
      img.src = url;
    });
  }

  // ---------- styles ----------

  function injectStyles() {
    if (document.getElementById('musiqora-home-styles')) return;
    const style = document.createElement('style');
    style.id = 'musiqora-home-styles';
    style.textContent = `
      .home-shelf { margin-top: 26px; padding: 0 18px; }
      .home-shelf-row {
        display: flex; gap: 12px; overflow-x: auto; overflow-y: hidden;
        margin: 0 -18px; padding: 2px 18px 6px; scroll-padding: 0 18px; scroll-snap-type: x proximity;
        -webkit-overflow-scrolling: touch; scrollbar-width: none;
      }
      .home-shelf-row::-webkit-scrollbar { display: none; }
      .home-shelf-row > * { scroll-snap-align: start; }
      .home-shelf-row .recent-card-title, .home-shelf-row .recent-card-artist {
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .home-filter-hidden { display: none !important; }
      /* Band behind the Android status bar, so scrolled content doesn't run into the
         clock and icons. Above pages (nav is 60), below the player (120) and sheets. */
      .status-bar-scrim {
        position: fixed; top: 0; left: 0; right: 0; height: var(--safe-top, 24px);
        background: linear-gradient(to bottom, rgba(10, 3, 6, 0.94) 0%, rgba(10, 3, 6, 0.8) 70%, rgba(10, 3, 6, 0) 100%);
        z-index: 100; pointer-events: none;
      }
      .home-bottom-spacer { height: calc(180px + env(safe-area-inset-bottom, 0px)); }

      .home-avatar-initial {
        width: 100%; height: 100%; display: flex; align-items: center; justify-content: center;
        font-size: 18px; font-weight: 800; color: #fff;
        background: linear-gradient(135deg, var(--accent-green, #FF5A62) 0%, var(--gold-amber, #7A1E33) 100%);
      }
      .home-greeting-hello { font-size: 12.5px; font-weight: 600; color: rgba(255,255,255,0.6); line-height: 1.2; }
      .home-icon-circle-btn { position: relative; }
      .home-bell-dot {
        position: absolute; top: 9px; right: 10px; width: 9px; height: 9px; border-radius: 50%;
        background: var(--accent-green, #FF5A62); box-shadow: 0 0 0 2px #1a0a0f;
      }

      .trending-featured-card.is-loading .trending-card-thumb-wrap {
        background: linear-gradient(100deg, rgba(255,255,255,0.04) 30%, rgba(255,255,255,0.09) 50%, rgba(255,255,255,0.04) 70%);
        background-size: 200% 100%; animation: musiqoraShimmer 1.4s linear infinite;
      }
      .trending-featured-card.is-loading .trending-play-bubble-btn { display: none; }
      @keyframes musiqoraShimmer { to { background-position: -200% 0; } }
      .trending-card-thumb-wrap.has-art { background: #120608; }
      .trending-card-backdrop {
        position: absolute; inset: -24px; width: calc(100% + 48px); height: calc(100% + 48px);
        object-fit: cover; filter: blur(24px) brightness(0.5) saturate(1.2);
      }
      .trending-card-thumb-wrap.has-art .trending-card-thumb {
        position: relative; width: auto; height: calc(100% - 24px); aspect-ratio: 1 / 1;
        margin: 12px auto; border-radius: 14px; box-shadow: 0 10px 28px rgba(0,0,0,0.55);
      }
      .trending-card-thumb-wrap.has-art .trending-play-bubble-btn {
        top: auto; left: auto; right: 14px; bottom: 14px; transform: none;
      }
      .trending-card-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .top-pl-title, .top-pl-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .top-pl-info { min-width: 0; flex: 1; }
    `;
    document.head.appendChild(style);
  }

  // ---------- start ----------

  function start() {
    injectStyles();
    if (!document.querySelector('.status-bar-scrim')) {
      const scrim = document.createElement('div');
      scrim.className = 'status-bar-scrim';
      scrim.setAttribute('aria-hidden', 'true');
      document.body.appendChild(scrim);
    }
    bindEvents();
    refresh(true);
  }

  window.musiqoraArtistImageFallback = artistImageFallback;
  window.MusiqoraHome = {
    refresh: () => refresh(true),
    applyFilter,
  };

  // Wait for the main app object so album/playlist opening works.
  let tries = 0;
  const wait = setInterval(() => {
    tries += 1;
    if (window.app || tries > 100) {
      clearInterval(wait);
      start();
    }
  }, 150);
})();
