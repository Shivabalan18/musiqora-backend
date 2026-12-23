/*
 * Musiqora Wrapped: yearly listening stats and a shareable year-in-review.
 *
 * Stats are kept on the device (localStorage), per calendar year:
 *   - a play is counted after 30 seconds of listening (same rule as taste scores),
 *   - listening time is summed from the player's progress,
 *   - per song, per artist and per language counts.
 * app.js calls MusiqoraStats.recordPlay(track) and MusiqoraStats.addListenSeconds(s).
 *
 * The Wrapped sheet opens from the profile screen at any time ("your year so far"),
 * and a card on the home screen invites the user from 1 December to 15 January.
 */
(function (window, document) {
  'use strict';

  const STORE_KEY = 'musiqora_listening_stats_v1';
  const MAX_SONGS_PER_YEAR = 600;   // trimmed to the most played when exceeded
  const FLUSH_EVERY_SECONDS = 20;   // listening time is saved in batches

  const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function primaryArtist(track) {
    return String((track && track.artist) || '').split(',')[0].trim();
  }

  function trackLanguage(track) {
    const raw = Array.isArray(track && track.language) ? track.language[0] : (track && track.language);
    const lang = String(raw || '').toLowerCase().trim();
    return lang && lang !== 'unknown' ? lang : '';
  }

  const Stats = {
    _data: null,
    _pendingSeconds: 0,

    load() {
      if (this._data) return this._data;
      try {
        this._data = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      } catch (_) {
        this._data = null;
      }
      if (!this._data || typeof this._data !== 'object' || !this._data.years) {
        this._data = { years: {} };
      }
      return this._data;
    },

    save() {
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify(this.load()));
      } catch (_) {
        // Storage full: drop the least played songs and try once more.
        this.trim(true);
        try { localStorage.setItem(STORE_KEY, JSON.stringify(this.load())); } catch (__) { }
      }
    },

    year(y) {
      const key = String(y || new Date().getFullYear());
      const years = this.load().years;
      if (!years[key]) {
        years[key] = { seconds: 0, plays: 0, songs: {}, artists: {}, languages: {}, first_play: Date.now() };
      }
      return years[key];
    },

    recordPlay(track) {
      if (!track || !track.id) return;
      const y = this.year();
      y.plays += 1;
      const song = y.songs[track.id] || { n: 0 };
      song.n += 1;
      // Enough to show and play the song again from Wrapped.
      song.t = track.title || song.t || '';
      song.a = track.artist || song.a || '';
      song.c = track.cover_url || song.c || '';
      song.s = track.stream_url || song.s || '';
      song.r = track.raw_id || song.r || '';
      song.l = trackLanguage(track) || song.l || '';
      y.songs[track.id] = song;

      const artist = primaryArtist(track);
      if (artist) y.artists[artist] = (y.artists[artist] || 0) + 1;
      const lang = trackLanguage(track);
      if (lang) y.languages[lang] = (y.languages[lang] || 0) + 1;

      this.trim(false);
      this.flushSeconds();
      this.save();
    },

    addListenSeconds(seconds) {
      if (!(seconds > 0) || seconds > 5) return; // ignore seeks and stalls
      this._pendingSeconds += seconds;
      if (this._pendingSeconds >= FLUSH_EVERY_SECONDS) {
        this.flushSeconds();
        this.save();
      }
    },

    flushSeconds() {
      if (this._pendingSeconds > 0) {
        this.year().seconds += this._pendingSeconds;
        this._pendingSeconds = 0;
      }
    },

    trim(force) {
      const y = this.year();
      const ids = Object.keys(y.songs);
      const cap = force ? Math.floor(MAX_SONGS_PER_YEAR / 2) : MAX_SONGS_PER_YEAR;
      if (ids.length <= cap) return;
      ids.sort((a, b) => y.songs[b].n - y.songs[a].n)
        .slice(cap)
        .forEach(id => delete y.songs[id]);
    },

    summary(yearNumber) {
      this.flushSeconds();
      const y = this.year(yearNumber);
      const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
      const topSongs = Object.entries(y.songs)
        .sort((a, b) => b[1].n - a[1].n)
        .slice(0, 5)
        .map(([id, s]) => ({
          id, title: s.t, artist: s.a, cover_url: s.c, stream_url: s.s, raw_id: s.r, language: s.l, plays: s.n
        }));
      return {
        year: String(yearNumber || new Date().getFullYear()),
        minutes: Math.round(y.seconds / 60),
        plays: y.plays,
        uniqueSongs: Object.keys(y.songs).length,
        uniqueArtists: Object.keys(y.artists).length,
        topSongs,
        topArtists: top(y.artists, 5).map(([name, plays]) => ({ name, plays })),
        topLanguages: top(y.languages, 3).map(([name, plays]) => ({ name, plays })),
      };
    }
  };

  // ---------------- Wrapped sheet ----------------

  function injectStyles() {
    if (document.getElementById('wrapped-styles')) return;
    const style = document.createElement('style');
    style.id = 'wrapped-styles';
    style.textContent = `
      .wrapped-sheet { max-height: 92vh; overflow-y: auto; }
      .wrapped-hero { border-radius: 20px; padding: 22px 18px; margin-bottom: 14px;
        background: linear-gradient(135deg, #ff3d6e 0%, #8a2be2 55%, #00d2ff 100%); color: #fff; }
      .wrapped-hero h2 { margin: 0 0 4px; font-size: 26px; font-weight: 900; }
      .wrapped-hero p { margin: 0; opacity: .9; font-size: 14px; }
      .wrapped-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 14px; }
      .wrapped-stat { background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.08);
        border-radius: 14px; padding: 12px 6px; text-align: center; }
      .wrapped-stat b { display: block; font-size: 20px; font-weight: 900; color: #fff; }
      .wrapped-stat span { font-size: 11px; color: var(--text-muted, #aaa); }
      .wrapped-section-title { font-weight: 800; font-size: 16px; margin: 16px 0 8px; color: #fff; }
      .wrapped-row { display: flex; align-items: center; gap: 12px; padding: 8px 6px; border-radius: 12px; cursor: pointer; }
      .wrapped-row:active { background: rgba(255,255,255,.06); }
      .wrapped-rank { width: 20px; font-weight: 900; color: #ff3d6e; text-align: center; }
      .wrapped-row img { width: 46px; height: 46px; border-radius: 8px; object-fit: cover; background: #222; }
      .wrapped-row .meta { flex: 1; min-width: 0; }
      .wrapped-row .meta div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .wrapped-row .meta .sub { font-size: 12px; color: var(--text-muted, #aaa); }
      .wrapped-plays { font-size: 12px; color: var(--text-muted, #aaa); }
      .wrapped-actions { display: flex; gap: 10px; margin: 18px 0 calc(28px + env(safe-area-inset-bottom, 0px)); }
      .wrapped-actions button { flex: 1; border: 0; border-radius: 999px; padding: 13px; font-weight: 800; font-size: 15px; cursor: pointer; }
      .wrapped-share { background: #fff; color: #000; }
      .wrapped-play { background: #ff3d6e; color: #fff; }
      .wrapped-empty { text-align: center; color: var(--text-muted, #aaa); padding: 30px 10px; }
      .wrapped-home-card { display: flex; align-items: center; gap: 14px; margin: 12px 16px; padding: 16px;
        border-radius: 18px; cursor: pointer; color: #fff;
        background: linear-gradient(135deg, #ff3d6e 0%, #8a2be2 60%, #00d2ff 100%); }
      .wrapped-home-card b { display: block; font-size: 17px; font-weight: 900; }
      .wrapped-home-card span { font-size: 13px; opacity: .9; }
      .wrapped-home-card .emoji { font-size: 30px; }
    `;
    document.head.appendChild(style);
  }

  function ensureModal() {
    let modal = document.getElementById('modal-wrapped');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.className = 'popup-sheet-overlay';
    modal.id = 'modal-wrapped';
    modal.innerHTML = `
      <div class="popup-sheet-content wrapped-sheet">
        <div class="sheet-drag-handle" data-wrapped-close title="Close" style="cursor: pointer;"></div>
        <div id="wrapped-body"></div>
      </div>`;
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.hasAttribute('data-wrapped-close')) closeWrapped();
    });
    document.body.appendChild(modal);
    return modal;
  }

  function app() {
    return window.app || null;
  }

  function closeWrapped() {
    const modal = document.getElementById('modal-wrapped');
    if (!modal) return;
    if (app() && typeof app().closeModal === 'function') app().closeModal(modal);
    else { modal.classList.remove('active', 'open'); modal.style.display = 'none'; }
  }

  function playSongs(songs, index) {
    const a = app();
    if (!a || !songs.length) return;
    a.currentPlaylistName = 'Your Top Songs';
    a.currentCustomPlaylistId = null;
    a.currentOnlinePlaylistId = null;
    a.currentAlbumId = null;
    a.currentPlaylistSongs = songs.map(s => ({ ...s }));
    a.playTrackAtIndex(index || 0);
    closeWrapped();
  }

  function shareText(sum) {
    const lines = [`🎧 My ${sum.year} on Musiqora`];
    lines.push(`⏱️ ${sum.minutes.toLocaleString()} minutes of music`);
    if (sum.topArtists[0]) lines.push(`🎤 Top artist: ${sum.topArtists[0].name}`);
    if (sum.topSongs.length) {
      lines.push('🔥 Top songs:');
      sum.topSongs.slice(0, 5).forEach((s, i) => lines.push(`${i + 1}. ${s.title} – ${String(s.artist || '').split(',')[0]}`));
    }
    if (sum.topLanguages[0]) lines.push(`🌏 Most played language: ${capitalize(sum.topLanguages[0].name)}`);
    return lines.join('\n');
  }

  function capitalize(s) {
    s = String(s || '');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  async function share(sum) {
    const text = shareText(sum);
    const a = app();
    try {
      if (navigator.share) {
        await navigator.share({ title: `My ${sum.year} on Musiqora`, text });
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.shareText === 'function') {
      window.AndroidBridge.shareText(`My ${sum.year} on Musiqora`, text);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      a && a.showToast && a.showToast('📋 Your Wrapped was copied — paste it anywhere to share');
    } catch (_) {
      a && a.showToast && a.showToast('Sharing is not available on this device');
    }
  }

  function render(sum) {
    const body = document.getElementById('wrapped-body');
    const now = new Date();
    const yearDone = now.getMonth() === 11 || String(now.getFullYear()) !== sum.year;
    const heading = yearDone ? `Your ${sum.year} Wrapped` : `Your ${sum.year} so far`;

    if (sum.plays < 3) {
      body.innerHTML = `
        <div class="wrapped-hero"><h2>${esc(heading)}</h2><p>Your year in music, made from what you play.</p></div>
        <div class="wrapped-empty">Play a few more songs and your Wrapped will appear here.<br>
          A song counts after 30 seconds of listening.</div>`;
      return;
    }

    const topArtist = sum.topArtists[0];
    body.innerHTML = `
      <div class="wrapped-hero">
        <h2>${esc(heading)}</h2>
        <p>${topArtist ? `You played <b>${esc(topArtist.name)}</b> more than anyone else.` : 'Here is your year in music.'}</p>
      </div>
      <div class="wrapped-grid">
        <div class="wrapped-stat"><b>${sum.minutes.toLocaleString()}</b><span>minutes</span></div>
        <div class="wrapped-stat"><b>${sum.uniqueSongs.toLocaleString()}</b><span>songs</span></div>
        <div class="wrapped-stat"><b>${sum.uniqueArtists.toLocaleString()}</b><span>artists</span></div>
      </div>

      <div class="wrapped-section-title">Your top songs</div>
      ${sum.topSongs.map((s, i) => `
        <div class="wrapped-row" data-wrapped-song="${i}">
          <div class="wrapped-rank">${i + 1}</div>
          <img src="${esc(s.cover_url || 'icon.png')}" alt="" loading="lazy">
          <div class="meta"><div>${esc(s.title)}</div><div class="sub">${esc(s.artist)}</div></div>
          <div class="wrapped-plays">${s.plays}×</div>
        </div>`).join('')}

      <div class="wrapped-section-title">Your top artists</div>
      ${sum.topArtists.map((a, i) => `
        <div class="wrapped-row" data-wrapped-artist="${esc(a.name)}">
          <div class="wrapped-rank">${i + 1}</div>
          <div class="meta"><div>${esc(a.name)}</div></div>
          <div class="wrapped-plays">${a.plays} plays</div>
        </div>`).join('')}

      ${sum.topLanguages.length ? `
        <div class="wrapped-section-title">Languages you listened in</div>
        <div class="wrapped-grid">
          ${sum.topLanguages.map(l => `<div class="wrapped-stat"><b>${esc(capitalize(l.name))}</b><span>${l.plays} plays</span></div>`).join('')}
        </div>` : ''}

      <div class="wrapped-actions">
        <button class="wrapped-play" data-wrapped-play-all>▶ Play top songs</button>
        <button class="wrapped-share" data-wrapped-share>Share</button>
      </div>`;

    const playable = sum.topSongs.filter(s => s.stream_url || s.raw_id || s.id);
    body.querySelectorAll('[data-wrapped-song]').forEach(row => {
      row.addEventListener('click', () => playSongs(playable, parseInt(row.dataset.wrappedSong, 10)));
    });
    body.querySelector('[data-wrapped-play-all]')?.addEventListener('click', () => playSongs(playable, 0));
    body.querySelector('[data-wrapped-share]')?.addEventListener('click', () => share(sum));
    body.querySelectorAll('[data-wrapped-artist]').forEach(row => {
      row.addEventListener('click', () => {
        const a = app();
        const name = row.dataset.wrappedArtist;
        if (a && a.inputSearch && typeof a.performSearch === 'function') {
          closeWrapped();
          a.switchTab && a.switchTab('search');
          a.inputSearch.value = name;
          a.performSearch(name);
        }
      });
    });
  }

  function openWrapped() {
    injectStyles();
    const modal = ensureModal();
    render(Stats.summary());
    if (app() && typeof app().openModal === 'function') app().openModal(modal);
    else { modal.classList.add('active', 'open'); modal.style.display = 'flex'; }
  }

  function isWrappedSeason(d) {
    return d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 15);
  }

  /** Home screen invitation, December to mid-January, once the year has some plays. */
  function addHomeCard() {
    const now = new Date();
    if (!isWrappedSeason(now)) return;
    const statsYear = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
    const sum = Stats.summary(statsYear);
    if (sum.plays < 10 || document.getElementById('wrapped-home-card')) return;
    const anchor = document.getElementById('featured-playlists-shelf');
    if (!anchor || !anchor.parentNode) return;
    injectStyles();
    const card = document.createElement('div');
    card.id = 'wrapped-home-card';
    card.className = 'wrapped-home-card';
    card.innerHTML = `<div class="emoji">🎁</div><div><b>Your ${statsYear} Wrapped is here</b>
      <span>${sum.minutes.toLocaleString()} minutes, ${sum.uniqueArtists} artists. See your top songs.</span></div>`;
    card.addEventListener('click', () => {
      injectStyles();
      const modal = ensureModal();
      render(Stats.summary(statsYear));
      if (app() && typeof app().openModal === 'function') app().openModal(modal);
    });
    anchor.parentNode.insertBefore(card, anchor);
  }

  /** "Your year in music" button on the profile screen. */
  function addProfileButton() {
    const stat = document.getElementById('profile-stat-liked');
    const grid = stat && stat.closest('div[style*="grid"]');
    if (!grid || document.getElementById('btn-open-wrapped')) return;
    const btn = document.createElement('button');
    btn.id = 'btn-open-wrapped';
    btn.type = 'button';
    btn.className = 'wrapped-share';
    btn.style.cssText = 'width:100%;border:0;border-radius:999px;padding:12px;font-weight:800;margin:-8px 0 16px;cursor:pointer;background:linear-gradient(135deg,#ff3d6e,#8a2be2);color:#fff;';
    btn.textContent = `🎁 Your ${new Date().getFullYear()} in music`;
    btn.addEventListener('click', openWrapped);
    grid.parentNode.insertBefore(btn, grid.nextSibling);
  }

  window.MusiqoraStats = Stats;
  window.openMusiqoraWrapped = openWrapped;
  window.addEventListener('pagehide', () => { Stats.flushSeconds(); Stats.save(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { Stats.flushSeconds(); Stats.save(); }
  });
  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => { addProfileButton(); addHomeCard(); }, 1500);
  });
})(window, document);
