window.handleSongImageError = function (img, title, artist) {
  if (!img) return;
  if (!img.dataset.hasRecoveredCover && (title || artist)) {
    img.dataset.hasRecoveredCover = '1';
    img.src = `/api/cover/resolve?title=${encodeURIComponent(title || '')}&artist=${encodeURIComponent(artist || '')}`;
  } else {
    img.onerror = null;
    img.src = 'icon.png';
  }
};

// Escapes text before it goes into innerHTML. Song titles come from YouTube and
// other catalogs that anyone can upload to, so they must never be trusted as HTML.
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

// For values passed to inline handlers like onerror="fn(this, ...)": makes a valid JS
// string literal (JSON.stringify) and then escapes it for the HTML attribute, so quotes
// in a song title can neither break the attribute nor inject script.
function jsAttrString(value) {
  return escapeHtml(JSON.stringify(String(value ?? '')));
}

class SpotifyApp {
  escapeHtml(value) {
    return escapeHtml(value);
  }

  // Popular artists per language, for listeners who haven't picked favourites yet.
  // Keep in sync with DEFAULT_ARTISTS_BY_LANGUAGE in server.py.
  defaultArtistsForLanguage(language, count = 5) {
    const map = {
      tamil: ['Anirudh Ravichander', 'A.R. Rahman', 'Sid Sriram', 'Ilaiyaraaja', 'Yuvan Shankar Raja', 'Harris Jayaraj'],
      hindi: ['Arijit Singh', 'Pritam', 'Shreya Ghoshal', 'Vishal-Shekhar', 'Jubin Nautiyal'],
      telugu: ['Thaman S', 'Devi Sri Prasad', 'Sid Sriram', 'M.M. Keeravani', 'Anirudh Ravichander'],
      malayalam: ['Sushin Shyam', 'Vineeth Sreenivasan', 'K.S. Chithra', 'Hesham Abdul Wahab'],
      kannada: ['Arjun Janya', 'Vijay Prakash', 'Sanjith Hegde', 'V. Harikrishna'],
      punjabi: ['Diljit Dosanjh', 'AP Dhillon', 'Karan Aujla', 'Shubh'],
      english: ['Ed Sheeran', 'Taylor Swift', 'The Weeknd', 'Dua Lipa']
    };
    return (map[String(language || 'tamil').toLowerCase()] || map.tamil).slice(0, count);
  }

  // ================= PERMANENT STORAGE LAYER =================
  storageGet(key, defaultVal = null) {
    let raw = null;
    try {
      if (window.AndroidBridge && window.AndroidBridge.getAppData) {
        const val = window.AndroidBridge.getAppData(key);
        if (val && typeof val === 'string' && val.trim().length > 0) {
          raw = val;
        }
      }
    } catch (e) {
      console.warn('AndroidBridge storage read notice for', key, e);
    }
    if (raw === null) {
      try {
        const local = localStorage.getItem(key);
        if (local !== null && local !== undefined && local !== '') {
          raw = local;
        }
      } catch (e) { }
    }
    if (raw === null || raw === undefined || raw === '') {
      return defaultVal;
    }
    try {
      return JSON.parse(raw);
    } catch (_) {
      // Return raw string (handles raw tokens, strings, etc.)
      return raw;
    }
  }

  storageSet(key, val) {
    if (val === null || val === undefined) {
      try {
        if (window.AndroidBridge && window.AndroidBridge.saveAppData) {
          window.AndroidBridge.saveAppData(key, '');
        }
      } catch (_) { }
      try { localStorage.removeItem(key); } catch (_) { }
      return;
    }
    const jsonStr = typeof val === 'string' ? val : JSON.stringify(val);
    try {
      if (window.AndroidBridge && window.AndroidBridge.saveAppData) {
        window.AndroidBridge.saveAppData(key, jsonStr);
      }
    } catch (e) {
      console.warn('AndroidBridge storage write error for', key, e);
    }
    this.saveLocal(key, jsonStr);
  }

  /** Writes to browser storage. When it is full, saved lyrics are cleared to make room. */
  saveLocal(key, text) {
    try {
      localStorage.setItem(key, text);
      return true;
    } catch (_) { }
    try {
      Object.keys(localStorage).filter(k => k.startsWith('musiqora_lyrics_')).forEach(k => localStorage.removeItem(k));
      localStorage.setItem(key, text);
      return true;
    } catch (e) {
      console.warn('Could not save', key, e);
      if (!this._storageFullShown) {
        this._storageFullShown = true;
        // A moment later, so the message about the tap itself does not hide it
        setTimeout(() => this.showToast('⚠️ Storage is full. New changes may not be saved on this device.'), 2600);
      }
      return false;
    }
  }

  getAuthToken() {
    const raw = this.storageGet('musiqora_auth_token', null);
    if (raw && typeof raw === 'string' && raw.trim().length > 0 && raw !== 'null' && raw !== 'undefined') {
      return raw.trim();
    }
    try {
      const local = localStorage.getItem('musiqora_auth_token');
      if (local && local.trim().length > 0 && local !== 'null' && local !== 'undefined') {
        try {
          const parsed = JSON.parse(local);
          if (typeof parsed === 'string') return parsed.trim();
        } catch (_) {
          return local.trim();
        }
      }
    } catch (_) { }
    return null;
  }

  getDeviceCredentials() {
    let devId = '';
    let devName = 'Web Client';
    if (window.AndroidBridge && typeof window.AndroidBridge.getDeviceId === 'function') {
      try {
        devId = window.AndroidBridge.getDeviceId();
      } catch (_) { }
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.getDeviceModel === 'function') {
      try {
        devName = window.AndroidBridge.getDeviceModel();
      } catch (_) { }
    }
    if (!devId) {
      devId = this.storageGet('musiqora_device_id', null);
      if (!devId) {
        devId = 'dev_' + Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
        this.storageSet('musiqora_device_id', devId);
      }
    }
    let devSecret = this.storageGet('musiqora_device_secret', null);
    if (!devSecret) {
      try {
        const arr = new Uint8Array(24);
        crypto.getRandomValues(arr);
        devSecret = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
      } catch (_) {
        devSecret = 'sec_' + Math.random().toString(36).substring(2) + Date.now().toString(36);
      }
      this.storageSet('musiqora_device_secret', devSecret);
    }
    return { device_id: devId, device_secret: devSecret, device_name: devName };
  }

  flushPendingRevocations() {
    try {
      const raw = localStorage.getItem('musiqora_pending_revocation_tokens');
      if (!raw) return;
      const tokens = JSON.parse(raw);
      if (!Array.isArray(tokens) || tokens.length === 0) return;
      fetch(`${this.getServerBaseUrl()}/api/auth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokens })
      }).then(res => {
        if (res.ok) localStorage.removeItem('musiqora_pending_revocation_tokens');
      }).catch(() => { });
    } catch (_) { }
  }

  constructor() {
    this.audio = document.getElementById('global-audio-player');
    this.secondaryAudio = document.getElementById('secondary-audio-player');
    this.crossfadeSeconds = parseInt(localStorage.getItem('musiqora_crossfade') ?? '4', 10);
    this.isPrebufferingEnabled = JSON.parse(localStorage.getItem('musiqora_prebuffer') ?? 'true');
    this.isCrossfading = false;
    this.crossfadeTimer = null;
    this.prebufferedTrackId = null;
    this.currentPlaylistName = 'Trending in India';
    this.currentPlaylistSongs = [];
    this.currentIndex = -1;
    this.currentTrack = null;
    this.isPlaying = false;
    this.isShuffle = false;
    this.repeatMode = 0; // 0: off, 1: all, 2: one

    // Offline & Liked sets (Backed by native permanent app storage)
    this.likedSongs = new Set(this.storageGet('spotify_liked', []));
    this.likedTracksCache = this.storageGet('musiqora_liked_tracks_cache', {});
    this.downloadedTracksMap = new Map();
    this.onlineFeaturedPlaylists = [];

    // Synced Karaoke Lyrics
    this.lyricsLines = [];
    this.hasSyncedLyrics = false;
    this.currentLyricIndex = -1;

    // Sleep Timer
    this.sleepTimerId = null;
    this.sleepTimerMode = null;
    this.sleepTimerEndTimestamp = null;

    // Web Audio 5-Band Equalizer
    this.audioCtx = null;
    this.subBassFilter = null;
    this.bassFilter = null;
    this.midFilter = null;
    this.upperMidFilter = null;
    this.trebleFilter = null;
    this.audioSourceNode = null;
    this.eqBands = JSON.parse(localStorage.getItem('musiqora_eq_bands') || '{"subBass":0,"bass":0,"mid":0,"upperMid":0,"treble":0}');
    this.eqPreset = localStorage.getItem('musiqora_eq_preset') || 'flat';

    this.lastSaveTime = 0;

    // Spotify Search Suite State
    this.searchTimer = null;
    this.autoTimer = null;
    this.searchAbortController = null;
    this.autoAbortController = null;
    this.searchRequestId = 0;
    this.autoSelectedIndex = -1;
    this.searchCurrentPage = 1;
    this.searchHasMore = false;
    this.searchIsLoadingMore = false;
    this.currentSearchData = null;
    this.recentSearches = this.storageGet('musiqora_recent_searches', []);

    // UI, UX & Visual Polish State
    this.ambientR = 245;
    this.ambientG = 206;
    this.ambientB = 98;
    this.isVisualizerRunning = false;
    this.visAnimationId = null;
    this.visAmp = 0;

    // Spotify Suite State: Clean initialization (User playlists are preserved)
    const savedPls = this.storageGet('musiqora_custom_playlists', null);
    if (Array.isArray(savedPls)) {
      this.customPlaylists = savedPls;
    } else {
      this.customPlaylists = [];
    }
    this.storageSet('musiqora_custom_playlists', this.customPlaylists);

    const savedArtists = JSON.parse(localStorage.getItem('musiqora_followed_artists') || 'null');
    if (Array.isArray(savedArtists)) {
      this.followedArtists = savedArtists.filter(a => a.id !== 'artist_sanjeevani' && a.name !== 'Sanjeevani Bhelande');
    } else {
      this.followedArtists = [];
    }
    localStorage.setItem('musiqora_followed_artists', JSON.stringify(this.followedArtists));
    this.recentlyPlayed = JSON.parse(localStorage.getItem('musiqora_recently_played') || '[]');
    this.recentPlaylists = JSON.parse(localStorage.getItem('musiqora_recent_playlists') || '[]');
    this.tasteAffinities = JSON.parse(localStorage.getItem('musiqora_taste_affinities') || '{}');
    this.libraryVersion = parseInt(localStorage.getItem('musiqora_lib_ver') || '0', 10);
    this.newlyLikedIds = new Set(JSON.parse(localStorage.getItem('musiqora_newly_liked') || '[]'));
    this.playlistBases = JSON.parse(localStorage.getItem('musiqora_playlist_bases') || '{}');
    this.deletedPlaylistIds = new Set(JSON.parse(localStorage.getItem('musiqora_deleted_playlist_ids') || '[]'));
    this.unlikedSongIds = new Set(JSON.parse(localStorage.getItem('musiqora_unliked_song_ids') || '[]'));
    this.sessionSkippedArtists = new Set();
    this.blacklistedArtists = new Set(JSON.parse(localStorage.getItem('musiqora_blacklisted_artists') || '[]'));
    this.hiddenSongs = new Set(JSON.parse(localStorage.getItem('musiqora_hidden_songs') || '[]'));
    this.blockedContentManager = window.BlockedContentManager ? new window.BlockedContentManager(this) : null;
    this.offlineRecoPool = JSON.parse(localStorage.getItem('musiqora_offline_reco_pool') || '[]');
    this.spotlightTracksCache = {};
    this.dailyMixesTrackCache = {};
    this.timeContextSongs = [];
    this.trackPlayStartTime = null;
    this.trackPlaybackLogged = false;
    this.isAutoplay = JSON.parse(localStorage.getItem('musiqora_autoplay') ?? 'true');
    this.upNextQueue = [];
    this.activeSongOptionTrack = null;
    this.activeSongOptionIndex = -1;
    this.activeSongOptionIsCustom = false;
    this.currentCustomPlaylistId = null;
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;
    this.volume = 1.0;
    this.isMuted = false;
    this.isScrubbing = false;
    this.speeds = [0.8, 1.0, 1.25, 1.5, 2.0];
    this.currentSpeedIndex = 1;

    this.initElements();
    this.initAuthSystem(); // Initialize auth early so session & gateway state are established!

    // URL or session check for Auth Gateway
    const urlWantsLogin = window.location.search.includes('login') || window.location.hash.includes('login');
    const isGuestOrNew = !this.currentUser || this.currentUser.id === 0 || this.currentUser.email === 'guest@musiqora.local';
    // Show the welcome screen once; a guest who tapped Start shouldn't see it on every launch.
    if ((isGuestOrNew && !this.hasSeenWelcome()) || urlWantsLogin) {
      this.showAuthGateway();
    } else {
      this.hideAuthGateway();
    }

    this.initEventListeners();
    this.initAudioEngine();
    this.loadOfflineCatalog();
    this.restorePlaybackState();

    // Initial load: Featured Indian music & Quick Grid
    this.loadOnlineFeatured('tamil,hindi,english,telugu');
    this.renderQuickPlaylistsGrid();
    this.renderUserPlaylistsHome();
    this.renderRecentlyPlayedHome();
    this.renderSpotlightDiscovery();
    this.loadHomeRecommendations();
    this.loadInterestBasedRecommendations();
    this.renderDailyMixesShelf();
    this.renderTimeContextShelf();
    this.initOfflineRecommendationCache();
    this.initVolumeControls();
    this.updateAutoplayUI();
    this.renderRecentSearches();
    this.applyLibraryViewMode();
    this.updateSortLabel();
    this.renderUnifiedLibrary();
    this.updateLibraryPinnedCounts();
    this.updateQueueBadge();
    this.initTasteOnboarding();
    this.initFamilyProfiles();
    this.initFamilyBlends();
    this.initJamSession();
    this.initNetworkInfo();

    const btnSheetTimer = document.getElementById('btn-sheet-sleep-timer');
    if (btnSheetTimer) {
      btnSheetTimer.addEventListener('click', () => this.openSleepTimerModal());
    }

    // Register service worker if available
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => { });
    }

    // Expose app globally for AndroidBridge callbacks
    window.app = this;
    window.setDynamicIslandMode = (enable) => this.toggleDynamicIsland(enable);
  }

  initElements() {
    // Views
    this.viewHome = document.getElementById('view-home');
    this.viewPlaylist = document.getElementById('view-playlist');
    this.viewSearch = document.getElementById('view-search');
    this.viewLibrary = document.getElementById('view-library');
    this.viewRooms = document.getElementById('view-rooms');
    this.viewport = document.getElementById('view-viewport');

    // Nav
    this.navTabs = document.querySelectorAll('.nav-tab');

    // Mini Player
    this.miniPlayer = document.getElementById('mini-player');
    this.miniThumb = document.getElementById('mini-thumb');
    this.miniTitle = document.getElementById('mini-title');
    this.miniArtist = document.getElementById('mini-artist');
    this.miniPlayBtn = document.getElementById('btn-mini-play-pause');
    this.miniPlayIcon = document.getElementById('mini-play-icon');
    this.miniLikeBtn = document.getElementById('btn-mini-like');
    this.miniDownloadBtn = document.getElementById('btn-mini-download');
    this.miniProgressTrack = document.getElementById('mini-progress-track');
    this.miniProgressLine = document.getElementById('mini-progress-line');

    // Now Playing Sheet
    this.nowPlayingSheet = document.getElementById('now-playing-sheet');
    this.sheetCollapseBtn = document.getElementById('btn-sheet-collapse');
    this.sheetArtwork = document.getElementById('sheet-artwork');
    this.sheetArtworkGlow = document.getElementById('sheet-artwork-glow');
    this.sheetTitle = document.getElementById('sheet-title');
    this.sheetArtist = document.getElementById('sheet-artist');
    this.sheetPlaylistName = document.getElementById('sheet-playlist-name');
    this.sheetLikeBtn = document.getElementById('btn-sheet-like');
    this.sheetDownloadBtn = document.getElementById('btn-sheet-download');
    this.sheetPlayBtn = document.getElementById('btn-ctrl-play-pause');
    this.sheetPlayIcon = document.getElementById('sheet-play-icon');
    this.sheetPrevBtn = document.getElementById('btn-ctrl-prev');
    this.sheetNextBtn = document.getElementById('btn-ctrl-next');
    this.sheetShuffleBtn = document.getElementById('btn-ctrl-shuffle');
    this.sheetRepeatBtn = document.getElementById('btn-ctrl-repeat');
    this.sheetLoopBtn = document.getElementById('btn-ctrl-loop');
    this.scrubSlider = document.getElementById('scrub-slider');
    this.btnSkipBack15 = document.getElementById('btn-skip-back-15');
    this.btnSkipFwd15 = document.getElementById('btn-skip-fwd-15');
    this.timeCurrent = document.getElementById('time-current');
    this.timeDuration = document.getElementById('time-duration');
    this.playerAudioSource = document.getElementById('player-audio-source');

    // Tools & Modals
    this.btnSheetTimer = document.getElementById('btn-sheet-sleep-timer');
    this.btnToolTimer = document.getElementById('btn-sheet-sleep-timer') || document.getElementById('btn-tool-timer');
    this.btnToolEq = document.getElementById('btn-tool-eq');
    this.btnToolSpeed = document.getElementById('btn-tool-speed');
    this.btnToolQueue = document.getElementById('btn-tool-queue');
    this.btnToolLyrics = document.getElementById('btn-tool-lyrics');
    this.speedBadge = document.getElementById('speed-badge');
    this.timerBadge = document.getElementById('sheet-timer-badge') || document.getElementById('timer-badge');

    this.modalTimer = document.getElementById('modal-sleep-timer');
    this.sleepTimerStatus = document.getElementById('sleep-timer-status');
    this.sleepTimerTickInterval = null;
    this.modalEq = document.getElementById('modal-equalizer');
    this.modalQueue = document.getElementById('modal-queue');
    this.modalLyrics = document.getElementById('modal-lyrics');
    this.queueList = document.getElementById('queue-list');
    this.lyricsScrollBox = document.getElementById('lyrics-scroll-box');
    this.lyricsSongTitle = document.getElementById('lyrics-song-title');
    this.lyricsOfflineBadge = document.getElementById('lyrics-offline-badge');
    this.btnLyricsFontDec = document.getElementById('btn-lyrics-font-dec');
    this.btnLyricsFontInc = document.getElementById('btn-lyrics-font-inc');
    this.btnLyricsSing = document.getElementById('btn-lyrics-sing');
    this.btnLyricsScript = document.getElementById('btn-lyrics-script');
    this.btnLyricsJumpSync = document.getElementById('btn-lyrics-jump-sync');
    this.lyricsAmbientBackdrop = document.getElementById('lyrics-ambient-backdrop');
    this.lyricsMiniProgressTrack = document.getElementById('lyrics-mini-progress-track');
    this.lyricsMiniProgressFill = document.getElementById('lyrics-mini-progress-fill');
    this.lyricsMiniTimeCurr = document.getElementById('lyrics-mini-time-curr');
    this.lyricsMiniTimeDur = document.getElementById('lyrics-mini-time-dur');
    this.btnLyricsPrev = document.getElementById('btn-lyrics-prev');
    this.btnLyricsPlayPause = document.getElementById('btn-lyrics-play-pause');
    this.lyricsMiniPlayIcon = document.getElementById('lyrics-mini-play-icon');
    this.btnLyricsNext = document.getElementById('btn-lyrics-next');
    this.isSingModeActive = false;
    this.isRomanScriptActive = false;
    this.isUserScrollingLyrics = false;
    this.lyricsScrollTimeout = null;
    this.lyricsFontSizeScale = parseFloat(localStorage.getItem('musiqora_lyrics_scale')) || 1.0;
    if (this.lyricsScrollBox) {
      this.lyricsScrollBox.style.setProperty('--lyrics-scale', this.lyricsFontSizeScale);
    }

    // Audio Studio Tabs
    this.tabBtnEq = document.getElementById('tab-btn-eq');
    this.tabBtnPlayback = document.getElementById('tab-btn-playback');
    this.tabBtnBlocked = document.getElementById('tab-btn-blocked');
    this.tabContentEq = document.getElementById('tab-content-eq');
    this.tabContentPlayback = document.getElementById('tab-content-playback');
    this.tabContentBlocked = document.getElementById('tab-content-blocked');
    this.btnClearAllBlocked = document.getElementById('btn-clear-all-blocked');
    this.btnStorageOpenBlocked = document.getElementById('btn-storage-open-blocked');

    // 5-Band Equalizer Sliders & Value Labels
    this.sliderSubBass = document.getElementById('slider-sub-bass');
    this.sliderBass = document.getElementById('slider-bass');
    this.sliderMid = document.getElementById('slider-mid');
    this.sliderUpperMid = document.getElementById('slider-upper-mid');
    this.sliderTreble = document.getElementById('slider-treble');
    this.valSubBass = document.getElementById('val-sub-bass');
    this.valBass = document.getElementById('val-bass');
    this.valMid = document.getElementById('val-mid');
    this.valUpperMid = document.getElementById('val-upper-mid');
    this.valTreble = document.getElementById('val-treble');

    // Playback Settings Elements
    this.toggleAutoplaySetting = document.getElementById('toggle-autoplay-setting');
    // "Download songs you like": real downloads exist only in the Android app.
    const autoDlRow = document.getElementById('setting-auto-download-likes');
    const autoDlToggle = document.getElementById('toggle-auto-download-likes');
    if (autoDlRow && autoDlToggle && window.AndroidBridge && typeof window.AndroidBridge.downloadTrack === 'function') {
      autoDlRow.style.display = '';
      autoDlToggle.checked = localStorage.getItem('musiqora_auto_download_likes') === '1';
      autoDlToggle.addEventListener('change', () => {
        localStorage.setItem('musiqora_auto_download_likes', autoDlToggle.checked ? '1' : '0');
        this.showToast(autoDlToggle.checked ? '📥 Songs you like will be downloaded' : 'Auto-download turned off');
      });
    }
    this.sliderCrossfade = document.getElementById('slider-crossfade');
    this.valCrossfade = document.getElementById('val-crossfade');
    this.togglePrebufferSetting = document.getElementById('toggle-prebuffer-setting');

    // Spotify Search Suite Elements
    this.searchForm = document.getElementById('search-form');
    this.inputSearch = document.getElementById('input-search');
    this.btnSearchClear = document.getElementById('btn-search-clear');
    this.searchFilterChips = document.getElementById('search-filter-chips');
    this.searchFilterBtns = document.querySelectorAll('.search-filter-chips .chip');
    this.searchLangChips = document.getElementById('search-lang-chips');
    this.searchLangBtns = document.querySelectorAll('.search-lang-chips .lang-chip');
    // Default to "All": the user's language still ranks first, but other songs can be found.
    // A chip the user picked (including "All") is kept across launches.
    // Older versions saved the profile language here automatically; reset that once.
    if (localStorage.getItem('musiqora_search_lang_v2') !== '1') {
      localStorage.setItem('musiqora_search_lang', 'all');
      localStorage.setItem('musiqora_search_lang_v2', '1');
    }
    const savedSearchLang = localStorage.getItem('musiqora_search_lang');
    this.activeSearchLang = savedSearchLang || 'all';
    this.searchAutocompletePanel = document.getElementById('search-autocomplete-panel');
    this.recentSearchesSection = document.getElementById('recent-searches-section');
    this.recentSearchesList = document.getElementById('recent-searches-list');
    this.btnClearRecentSearches = document.getElementById('btn-clear-recent-searches');
    this.searchResultsContainer = document.getElementById('search-results-container');
    this.searchTopResultWrapper = document.getElementById('search-top-result-wrapper');
    this.searchTopResultCard = document.getElementById('search-top-result-card');
    this.searchSongAlbumCard = document.getElementById('search-song-album-card');
    this.searchSongsSection = document.getElementById('search-songs-section');
    this.searchSongsHeading = document.getElementById('search-songs-heading');
    this.btnSearchSeeAllSongs = document.getElementById('btn-search-see-all-songs');
    this.searchResultsList = document.getElementById('search-results-list');
    this.searchArtistsSection = document.getElementById('search-artists-section');
    this.searchArtistsGrid = document.getElementById('search-artists-grid');
    this.searchAlbumsSection = document.getElementById('search-albums-section');
    this.searchAlbumsGrid = document.getElementById('search-albums-grid');
    this.searchPlaylistsSection = document.getElementById('search-playlists-section');
    this.searchPlaylistsGrid = document.getElementById('search-playlists-grid');
    this.browseCategoriesSection = document.getElementById('browse-categories-section');
    this.searchQuickPicksSection = document.getElementById('search-quick-picks-section');
    this.searchOfflineTag = document.getElementById('search-offline-status');
    this.searchDidYouMean = document.getElementById('search-did-you-mean');
    this.searchLoadMoreWrap = document.getElementById('search-load-more-wrap');
    this.btnSearchLoadMore = document.getElementById('btn-search-load-more');

    // Home Discovery & Top Charts
    this.homeFilterChips = document.getElementById('home-filter-chips');
    this.topChartsShelf = document.getElementById('top-charts-shelf');

    // Playlist & Artist Hero
    this.heroArt = document.getElementById('playlist-hero-art');
    this.heroTitle = document.getElementById('playlist-hero-title');
    this.heroStats = document.getElementById('playlist-hero-stats');
    this.heroPlayBtn = document.getElementById('btn-hero-play-all');
    this.heroPlayIcon = document.getElementById('hero-play-icon');
    this.heroBackBtn = document.getElementById('btn-playlist-back');
    this.playlistTracklist = document.getElementById('playlist-tracklist');
    this.artistDiscographySection = document.getElementById('artist-discography-section');
    this.artistAlbumsGrid = document.getElementById('artist-albums-grid');
    this.btnPlaylistDownload = document.getElementById('btn-playlist-download');
    this.btnPlaylistShuffle = document.getElementById('btn-playlist-shuffle');
    this.playlistOrderBadge = document.getElementById('playlist-order-badge');
    this.btnCustomPlMenu = document.getElementById('btn-custom-pl-menu');
    this.playlistRecommendationsSection = document.getElementById('playlist-recommendations-section');
    this.playlistRecoTracklist = document.getElementById('playlist-reco-tracklist');
    this.btnRefreshRecos = document.getElementById('btn-refresh-recos');
    this.homeRecommendationsSection = document.getElementById('home-recommendations-section');
    this.homeRecoScrollRow = document.getElementById('home-reco-scroll-row');
    this.madeForYouSection = document.getElementById('made-for-you-section');
    this.dailyMixesScrollRow = document.getElementById('daily-mixes-scroll-row');
    this.timeContextSection = document.getElementById('time-context-section');
    this.timeContextScrollRow = document.getElementById('time-context-scroll-row');
    this.timeContextShelfTitle = document.getElementById('time-context-shelf-title');
    this.timeContextShelfSubtitle = document.getElementById('time-context-shelf-subtitle');
    this.btnPlayTimeContext = document.getElementById('btn-play-time-context');
    this.spotlightSection = document.getElementById('spotlight-discovery-section');
    this.spotlightCardsRow = document.getElementById('spotlight-discovery-cards-row');
    this.optActionHideSong = document.getElementById('opt-action-hide-song');
    this.optActionBlockArtist = document.getElementById('opt-action-block-artist');
    this.optBlockArtistText = document.getElementById('opt-block-artist-text');

    // Real-Time Download Progress Banner
    this.playlistDownloadProgressBar = document.getElementById('playlist-download-progress-bar');
    this.dlProgressText = document.getElementById('dl-progress-text');
    this.dlProgressPercent = document.getElementById('dl-progress-percent');
    this.dlProgressFill = document.getElementById('dl-progress-fill');

    // Library Redesign Elements
    this.btnLibProfile = document.getElementById('btn-lib-profile');
    this.chipLibPlaylists = document.getElementById('chip-lib-playlists');
    this.chipLibArtists = document.getElementById('chip-lib-artists');
    this.chipLibDownloaded = document.getElementById('chip-lib-downloaded');
    this.btnLibAddPlaylist = document.getElementById('btn-lib-add-playlist');
    this.btnLibSearch = document.getElementById('btn-lib-search');
    this.libSearchBox = document.getElementById('lib-search-box');
    this.inputLibSearch = document.getElementById('input-lib-search');
    this.btnLibSearchClear = document.getElementById('btn-lib-search-clear');
    this.btnLibSort = document.getElementById('btn-lib-sort');
    this.libSortLabel = document.getElementById('lib-sort-label');
    this.btnLibViewToggle = document.getElementById('btn-lib-view-toggle');
    this.svgLibViewList = document.getElementById('svg-lib-view-list');
    this.svgLibViewGrid = document.getElementById('svg-lib-view-grid');
    this.libSubBar = document.getElementById('lib-sub-bar');
    this.libCustomContainer = document.getElementById('lib-custom-playlists-container');
    this.libLocalSection = document.getElementById('lib-local-section');
    this.navTabCreate = document.getElementById('nav-tab-create');

    this.libraryViewMode = localStorage.getItem('musiqora_lib_view') || 'list';
    this.librarySortMode = localStorage.getItem('musiqora_lib_sort') || 'recents';
    this.librarySearchQuery = '';
    this.currentLibraryFilter = null; // null (all), 'playlists', 'artists', 'downloaded'

    // Local Device Audio Scanner
    this.btnScanLocal = document.getElementById('btn-scan-local');
    this.inputLocalFiles = document.getElementById('input-local-files');
    this.localScannerStatus = document.getElementById('local-scanner-status');
    this.localTracksList = document.getElementById('local-tracks-list');
    this.localTracks = JSON.parse(localStorage.getItem('musiqora_local_tracks') || '[]');
    this.restoreImportedFiles();

    // Storage & Cache Manager (Modal)
    this.modalStorageManager = document.getElementById('modal-storage-manager');
    this.btnCloseStorageModal = document.getElementById('btn-close-storage-modal');
    this.storageTotalStat = document.getElementById('storage-total-stat');
    this.storageSongsStat = document.getElementById('storage-songs-stat');
    this.barSegAudio = document.getElementById('bar-seg-audio');
    this.barSegArt = document.getElementById('bar-seg-art');
    this.barSegFree = document.getElementById('bar-seg-free');
    this.legendAudioText = document.getElementById('legend-audio-text');
    this.legendArtText = document.getElementById('legend-art-text');
    this.btnStorageClearAll = document.getElementById('btn-storage-clear-all');
    this.btnStorageClearCache = document.getElementById('btn-storage-clear-cache');
    this.btnStorageExportBackup = document.getElementById('btn-storage-export-backup');
    this.btnStorageImportBackup = document.getElementById('btn-storage-import-backup');
    this.fileInputRestoreBackup = document.getElementById('file-input-restore-backup');
    this.modalDuplicateConfirm = document.getElementById('modal-duplicate-confirm');
    this.btnDupCancel = document.getElementById('btn-dup-cancel');
    this.btnDupConfirm = document.getElementById('btn-dup-confirm');
    this.dupModalTitle = document.getElementById('dup-modal-title');
    this.dupModalDesc = document.getElementById('dup-modal-desc');
    this.storageTracksList = document.getElementById('storage-tracks-list');

    // Queue Modal
    this.queueTitle = document.getElementById('queue-title');
    this.queueCountSub = document.getElementById('queue-count-sub');
    this.btnQueueClear = document.getElementById('btn-queue-clear');

    // Custom Playlist Edit & Options Modals
    this.modalCustomPlOptions = document.getElementById('modal-custom-playlist-options');
    this.customPlOptionsTitle = document.getElementById('custom-pl-options-title');
    this.optPlAddUrl = document.getElementById('opt-pl-add-url');
    this.optPlShare = document.getElementById('opt-pl-share');
    this.optPlEdit = document.getElementById('opt-pl-edit');
    this.optPlDownloadAll = document.getElementById('opt-pl-download-all');
    this.optPlDelete = document.getElementById('opt-pl-delete');
    this.modalSharePlaylist = document.getElementById('modal-share-playlist');
    this.sharePlName = document.getElementById('share-pl-name');
    this.sharePlMeta = document.getElementById('share-pl-meta');
    this.sharePlCover = document.getElementById('share-pl-cover');
    this.sharePlQrImg = document.getElementById('share-pl-qr-img');
    this.shareCodeDisplay = document.getElementById('share-code-display');
    this.btnCopyShareCode = document.getElementById('btn-copy-share-code');
    this.btnCopyShareLink = document.getElementById('btn-copy-share-link');
    this.btnNativeShare = document.getElementById('btn-native-share');
    this.btnCloseShareModal = document.getElementById('btn-close-share-modal');
    this.modalSharedReceived = document.getElementById('modal-shared-received');
    this.receivedPlTitle = document.getElementById('received-pl-title');
    this.receivedPlSubtitle = document.getElementById('received-pl-subtitle');
    this.receivedPlCover = document.getElementById('received-pl-cover');
    this.receivedTracksPreview = document.getElementById('received-tracks-preview');
    this.btnReceivedPlayNow = document.getElementById('btn-received-play-now');
    this.btnReceivedSaveLibrary = document.getElementById('btn-received-save-library');
    this.btnCloseReceivedModal = document.getElementById('btn-close-received-modal');
    this.modalEditPlaylist = document.getElementById('modal-edit-playlist');
    this.inputEditPlaylistName = document.getElementById('input-edit-playlist-name');
    this.inputEditPlaylistDesc = document.getElementById('input-edit-playlist-desc');
    this.btnCancelEditPlaylist = document.getElementById('btn-cancel-edit-playlist');
    this.btnConfirmEditPlaylist = document.getElementById('btn-confirm-edit-playlist');

    // Playlist Selection & Deletion Elements
    this.optPlSelect = document.getElementById('opt-pl-select');
    this.btnLibSelectMode = document.getElementById('btn-lib-select-mode');
    this.libSelectBtnText = document.getElementById('lib-select-btn-text');
    this.libSelectionBar = document.getElementById('lib-selection-bar');
    this.libSelectionCount = document.getElementById('lib-selection-count');
    this.btnLibSelectAll = document.getElementById('btn-lib-select-all');
    this.btnCancelPlaylistSelection = document.getElementById('btn-cancel-playlist-selection');
    this.btnDeleteSelectedPlaylists = document.getElementById('btn-delete-selected-playlists');
    this.libDeleteBtnText = document.getElementById('lib-delete-btn-text');
    this.modalConfirmDelete = document.getElementById('modal-confirm-delete');
    this.confirmDeleteTitle = document.getElementById('confirm-delete-title');
    this.confirmDeleteMessage = document.getElementById('confirm-delete-message');
    this.btnCancelDelete = document.getElementById('btn-cancel-delete');
    this.btnConfirmDelete = document.getElementById('btn-confirm-delete');

    this.isPlaylistSelectionMode = false;
    this.selectedPlaylistIds = new Set();
    this.onConfirmDeleteAction = null;

    // Recently Played
    this.recentlyPlayedSection = document.getElementById('recently-played-section');
    this.recentScrollRow = document.getElementById('recent-scroll-row');

    // UI, UX & Visual Polish Elements
    this.sheetDragHandle = document.getElementById('sheet-drag-handle');
    this.sheetArtworkContainer = document.getElementById('sheet-artwork-container');
    this.visualizerCanvas = document.getElementById('sheet-bg-wave-canvas') || document.getElementById('sheet-visualizer-canvas');
    this.visCtx = this.visualizerCanvas ? this.visualizerCanvas.getContext('2d') : null;
    this.sheetLyricsCard = document.getElementById('sheet-lyrics-preview-card');
    this.lyricsPrevCurr = document.getElementById('lyrics-prev-curr');
    this.lyricsPrevNext = document.getElementById('lyrics-prev-next');

    // Volume & Autoplay
    this.volBtn = document.getElementById('btn-volume-mute');
    this.volIcon = document.getElementById('vol-icon');
    this.volSlider = document.getElementById('vol-slider');
    this.btnToolAutoplay = document.getElementById('btn-tool-autoplay');
    this.autoplayBadge = document.getElementById('autoplay-badge');

    // Song Options Modal
    this.modalSongOptions = document.getElementById('modal-song-options');
    this.optSongThumb = document.getElementById('opt-song-thumb');
    this.optSongTitle = document.getElementById('opt-song-title');
    this.optSongArtist = document.getElementById('opt-song-artist');
    this.optLikeText = document.getElementById('opt-like-text');
    this.optDownloadText = document.getElementById('opt-download-text');
    this.optActionLike = document.getElementById('opt-action-like');
    this.optActionAddPlaylist = document.getElementById('opt-action-add-playlist');
    this.optActionPreviewAudio = document.getElementById('opt-action-preview-audio');
    this.optActionPlayNext = document.getElementById('opt-action-play-next');
    this.optActionAddQueue = document.getElementById('opt-action-add-queue');
    this.optActionDownload = document.getElementById('opt-action-download');
    this.optActionRadio = document.getElementById('opt-action-radio');
    this.optActionViewArtist = document.getElementById('opt-action-view-artist');
    this.optMoreToggle = document.getElementById('opt-more-toggle');
    this.optMoreGroup = document.getElementById('opt-more-group');
    this.optMoreToggle?.addEventListener('click', () => this.showMoreSongOptions(true));
    this.optActionShare = document.getElementById('opt-action-share');
    this.optActionMoveUp = document.getElementById('opt-action-move-up');
    this.optActionMoveDown = document.getElementById('opt-action-move-down');
    this.optActionRemoveCustom = document.getElementById('opt-action-remove-custom');

    // Add to Playlist Modal
    this.modalAddToPlaylist = document.getElementById('modal-add-to-playlist');
    this.playlistPickerItems = document.getElementById('playlist-picker-items');
    this.btnPickerCreateNew = document.getElementById('btn-picker-create-new');

    // Create / Import Playlist Modal Elements
    this.modalCreatePlaylist = document.getElementById('modal-create-playlist');
    this.modalImportReport = document.getElementById('modal-import-report');
    this.modalPlaylistConflict = document.getElementById('modal-playlist-conflict');
    this.tabBtnCreateName = document.getElementById('tab-btn-create-name');
    this.tabBtnJoinCode = document.getElementById('tab-btn-join-code');
    this.tabBtnImportUrl = document.getElementById('tab-btn-import-url');
    this.paneCreateName = document.getElementById('pane-create-name');
    this.paneJoinCode = document.getElementById('pane-join-code');
    this.paneImportUrl = document.getElementById('pane-import-url');
    this.inputNewPlaylistName = document.getElementById('input-new-playlist-name');
    this.inputJoinPlaylistCode = document.getElementById('input-join-playlist-code');
    this.inputImportPlaylistUrl = document.getElementById('input-import-playlist-url');
    this.btnConfirmCreatePlaylist = document.getElementById('btn-confirm-create-playlist');
    this.btnCancelCreatePlaylist = document.getElementById('btn-cancel-create-playlist');
    this.btnConfirmJoinCode = document.getElementById('btn-confirm-join-code');
    this.btnCancelJoinCode = document.getElementById('btn-cancel-join-code');
    this.btnConfirmImportPlaylist = document.getElementById('btn-confirm-import-playlist');
    this.btnCancelImportPlaylist = document.getElementById('btn-cancel-import-playlist');
    this.importPlaylistStatus = document.getElementById('import-playlist-status');
    this.importBtnSpinner = document.getElementById('import-btn-spinner');
    this.importBtnText = document.getElementById('import-btn-text');
    this.tabBtnImportText = document.getElementById('tab-btn-import-text');
    this.paneImportText = document.getElementById('pane-import-text');
    this.inputImportTextName = document.getElementById('input-import-text-name');
    this.inputImportTextContent = document.getElementById('input-import-text-content');
    this.btnConfirmImportText = document.getElementById('btn-confirm-import-text');
    this.btnCancelImportText = document.getElementById('btn-cancel-import-text');
    this.importTextCountChip = document.getElementById('import-text-count-chip');
    this.importTextProgressWrap = document.getElementById('import-text-progress-wrap');
    this.importTextProgressFill = document.getElementById('import-text-progress-fill');
    this.importTextProgressCount = document.getElementById('import-text-progress-count');
    this.importTextStatusText = document.getElementById('import-text-status-text');
    this.importTextSpinner = document.getElementById('import-text-spinner');
    this.importTextBtnLabel = document.getElementById('import-text-btn-label');
    this.importPlatformBadges = document.getElementById('import-platform-badges');
    this.importClipboardChip = document.getElementById('import-clipboard-chip');
    this.btnImportUseClipboard = document.getElementById('btn-import-use-clipboard');
    this.importProgressWrap = document.getElementById('import-progress-wrap');
    this.importProgressFill = document.getElementById('import-progress-fill');
    this.importStatusText = document.getElementById('import-status-text');
    this.importProgressCount = document.getElementById('import-progress-count');
    this.checkImportAutoDownload = document.getElementById('check-import-auto-download');
    this.chipLibLiked = document.getElementById('chip-lib-liked');
    this.libraryTracksList = document.getElementById('library-tracks-list');
    this.offlineStorageText = document.getElementById('offline-storage-text');
    this.btnClearDownloads = document.getElementById('btn-clear-downloads');

    // Car Mode Elements
    this.btnSheetCarmode = document.getElementById('btn-sheet-carmode');
    this.viewCarMode = document.getElementById('view-car-mode');
    this.btnExitCarMode = document.getElementById('btn-exit-car-mode');
    this.carModeArtwork = document.getElementById('car-mode-artwork');
    this.carModeTitle = document.getElementById('car-mode-title');
    this.carModeArtist = document.getElementById('car-mode-artist');
    this.btnCarPrev = document.getElementById('btn-car-prev');
    this.btnCarPlayPause = document.getElementById('btn-car-play-pause');
    this.btnCarNext = document.getElementById('btn-car-next');
    this.carPlayIcon = document.getElementById('car-play-icon');
    this.btnCarLike = document.getElementById('btn-car-like');
    this.btnCarVoice = document.getElementById('btn-car-voice');
    this.carModeTouchZone = document.getElementById('car-mode-touch-zone');

    // Voice Search Elements
    this.btnVoiceSearch = document.getElementById('btn-voice-search');
    this.voiceSearchIndicator = document.getElementById('voice-search-indicator');
    this.voiceTranscriptPreview = document.getElementById('voice-transcript-preview');
    this.btnCancelVoice = document.getElementById('btn-cancel-voice');

    // Lyrics Story Card Elements
    this.btnLyricsShare = document.getElementById('btn-lyrics-share');
    this.modalLyricsCard = document.getElementById('modal-lyrics-card');
    this.lyricsStoryCanvas = document.getElementById('lyrics-story-canvas');
    this.btnCardDownload = document.getElementById('btn-card-download');
    this.btnCardShare = document.getElementById('btn-card-share');

    // Smart Playlists Elements
    this.btnSmartOnRepeat = document.getElementById('btn-smart-on-repeat');
    this.btnSmartRediscover = document.getElementById('btn-smart-rediscover');
    this.btnSmartRecent = document.getElementById('btn-smart-recent');

    // Playlist M3U/JSON Export & Import Elements
    this.optPlExportM3U = document.getElementById('opt-pl-export-m3u');
    this.optPlExportJSON = document.getElementById('opt-pl-export-json');
    this.tabBtnImportFile = document.getElementById('tab-btn-import-file');
    this.paneImportFile = document.getElementById('pane-import-file');
    this.inputImportPlaylistFile = document.getElementById('input-import-playlist-file');
    this.btnCancelImportFile = document.getElementById('btn-cancel-import-file');

    // Dynamic Island Minimize Elements
    this.islandOverlay = document.getElementById('dynamic-island-overlay');
    this.islandCapsule = document.getElementById('dynamic-island-capsule');
    this.islandArt = document.getElementById('island-art');
    this.islandSoundwave = document.getElementById('island-soundwave');
    this.islandPlayBtn = document.getElementById('island-play-pause-btn');
    this.islandPlayIcon = document.getElementById('island-play-icon');
    this.islandPrevBtn = document.getElementById('island-prev-btn');
    this.islandNextBtn = document.getElementById('island-next-btn');
    this.btnSheetIsland = document.getElementById('btn-sheet-island');

    // Toast
    this.toastNotification = document.getElementById('toast-notification');
    this.toastText = document.getElementById('toast-text');

    // Theme Switcher Elements
    this.btnOpenThemeModal = document.getElementById('btn-open-theme-modal');
    this.modalThemeSwitcher = document.getElementById('modal-theme-switcher');
    this.btnCloseThemeModal = document.getElementById('btn-close-theme-modal');
    this.themeOptionCards = document.querySelectorAll('.theme-option-card');
  }

  initLuxHomeAndDiscover() {
    // Discover Screen Controls (< Start ↗)
    document.getElementById('btn-discover-start')?.addEventListener('click', () => {
      this.hideAuthGateway();
    });
    document.getElementById('btn-discover-launch')?.addEventListener('click', () => {
      this.hideAuthGateway();
    });
    document.getElementById('btn-discover-prev')?.addEventListener('click', () => {
      this.hideAuthGateway();
    });

    // Home Quick Search
    document.getElementById('btn-home-search-quick')?.addEventListener('click', () => {
      this.switchTab('search');
    });

    // Search Top Bar Back Button (luxury navigation return)
    document.getElementById('btn-search-back')?.addEventListener('click', () => {
      this.triggerHaptic(10);
      this.switchTab(this.lastTabBeforeSearch || 'home');
    });

    // Rooms Search Quick Button
    document.getElementById('btn-rooms-search')?.addEventListener('click', () => {
      this.triggerHaptic(10);
      this.switchTab('search');
    });

    // Trending Search Quick-Pills (1-tap instant search)
    document.querySelectorAll('.trending-chip, .starter-tile').forEach(chip => {
      chip.addEventListener('click', () => {
        const query = chip.dataset.query;
        if (query && this.inputSearch) {
          this.triggerHaptic(12);
          if (chip.classList.contains('starter-tile')) this.switchTab('search');
          this.inputSearch.value = query;
          if (this.btnSearchClear) this.btnSearchClear.style.display = 'block';
          this.performSpotifySearch(query, 'all');
        }
      });
    });

    // Top chart card, top playlists, filter pills and the bell are driven by home.js
    // with real content in the user's languages.
  }

  initEventListeners() {
    this.initLuxHomeAndDiscover();
    // The theme picker was defined but never started, so it couldn't be opened or used.
    this.initThemeSystem();
    // Auto-sync playlists when returning to the app
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.isUserLoggedIn()) {
        this.syncCloudLibrary();
      }
    });
    window.addEventListener('focus', () => {
      if (this.isUserLoggedIn()) {
        this.syncCloudLibrary();
      }
    });

    // Dynamic Island Minimize Events
    this.islandCapsule?.addEventListener('click', (e) => {
      // If clicking play/prev/next buttons or soundwave, don't restore sheet
      if (e.target.closest('#island-play-pause-btn') || e.target.closest('#island-soundwave') || e.target.closest('#island-prev-btn') || e.target.closest('#island-next-btn')) {
        return;
      }
      if (window.AndroidBridge?.expandApp) {
        window.AndroidBridge.expandApp();
      }
      this.toggleDynamicIsland(false);
      // Re-open the now playing sheet after restoring
      setTimeout(() => this.openNowPlayingSheet(), 80);
    });

    this.islandPlayBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePlayPause();
    });

    this.islandPrevBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.playPrev(true);
    });

    this.islandNextBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.playNext(true);
    });

    this.islandSoundwave?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePlayPause();
    });

    this.btnSheetIsland?.addEventListener('click', () => {
      if (window.AndroidBridge?.enterDynamicIslandMode) {
        if (window.AndroidBridge.canDrawOverlays && !window.AndroidBridge.canDrawOverlays()) {
          this.showToast('Enable "Display over other apps" for Floating Island');
          setTimeout(() => window.AndroidBridge.requestOverlayPermission(), 500);
          return;
        }
        window.AndroidBridge.enterDynamicIslandMode();
        this.showToast('Dynamic Island floating');
      } else {
        // Web fallback: close the sheet first, then show Dynamic Island overlay
        this.closeNowPlayingSheet();
        setTimeout(() => {
          this.toggleDynamicIsland(true);
          this.showToast('Minimized to Dynamic Island — tap capsule to return');
        }, 220);
      }
    });

    // Browser tab visibility change (minimize support in Web)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.isPlaying) {
        this.updateDynamicIslandUI();
      }
    });

    // Network Offline / Online State Handlers
    window.addEventListener('offline', () => {
      this.isOnline = false;
      this.showToast('📶 Offline Mode active • Showing downloaded tracks');
      document.body.classList.add('app-offline');
      if (this.viewSearch?.classList.contains('active')) {
        this.switchTab('library');
      }
    });

    window.addEventListener('online', () => {
      this.isOnline = true;
      this.showToast('✨ Back online • Cloud streaming & search restored');
      document.body.classList.remove('app-offline');
    });

    // Navigation Tabs
    this.navTabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.target;
        this.switchTab(target);
      });
      tab.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        this.switchTab(tab.dataset.target);
      });
    });


    // Spotify Search Bar Events (Form submission & Instant debounced search with full keyboard navigation)
    if (this.searchForm) {
      this.searchForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const q = this.inputSearch.value.trim();
        clearTimeout(this.searchTimer);
        clearTimeout(this.autoTimer);
        if (this.searchAbortController) this.searchAbortController.abort();
        if (this.autoAbortController) this.autoAbortController.abort();
        if (this.searchAutocompletePanel) {
          this.searchAutocompletePanel.style.display = 'none';
          this.inputSearch.setAttribute('aria-expanded', 'false');
        }
        if (q) {
          this.performSpotifySearch(q, this.activeSearchFilter || 'all');
        }
        this.inputSearch.blur();
      });
    }

    this.inputSearch.addEventListener('input', (e) => {
      const q = e.target.value.trim();
      this.btnSearchClear.style.display = q ? 'block' : 'none';
      clearTimeout(this.searchTimer);
      clearTimeout(this.autoTimer);

      if (q.length === 0) {
        if (this.searchAbortController) this.searchAbortController.abort();
        if (this.autoAbortController) this.autoAbortController.abort();
        this.autoSelectedIndex = -1;
        if (this.searchAutocompletePanel) {
          this.searchAutocompletePanel.style.display = 'none';
          this.inputSearch.setAttribute('aria-expanded', 'false');
        }
        if (this.searchResultsContainer) this.searchResultsContainer.style.display = 'none';
        if (this.searchFilterChips) this.searchFilterChips.style.display = 'none';
        if (this.searchDidYouMean) this.searchDidYouMean.style.display = 'none';
        if (this.searchOfflineTag) this.searchOfflineTag.style.display = 'none';
        if (this.searchLoadMoreWrap) this.searchLoadMoreWrap.style.display = 'none';
        if (this.browseCategoriesSection) this.browseCategoriesSection.style.display = 'block';
        if (this.searchQuickPicksSection) this.searchQuickPicksSection.style.display = 'block';
        document.getElementById('search-trending-pills-section')?.style.setProperty('display', 'block');
        this.renderRecentSearches();
        return;
      }

      document.getElementById('search-trending-pills-section')?.style.setProperty('display', 'none');

      // Instant Spotify predictive autocomplete (100ms) with AbortController
      this.autoTimer = setTimeout(() => this.performAutocomplete(q), 100);

      // Fast, responsive Spotify mobile search (280ms debounce) with AbortController
      this.searchTimer = setTimeout(() => this.performSpotifySearch(q, this.activeSearchFilter || 'all', 1, false, true), 280);
    });

    this.inputSearch.addEventListener('focus', () => {
      const q = this.inputSearch.value.trim();
      if (!q) {
        this.renderRecentSearches();
      }
    });

    // Keyboard Arrow Navigation for Autocomplete & Search Submission
    this.inputSearch.addEventListener('keydown', (e) => {
      const isAutoOpen = this.searchAutocompletePanel && this.searchAutocompletePanel.style.display !== 'none';
      const autoItems = isAutoOpen ? Array.from(this.searchAutocompletePanel.querySelectorAll('.search-autocomplete-item')) : [];

      if (e.key === 'ArrowDown') {
        if (isAutoOpen && autoItems.length > 0) {
          e.preventDefault();
          this.autoSelectedIndex = (this.autoSelectedIndex + 1) % autoItems.length;
          this.updateAutocompleteSelection(autoItems);
        }
      } else if (e.key === 'ArrowUp') {
        if (isAutoOpen && autoItems.length > 0) {
          e.preventDefault();
          this.autoSelectedIndex = (this.autoSelectedIndex - 1 + autoItems.length) % autoItems.length;
          this.updateAutocompleteSelection(autoItems);
        }
      } else if (e.key === 'Escape') {
        if (isAutoOpen) {
          e.preventDefault();
          this.searchAutocompletePanel.style.display = 'none';
          this.inputSearch.setAttribute('aria-expanded', 'false');
          this.autoSelectedIndex = -1;
        } else {
          this.inputSearch.blur();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (isAutoOpen && this.autoSelectedIndex >= 0 && autoItems[this.autoSelectedIndex]) {
          autoItems[this.autoSelectedIndex].click();
          return;
        }
        const q = this.inputSearch.value.trim();
        if (q) {
          clearTimeout(this.searchTimer);
          clearTimeout(this.autoTimer);
          if (this.searchAbortController) this.searchAbortController.abort();
          if (this.autoAbortController) this.autoAbortController.abort();
          if (this.searchAutocompletePanel) {
            this.searchAutocompletePanel.style.display = 'none';
            this.inputSearch.setAttribute('aria-expanded', 'false');
          }
          this.performSpotifySearch(q, this.activeSearchFilter || 'all');
          this.inputSearch.blur();
        }
      }
    });

    this.btnSearchClear.addEventListener('click', () => {
      this.inputSearch.value = '';
      this.btnSearchClear.style.display = 'none';
      clearTimeout(this.searchTimer);
      clearTimeout(this.autoTimer);
      if (this.searchAbortController) this.searchAbortController.abort();
      if (this.autoAbortController) this.autoAbortController.abort();
      this.autoSelectedIndex = -1;
      if (this.searchAutocompletePanel) {
        this.searchAutocompletePanel.style.display = 'none';
        this.inputSearch.setAttribute('aria-expanded', 'false');
      }
      if (this.searchResultsContainer) this.searchResultsContainer.style.display = 'none';
      if (this.searchFilterChips) this.searchFilterChips.style.display = 'none';
      if (this.searchDidYouMean) this.searchDidYouMean.style.display = 'none';
      if (this.searchOfflineTag) this.searchOfflineTag.style.display = 'none';
      if (this.searchLoadMoreWrap) this.searchLoadMoreWrap.style.display = 'none';
      if (this.browseCategoriesSection) this.browseCategoriesSection.style.display = 'block';
      if (this.searchQuickPicksSection) this.searchQuickPicksSection.style.display = 'block';
      document.getElementById('search-trending-pills-section')?.style.setProperty('display', 'block');
      this.renderRecentSearches();
    });

    // Close autocomplete on outside tap
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#search-box') && !e.target.closest('#search-autocomplete-panel')) {
        if (this.searchAutocompletePanel) {
          this.searchAutocompletePanel.style.display = 'none';
          this.inputSearch.setAttribute('aria-expanded', 'false');
          this.autoSelectedIndex = -1;
        }
      }
    });

    // Opening or playing a result means the typed query was a real search: remember it.
    this.searchResultsContainer?.addEventListener('click', (e) => {
      if (!e.target.closest('#search-results-list, #search-top-result-card')) return;
      const q = (this.inputSearch?.value || '').trim();
      if (q && this.recentSearches[0]?.title !== q) this.saveSearchQuery(q);
    }, true);

    // Clear Recent Searches Button
    this.btnClearRecentSearches?.addEventListener('click', () => {
      this.clearRecentSearches();
    });

    // Spotify Category Filter Chips (All, Songs, Artists, Albums, Playlists)
    this.searchFilterBtns?.forEach(chip => {
      chip.addEventListener('click', () => {
        const filter = chip.dataset.searchFilter;
        this.setSearchActiveFilter(filter);
      });
    });

    // Language Filter Chips (Tamil, Telugu, Hindi, English, Malayalam, Kannada, Punjabi)
    this.searchLangBtns = document.querySelectorAll('.search-lang-chips .lang-chip');
    this.searchLangBtns.forEach(chip => {
      chip.addEventListener('click', () => {
        const lang = chip.dataset.langFilter;
        this.setSearchActiveLang(lang);
      });
      chip.classList.toggle('active', chip.dataset.langFilter === this.activeSearchLang);
    });

    // "See all" songs button
    this.btnSearchSeeAllSongs?.addEventListener('click', () => {
      this.setSearchActiveFilter('songs');
    });

    // "Load more songs" button (Pagination / Infinite Scroll)
    this.btnSearchLoadMore?.addEventListener('click', () => {
      this.loadMoreSearchResults();
    });

    // Search Category Tiles
    this.genreTiles = document.querySelector('.genre-tiles-grid');
    document.querySelectorAll('.genre-tile').forEach(tile => {
      tile.addEventListener('click', () => {
        const query = tile.dataset.query;
        if (query) {
          this.inputSearch.value = query;
          this.btnSearchClear.style.display = 'block';
          this.performSpotifySearch(query, 'all');
        }
      });
    });

    // Trending Quick-Pick Cards
    document.querySelectorAll('.quick-pick-card').forEach(card => {
      card.addEventListener('click', () => {
        const query = card.dataset.query;
        if (query) {
          this.triggerHaptic(20);
          this.inputSearch.value = query;
          this.btnSearchClear.style.display = 'block';
          this.performSpotifySearch(query, 'all');
        }
      });
    });

    // Lyrics Font Sizing Buttons
    this.btnLyricsFontDec?.addEventListener('click', () => {
      this.lyricsFontSizeScale = Math.max(0.75, Math.round((this.lyricsFontSizeScale - 0.1) * 10) / 10);
      localStorage.setItem('musiqora_lyrics_scale', this.lyricsFontSizeScale);
      this.lyricsScrollBox?.style.setProperty('--lyrics-scale', this.lyricsFontSizeScale);
      this.triggerHaptic(15);
    });

    this.btnLyricsFontInc?.addEventListener('click', () => {
      this.lyricsFontSizeScale = Math.min(1.5, Math.round((this.lyricsFontSizeScale + 0.1) * 10) / 10);
      localStorage.setItem('musiqora_lyrics_scale', this.lyricsFontSizeScale);
      this.lyricsScrollBox?.style.setProperty('--lyrics-scale', this.lyricsFontSizeScale);
      this.triggerHaptic(15);
    });

    // Lyrics Sing (Karaoke) and Script Toggle Buttons
    this.btnLyricsSing?.addEventListener('click', () => this.toggleSingMode());
    this.btnLyricsScript?.addEventListener('click', () => this.toggleScriptMode());
    this.btnLyricsJumpSync?.addEventListener('click', () => this.jumpToActiveLyric());

    // Lyrics In-Sheet Mini Transport Bar
    this.btnLyricsPrev?.addEventListener('click', () => {
      this.triggerHaptic(15);
      this.playPrev(true);
    });
    this.btnLyricsPlayPause?.addEventListener('click', () => {
      this.triggerHaptic(20);
      this.togglePlayPause();
    });
    this.btnLyricsNext?.addEventListener('click', () => {
      this.triggerHaptic(15);
      this.playNext(true);
    });

    if (this.lyricsMiniProgressTrack) {
      this.lyricsMiniProgressTrack.addEventListener('click', (e) => {
        const rect = this.lyricsMiniProgressTrack.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const pct = Math.max(0, Math.min(1, clickX / rect.width));
        const dur = this.getActiveDuration();
        if (dur > 0 && this.audio) {
          const newTime = pct * dur;
          this.seekAudio(newTime);
          this.triggerHaptic(15);
        }
      });
    }

    if (this.lyricsScrollBox) {
      this.lyricsScrollBox.addEventListener('scroll', () => {
        this.isUserScrollingLyrics = true;
        clearTimeout(this.lyricsScrollTimeout);
        this.lyricsScrollTimeout = setTimeout(() => {
          this.isUserScrollingLyrics = false;
        }, 3200);

        if (this.btnLyricsJumpSync && this.currentLyricIndex >= 0) {
          const activeEl = document.getElementById(`lyric-${this.currentLyricIndex}`);
          if (activeEl) {
            const boxRect = this.lyricsScrollBox.getBoundingClientRect();
            const lineRect = activeEl.getBoundingClientRect();
            const dist = Math.abs((lineRect.top + lineRect.height / 2) - (boxRect.top + boxRect.height / 2));
            if (dist > 130) {
              this.btnLyricsJumpSync.style.display = 'inline-flex';
            } else {
              this.btnLyricsJumpSync.style.display = 'none';
            }
          }
        }
      });
    }

    // Home Language Filter Chips
    this.homeFilterChips?.querySelectorAll('.chip').forEach(chip => {
      chip.addEventListener('click', () => {
        this.homeFilterChips.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        const lang = chip.dataset.lang;
        this.showToast(`Loading ${chip.innerText} hits...`);
        this.loadOnlineFeatured(lang);
      });
    });

    this.btnCloseStorageModal?.addEventListener('click', () => {
      this.closeModal(this.modalStorageManager);
    });

    // Library Filter Chips Toggle (Playlists, Artists, Downloaded)
    this.chipLibPlaylists?.addEventListener('click', () => {
      this.toggleLibraryFilter('playlists');
    });

    this.chipLibArtists?.addEventListener('click', () => {
      this.toggleLibraryFilter('artists');
    });

    this.chipLibDownloaded?.addEventListener('click', () => {
      this.toggleLibraryFilter('downloaded');
    });

    // Create Playlist (Header plus button and bottom nav Create tab)
    this.btnLibAddPlaylist?.addEventListener('click', () => {
      this.openCreatePlaylistModal();
    });

    this.navTabCreate?.addEventListener('click', () => {
      this.openCreatePlaylistModal();
    });

    this.btnLibSearch?.addEventListener('click', () => {
      if (!this.libSearchBox) return;
      const isVisible = this.libSearchBox.style.display !== 'none';
      this.libSearchBox.style.display = isVisible ? 'none' : 'flex';
      if (!isVisible) {
        this.inputLibSearch?.focus();
      } else {
        this.librarySearchQuery = '';
        if (this.inputLibSearch) this.inputLibSearch.value = '';
        if (this.btnLibSearchClear) this.btnLibSearchClear.style.display = 'none';
        this.renderCurrentLibraryView();
      }
    });

    this.inputLibSearch?.addEventListener('input', (e) => {
      this.librarySearchQuery = (e.target.value || '').trim().toLowerCase();
      if (this.btnLibSearchClear) {
        this.btnLibSearchClear.style.display = this.librarySearchQuery ? 'block' : 'none';
      }
      this.renderCurrentLibraryView();
    });

    this.btnLibSearchClear?.addEventListener('click', () => {
      this.librarySearchQuery = '';
      if (this.inputLibSearch) {
        this.inputLibSearch.value = '';
        this.inputLibSearch.focus();
      }
      if (this.btnLibSearchClear) this.btnLibSearchClear.style.display = 'none';
      this.renderCurrentLibraryView();
    });

    this.btnLibViewToggle?.addEventListener('click', () => {
      this.libraryViewMode = this.libraryViewMode === 'list' ? 'grid' : 'list';
      localStorage.setItem('musiqora_lib_view', this.libraryViewMode);
      this.applyLibraryViewMode();
      this.renderCurrentLibraryView();
    });

    this.btnLibSort?.addEventListener('click', () => {
      if (this.librarySortMode === 'recents') {
        this.librarySortMode = 'alphabetical';
      } else if (this.librarySortMode === 'alphabetical') {
        this.librarySortMode = 'creator';
      } else {
        this.librarySortMode = 'recents';
      }
      localStorage.setItem('musiqora_lib_sort', this.librarySortMode);
      this.updateSortLabel();
      this.renderCurrentLibraryView();
    });

    // Local Device Audio Scanner Buttons
    this.btnScanLocal?.addEventListener('click', () => {
      this.triggerLocalAudioScan();
    });

    this.inputLocalFiles?.addEventListener('change', (e) => {
      this.handleLocalFilesImport(e.target.files);
    });

    // Storage Manager Buttons
    this.btnStorageClearAll?.addEventListener('click', () => {
      if (confirm('Delete all offline downloaded songs and clear cache?')) {
        this.clearAllDownloads();
        this.updateStorageManagerUI();
        this.updateLibraryPinnedCounts();
      }
    });

    this.btnStorageClearCache?.addEventListener('click', () => {
      this.clearArtworkCache();
    });

    // Queue Modal Clear Button
    this.btnQueueClear?.addEventListener('click', () => {
      this.clearUpNextQueue();
    });

    // Custom Playlist 3-Dots Menu Button in Playlist Hero Header
    this.btnCustomPlMenu?.addEventListener('click', () => {
      if (this.currentCustomPlaylistId) {
        this.openCustomPlaylistOptionsMenu(this.currentCustomPlaylistId);
      }
    });

    this.optPlAddUrl?.addEventListener('click', async () => {
      this.closeModal(this.modalCustomPlOptions);
      const url = prompt(`Paste Spotify, Apple Music, YouTube, or JioSaavn link to add to "${this.currentPlaylistName}":`);
      if (url && url.trim()) {
        await this.importTracksFromUrlIntoExistingPlaylist(this.currentCustomPlaylistId, url.trim());
      }
    });

    this.optPlShare?.addEventListener('click', () => {
      this.closeModal(this.modalCustomPlOptions);
      if (this.currentCustomPlaylistId) {
        this.openSharePlaylistModal(this.currentCustomPlaylistId);
      }
    });

    this.btnCopyShareCode?.addEventListener('click', () => {
      const code = this.shareCodeDisplay?.innerText?.trim();
      if (code && !code.includes('...')) {
        navigator.clipboard?.writeText(code).then(() => {
          this.showToast(`📋 Share Code "${code}" copied!`);
        }).catch(() => {
          this.showToast(`Share Code: ${code}`);
        });
      }
    });

    this.btnCopyShareLink?.addEventListener('click', () => {
      const code = this.shareCodeDisplay?.innerText?.trim();
      if (code && !code.includes('...')) {
        const link = `${this.getPublicShareBase()}/?share=${code}`;
        navigator.clipboard?.writeText(link).then(() => {
          this.showToast(`🔗 Direct share link copied!`);
        }).catch(() => {
          this.showToast(`Share Link: ${link}`);
        });
      }
    });

    this.btnNativeShare?.addEventListener('click', async () => {
      const code = this.shareCodeDisplay?.innerText?.trim();
      const plName = this.sharePlName?.innerText?.trim() || 'My Playlist';
      if (!code || code.includes('...')) return;
      const shareUrl = `${this.getPublicShareBase()}/?share=${code}`;
      const shareText = `🎵 Check out my playlist "${plName}" on Musiqora!\nListen here: ${shareUrl}\nOr enter Share Code: ${code} in Musiqora`;

      if (navigator.share) {
        try {
          await navigator.share({
            title: `Musiqora: ${plName}`,
            text: shareText,
            url: shareUrl
          });
          this.showToast('Shared successfully! ✓');
          return;
        } catch (err) {
          if (err.name !== 'AbortError') console.warn('Native share notice:', err);
        }
      }

      if (window.AndroidBridge && typeof window.AndroidBridge.shareText === 'function') {
        window.AndroidBridge.shareText(`Musiqora Playlist: ${plName}`, shareText);
        return;
      }

      navigator.clipboard?.writeText(shareText).then(() => {
        this.showToast('📋 Playlist link & details copied to clipboard!');
      }).catch(() => {
        this.showToast(`Share Code: ${code}`);
      });
    });

    this.btnCloseShareModal?.addEventListener('click', () => {
      this.closeModal(this.modalSharePlaylist);
    });

    // Received Shared Playlist Actions
    this.btnCloseReceivedModal?.addEventListener('click', () => {
      this.closeModal(this.modalSharedReceived);
    });

    this.btnReceivedPlayNow?.addEventListener('click', () => {
      this.closeModal(this.modalSharedReceived);
      if (this.pendingReceivedPlaylist) {
        const pl = this.pendingReceivedPlaylist;
        this.currentPlaylistSongs = pl.songs || [];
        this.currentPlaylistName = pl.name;
        this.currentCustomPlaylistId = null;
        this.currentOnlinePlaylistId = null;
        this.currentAlbumId = null;
        if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

        const cover = pl.cover_url || pl.songs?.[0]?.cover_url || 'icon.png';
        if (this.heroArt) this.heroArt.src = cover;
        if (this.heroTitle) this.heroTitle.innerText = pl.name;
        if (this.heroStats) this.heroStats.innerText = `Shared Playlist • ${this.currentPlaylistSongs.length} songs • by ${pl.owner_name || 'Friend'}`;
        this.renderPlaylistTracklist(this.currentPlaylistSongs);
        this.switchTab('playlist');
        this.playTrackAtIndex(0);
        this.showToast(`▶ Now playing "${pl.name}"!`);
      }
    });

    this.btnReceivedSaveLibrary?.addEventListener('click', () => {
      this.closeModal(this.modalSharedReceived);
      if (this.pendingReceivedPlaylist) {
        const pl = this.pendingReceivedPlaylist;
        const exists = this.customPlaylists.some(p => (p.share_code && p.share_code === pl.share_code) || p.name === pl.name);
        if (exists) {
          this.showToast(`"${pl.name}" is already in your library!`);
          this.switchTab('library');
          return;
        }
        const now = Date.now();
        const newPl = {
          id: `custom_pl_${now}`,
          name: pl.name,
          title: pl.name,
          description: pl.description || `Shared by ${pl.owner_name || 'Friend'}`,
          cover_url: pl.cover_url || pl.songs?.[0]?.cover_url || '',
          share_code: pl.share_code,
          owner_name: pl.owner_name || 'Friend',
          is_shared: true,
          shared_song_ids: (pl.songs || []).map(s => s.id),
          created_at: now,
          createdAt: now,
          updatedAt: now,
          songs: pl.songs || []
        };
        this.customPlaylists.unshift(newPl);
        this.saveCustomPlaylists();
        this.showToast(`🎉 Saved "${pl.name}" to Your Library!`);
        this.switchTab('library');
        this.renderUnifiedLibrary();
        this.loadCustomPlaylistIntoView(newPl.id);
      }
    });

    this.optPlEdit?.addEventListener('click', () => {
      this.closeModal(this.modalCustomPlOptions);
      if (this.currentCustomPlaylistId) {
        this.openEditPlaylistModal(this.currentCustomPlaylistId);
      }
    });

    this.optPlDownloadAll?.addEventListener('click', () => {
      this.closeModal(this.modalCustomPlOptions);
      this.downloadCurrentPlaylist();
    });

    this.optPlExportM3U?.addEventListener('click', () => {
      this.closeModal(this.modalCustomPlOptions);
      if (this.currentCustomPlaylistId) {
        this.exportPlaylistM3U(this.currentCustomPlaylistId);
      }
    });

    this.optPlExportJSON?.addEventListener('click', () => {
      this.closeModal(this.modalCustomPlOptions);
      if (this.currentCustomPlaylistId) {
        this.exportPlaylistJSON(this.currentCustomPlaylistId);
      }
    });

    this.optPlSelect?.addEventListener('click', () => {
      this.closeModal(this.modalCustomPlOptions);
      const targetId = this.currentCustomPlaylistId;
      this.togglePlaylistSelectionMode(true);
      if (targetId) {
        this.selectedPlaylistIds.add(targetId);
        this.updatePlaylistSelectionUI();
      }
    });

    this.optPlDelete?.addEventListener('click', () => {
      this.closeModal(this.modalCustomPlOptions);
      if (this.currentCustomPlaylistId) {
        const pl = this.customPlaylists.find(p => p.id === this.currentCustomPlaylistId);
        const name = pl ? pl.name : (this.currentPlaylistName || 'this playlist');
        this.openDeleteConfirmationModal(
          `Delete "${name}"?`,
          `This will permanently remove "${name}" from Your Library.`,
          () => {
            this.deleteCustomPlaylist(this.currentCustomPlaylistId);
          }
        );
      }
    });

    // Playlist Selection Mode & Action Bar Buttons
    this.btnLibSelectMode?.addEventListener('click', () => {
      this.togglePlaylistSelectionMode();
    });

    this.btnLibSelectAll?.addEventListener('click', () => {
      this.toggleSelectAllPlaylists();
    });

    this.btnCancelPlaylistSelection?.addEventListener('click', () => {
      this.togglePlaylistSelectionMode(false);
    });

    this.btnDeleteSelectedPlaylists?.addEventListener('click', () => {
      this.requestDeleteSelectedPlaylists();
    });

    // Custom Delete Confirmation Modal Handlers
    this.btnCancelDelete?.addEventListener('click', () => {
      this.closeModal(this.modalConfirmDelete);
      this.onConfirmDeleteAction = null;
    });

    this.btnConfirmDelete?.addEventListener('click', () => {
      this.closeModal(this.modalConfirmDelete);
      if (typeof this.onConfirmDeleteAction === 'function') {
        const action = this.onConfirmDeleteAction;
        this.onConfirmDeleteAction = null;
        action();
      }
    });

    this.btnConfirmEditPlaylist?.addEventListener('click', () => {
      this.saveEditedPlaylist();
    });

    this.btnCancelEditPlaylist?.addEventListener('click', () => {
      this.closeModal(this.modalEditPlaylist);
    });

    // Create Playlist Banner & Header Button
    this.libCreateBanner?.addEventListener('click', () => this.openCreatePlaylistModal());
    this.btnLibAddPlaylist?.addEventListener('click', () => this.openCreatePlaylistModal());
    this.btnPickerCreateNew?.addEventListener('click', () => {
      this.closeModal(this.modalAddToPlaylist);
      this.openCreatePlaylistModal();
      this.pendingPlaylistTrack = this.activeSongOptionTrack; // goes into the playlist being made
    });

    // Create Playlist Confirm / Cancel / Close
    document.getElementById('btn-close-create-modal')?.addEventListener('click', () => {
      this.closeModal(this.modalCreatePlaylist);
    });

    const updateCreateInitials = () => {
      const val = (this.inputNewPlaylistName?.value || '').trim();
      const clearBtn = document.getElementById('btn-clear-pl-name');
      if (clearBtn) clearBtn.style.display = val ? 'flex' : 'none';
    };

    document.getElementById('btn-clear-pl-name')?.addEventListener('click', () => {
      if (this.inputNewPlaylistName) {
        this.inputNewPlaylistName.value = '';
        updateCreateInitials();
        this.inputNewPlaylistName.focus();
      }
    });

    this.selectedCreateVibe = 'emerald';

    this.btnConfirmCreatePlaylist?.addEventListener('click', () => {
      const name = this.inputNewPlaylistName.value.trim();
      if (name) {
        this.createCustomPlaylist(name);
        this.closeModal(this.modalCreatePlaylist);
      }
    });

    this.btnCancelCreatePlaylist?.addEventListener('click', () => {
      this.closeModal(this.modalCreatePlaylist);
    });

    // Create / Join / Import Tabs Switcher
    this.tabBtnCreateName?.addEventListener('click', () => {
      this.tabBtnCreateName.classList.add('active');
      this.tabBtnJoinCode?.classList.remove('active');
      this.tabBtnImportUrl?.classList.remove('active');
      if (this.paneCreateName) this.paneCreateName.classList.add('active');
      if (this.paneJoinCode) this.paneJoinCode.classList.remove('active');
      if (this.paneImportUrl) this.paneImportUrl.classList.remove('active');
      if (this.paneImportText) this.paneImportText.classList.remove('active');
      this.tabBtnImportText?.classList.remove('active');
      setTimeout(() => this.inputNewPlaylistName?.focus(), 80);
    });

    this.tabBtnJoinCode?.addEventListener('click', () => {
      this.tabBtnJoinCode.classList.add('active');
      this.tabBtnCreateName?.classList.remove('active');
      this.tabBtnImportUrl?.classList.remove('active');
      if (this.paneJoinCode) this.paneJoinCode.classList.add('active');
      if (this.paneCreateName) this.paneCreateName.classList.remove('active');
      if (this.paneImportUrl) this.paneImportUrl.classList.remove('active');
      if (this.paneImportText) this.paneImportText.classList.remove('active');
      this.tabBtnImportText?.classList.remove('active');
      setTimeout(() => this.inputJoinPlaylistCode?.focus(), 80);
    });

    this.tabBtnImportUrl?.addEventListener('click', () => {
      this.tabBtnImportUrl.classList.add('active');
      this.tabBtnCreateName?.classList.remove('active');
      this.tabBtnJoinCode?.classList.remove('active');
      this.tabBtnImportText?.classList.remove('active');
      if (this.paneImportUrl) this.paneImportUrl.classList.add('active');
      if (this.paneCreateName) this.paneCreateName.classList.remove('active');
      if (this.paneJoinCode) this.paneJoinCode.classList.remove('active');
      if (this.paneImportText) this.paneImportText.classList.remove('active');
      this.checkImportClipboardLink();
      this.updateImportPlatformBadges(this.inputImportPlaylistUrl?.value || '');
      setTimeout(() => this.inputImportPlaylistUrl?.focus(), 80);
    });

    this.tabBtnImportText?.addEventListener('click', () => {
      this.tabBtnImportText.classList.add('active');
      this.tabBtnCreateName?.classList.remove('active');
      this.tabBtnJoinCode?.classList.remove('active');
      this.tabBtnImportUrl?.classList.remove('active');
      if (this.paneImportText) this.paneImportText.classList.add('active');
      if (this.paneCreateName) this.paneCreateName.classList.remove('active');
      if (this.paneJoinCode) this.paneJoinCode.classList.remove('active');
      if (this.paneImportUrl) this.paneImportUrl.classList.remove('active');
      setTimeout(() => this.inputImportTextContent?.focus(), 80);
    });

    // Plain text input live song counter
    this.inputImportTextContent?.addEventListener('input', () => {
      const val = (this.inputImportTextContent.value || '').trim();
      const lines = val.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 2);
      const count = lines.length;
      if (this.importTextCountChip) {
        this.importTextCountChip.innerText = `${count} song${count === 1 ? '' : 's'} detected`;
      }
    });

    // Paste from clipboard button
    document.getElementById('btn-import-text-paste')?.addEventListener('click', async () => {
      try {
        if (navigator.clipboard?.readText) {
          const clip = await navigator.clipboard.readText();
          if (clip && this.inputImportTextContent) {
            this.inputImportTextContent.value = clip;
            this.inputImportTextContent.dispatchEvent(new Event('input'));
            this.showToast('Pasted from clipboard! 📋');
          }
        }
      } catch (err) {
        this.showToast('Please paste manually using Ctrl+V or long press');
      }
    });

    // Sample song list loader button
    document.getElementById('btn-import-text-sample')?.addEventListener('click', () => {
      if (this.inputImportTextContent) {
        this.inputImportTextContent.value = '1. Baahubali - Siva Sivaya Potri\n2. En Kadhal Solla - Yuvan Shankar Raja\n3. Starboy - The Weeknd\n4. A Thousand Years by Christina Perri\n5. Random Access Memories - Daft Punk';
        if (this.inputImportTextName && !this.inputImportTextName.value) {
          this.inputImportTextName.value = 'My Favorite Hits';
        }
        this.inputImportTextContent.dispatchEvent(new Event('input'));
        this.showToast('Sample songs loaded ✨');
      }
    });

    this.btnCancelImportText?.addEventListener('click', () => {
      this.closeModal(this.modalCreatePlaylist);
    });

    this.btnConfirmImportText?.addEventListener('click', () => {
      this.importFromTextList();
    });

    this.btnConfirmJoinCode?.addEventListener('click', () => {
      const code = this.inputJoinPlaylistCode?.value?.trim();
      if (code) {
        this.closeModal(this.modalCreatePlaylist);
        this.promptImportSharedPlaylist(code);
      } else {
        this.showToast('Please enter a share code (e.g. PL-A8B9C2)');
      }
    });

    this.btnCancelJoinCode?.addEventListener('click', () => {
      this.closeModal(this.modalCreatePlaylist);
    });

    this.inputJoinPlaylistCode?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.btnConfirmJoinCode?.click();
      }
    });

    // Smart auto-detection if user pastes link into playlist name input
    this.inputNewPlaylistName?.addEventListener('input', (e) => {
      const val = e.target.value.trim();
      updateCreateInitials();
      if (/https?:\/\/|spotify\.com|apple\.com|jiosaavn\.com|youtu\.?be/i.test(val)) {
        this.tabBtnImportUrl?.click();
        if (this.inputImportPlaylistUrl) {
          this.inputImportPlaylistUrl.value = val;
          this.updateImportPlatformBadges(val);
        }
        e.target.value = '';
        updateCreateInitials();
      }
    });

    this.inputNewPlaylistName?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const name = this.inputNewPlaylistName.value.trim();
        if (name) {
          this.createCustomPlaylist(name);
          this.closeModal(this.modalCreatePlaylist);
        }
      }
    });

    // Import Platform Badges Click Action
    document.querySelectorAll('.import-badge').forEach(badge => {
      badge.addEventListener('click', () => {
        const platform = badge.dataset.platform;
        const names = { spotify: 'Spotify', apple: 'Apple Music', youtube: 'YouTube Music', jiosaavn: 'JioSaavn' };
        this.inputImportPlaylistUrl?.focus();
        this.showToast(`Ready for ${names[platform] || 'music'} link`);
      });
    });

    // Dynamic Platform Badge Highlighter on Input
    this.inputImportPlaylistUrl?.addEventListener('input', (e) => {
      this.updateImportPlatformBadges(e.target.value);
    });

    // Use link detected from clipboard chip
    this.btnImportUseClipboard?.addEventListener('click', () => {
      if (this.clipboardMusicUrl && this.inputImportPlaylistUrl) {
        this.inputImportPlaylistUrl.value = this.clipboardMusicUrl;
        this.updateImportPlatformBadges(this.clipboardMusicUrl);
        if (this.importClipboardChip) this.importClipboardChip.style.display = 'none';
        this.showToast('Clipboard link applied! ✓');
        this.importExternalPlaylist(this.clipboardMusicUrl);
      }
    });

    // Import Playlist Confirm / Cancel
    this.btnConfirmImportPlaylist?.addEventListener('click', () => {
      const url = this.inputImportPlaylistUrl ? this.inputImportPlaylistUrl.value.trim() : '';
      if (url) {
        this.importExternalPlaylist(url);
      } else {
        this.showToast('Please paste a Spotify, Apple Music, YouTube, or JioSaavn link');
      }
    });

    this.btnCancelImportPlaylist?.addEventListener('click', () => {
      this.closeModal(this.modalCreatePlaylist);
    });

    document.getElementById('btn-paste-import-url')?.addEventListener('click', async () => {
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          const text = await navigator.clipboard.readText();
          if (text && this.inputImportPlaylistUrl) {
            this.inputImportPlaylistUrl.value = text.trim();
            this.updateImportPlatformBadges(text.trim());
            this.showToast('Link pasted! ✓');
            return;
          }
        }
      } catch (err) { }
      this.inputImportPlaylistUrl?.focus();
      this.showToast('Paste your link here');
    });

    this.inputImportPlaylistUrl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const url = this.inputImportPlaylistUrl.value.trim();
        if (url) {
          this.importExternalPlaylist(url);
        }
      }
    });

    // Song Options Action Sheet Buttons
    this.optActionLike?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        this.toggleLike(this.activeSongOptionTrack);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionAddPlaylist?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        const t = this.activeSongOptionTrack;
        this.closeModal(this.modalSongOptions);
        this.openAddToPlaylistModal(t);
      }
    });

    this.optActionPreviewAudio?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        this.startAudioPreview(this.activeSongOptionTrack);
      }
    });

    this.optActionPlayNext?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        this.playNextTrackInQueue(this.activeSongOptionTrack);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionAddQueue?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        this.addTrackToQueue(this.activeSongOptionTrack);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionDownload?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        if (this.downloadedTracksMap.has(this.activeSongOptionTrack.id)) {
          this.deleteOfflineTrack(this.activeSongOptionTrack.id);
        } else {
          this.triggerDownload(this.activeSongOptionTrack);
        }
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionRadio?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        const track = this.activeSongOptionTrack;
        this.closeModal(this.modalSongOptions);
        this.startSongRadio(track);
      }
    });

    this.btnRefreshRecos?.addEventListener('click', () => {
      this.loadPlaylistRecommendations(true);
    });

    this.btnPlayTimeContext?.addEventListener('click', () => {
      this.playTimeContextRadio();
    });

    this.optActionViewArtist?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        const artist = this.activeSongOptionTrack.artist;
        this.closeModal(this.modalSongOptions);
        this.switchTab('search');
        this.inputSearch.value = artist;
        this.btnSearchClear.style.display = 'block';
        this.performOnlineSearch(artist);
      }
    });

    this.optActionShare?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        this.shareSong(this.activeSongOptionTrack);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionHideSong?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        this.hideSong(this.activeSongOptionTrack);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionBlockArtist?.addEventListener('click', () => {
      if (this.activeSongOptionTrack) {
        this.blockArtist(this.activeSongOptionTrack.artist);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionRemoveCustom?.addEventListener('click', () => {
      if (this.activeSongOptionTrack && this.currentCustomPlaylistId) {
        this.removeFromCustomPlaylist(this.currentCustomPlaylistId, this.activeSongOptionTrack.id);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionMoveUp?.addEventListener('click', () => {
      if (this.activeSongOptionIsCustom && this.currentCustomPlaylistId && typeof this.activeSongOptionIndex === 'number' && this.activeSongOptionIndex > 0) {
        this.reorderCustomPlaylistSong(this.currentCustomPlaylistId, this.activeSongOptionIndex, this.activeSongOptionIndex - 1);
        this.closeModal(this.modalSongOptions);
      }
    });

    this.optActionMoveDown?.addEventListener('click', () => {
      if (this.activeSongOptionIsCustom && this.currentCustomPlaylistId && typeof this.activeSongOptionIndex === 'number') {
        this.reorderCustomPlaylistSong(this.currentCustomPlaylistId, this.activeSongOptionIndex, this.activeSongOptionIndex + 1);
        this.closeModal(this.modalSongOptions);
      }
    });

    // Storage: Export / Backup Library
    this.btnStorageExportBackup?.addEventListener('click', () => {
      this.exportLibraryBackup();
    });

    // Storage: Restore / Import Backup Library
    this.btnStorageImportBackup?.addEventListener('click', () => {
      this.fileInputRestoreBackup?.click();
    });

    this.fileInputRestoreBackup?.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) {
        this.importLibraryBackup(file);
      }
      e.target.value = '';
    });

    // Duplicate Song Confirmation Modal Buttons
    this.btnDupConfirm?.addEventListener('click', () => {
      if (this.pendingDuplicatePlaylistId && this.pendingDuplicateTrack) {
        const pl = this.customPlaylists.find(p => p.id === this.pendingDuplicatePlaylistId);
        if (pl) {
          if (!pl.songs) pl.songs = [];
          const dupTrack = {
            ...this.pendingDuplicateTrack,
            id: this.pendingDuplicateTrack.id + '_dup_' + Date.now()
          };
          pl.songs.push(dupTrack);
          this.saveCustomPlaylists();
          this.showToast(`Added duplicate to "${pl.name}"`);
          if (this.currentCustomPlaylistId === pl.id) {
            this.loadCustomPlaylistIntoView(pl.id);
          }
        }
        this.closeModal(this.modalDuplicateConfirm);
        this.pendingDuplicatePlaylistId = null;
        this.pendingDuplicateTrack = null;
      }
    });

    this.btnDupCancel?.addEventListener('click', () => {
      this.closeModal(this.modalDuplicateConfirm);
      this.pendingDuplicatePlaylistId = null;
      this.pendingDuplicateTrack = null;
    });

    // Autoplay Button
    this.btnToolAutoplay?.addEventListener('click', () => {
      this.isAutoplay = !this.isAutoplay;
      localStorage.setItem('musiqora_autoplay', JSON.stringify(this.isAutoplay));
      this.updateAutoplayUI();
      this.showToast(this.isAutoplay ? 'Autoplay Radio on' : 'Autoplay Radio off');
    });

    this.btnClearDownloads?.addEventListener('click', () => {
      if (confirm('Delete all offline downloaded songs to free up space?')) {
        this.clearAllDownloads();
      }
    });

    // Playlist Back Button
    this.heroBackBtn.addEventListener('click', () => {
      this.switchTab(this.previousTab || 'library');
    });

    // Playlist Play All - Always start playback in sequential order from track 1
    this.heroPlayBtn.addEventListener('click', () => {
      const shown = this._viewedSongs || this.currentPlaylistSongs;
      if (shown && shown.length > 0) {
        this.currentPlaylistSongs = shown;
        this.isShuffle = false;
        this.updateShuffleUI();
        this.playTrackAtIndex(0);
        this.showToast('▶ Playing playlist in order (1, 2, 3...)');
      }
    });

    // Playlist Shuffle Toggle
    this.btnPlaylistShuffle?.addEventListener('click', () => {
      this.toggleShuffle();
    });

    // Playlist In-Order Badge Toggle
    this.playlistOrderBadge?.addEventListener('click', () => {
      this.toggleShuffle();
    });

    // Playlist Download All
    this.btnPlaylistDownload?.addEventListener('click', () => {
      this.downloadCurrentPlaylist();
    });

    // Mini Player Controls
    this.miniPlayer.addEventListener('click', (e) => {
      if (e.target.closest('.mini-controls')) return;
      this.openNowPlayingSheet();
    });

    this.miniPlayBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePlayPause();
    });

    this.miniLikeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.currentTrack) this.toggleLike(this.currentTrack);
    });

    this.miniDownloadBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.currentTrack) this.triggerDownload(this.currentTrack);
    });

    // Sheet Controls
    this.sheetCollapseBtn.addEventListener('click', () => this.closeNowPlayingSheet());
    this.sheetPlayBtn.addEventListener('click', () => this.togglePlayPause());
    this.sheetPrevBtn.addEventListener('click', () => this.playPrev(true));
    this.sheetNextBtn.addEventListener('click', () => this.playNext(true));
    this.sheetShuffleBtn?.addEventListener('click', () => this.toggleShuffle());
    this.sheetRepeatBtn?.addEventListener('click', () => this.toggleRepeat());
    this.sheetLoopBtn?.addEventListener('click', () => this.toggleSongLoop());

    const btnSheetMore = document.getElementById('btn-sheet-more');
    btnSheetMore?.addEventListener('click', () => {
      if (this.currentTrack) {
        this.openSongOptions(this.currentTrack, this.currentIndex);
      }
    });
    this.initRadialScrubber();

    this.sheetLikeBtn.addEventListener('click', () => {
      if (this.currentTrack) this.toggleLike(this.currentTrack);
    });

    this.sheetDownloadBtn.addEventListener('click', () => {
      if (this.currentTrack) this.triggerDownload(this.currentTrack);
    });

    // Car Mode Triggers & Fullscreen Gestures
    this.btnSheetCarmode?.addEventListener('click', () => this.openCarMode());
    this.btnExitCarMode?.addEventListener('click', () => this.closeCarMode());
    this.btnCarPlayPause?.addEventListener('click', () => this.togglePlayPause());
    this.btnCarPrev?.addEventListener('click', () => this.playPrev(true));
    this.btnCarNext?.addEventListener('click', () => this.playNext(true));
    this.btnCarLike?.addEventListener('click', () => {
      if (this.currentTrack) {
        this.toggleLike(this.currentTrack);
        this.updateCarModeUI();
      }
    });
    this.btnCarVoice?.addEventListener('click', () => this.startVoiceSearch());

    let carStartX = 0, carStartY = 0;
    this.carModeTouchZone?.addEventListener('touchstart', (e) => {
      carStartX = e.touches[0].clientX;
      carStartY = e.touches[0].clientY;
    }, { passive: true });
    this.carModeTouchZone?.addEventListener('touchend', (e) => {
      const dx = e.changedTouches[0].clientX - carStartX;
      const dy = e.changedTouches[0].clientY - carStartY;
      if (Math.abs(dx) < 20 && Math.abs(dy) < 20) {
        this.togglePlayPause();
      } else if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) {
        if (dx < 0) this.playNext(true);
        else this.playPrev(true);
      } else if (dy > 80 && Math.abs(dy) > Math.abs(dx)) {
        this.closeCarMode();
      }
    });

    // Voice Search
    this.btnVoiceSearch?.addEventListener('click', () => this.startVoiceSearch());
    this.btnCancelVoice?.addEventListener('click', () => this.stopVoiceSearch());

    // Lyrics Story Card
    this.btnLyricsShare?.addEventListener('click', () => this.openLyricsCardModal());
    this.btnCardDownload?.addEventListener('click', () => this.downloadLyricsStoryCard());
    this.btnCardShare?.addEventListener('click', () => this.shareLyricsStoryCard());

    // Smart Playlists
    this.btnSmartOnRepeat?.addEventListener('click', () => this.openSmartPlaylist('on_repeat'));
    this.btnSmartRediscover?.addEventListener('click', () => this.openSmartPlaylist('rediscover'));
    this.btnSmartRecent?.addEventListener('click', () => this.openSmartPlaylist('recent'));

    // In-Sheet Lyrics Preview Card Tap
    if (this.sheetLyricsCard) {
      this.sheetLyricsCard.addEventListener('click', () => {
        this.triggerHaptic(15);
        if (this.currentTrack && (!this.lyricsLines || this.lyricsLines.length === 0)) {
          this.fetchLyrics(this.currentTrack);
        }
        this.renderLyrics();
        this.openModal(this.modalLyrics);
      });
    }

    // Swipe-down-to-dismiss disabled: Now Playing page stays locked until collapse button is tapped

    // Horizontal Swipe Left/Right on Sheet Artwork to Skip Tracks
    if (this.sheetArtworkContainer) {
      let artStartX = 0, artStartY = 0;
      this.sheetArtworkContainer.addEventListener('touchstart', (e) => {
        artStartX = e.touches[0].clientX;
        artStartY = e.touches[0].clientY;
      }, { passive: true });

      this.sheetArtworkContainer.addEventListener('touchend', (e) => {
        const dx = e.changedTouches[0].clientX - artStartX;
        const dy = e.changedTouches[0].clientY - artStartY;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) {
          if (dx < 0) {
            this.sheetArtworkContainer.classList.add('swipe-left');
            setTimeout(() => this.sheetArtworkContainer.classList.remove('swipe-left'), 350);
            this.triggerHaptic(25);
            this.playNext(true);
          } else {
            this.sheetArtworkContainer.classList.add('swipe-right');
            setTimeout(() => this.sheetArtworkContainer.classList.remove('swipe-right'), 350);
            this.triggerHaptic(25);
            this.playPrev();
          }
        }
      }, { passive: true });
    }

    // Enhanced Mini-Player Gestures (Swipe Left: Next, Swipe Right: Prev, Swipe Up: Expand Sheet)
    let miniStartX = 0, miniStartY = 0;
    let miniCurrentX = 0, miniCurrentY = 0;
    let isMiniSwiping = false;

    this.miniPlayer.addEventListener('touchstart', (e) => {
      if (e.target.closest('.mini-controls, #mini-progress-track')) return;
      miniStartX = e.touches[0].clientX;
      miniStartY = e.touches[0].clientY;
      miniCurrentX = miniStartX;
      miniCurrentY = miniStartY;
      isMiniSwiping = true;
      this.miniPlayer.classList.remove('swipe-left', 'swipe-right');
    }, { passive: true });

    this.miniPlayer.addEventListener('touchmove', (e) => {
      if (!isMiniSwiping || e.target.closest('.mini-controls, #mini-progress-track')) return;
      miniCurrentX = e.touches[0].clientX;
      miniCurrentY = e.touches[0].clientY;
      const dx = miniCurrentX - miniStartX;
      const dy = miniCurrentY - miniStartY;

      // Follow finger slightly horizontally
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
        this.miniPlayer.style.transform = `translateX(calc(-50% + ${dx * 0.35}px))`;
      }
    }, { passive: true });

    this.miniPlayer.addEventListener('touchend', (e) => {
      if (!isMiniSwiping || e.target.closest('.mini-controls, #mini-progress-track')) return;
      isMiniSwiping = false;
      const dx = miniCurrentX - miniStartX;
      const dy = miniCurrentY - miniStartY;
      this.miniPlayer.style.transform = '';

      // Swipe Up -> Expand Full Player Sheet
      if (dy < -45 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        this.triggerHaptic(20);
        this.openNowPlayingSheet();
        return;
      }

      // Horizontal Swipes -> Skip Tracks
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (dx < 0) {
          this.miniPlayer.classList.add('swipe-left');
          setTimeout(() => this.miniPlayer.classList.remove('swipe-left'), 350);
          this.triggerHaptic(25);
          this.playNext(true);
        } else {
          this.miniPlayer.classList.add('swipe-right');
          setTimeout(() => this.miniPlayer.classList.remove('swipe-right'), 350);
          this.triggerHaptic(25);
          this.playPrev(true);
        }
      }
    }, { passive: true });

    // Scrub Slider (Smooth Seeking without finger fight)
    const onScrubStart = () => {
      this.isScrubbing = true;
    };

    const onScrubMove = (e) => {
      this.isScrubbing = true;
      const pct = parseFloat(e.target.value);
      this.scrubSlider.style.setProperty('--progress', pct + '%');
      this.miniProgressLine.style.width = pct + '%';
      const d = this.getActiveDuration();
      if (d > 0) {
        const seekTo = (pct / 100) * d;
        this.timeCurrent.innerText = this.formatTime(seekTo);
        this.timeDuration.innerText = this.formatTime(d);
      }
    };

    const onScrubEnd = (e) => {
      const d = this.getActiveDuration();
      if (d > 0) {
        const pct = parseFloat(e.target.value);
        const seekTo = (pct / 100) * d;

        if (window.musicRooms && window.musicRooms.activeRoom) {
          if (!window.musicRooms.canControlPlayback()) {
            this.showToast?.('🎧 Only the Host or Active DJ can scrub the track in a room.');
            const cur = this.audio ? this.audio.currentTime : 0;
            const curPct = d > 0 ? (cur / d) * 100 : 0;
            this.scrubSlider.value = curPct;
            this.scrubSlider.style.setProperty('--progress', curPct + '%');
            this.isScrubbing = false;
            return;
          }
        }

        this.seekAudio(seekTo);
        this.timeCurrent.innerText = this.formatTime(seekTo);
        this.timeDuration.innerText = this.formatTime(d);
        this.scrubSlider.style.setProperty('--progress', pct + '%');
        this.miniProgressLine.style.width = pct + '%';
        if (window.AndroidBridge?.updatePlaybackProgress) {
          window.AndroidBridge.updatePlaybackProgress(seekTo, d, this.isPlaying);
        }

        if (window.musicRooms && window.musicRooms.activeRoom && window.musicRooms.canControlPlayback()) {
          const curMs = Math.round(seekTo * 1000);
          window.musicRooms.sendPlaybackSync(curMs, this.isPlaying);
        }
      }
      setTimeout(() => {
        this.isScrubbing = false;
      }, 60);
    };

    this.scrubSlider.addEventListener('pointerdown', onScrubStart);
    this.scrubSlider.addEventListener('touchstart', onScrubStart, { passive: true });
    this.scrubSlider.addEventListener('mousedown', onScrubStart);

    this.scrubSlider.addEventListener('input', onScrubMove);

    this.scrubSlider.addEventListener('pointerup', onScrubEnd);
    this.scrubSlider.addEventListener('touchend', onScrubEnd);
    this.scrubSlider.addEventListener('mouseup', onScrubEnd);
    this.scrubSlider.addEventListener('change', onScrubEnd);

    // Mini Player Progress Track Seeking
    if (this.miniProgressTrack) {
      let isMiniScrubbing = false;
      const seekFromMini = (e) => {
        e.stopPropagation();
        const d = this.getActiveDuration();
        if (d <= 0) return;

        if (window.musicRooms && window.musicRooms.activeRoom) {
          if (!window.musicRooms.canControlPlayback()) {
            this.showToast?.('🎧 Only the Host or Active DJ can scrub the track in a room.');
            return;
          }
        }

        const rect = this.miniProgressTrack.getBoundingClientRect();
        const clientX = e.touches && e.touches.length ? e.touches[0].clientX : e.clientX;
        const offsetX = Math.max(0, Math.min(rect.width, clientX - rect.left));
        const pct = (offsetX / rect.width) * 100;
        const targetTime = (pct / 100) * d;
        this.seekAudio(Math.max(0, Math.min(d, targetTime)));
        this.scrubSlider.value = pct;
        this.scrubSlider.style.setProperty('--progress', pct + '%');
        this.miniProgressLine.style.width = pct + '%';
        this.timeCurrent.innerText = this.formatTime(targetTime);
        this.timeDuration.innerText = this.formatTime(d);
        if (window.AndroidBridge?.updatePlaybackProgress) {
          window.AndroidBridge.updatePlaybackProgress(targetTime, d, this.isPlaying);
        }

        if (window.musicRooms && window.musicRooms.activeRoom && window.musicRooms.canControlPlayback()) {
          const curMs = Math.round(targetTime * 1000);
          window.musicRooms.sendPlaybackSync(curMs, this.isPlaying);
        }
      };

      this.miniProgressTrack.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        isMiniScrubbing = true;
        this.isScrubbing = true;
        seekFromMini(e);
      });

      window.addEventListener('pointermove', (e) => {
        if (isMiniScrubbing) {
          seekFromMini(e);
        }
      });

      window.addEventListener('pointerup', (e) => {
        if (isMiniScrubbing) {
          isMiniScrubbing = false;
          setTimeout(() => { this.isScrubbing = false; }, 60);
        }
      });

      this.miniProgressTrack.addEventListener('click', (e) => {
        seekFromMini(e);
      });
    }

    // Quick Skip -15s and +15s Buttons
    this.btnSkipBack15?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.seekRelative(-15);
    });

    this.btnSkipFwd15?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.seekRelative(15);
    });

    // Extended Tools Buttons (Optional Chaining)
    const handleOpenSleepTimer = (e) => {
      if (e) {
        e.preventDefault?.();
        e.stopPropagation?.();
      }
      this.openSleepTimerModal();
    };
    this.btnSheetTimer?.addEventListener('click', handleOpenSleepTimer);
    this.btnToolTimer?.addEventListener('click', handleOpenSleepTimer);
    this.btnToolEq?.addEventListener('click', () => this.openModal(this.modalEq));
    this.btnToolSpeed?.addEventListener('click', () => this.cycleSpeed());
    this.btnToolQueue?.addEventListener('click', () => {
      this.renderQueueModal();
      this.openModal(this.modalQueue);
    });

    // Close Modals on Overlay Click
    [this.modalTimer, this.modalEq, this.modalQueue, this.modalLyrics, this.modalSongOptions, this.modalAddToPlaylist, this.modalCreatePlaylist, this.modalFamilyProfiles, this.modalJam, this.modalNet].forEach(m => {
      if (m) {
        m.addEventListener('click', (e) => {
          if (e.target === m) this.closeModal(m);
        });
      }
    });

    // Sleep Timer Options
    this.modalTimer?.querySelectorAll('.sheet-option-item').forEach(opt => {
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        const val = opt.dataset.timer;
        if (val === 'close') {
          this.closeModal(this.modalTimer);
          return;
        }
        this.setSleepTimer(val);
        this.closeModal(this.modalTimer);
      });
    });

    // Audio Studio Tabs
    this.tabBtnEq?.addEventListener('click', () => {
      this.tabBtnEq.classList.add('active');
      this.tabBtnPlayback?.classList.remove('active');
      this.tabBtnBlocked?.classList.remove('active');
      if (this.tabContentEq) this.tabContentEq.style.display = 'block';
      if (this.tabContentPlayback) this.tabContentPlayback.style.display = 'none';
      if (this.tabContentBlocked) this.tabContentBlocked.style.display = 'none';
    });

    this.tabBtnPlayback?.addEventListener('click', () => {
      this.tabBtnPlayback?.classList.add('active');
      this.tabBtnEq?.classList.remove('active');
      this.tabBtnBlocked?.classList.remove('active');
      if (this.tabContentPlayback) this.tabContentPlayback.style.display = 'block';
      if (this.tabContentEq) this.tabContentEq.style.display = 'none';
      if (this.tabContentBlocked) this.tabContentBlocked.style.display = 'none';
    });

    this.tabBtnBlocked?.addEventListener('click', () => {
      this.tabBtnBlocked?.classList.add('active');
      this.tabBtnEq?.classList.remove('active');
      this.tabBtnPlayback?.classList.remove('active');
      if (this.tabContentBlocked) this.tabContentBlocked.style.display = 'block';
      if (this.tabContentEq) this.tabContentEq.style.display = 'none';
      if (this.tabContentPlayback) this.tabContentPlayback.style.display = 'none';
      this.blockedContentManager?.renderUI();
    });

    this.btnClearAllBlocked?.addEventListener('click', () => {
      this.triggerHaptic(40);
      this.blockedContentManager?.clearAll();
    });

    this.btnStorageOpenBlocked?.addEventListener('click', () => {
      this.triggerHaptic(25);
      this.closeModal(this.modalStorageManager);
      this.openModal(this.modalEqualizer);
      this.tabBtnBlocked?.click();
    });

    // 5-Band EQ Sliders with Real Web Audio DSP
    const bindBandSlider = (slider, valEl, bandKey, filterProp) => {
      if (!slider || !valEl) return;
      slider.value = this.eqBands[bandKey] || 0;
      valEl.innerText = `${slider.value > 0 ? '+' : ''}${slider.value} dB`;
      slider.addEventListener('input', (e) => {
        const val = parseFloat(e.target.value);
        valEl.innerText = `${val > 0 ? '+' : ''}${val} dB`;
        this.eqBands[bandKey] = val;
        this.storageSet('musiqora_eq_bands', this.eqBands);
        this.eqPreset = 'custom'; // the sliders no longer match a ready-made sound
        localStorage.setItem('musiqora_eq_preset', 'custom');
        this.modalEq?.querySelectorAll('.sheet-option-item[data-preset]').forEach(o => o.classList.remove('selected'));
        this.ensureAudioDsp();
        const f = this[filterProp];
        if (f) {
          try { f.gain.setValueAtTime(val, this.audioCtx ? this.audioCtx.currentTime : 0); } catch (err) { f.gain.value = val; }
        }
      });
    };

    bindBandSlider(this.sliderSubBass, this.valSubBass, 'subBass', 'subBassFilter');
    bindBandSlider(this.sliderBass, this.valBass, 'bass', 'bassFilter');
    bindBandSlider(this.sliderMid, this.valMid, 'mid', 'midFilter');
    bindBandSlider(this.sliderUpperMid, this.valUpperMid, 'upperMid', 'upperMidFilter');
    bindBandSlider(this.sliderTreble, this.valTreble, 'treble', 'trebleFilter');

    // EQ Presets
    this.modalEq.querySelectorAll('.sheet-option-item').forEach(opt => {
      opt.addEventListener('click', () => {
        this.modalEq.querySelectorAll('.sheet-option-item').forEach(o => o.classList.remove('selected'));
        opt.classList.add('selected');
        this.applyEqPreset(opt.dataset.preset);
      });
    });

    // Playback Settings: Autoplay Toggle
    if (this.toggleAutoplaySetting) {
      this.toggleAutoplaySetting.checked = this.isAutoplay;
      this.toggleAutoplaySetting.addEventListener('change', (e) => {
        this.isAutoplay = e.target.checked;
        localStorage.setItem('musiqora_autoplay', JSON.stringify(this.isAutoplay));
        this.updateAutoplayUI();
        this.showToast(this.isAutoplay ? 'Infinite Autoplay Radio enabled' : 'Autoplay disabled');
      });
    }

    // Playback Settings: Crossfade Slider
    if (this.sliderCrossfade) {
      this.updateCrossfadeUI();
      this.sliderCrossfade.addEventListener('input', (e) => {
        const val = parseInt(e.target.value, 10);
        this.crossfadeSeconds = val;
        localStorage.setItem('musiqora_crossfade', val.toString());
        this.updateCrossfadeUI();
      });
    }

    // Playback Settings: Gapless Pre-buffering
    if (this.togglePrebufferSetting) {
      this.togglePrebufferSetting.checked = this.isPrebufferingEnabled;
      this.togglePrebufferSetting.addEventListener('change', (e) => {
        this.isPrebufferingEnabled = e.target.checked;
        localStorage.setItem('musiqora_prebuffer', JSON.stringify(this.isPrebufferingEnabled));
        this.showToast(this.isPrebufferingEnabled ? 'Gapless Pre-buffering enabled' : 'Pre-buffering disabled');
        if (this.isPrebufferingEnabled) {
          this.prebufferNextTrack();
        }
      });
    }
  }

  // ================= AUDIO ENGINE =================

  bindAudioEvents(audioEl) {
    if (!audioEl) return;

    const updateDurationFromAudio = () => {
      if (audioEl !== this.shownAudio()) return;
      const dur = this.getActiveDuration();
      if (dur > 0) {
        const formatted = this.formatTime(dur);
        this.timeDuration.innerText = formatted;
        this.syncTrackDurationAcrossApp(formatted, Math.round(dur));
      }
      if (window.musicRooms && window.musicRooms.activeRoom) {
        try { window.musicRooms.updateRoomProgress(); } catch (e) { }
      }
    };

    audioEl.addEventListener('timeupdate', () => {
      if (audioEl !== this.shownAudio()) return;
      const dur = this.getActiveDuration();
      const cur = audioEl.currentTime || 0;

      if (window.musicRooms && window.musicRooms.activeRoom) {
        try { window.musicRooms.updateRoomProgress(); } catch (e) { }
      }

      if (dur > 0) {
        const formatted = this.formatTime(dur);
        if (this.timeDuration.innerText === '0:00' || !this.timeDuration.innerText || (this.currentTrack && this.currentTrack.duration !== formatted)) {
          this.timeDuration.innerText = formatted;
          this.syncTrackDurationAcrossApp(formatted, Math.round(dur));
        }

        if (!this.isScrubbing) {
          const pct = Math.min(100, Math.max(0, (cur / dur) * 100));
          this.scrubSlider.value = pct;
          this.scrubSlider.style.setProperty('--progress', pct + '%');
          this.miniProgressLine.style.width = pct + '%';
          this.timeCurrent.innerText = this.formatTime(cur);
          this.updateRadialScrubber(cur / dur);
        }
      } else if (!this.isScrubbing) {
        this.timeCurrent.innerText = this.formatTime(cur);
      }

      // Get the next song ready ~25 seconds before this one ends, so it starts at once.
      if (dur > 30 && dur - cur < 25 && this.currentTrack && this.preparedNextFor !== this.currentTrack.id) {
        this.preparedNextFor = this.currentTrack.id;
        this.prepareNextTrack();
      }

      // Smart Reco: reward artist affinity after 30s of uninterrupted playback
      if (cur >= 30 && !this.trackPlaybackLogged && this.currentTrack) {
        this.trackPlaybackLogged = true;
        this.recordTrackPlaySuccessFeedback(this.currentTrack);
        window.MusiqoraStats?.recordPlay(this.currentTrack); // Wrapped
      }

      // Wrapped: listening time, from small forward steps only (not seeks).
      if (!audioEl.paused && this._statsLastPos != null && cur > this._statsLastPos) {
        window.MusiqoraStats?.addListenSeconds(cur - this._statsLastPos);
      }
      this._statsLastPos = cur;

      // Update active synced lyric
      if (this.hasSyncedLyrics) {
        this.updateActiveLyric(cur);
      }

      // Update in-app dynamic island timer text
      const islandTimer = document.getElementById('island-time-current');
      if (islandTimer) {
        islandTimer.innerText = this.formatTime(cur);
      }

      // Sync progress to AndroidBridge for Floating Island & System Dynamic Island / Notification
      const curSecInt = Math.floor(cur);
      if (curSecInt !== this._lastReportedProgressSec && window.AndroidBridge?.updatePlaybackProgress) {
        this._lastReportedProgressSec = curSecInt;
        window.AndroidBridge.updatePlaybackProgress(cur, dur || 0, this.isPlaying);
      }

      // Periodic playback state persistence (every 4s)
      if (Date.now() - this.lastSaveTime > 4000) {
        this.savePlaybackState();
        this.lastSaveTime = Date.now();
      }

      // Keep MediaSession position in sync
      if ('setPositionState' in navigator.mediaSession && dur > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration: dur,
            playbackRate: audioEl.playbackRate || 1,
            position: Math.min(cur, dur)
          });
        } catch (e) { }
      }
      // Background gapless pre-buffering
      if (this.isPrebufferingEnabled && !this.prebufferedTrackId && cur >= 5 && dur > 15) {
        this.prebufferNextTrack();
      }

      // Audio Crossfade Trigger
      if (this.crossfadeSeconds > 0 && this.repeatMode !== 2 && this.sleepTimerMode !== 'track' && !this.isCrossfading && this.isPlaying && !audioEl.paused && dur > this.crossfadeSeconds + 2 && (!window.musicRooms || !window.musicRooms.activeRoom)) {
        const remaining = dur - cur;
        if (remaining > 0 && remaining <= this.crossfadeSeconds) {
          this.startCrossfadeToNext();
        }
      }
    });

    audioEl.addEventListener('loadedmetadata', () => {
      if (audioEl !== this.shownAudio()) return;
      updateDurationFromAudio();
      if (!this.isScrubbing) {
        // Not always the start: a restored song or a replaced stream continues where it was
        const dur = this.getActiveDuration();
        const pct = dur > 0 ? Math.min(100, ((audioEl.currentTime || 0) / dur) * 100) : 0;
        this.scrubSlider.value = pct;
        this.scrubSlider.style.setProperty('--progress', pct + '%');
      }
    });

    audioEl.addEventListener('durationchange', updateDurationFromAudio);
    audioEl.addEventListener('canplay', updateDurationFromAudio);
    audioEl.addEventListener('loadeddata', updateDurationFromAudio);

    audioEl.addEventListener('ended', () => {
      if (audioEl !== this.audio) return;
      if (this.isCrossfading) return; // Handled smoothly by crossfader
      if (this.sleepTimerMode === 'track') {
        this.pauseAudio();
        this.sleepTimerMode = null;
        if (this.timerBadge) this.timerBadge.innerText = '';
        this.showToast('Sleep timer: Audio stopped');
        return;
      }

      if (this.repeatMode === 2) {
        audioEl.currentTime = 0;
        this.playAudio();
      } else {
        this.trackEndedNaturally = true; // read by playNext for taste feedback
        this.playNext();
      }
    });

    audioEl.addEventListener('play', () => {
      if (audioEl !== this.audio) return;
      this.isPlaying = true;
      audioEl.volume = this.getTargetVolume();
      audioEl.muted = false;
      this.updatePlayStateUI(true);
      this.savePlaybackState();
    });

    audioEl.addEventListener('pause', () => {
      if (audioEl !== this.audio) return;
      if (this.isCrossfading) return; // the old song reached its end; the next one is already playing
      if (audioEl.error) return; // the song failed, nobody paused it: the error handler finds another stream
      this.isPlaying = false;
      this.updatePlayStateUI(false);
      this.savePlaybackState();
    });

    const clearStall = () => { if (audioEl === this.audio) this.stopStallWatch(); };
    audioEl.addEventListener('playing', clearStall);
    audioEl.addEventListener('pause', clearStall);
    audioEl.addEventListener('timeupdate', () => { if (audioEl.readyState >= 3) clearStall(); });
    ['waiting', 'stalled'].forEach(type => audioEl.addEventListener(type, () => {
      if (audioEl === this.audio && !audioEl.paused) this.watchForStall(audioEl);
    }));
    ['loadstart', 'waiting', 'canplay', 'playing', 'pause', 'error', 'emptied'].forEach(type =>
      audioEl.addEventListener(type, () => this.updateLoadingUI()));

    audioEl.addEventListener('playing', () => {
      if (audioEl === this.audio) this._brokenInRow = 0;
    });

    audioEl.addEventListener('error', (e) => {
      clearStall();
      if (audioEl !== this.audio) return;
      // A song restored when the app opens must wait for the play button
      if (!this.isPlaying) return;
      console.warn('Audio stream error, attempting fallback...', e);
      if (audioEl.src.includes('_320.mp4')) {
        this.switchStream(audioEl, audioEl.src.replace('_320.mp4', '_160.mp4'));
        audioEl.play().catch(() => { });
        return;
      }
      if (audioEl.src.includes('_160.mp4')) {
        this.switchStream(audioEl, audioEl.src.replace('_160.mp4', '_96.mp4'));
        audioEl.play().catch(() => { });
        return;
      }
      // CORS safety fallback: if an external/local stream lacks CORS headers, retry without crossorigin
      if (audioEl.hasAttribute('crossorigin') && !audioEl.dataset.corsRetried) {
        audioEl.dataset.corsRetried = '1';
        audioEl.removeAttribute('crossorigin');
        audioEl.load();
        audioEl.play().catch(() => { });
        return;
      }
      // If offline stream failed and we are online, fallback to stream_url
      if (this.currentTrack && this.currentTrack.stream_url && audioEl.src.includes('/api/offline/')) {
        this.switchStream(audioEl, this.currentTrack.stream_url);
        audioEl.play().catch(() => { });
        return;
      }
      // Universal safety net: Automatically resolve working audio from YouTube Music
      if (!this.currentTrack) return;
      if (this._fallbackTriedFor !== this.currentTrack) {
        this.attemptUniversalFallback(this.currentTrack, audioEl);
      } else {
        this.skipBrokenTrack(this.currentTrack, audioEl); // the replacement stream failed too
      }
    });
  }

  initThemeSystem() {
    this.btnOpenThemeModal?.addEventListener('click', () => {
      // The account sheet sits above the theme sheet, so close it first.
      document.querySelectorAll('.popup-sheet-overlay.active').forEach(m => this.closeModal(m));
      this.openModal(this.modalThemeSwitcher);
    });
    this.btnCloseThemeModal?.addEventListener('click', () => {
      this.closeModal(this.modalThemeSwitcher);
    });

    this.themeOptionCards?.forEach(card => {
      card.addEventListener('click', () => {
        const themeKey = card.dataset.themeKey;
        this.applyTheme(themeKey);
        this.triggerHaptic(25);
      });
    });

    // "aurora" used to be saved on every launch, so it doesn't mean the user chose it.
    // Move everyone once to the new default, which matches the home screen design.
    if (!localStorage.getItem('musiqora_theme_v2')) {
      if ((localStorage.getItem('musiqora_ui_theme') || 'aurora') === 'aurora') localStorage.removeItem('musiqora_ui_theme');
      localStorage.setItem('musiqora_theme_v2', '1');
    }
    // The earlier defaults (red, then Sunset) were saved on every launch too. Move those people to
    // Midnight Blue once; both stay in the menu.
    if (!localStorage.getItem('musiqora_theme_v4')) {
      if (['musiqora', 'sunset'].includes(localStorage.getItem('musiqora_ui_theme'))) localStorage.removeItem('musiqora_ui_theme');
      localStorage.setItem('musiqora_theme_v4', '1');
      localStorage.removeItem('musiqora_theme_v3');
    }
    // Midnight Blue is the default again. For a short time a green theme ("doom") and God Emperor were given
    // to everyone and saved on launch, so move those people back once; God Emperor stays in the menu.
    if (!localStorage.getItem('musiqora_theme_v6')) {
      if (['doom', 'emperor'].includes(localStorage.getItem('musiqora_ui_theme'))) localStorage.removeItem('musiqora_ui_theme');
      localStorage.setItem('musiqora_theme_v6', '1');
      localStorage.removeItem('musiqora_theme_v5');
    }
    const savedTheme = localStorage.getItem('musiqora_ui_theme') || 'midnight';
    this.applyTheme(savedTheme, false);
  }

  getServerBaseUrl() {
    // 1. Web browser context: if accessed in browser on a live hostname (tunnel or local IP)
    if (typeof window !== 'undefined' && window.location && window.location.hostname) {
      const hn = window.location.hostname;
      if (hn !== 'appassets.androidplatform.net' && hn !== 'localhost' && hn !== '127.0.0.1' && hn !== '') {
        return window.location.origin;
      }
      if (hn === 'localhost' || hn === '127.0.0.1') {
        return '';
      }
    }

    // 2. Android Bridge native host if running inside Android App
    if (window.AndroidBridge && typeof window.AndroidBridge.getServerUrl === 'function') {
      try {
        const bridgeUrl = window.AndroidBridge.getServerUrl();
        if (bridgeUrl && bridgeUrl.trim()) {
          return bridgeUrl.trim().replace(/\/+$/, '');
        }
      } catch (e) { }
    }

    // 3. User-configured custom server address in localStorage
    try {
      const customUrl = localStorage.getItem('musiqora_server_url');
      if (customUrl && customUrl.trim()) {
        return customUrl.trim().replace(/\/+$/, '');
      }
    } catch (e) { }

    // 4. Default LAN fallback or Cloud Tunnel
    return 'https://musiqora-backend.onrender.com';
  }

  setCustomServerUrl(url) {
    if (!url || !url.trim()) {
      localStorage.removeItem('musiqora_server_url');
      if (window.AndroidBridge && typeof window.AndroidBridge.setServerUrl === 'function') {
        window.AndroidBridge.setServerUrl('http://192.168.29.78:8080');
      }
      this.showToast('Server address reset to default');
    } else {
      let clean = url.trim().replace(/\/+$/, '');
      if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
        clean = 'http://' + clean;
      }
      localStorage.setItem('musiqora_server_url', clean);
      if (window.AndroidBridge && typeof window.AndroidBridge.setServerUrl === 'function') {
        window.AndroidBridge.setServerUrl(clean);
      }
      this.showToast(`Server address set to ${clean}`);
    }
  }

  initAuthSystem() {
    this.btnOpenAuthModal = document.getElementById('btn-open-auth-modal');
    this.modalAuth = document.getElementById('modal-auth');
    this.btnCloseAuthModal = document.getElementById('btn-close-auth-modal');
    this.btnCloseProfileModal = document.getElementById('btn-close-profile-modal');

    // Tabs
    this.authTabSignIn = document.getElementById('auth-modal-tab-signin');
    this.authTabSignUp = document.getElementById('auth-modal-tab-signup');
    this.authFormSignIn = document.getElementById('auth-modal-form-signin');
    this.authFormSignUp = document.getElementById('auth-modal-form-signup');
    this.authModalAlert = document.getElementById('auth-modal-alert');

    // Views inside modal
    this.authViewGuest = document.getElementById('auth-view-guest');
    this.authViewProfile = document.getElementById('auth-view-profile');

    // Header label & avatar
    this.headerUsername = document.getElementById('auth-header-username');
    this.headerAvatar = document.getElementById('auth-header-avatar');
    this.headerInitial = document.getElementById('auth-header-initial');

    // Open/Close handlers
    this.btnOpenAuthModal?.addEventListener('click', () => {
      this.refreshAuthModalView();
      this.renderAccountsLists();
      this.openModal(this.modalAuth);
      this.triggerHaptic(20);
    });
    this.btnCloseAuthModal?.addEventListener('click', () => {
      this.closeModal(this.modalAuth);
    });
    this.btnCloseProfileModal?.addEventListener('click', () => {
      this.closeModal(this.modalAuth);
    });

    // Close button on fullscreen onboarding gateway
    document.getElementById('btn-close-gate-auth')?.addEventListener('click', () => {
      this.hideAuthGateway();
    });

    // Server Address configuration button in Profile sheet
    document.getElementById('btn-profile-server-settings')?.addEventListener('click', () => {
      const current = this.getServerBaseUrl();
      const entered = prompt(`Enter Musiqora Backend Server Address:\n(e.g. http://192.168.1.100:8080 or http://musiqora.local:8080)`, current);
      if (entered !== null) {
        this.setCustomServerUrl(entered);
      }
    });

    // Switch account button in Profile sheet
    document.getElementById('btn-profile-switch-account')?.addEventListener('click', () => {
      this.closeModal(this.modalAuth);
      this.showAuthGateway();
    });

    // Segmented tab switching
    this.authTabSignIn?.addEventListener('click', () => {
      this.switchAuthModalTab('signin');
    });
    this.authTabSignUp?.addEventListener('click', () => {
      this.switchAuthModalTab('signup');
    });

    // Sign In & Sign Up Form Submissions
    this.authFormSignIn?.addEventListener('submit', (e) => {
      this.handleModalAuthSubmit(e, 'signin');
    });
    this.authFormSignUp?.addEventListener('submit', (e) => {
      this.handleModalAuthSubmit(e, 'signup');
    });
    document.getElementById('btn-modal-do-login')?.addEventListener('click', (e) => {
      this.handleModalAuthSubmit(e, 'signin');
    });
    document.getElementById('btn-modal-do-reg')?.addEventListener('click', (e) => {
      this.handleModalAuthSubmit(e, 'signup');
    });

    // Password visibility toggle
    document.getElementById('modal-login-toggle-pwd')?.addEventListener('click', () => {
      const pwd = document.getElementById('modal-login-pwd');
      const btn = document.getElementById('modal-login-toggle-pwd');
      if (pwd) {
        const isPwd = pwd.type === 'password';
        pwd.type = isPwd ? 'text' : 'password';
        if (btn) btn.textContent = isPwd ? 'Hide' : 'Show';
      }
    });

    // ================= GOOGLE 1-TAP & DEVICE ACCOUNT PICKER =================
    // Global callbacks for Android native account picker
    window.onGoogleAccountSelected = (email) => {
      console.log('Native Android Google account picked:', email);
      if (email && email.includes('@')) {
        this.loginWithEmail(email, this.activeAuthTarget || 'gate');
      }
    };

    window.onGoogleAccountPickerCancelled = () => {
      console.log('Native Google account picker cancelled.');
      this.openEmailSignIn();
    };

    window.onGoogleAccountPickerFailed = (err) => {
      console.warn('Native Google account picker failed:', err);
      this.openEmailSignIn();
    };

    // Modal Continue with Gmail / Google
    const btnModalGmailLogin = document.getElementById('btn-modal-gmail-login');
    // Only Android can offer the phone's accounts; elsewhere the form below does the job.
    if (btnModalGmailLogin && typeof window.AndroidBridge?.pickGoogleAccount !== 'function') btnModalGmailLogin.style.display = 'none';
    btnModalGmailLogin?.addEventListener('click', () => {
      this.handleGoogleButtonClick('modal');
    });

    // Modal Manual Email Toggle & Submit
    document.getElementById('btn-modal-toggle-manual')?.addEventListener('click', () => {
      const box = document.getElementById('modal-gmail-manual-box');
      if (box) {
        box.style.display = box.style.display === 'flex' ? 'none' : 'flex';
        if (box.style.display === 'flex') document.getElementById('modal-gmail-input')?.focus();
      }
    });

    document.getElementById('btn-modal-do-gmail')?.addEventListener('click', () => {
      const email = document.getElementById('modal-gmail-input')?.value.trim();
      if (email) this.loginWithEmail(email, 'modal');
    });

    document.getElementById('modal-gmail-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const email = e.target.value.trim();
        if (email) this.loginWithEmail(email, 'modal');
      }
    });

    // Profile signout
    document.getElementById('btn-profile-signout')?.addEventListener('click', () => {
      this.handleSignOut();
    });

    // Cloud sync
    document.getElementById('btn-profile-sync-cloud')?.addEventListener('click', () => {
      this.handleCloudSync(true);
    });

    // Edit Display Name toggle & save
    document.getElementById('btn-profile-edit-name')?.addEventListener('click', () => {
      const box = document.getElementById('profile-edit-name-box');
      const pwdBox = document.getElementById('profile-change-pwd-box');
      if (pwdBox) pwdBox.style.display = 'none';
      if (box) {
        const show = box.style.display === 'none';
        box.style.display = show ? 'flex' : 'none';
        if (show) {
          const inp = document.getElementById('input-profile-new-name');
          if (inp) {
            inp.value = this.currentUser?.display_name || '';
            inp.focus();
          }
        }
      }
    });

    document.getElementById('btn-profile-save-name')?.addEventListener('click', async () => {
      const inp = document.getElementById('input-profile-new-name');
      const newName = (inp?.value || '').trim();
      if (newName.length < 2) {
        this.showToast('Name must be at least 2 characters');
        return;
      }
      const token = this.getAuthToken();
      if (!token) return;
      try {
        const res = await fetch(`${this.getServerBaseUrl()}/api/auth/profile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({ display_name: newName })
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.detail || 'Update failed');
        this.setSessionUser(data.user, token);
        document.getElementById('profile-edit-name-box').style.display = 'none';
        this.showToast('✅ Display name updated');
      } catch (err) {
        this.showToast(`⚠️ ${err.message}`);
      }
    });

    // Forgot password: reset with a code from the server owner (scripts/password_reset_code.py)
    document.getElementById('btn-forgot-password')?.addEventListener('click', () => {
      const box = document.getElementById('forgot-password-box');
      if (!box) return;
      const show = box.style.display === 'none';
      box.style.display = show ? 'flex' : 'none';
    });

    document.getElementById('btn-email-reset-code')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const identifier = (document.getElementById('modal-login-id')?.value || '').trim();
      if (!identifier) return this.showAuthModalAlert('Enter your email or username in the box above first.', true);
      btn.disabled = true;
      try {
        const res = await this.authFetch(`${this.getServerBaseUrl()}/api/auth/reset-code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier })
        });
        const data = await res.json().catch(() => ({}));
        this.showAuthModalAlert(data.message || data.detail || 'Something went wrong. Please try again.', !res.ok);
        if (res.ok) document.getElementById('input-reset-code')?.focus();
      } catch (_) {
        this.showAuthModalAlert("Can't reach the server. Check your internet connection and try again.", true);
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('btn-reset-password')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const identifier = (document.getElementById('modal-login-id')?.value || '').trim();
      const code = (document.getElementById('input-reset-code')?.value || '').trim();
      const newPwd = document.getElementById('input-reset-new-pwd')?.value || '';
      this.hideAuthModalAlert();
      if (!identifier) return this.showAuthModalAlert('Enter your email or username in the box above first.', true);
      if (!code) return this.showAuthModalAlert('Enter the reset code.', true);
      if (newPwd.length < 8) return this.showAuthModalAlert('New password must be at least 8 characters.', true);
      const orig = btn.innerHTML;
      btn.disabled = true;
      btn.textContent = 'Resetting…';
      try {
        const res = await this.authFetch(`${this.getServerBaseUrl()}/api/auth/reset-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier, code, new_password: newPwd })
        }, btn);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.detail || 'Reset failed');
        document.getElementById('input-reset-code').value = '';
        document.getElementById('input-reset-new-pwd').value = '';
        document.getElementById('forgot-password-box').style.display = 'none';
        // Sign straight in with the new password.
        const pwdInput = document.getElementById('modal-login-pwd');
        if (pwdInput) pwdInput.value = newPwd;
        this.showAuthModalAlert('Password reset. Signing you in…', false);
        await this.handleModalAuthSubmit(null, 'signin');
        if (pwdInput) pwdInput.value = '';
      } catch (err) {
        const msg = err instanceof TypeError ? "Can't reach the server. Check your internet connection and try again." : err.message;
        this.showAuthModalAlert(msg || 'Reset failed', true);
      } finally {
        btn.disabled = false;
        btn.innerHTML = orig;
      }
    });

    // Change / Set Password toggle & save
    document.getElementById('btn-profile-change-pwd')?.addEventListener('click', () => {
      const box = document.getElementById('profile-change-pwd-box');
      const nameBox = document.getElementById('profile-edit-name-box');
      if (nameBox) nameBox.style.display = 'none';
      if (box) box.style.display = box.style.display === 'none' ? 'flex' : 'none';
    });

    document.getElementById('btn-profile-save-pwd')?.addEventListener('click', async () => {
      const curPwd = document.getElementById('input-profile-cur-pwd')?.value || '';
      const newPwd = document.getElementById('input-profile-new-pwd')?.value || '';
      if (newPwd.length < 8) {
        this.showToast('New password must be at least 8 characters');
        return;
      }
      const token = this.getAuthToken();
      if (!token) return;
      try {
        const res = await fetch(`${this.getServerBaseUrl()}/api/auth/password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({ current_password: curPwd, new_password: newPwd })
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.detail || 'Password update failed');
        document.getElementById('input-profile-cur-pwd').value = '';
        document.getElementById('input-profile-new-pwd').value = '';
        document.getElementById('profile-change-pwd-box').style.display = 'none';
        const wasSet = this.currentUser && this.currentUser.has_password === false;
        this.markPasswordSet();
        this.showToast(wasSet ? '🔒 Password set. You can now sign in on any phone.' : '🔒 Password updated');
      } catch (err) {
        this.showToast(`⚠️ ${err.message}`);
      }
    });

    // Sign out from all devices
    document.getElementById('btn-profile-logout-all')?.addEventListener('click', async () => {
      const token = this.getAuthToken();
      if (token) {
        try {
          await fetch(`${this.getServerBaseUrl()}/api/auth/logout-all`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` }
          });
        } catch (_) { }
      }
      this.handleSignOut();
      this.showToast('📱 Signed out from all devices');
    });

    // Delete account permanently
    document.getElementById('btn-profile-delete-account')?.addEventListener('click', async () => {
      if (!confirm('Permanently delete your account and cloud library? This cannot be undone.')) return;
      const token = this.getAuthToken();
      if (!token) return;
      try {
        const res = await fetch(`${this.getServerBaseUrl()}/api/auth/delete`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}` }
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.detail || 'Deletion failed');
        this.handleSignOut();
        this.showToast('🗑️ Account permanently deleted');
      } catch (err) {
        this.showToast(`⚠️ ${err.message}`);
      }
    });

    // Library Profile button also opens Auth & Profile sheet
    document.getElementById('btn-lib-profile')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.refreshAuthModalView();
      this.renderAccountsLists();
      this.openModal(this.modalAuth);
      this.triggerHaptic(20);
    });

    // ================= FULLSCREEN ONBOARDING GATEWAY LOGIC =================
    const btnGateDoGmail = document.getElementById('btn-gate-do-gmail');
    btnGateDoGmail?.addEventListener('click', () => {
      this.handleGoogleButtonClick('gate');
    });

    document.getElementById('btn-gate-toggle-manual')?.addEventListener('click', () => {
      const box = document.getElementById('gate-gmail-manual-box');
      if (box) {
        box.style.display = box.style.display === 'flex' ? 'none' : 'flex';
        if (box.style.display === 'flex') document.getElementById('gate-modal-gmail-input')?.focus();
      }
    });

    document.getElementById('btn-gate-open-modal')?.addEventListener('click', () => {
      this.refreshAuthModalView();
      this.renderAccountsLists();
      this.openModal(this.modalAuth);
    });

    document.getElementById('btn-gate-manual-submit')?.addEventListener('click', () => {
      const email = document.getElementById('gate-modal-gmail-input')?.value.trim();
      const pwd = document.getElementById('gate-modal-pwd-input')?.value || '';
      if (email) this.loginWithEmail(email, 'gate', pwd);
    });

    document.getElementById('gate-modal-gmail-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const email = e.target.value.trim();
        const pwd = document.getElementById('gate-modal-pwd-input')?.value || '';
        if (email) this.loginWithEmail(email, 'gate', pwd);
      }
    });

    document.getElementById('gate-modal-pwd-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const email = document.getElementById('gate-modal-gmail-input')?.value.trim();
        const pwd = e.target.value || '';
        if (email) this.loginWithEmail(email, 'gate', pwd);
      }
    });

    // Initial render of accounts
    this.renderAccountsLists();

    // Check existing session
    this.loadUserSession();

    // FIRST LAUNCH / URL LOGIN CHECK:
    const urlWantsLogin = window.location.search.includes('login') || window.location.hash.includes('login');
    if ((!this.isUserLoggedIn() && !this.hasSeenWelcome()) || urlWantsLogin) {
      this.showAuthGateway();
    } else {
      this.hideAuthGateway();
    }

    // Auto-sync when app resumes, window focuses, or visibility changes
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.isUserLoggedIn()) {
        this.syncCloudLibrary();
      }
    });

    window.addEventListener('focus', () => {
      if (this.isUserLoggedIn()) {
        this.syncCloudLibrary();
      }
    });

    window.addEventListener('online', () => {
      if (localStorage.getItem('musiqora_pending_sync') === '1' && this.isUserLoggedIn()) {
        this.handleCloudSync(false);
      }
    });

    try {
      const urlParams = new URLSearchParams(window.location.search);
      const sharedCode = urlParams.get('share');
      if (sharedCode) {
        setTimeout(() => {
          this.promptImportSharedPlaylist(sharedCode);
        }, 900);
      }
      if (urlParams.get('song') || urlParams.get('q')) {
        setTimeout(() => this.openSharedSongFromUrl(urlParams), 900);
      }
    } catch (_) { }

    // Auto-poll sync every 15 seconds so playlists created on other device appear live
    setInterval(() => {
      if (this.isUserLoggedIn() && !document.hidden) {
        this.syncCloudLibrary();
      }
    }, 15000);
  }

  showGateAlert(msg, isErr = true) {
    const alert = document.getElementById('gate-auth-alert');
    if (!alert) return;
    alert.style.display = 'block';
    alert.style.background = isErr ? 'rgba(239, 68, 68, 0.15)' : 'rgba(16, 185, 129, 0.15)';
    alert.style.border = isErr ? '1px solid rgba(239, 68, 68, 0.4)' : '1px solid rgba(16, 185, 129, 0.4)';
    alert.style.color = isErr ? '#FCA5A5' : '#6EE7B7';
    alert.textContent = (isErr ? '⚠️ ' : '✅ ') + msg;
  }

  saveDeviceAccount(email, name = '') {
    if (!email || !email.includes('@')) return;
    try {
      let accounts = JSON.parse(localStorage.getItem('musiqora_saved_accounts') || '[]');
      if (!Array.isArray(accounts)) accounts = [];
      const cleanEmail = email.trim().toLowerCase();
      const existingIdx = accounts.findIndex(a => (typeof a === 'string' ? a : a.email).toLowerCase() === cleanEmail);
      const entry = {
        email: cleanEmail,
        name: name || cleanEmail.split('@')[0],
        lastUsed: Date.now()
      };
      if (existingIdx >= 0) {
        accounts[existingIdx] = entry;
      } else {
        accounts.unshift(entry);
      }
      localStorage.setItem('musiqora_saved_accounts', JSON.stringify(accounts.slice(0, 6)));
    } catch (e) { }
  }

  getDeviceAndSavedAccounts() {
    const list = [];
    const seen = new Set();

    // 1. Native Android accounts (if app is running on Android phone)
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.getDeviceGoogleAccounts === 'function') {
        const raw = window.AndroidBridge.getDeviceGoogleAccounts();
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              const email = (typeof item === 'string' ? item : (item.name || '')).trim().toLowerCase();
              if (email && email.includes('@') && !seen.has(email)) {
                seen.add(email);
                list.push({ email, name: email.split('@')[0], isNative: true });
              }
            }
          }
        }
      }
    } catch (e) {
      console.warn('Native accounts lookup:', e);
    }

    // 2. Saved local accounts
    try {
      const saved = JSON.parse(localStorage.getItem('musiqora_saved_accounts') || '[]');
      if (Array.isArray(saved)) {
        for (const item of saved) {
          const email = (typeof item === 'string' ? item : (item && item.email) || '').trim().toLowerCase();
          if (email && email.includes('@') && !seen.has(email)) {
            seen.add(email);
            list.push({
              email,
              name: (item && item.name) || email.split('@')[0],
              isNative: false
            });
          }
        }
      }
    } catch (e) { }

    return list;
  }

  renderAccountsLists() {
    const accounts = this.getDeviceAndSavedAccounts();
    const colors = ['#1ed760', '#4285F4', '#EA4335', '#FBBC05', '#8B5CF6', '#06B6D4'];

    const renderTo = (containerId, parentContainerId, target) => {
      const container = document.getElementById(containerId);
      const parent = document.getElementById(parentContainerId);
      if (!container || !parent) return;

      if (accounts.length === 0) {
        parent.style.display = 'none';
        return;
      }

      parent.style.display = 'block';
      container.innerHTML = accounts.map((acc, i) => {
        const initial = (acc.name || acc.email).charAt(0).toUpperCase();
        const bg = colors[i % colors.length];
        return `
          <div class="account-item-card" data-email="${acc.email}" data-target="${target}" style="display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-radius: 14px; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12); cursor: pointer; transition: all 0.18s ease; user-select: none;">
            <div style="width: 38px; height: 38px; border-radius: 50%; background: ${bg}; color: #000; font-weight: 800; font-size: 16px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; box-shadow: 0 2px 8px rgba(0,0,0,0.2);">
              ${initial}
            </div>
            <div style="flex: 1; min-width: 0; text-align: left;">
              <div style="font-size: 13.5px; font-weight: 700; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                ${escapeHtml(acc.name || acc.email)}
              </div>
              <div style="font-size: 12px; color: #94A3B8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                ${acc.email}
              </div>
            </div>
            <span style="font-size: 13px; color: var(--accent-green); font-weight: 700; padding: 4px 10px; border-radius: 500px; background: rgba(var(--accent-rgb), 0.12); border: 1px solid rgba(var(--accent-rgb), 0.25);">Use Account</span>
          </div>
        `;
      }).join('');

      container.querySelectorAll('.account-item-card').forEach(card => {
        card.addEventListener('click', () => {
          const email = card.getAttribute('data-email');
          const tgt = card.getAttribute('data-target');
          if (email) this.loginWithEmail(email, tgt);
        });
      });
    };

    renderTo('gate-accounts-list', 'gate-accounts-list-container', 'gate');
    renderTo('modal-accounts-list', 'modal-accounts-list-container', 'modal');
  }

  // Accounts made with "Continue with Google / Gmail" are tied to a key stored only in
  // this copy of the app. Without a password they're lost if the app is reinstalled.
  promptSetPassword() {
    const tryOpen = (attempt = 0) => {
      if (!this.currentUser || this.currentUser.has_password !== false) return;
      // Wait for the first-time taste picker or any other sheet to be closed first.
      const tasteOpen = this.modalTasteOnboarding && this.modalTasteOnboarding.style.display === 'flex';
      const otherSheet = [...document.querySelectorAll('.popup-sheet-overlay.active')].some(m => m !== this.modalAuth);
      if (tasteOpen || otherSheet) {
        if (attempt < 400) setTimeout(() => tryOpen(attempt + 1), 1500);
        return;
      }
      this.openModal(this.modalAuth);
      const box = document.getElementById('profile-change-pwd-box');
      if (box) box.style.display = 'flex';
      this.showToast('🔒 Set a password so you never lose this account');
      setTimeout(() => document.getElementById('input-profile-new-pwd')?.focus(), 300);
    };
    setTimeout(() => tryOpen(), 2500);
  }

  markPasswordSet() {
    if (!this.currentUser) return;
    this.currentUser.has_password = true;
    this.storageSet('musiqora_user_session', this.currentUser);
    try { localStorage.setItem('musiqora_user_session', JSON.stringify(this.currentUser)); } catch (_) { }
    this.refreshAuthModalView();
  }

  // Sign-in requests. The free server can take up to a minute to wake up, so wait that
  // long and say so, instead of giving up after a few seconds.
  async authFetch(url, options, btn) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 75000);
    const wakeId = setTimeout(() => {
      if (btn) btn.innerHTML = '<span>Waking up the server… (up to a minute)</span>';
    }, 5000);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const e = new Error("The server didn't answer. Check your internet connection and try again.");
        e.isAuthError = true;
        throw e;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      clearTimeout(wakeId);
    }
  }

  /** Asks for the emailed code and repeats the request with it, until it works or is cancelled (null). */
  async confirmEmailCode(url, payload, answer) {
    this.hideAuthGateway();
    this.openModal(this.modalAuth);
    let failed = false;
    while (answer && answer.needs_code) {
      this.showAuthModalAlert(answer.detail, failed);
      const code = await this.askEmailCode();
      if (code === null) {
        this.hideAuthModalAlert();
        return null;
      }
      failed = code !== '';
      try {
        const res = await this.authFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, email_code: code })
        });
        const next = await res.json().catch(() => ({}));
        // Too many tries or a mail problem: say so and let them try again
        answer = next.success || next.needs_code || res.status === 409
          ? next : { needs_code: true, detail: next.detail || 'Something went wrong. Please try again.' };
        if (!next.success && !next.needs_code) failed = true;
      } catch (_) {
        failed = true;
        answer = { needs_code: true, detail: "Can't reach the server. Check your internet connection and try again." };
      }
    }
    return answer;
  }

  /** Resolves with the typed code, '' to send another one, or null when cancelled. */
  askEmailCode() {
    this.answerEmailCode?.(null);
    const view = document.getElementById('auth-view-guest');
    const box = document.getElementById('auth-code-box');
    const input = document.getElementById('input-email-code');
    return new Promise(resolve => {
      const done = (value) => {
        this.answerEmailCode = null;
        box.hidden = true;
        view.classList.remove('awaiting-code');
        resolve(value);
      };
      this.answerEmailCode = done;
      input.value = '';
      box.hidden = false;
      view.classList.add('awaiting-code');
      box.onsubmit = (e) => {
        e.preventDefault();
        const code = input.value.replace(/\D/g, '');
        if (code.length === 6) done(code);
        else this.showAuthModalAlert('Enter all 6 digits.', true);
      };
      document.getElementById('btn-email-code-resend').onclick = () => done('');
      document.getElementById('btn-email-code-cancel').onclick = () => done(null);
      setTimeout(() => input.focus(), 300);
    });
  }

  // Errors from the welcome screen: its own alert area is hidden, so show them in the
  // sign-in sheet, with the email filled in and the password box ready.
  showSignInProblem(message, email = '') {
    this.hideAuthGateway();
    this.openModal(this.modalAuth);
    this.authTabSignIn?.click();
    const idInput = document.getElementById('modal-login-id');
    if (idInput && email) idInput.value = email;
    this.showAuthModalAlert(message, true);
    setTimeout(() => document.getElementById('modal-login-pwd')?.focus(), 300);
  }

  async loginWithEmail(email, target = 'gate', password = '') {
    if (!email || !email.includes('@')) {
      const alertMsg = 'Please enter a valid email address.';
      if (target === 'gate') this.showGateAlert(alertMsg, true);
      else this.showAuthModalAlert(alertMsg, true);
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    this.saveDeviceAccount(cleanEmail);

    const btn = target === 'gate'
      ? document.getElementById('btn-gate-do-gmail')
      : document.getElementById('btn-modal-gmail-login');

    const originalText = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span>Connecting...</span>';
    }

    try {
      const devCreds = this.getDeviceCredentials();
      const payload = {
        email: cleanEmail,
        device_id: devCreds.device_id,
        device_secret: devCreds.device_secret,
        device_name: devCreds.device_name
      };
      if (password && password.trim()) payload.password = password.trim();

      const res = await this.authFetch(`${this.getServerBaseUrl()}/api/auth/gmail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }, btn);
      let data = await res.json().catch(() => ({}));
      if (data.needs_code) data = await this.confirmEmailCode(`${this.getServerBaseUrl()}/api/auth/gmail`, payload, data);
      if (!data) return; // cancelled
      if (!res.ok || !data.success) {
        const err = new Error(data.detail || data.message || 'Login failed');
        err.isAuthError = true;
        throw err;
      }
      this.setSessionUser(data.user, data.token);
      this.showToast(`✨ Connected as ${data.user.email}!`);
      this.saveDeviceAccount(cleanEmail, data.user.display_name || '');
      this.hideAuthGateway();
      this.closeModal(this.modalAuth);
      this.renderAccountsLists();
      if (data.user && data.user.has_password === false) this.promptSetPassword();
    } catch (err) {
      if (err.isAuthError) {
        if (target === 'gate') this.showSignInProblem(err.message, cleanEmail);
        else this.showAuthModalAlert(err.message, true);
        return;
      }
      // No connection at all: let the app be used offline. The real sign-in happens
      // when the server is reachable again (recoverNetworkSession).
      console.warn('No connection, signing in offline for now:', err);
      const namePart = cleanEmail.split('@')[0];
      const displayName = namePart.charAt(0).toUpperCase() + namePart.slice(1);
      const localUser = {
        id: 'user_' + Date.now(),
        username: namePart.toLowerCase(),
        email: cleanEmail,
        display_name: displayName,
        avatar_url: '',
        tier: 'VIP Hi-Fi'
      };
      const token = 'token_' + Date.now();
      this.setSessionUser(localUser, token);
      this.showToast(`✨ Connected as ${cleanEmail}!`);
      this.saveDeviceAccount(cleanEmail, displayName);
      this.hideAuthGateway();
      this.closeModal(this.modalAuth);
      this.renderAccountsLists();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = originalText;
      }
    }
  }

  handleGoogleButtonClick(target = 'gate') {
    this.activeAuthTarget = target;
    // On Android: launch system account picker
    if (window.AndroidBridge && typeof window.AndroidBridge.pickGoogleAccount === 'function') {
      try {
        const initiated = window.AndroidBridge.pickGoogleAccount();
        if (initiated) {
          this.showToast('Select your Google account...');
          return;
        }
      } catch (err) {
        console.warn('AndroidBridge pickGoogleAccount failed:', err);
      }
    }

    this.openEmailSignIn();
  }

  /** The email + password form, for browsers and when the phone's account picker isn't available. */
  openEmailSignIn() {
    this.hideAuthGateway();
    this.renderAccountsLists();
    this.openModal(this.modalAuth);
    this.authTabSignIn?.click();
    setTimeout(() => document.getElementById('modal-login-id')?.focus(), 300);
  }

  isUserLoggedIn() {
    return !!(this.currentUser && this.currentUser.id !== 0 && this.currentUser.email !== 'guest@musiqora.local');
  }

  async syncTastePreferencesToServer(profile) {
    const token = this.getAuthToken();
    if (!this.isUserLoggedIn() || !token) return false;
    try {
      const res = await fetch(`${this.getServerBaseUrl()}/api/auth/preferences`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(profile)
      });
      return res.ok;
    } catch (e) {
      console.warn('[TasteProfile] Preference sync failed:', e);
      return false;
    }
  }

  async loadTastePreferencesFromServer() {
    const token = this.getAuthToken();
    if (!this.isUserLoggedIn() || !token) return null;
    try {
      const res = await fetch(`${this.getServerBaseUrl()}/api/auth/preferences`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!res.ok) return null;
      const data = await res.json();
      const profile = data.preferences;
      if (!profile || !Array.isArray(profile.languages)) return null;
      localStorage.setItem('musiqora_taste_profile', JSON.stringify(profile));
      this.tasteProfile = profile;
      window.MusiqoraHome?.refresh();
      this.setSearchActiveLang(this.getPrimaryRecommendationLanguage());
      if (this.selectedTasteLanguages) this.selectedTasteLanguages = new Set(profile.languages || []);
      if (this.selectedTasteMoods) this.selectedTasteMoods = new Set(profile.moods || []);
      if (this.selectedTasteArtists) this.selectedTasteArtists = new Set(profile.artists || []);
      if (typeof this.renderTasteLanguages === 'function') this.renderTasteLanguages();
      if (typeof this.renderTasteMoods === 'function') this.renderTasteMoods();
      if (typeof this.renderTasteArtists === 'function') this.renderTasteArtists();
      this.syncTastePreferencesToServer(profile).then(synced => {
        if (synced) {
          console.info('[TasteProfile] Preferences saved to musiqora_preferences.json');
        }
      });
      return profile;
    } catch (e) {
      console.warn('[TasteProfile] Preference load failed:', e);
      return null;
    }
  }

  showAuthGateway() {
    document.documentElement.classList.add('needs-auth');
    const gateway = document.getElementById('view-auth-onboarding');
    if (gateway) {
      gateway.classList.add('visible');
      gateway.style.display = 'flex';
    }
    this.renderAccountsLists();
    // Prevent taste modal conflict while auth gateway is open
    if (this.modalTasteOnboarding) {
      this.modalTasteOnboarding.style.display = 'none';
    }
  }

  hasSeenWelcome() {
    try { return localStorage.getItem('musiqora_welcome_seen') === '1'; } catch (_) { return false; }
  }

  hideAuthGateway() {
    // Any way past the welcome screen (Start, skip, login) counts as having seen it.
    try { localStorage.setItem('musiqora_welcome_seen', '1'); } catch (_) { }
    document.documentElement.classList.remove('needs-auth');
    const gateway = document.getElementById('view-auth-onboarding');
    if (gateway) {
      gateway.classList.remove('visible');
      gateway.style.display = 'none';
    }
  }

  loadUserSession() {
    this.flushPendingRevocations();
    try {
      const bridgeUser = this.storageGet('musiqora_user_session', null);
      if (bridgeUser && typeof bridgeUser === 'object') {
        this.currentUser = bridgeUser;
      } else {
        const raw = localStorage.getItem('musiqora_user_session');
        this.currentUser = raw ? JSON.parse(raw) : null;
      }
    } catch (e) {
      this.currentUser = null;
    }
    this.updateHeaderProfileBadge();
    // Auto-sync with cloud library on load if user is logged in
    const token = this.getAuthToken();
    if (this.isUserLoggedIn() && token) {
      this.syncCloudLibrary();
      this.loadTastePreferencesFromServer();
    }
  }

  async recoverNetworkSession() {
    if (!this.currentUser || !this.currentUser.email) return null;
    try {
      const devCreds = this.getDeviceCredentials();
      const payload = {
        email: this.currentUser.email.trim().toLowerCase(),
        renew_only: true,
        device_id: devCreds.device_id,
        device_secret: devCreds.device_secret,
        device_name: devCreds.device_name
      };
      const res = await fetch(`${this.getServerBaseUrl()}/api/auth/gmail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.token) {
          this.storageSet('musiqora_auth_token', data.token);
          localStorage.setItem('musiqora_auth_token', data.token);
          if (data.user) {
            this.currentUser = data.user;
            this.storageSet('musiqora_user_session', data.user);
            localStorage.setItem('musiqora_user_session', JSON.stringify(data.user));
          }
          console.log('[Network Recovery] Session refreshed successfully.');
          return data.token;
        }
      } else if (res.status === 401) {
        // The server knows this account but won't renew the sign-in silently (it has a
        // password now, or this phone's device key changed). Say so, once per run,
        // instead of leaving the library silently out of sync.
        if (!this._signInExpiredShown) {
          this._signInExpiredShown = true;
          this.showSignInProblem('Your sign-in has expired. Sign in again to keep your library in sync.', this.currentUser.email);
        }
      }
    } catch (err) {
      console.warn('[Network Recovery] Failed to auto-recover session:', err);
    }
    return null;
  }

  /** Songs unliked on another device leave this one too; details of songs liked elsewhere arrive. */
  applyCloudLikes(lib) {
    if (!this.usesAccountLikes()) return;
    let removed = false;
    (lib.unliked_songs || []).forEach(id => {
      if (this.likedSongs.has(id) && !this.newlyLikedIds.has(id)) {
        this.likedSongs.delete(id);
        delete this.likedTracksCache[id];
        removed = true;
      }
    });
    let added = false;
    this._cloudLikedDetails = new Set(Object.keys(lib.liked_tracks || {}));
    for (const [id, track] of Object.entries(lib.liked_tracks || {})) {
      if (track && !this.likedTracksCache[id] && !this.unlikedSongIds?.has(id)) {
        this.likedTracksCache[id] = track;
        added = true;
      }
    }
    if (removed || added) this.storageSet('musiqora_liked_tracks_cache', this.likedTracksCache);
  }

  forgetSyncMarks() {
    this.resetToMainProfile();
    this.newlyLikedIds.clear();
    this.playlistBases = {};
    this._cloudLikedDetails = this._likedDetailsSent = null;
    localStorage.removeItem('musiqora_newly_liked');
    localStorage.removeItem('musiqora_playlist_bases');
  }

  /** Remembers which songs each playlist had at the last sync, so edits on two devices can be combined. */
  rememberPlaylistBases(playlists) {
    this.playlistBases = {};
    (playlists || []).forEach(p => {
      if (p && p.id) this.playlistBases[p.id] = { at: p.updatedAt || 0, ids: (p.songs || []).map(s => String((s && s.id) || '')) };
    });
    this.saveLocal('musiqora_playlist_bases', JSON.stringify(this.playlistBases));
  }

  playlistEditedSinceSync(pl) {
    const base = this.playlistBases[pl.id];
    if (!base) return false;
    return (pl.updatedAt || 0) !== base.at || (pl.songs || []).map(s => String((s && s.id) || '')).join('\n') !== base.ids.join('\n');
  }

  syncCloudLibrary(onComplete, explicitToken = null) {
    let token = explicitToken || this.getAuthToken();
    if (!token || !this.currentUser) {
      if (typeof onComplete === 'function') onComplete();
      return;
    }
    const baseUrl = this.getServerBaseUrl();
    const hasLocalPlaylists = Array.isArray(this.customPlaylists) && this.customPlaylists.length > 0;
    const ver = hasLocalPlaylists ? (this.libraryVersion || 0) : 0;

    const doFetch = (authToken) => {
      return fetch(`${baseUrl}/api/auth/library?since_version=${ver}`, {
        headers: { 'Authorization': `Bearer ${authToken}` }
      }).then(async r => {
        if (r.status === 401) {
          console.warn('[Network Sync] 401 on library fetch. Auto-recovering session...');
          const freshToken = await this.recoverNetworkSession();
          if (freshToken) {
            return fetch(`${baseUrl}/api/auth/library?since_version=${ver}`, {
              headers: { 'Authorization': `Bearer ${freshToken}` }
            }).then(r2 => r2.ok ? r2.json() : null);
          }
        }
        return r.ok ? r.json() : null;
      });
    };

    doFetch(token).then(lib => {
      if (lib) {
        if (lib.changed === false && hasLocalPlaylists) {
          if (typeof onComplete === 'function') onComplete();
          return;
        }

        if (lib.version) {
          this.libraryVersion = lib.version;
          localStorage.setItem('musiqora_lib_ver', String(this.libraryVersion));
        }

        let changed = false;
        let needsPushToCloud = false;

        // Ingest cloud tombstones so deletions made on other devices propagate immediately
        if (Array.isArray(lib.deleted_playlist_ids)) {
          if (!this.deletedPlaylistIds) this.deletedPlaylistIds = new Set();
          lib.deleted_playlist_ids.forEach(id => {
            if (id) this.deletedPlaylistIds.add(String(id));
          });
          localStorage.setItem('musiqora_deleted_playlist_ids', JSON.stringify(Array.from(this.deletedPlaylistIds)));
        }

        // Purge any deleted playlists from currently loaded memory
        if (this.deletedPlaylistIds && this.deletedPlaylistIds.size > 0 && Array.isArray(this.customPlaylists)) {
          const origLen = this.customPlaylists.length;
          this.customPlaylists = this.customPlaylists.filter(p => p && p.id && !this.deletedPlaylistIds.has(p.id));
          if (this.customPlaylists.length !== origLen) {
            changed = true;
          }
        }

        // Close view if user is currently looking at a playlist that was deleted
        if (this.currentCustomPlaylistId && this.deletedPlaylistIds?.has(this.currentCustomPlaylistId)) {
          this.currentCustomPlaylistId = null;
          this.currentPlaylistSongs = [];
          this.switchTab('library');
        }

        // 1. Sync & Merge custom playlists from cloud (respecting local deletions & newer edits)
        if (Array.isArray(lib.custom_playlists)) {
          const cloudList = lib.custom_playlists.map(p => {
            if (!p) return null;
            const pl = { ...p };
            if (!pl.name && pl.title) pl.name = pl.title;
            if (!pl.title && pl.name) pl.title = pl.name;
            if (!Array.isArray(pl.songs) && Array.isArray(pl.tracks)) pl.songs = pl.tracks;
            if (!Array.isArray(pl.songs)) pl.songs = [];
            if (!pl.cover_url && pl.songs[0]?.cover_url) pl.cover_url = pl.songs[0].cover_url;
            return pl;
          }).filter(p => p && p.id && !this.deletedPlaylistIds?.has(p.id));

          // Also check local account backup to ensure offline creations are never lost
          let localBackupList = [];
          if (this.currentUser && this.currentUser.email) {
            try {
              const bkpKey = 'musiqora_pl_backup_' + this.currentUser.email.toLowerCase().trim();
              const bkpData = localStorage.getItem(bkpKey);
              if (bkpData) {
                let parsed = JSON.parse(bkpData) || [];
                if (this.deletedPlaylistIds && this.deletedPlaylistIds.size > 0) {
                  parsed = parsed.filter(p => p && p.id && !this.deletedPlaylistIds.has(p.id));
                  localStorage.setItem(bkpKey, JSON.stringify(parsed));
                }
                localBackupList = parsed;
              }
            } catch (_) { }
          }

          const localList = (Array.isArray(this.customPlaylists) && this.customPlaylists.length > 0)
            ? this.customPlaylists
            : localBackupList;

          const editedHere = new Set(localList.filter(p => p && this.playlistEditedSinceSync(p)).map(p => p.id));
          if (localList.length === 0) {
            this.customPlaylists = cloudList;
            changed = true;
          } else {
            const map = new Map();
            for (const pl of cloudList) {
              if (pl && pl.id) map.set(pl.id, pl);
            }

            for (const pl of localList) {
              if (pl && pl.id && !this.deletedPlaylistIds?.has(pl.id)) {
                if (!map.has(pl.id)) {
                  map.set(pl.id, pl);
                  needsPushToCloud = true;
                } else {
                  const cloudPl = map.get(pl.id);
                  const localTime = pl.updatedAt || pl.createdAt || 0;
                  const cloudTime = cloudPl.updatedAt || cloudPl.createdAt || 0;
                  // Edited here since the last sync: send it, and the server combines both versions
                  if (localTime > cloudTime || editedHere.has(pl.id)) {
                    map.set(pl.id, pl);
                    needsPushToCloud = true;
                  } else {
                    map.set(pl.id, cloudPl);
                  }
                }
              }
            }
            this.customPlaylists = Array.from(map.values());
            changed = true;
          }
          // With something to send, the reply to that sync sets the new starting point
          if (!needsPushToCloud) this.rememberPlaylistBases(this.customPlaylists);
          this.storageSet('musiqora_custom_playlists', this.customPlaylists);
          if (this.currentUser && this.currentUser.email) {
            try {
              localStorage.setItem('musiqora_pl_backup_' + this.currentUser.email.toLowerCase().trim(), JSON.stringify(this.customPlaylists));
            } catch (_) { }
          }
        }

        // 2. Sync liked songs from cloud (respecting unliked tracks)
        if (Array.isArray(lib.liked_songs) && this.usesAccountLikes()) {
          // Liked songs that only this phone knows about (e.g. after the server was
          // reset) are uploaded again, so they can never be lost.
          this.applyCloudLikes(lib);
          const cloudLiked = new Set(lib.liked_songs);
          for (const id of this.likedSongs || []) {
            if (!cloudLiked.has(id)) { needsPushToCloud = true; break; }
            // The server knows the song is liked but not its name: another device could not show it
            if (this.likedTracksCache[id] && lib.liked_tracks && !lib.liked_tracks[id] && !this._likedDetailsSent?.has(id)) {
              needsPushToCloud = true;
              break;
            }
          }
          for (const s of lib.liked_songs) {
            if (!this.unlikedSongIds?.has(s)) {
              this.likedSongs.add(s);
            }
          }
          this.storageSet('spotify_liked', [...this.likedSongs]);
          changed = true;
        }

        // 3. Sync recent searches
        if (Array.isArray(lib.recent_searches) && lib.recent_searches.length > 0) {
          const existingKeys = new Set(this.recentSearches.map(s => (s.query || s.title || '').toLowerCase().trim()));
          let added = false;
          lib.recent_searches.forEach(item => {
            const k = (item.query || item.title || '').toLowerCase().trim();
            if (k && !existingKeys.has(k)) {
              this.recentSearches.push(item);
              existingKeys.add(k);
              added = true;
            }
          });
          if (added) {
            this.storageSet('musiqora_recent_searches', this.recentSearches);
            this.renderRecentSearches();
          }
        }

        if (changed) {
          this.renderQuickPlaylistsGrid();
          this.renderUserPlaylistsHome();
          if (typeof this.renderUnifiedLibrary === 'function') {
            this.renderUnifiedLibrary();
          }
          if (typeof this.renderLibraryPlaylists === 'function') {
            this.renderLibraryPlaylists();
          }
        }

        if (needsPushToCloud) {
          this.handleCloudSync(false);
        }
      }
      if (typeof onComplete === 'function') onComplete();
    }).catch(err => {
      console.warn('Cloud sync load notice:', err);
      if (typeof onComplete === 'function') onComplete();
    });
  }

  setSessionUser(user, token) {
    const prevEmail = (this.currentUser && this.currentUser.email) || '';
    const newEmail = (user && user.email) || '';
    if (newEmail && prevEmail && newEmail !== prevEmail) {
      this.libraryVersion = 0;
      localStorage.removeItem('musiqora_lib_ver');
      this.forgetSyncMarks();
      this.customPlaylists = [];
      this.likedSongs = new Set();
      this.recentSearches = [];
      this.storageSet('musiqora_custom_playlists', []);
      this.storageSet('spotify_liked', []);
      this.storageSet('musiqora_recent_searches', []);
      this.renderQuickPlaylistsGrid();
      this.renderUserPlaylistsHome();
      if (typeof this.renderUnifiedLibrary === 'function') this.renderUnifiedLibrary();
      if (typeof this.renderLibraryPlaylists === 'function') this.renderLibraryPlaylists();
    }

    this.currentUser = user;
    if (user) {
      // Immediate local account backup hydration
      if (user.email) {
        try {
          const bkp = localStorage.getItem('musiqora_pl_backup_' + user.email.toLowerCase().trim());
          if (bkp) {
            const parsedBkp = JSON.parse(bkp);
            if (Array.isArray(parsedBkp) && parsedBkp.length > 0) {
              // Keep playlists made while signed out; the sync below uploads them
              const here = new Set((this.customPlaylists || []).map(p => p && p.id));
              this.customPlaylists = [...(this.customPlaylists || []), ...parsedBkp.filter(p => p && !here.has(p.id))];
              this.storageSet('musiqora_custom_playlists', this.customPlaylists);
              this.renderQuickPlaylistsGrid();
              this.renderUserPlaylistsHome();
              if (typeof this.renderUnifiedLibrary === 'function') this.renderUnifiedLibrary();
              if (typeof this.renderLibraryPlaylists === 'function') this.renderLibraryPlaylists();
            }
          }
        } catch (_) { }
      }
      // Restore any pending tombstones queued for this user so offline deletions are not evicted
      if (user.id) {
        try {
          const tbRaw = localStorage.getItem('musiqora_pending_tombstones_' + user.id);
          if (tbRaw) {
            const tb = JSON.parse(tbRaw);
            if (Array.isArray(tb.deleted_playlist_ids)) {
              if (!this.deletedPlaylistIds) this.deletedPlaylistIds = new Set();
              tb.deleted_playlist_ids.forEach(id => this.deletedPlaylistIds.add(id));
            }
            if (Array.isArray(tb.unliked_songs)) {
              if (!this.unlikedSongIds) this.unlikedSongIds = new Set();
              tb.unliked_songs.forEach(id => this.unlikedSongIds.add(id));
            }
          }
        } catch (_) { }
      }

      this.storageSet('musiqora_user_session', user);
      localStorage.setItem('musiqora_user_session', JSON.stringify(user));
      if (token) {
        this.storageSet('musiqora_auth_token', token);
        localStorage.setItem('musiqora_auth_token', token);
      }
      this.hideAuthGateway();

      if (this.isUserLoggedIn()) {
        this.syncCloudLibrary(null, token);
        // After account creation or login, if user hasn't configured taste preferences, show interest selection!
        if (!this.tasteProfile) {
          setTimeout(() => {
            this.openTasteModal(1, true);
          }, 350);
        }
      }
    } else {
      this.storageSet('musiqora_user_session', null);
      this.storageSet('musiqora_auth_token', null);
      localStorage.removeItem('musiqora_user_session');
      localStorage.removeItem('musiqora_auth_token');
      this.showAuthGateway();
    }
    this.updateHeaderProfileBadge();
    this.refreshAuthModalView();
  }

  updateHeaderProfileBadge() {
    const greetingEl = document.getElementById('home-greeting-text');
    const helloEl = document.getElementById('home-greeting-hello');
    const hour = new Date().getHours();
    const hello = hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    if (helloEl) helloEl.textContent = hello;
    const rawName = this.currentUser ? (this.currentUser.display_name || this.currentUser.username || '') : '';
    const name = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : '';
    if (this.headerUsername) this.headerUsername.textContent = name;
    if (greetingEl) greetingEl.textContent = name || 'Musiqora';
    if (this.headerInitial) this.headerInitial.textContent = name ? name.charAt(0).toUpperCase() : '♪';
    document.querySelectorAll('.library-avatar-initial').forEach(el => {
      el.textContent = name ? name.charAt(0).toUpperCase() : '♪';
    });
  }

  refreshAuthModalView() {
    if (!this.authViewGuest || !this.authViewProfile) return;
    if (this.currentUser) {
      this.authViewGuest.style.display = 'none';
      this.authViewProfile.style.display = 'flex';

      const nameEl = document.getElementById('profile-modal-name');
      const emailEl = document.getElementById('profile-modal-email');
      const avatarEl = document.getElementById('profile-modal-avatar');
      const tierEl = document.getElementById('profile-modal-tier');
      const likedCountEl = document.getElementById('profile-stat-liked');
      const plCountEl = document.getElementById('profile-stat-playlists');

      const name = this.currentUser.display_name || this.currentUser.username || 'Audiophile';
      if (nameEl) nameEl.textContent = name;
      if (emailEl) emailEl.textContent = this.currentUser.email || 'user@musiqora.local';
      if (tierEl) tierEl.style.display = 'none';
      const noPassword = this.currentUser.has_password === false;
      const noPwdNote = document.getElementById('profile-no-password-note');
      if (noPwdNote) noPwdNote.style.display = noPassword ? 'block' : 'none';
      const curPwdInput = document.getElementById('input-profile-cur-pwd');
      if (curPwdInput) curPwdInput.style.display = noPassword ? 'none' : '';
      const pwdBtn = document.getElementById('btn-profile-change-pwd');
      if (pwdBtn) pwdBtn.textContent = noPassword ? 'Set password' : 'Password';
      if (avatarEl) avatarEl.textContent = name.charAt(0).toUpperCase();
      if (likedCountEl) likedCountEl.textContent = (this.likedSongs instanceof Set ? this.likedSongs.size : this.likedSongs?.length) || 0;
      if (plCountEl) plCountEl.textContent = this.customPlaylists?.length || 0;
    } else {
      this.authViewGuest.style.display = 'flex';
      this.authViewProfile.style.display = 'none';
      this.switchAuthModalTab('signin');
    }
  }

  switchAuthModalTab(tab) {
    if (!this.authTabSignIn || !this.authTabSignUp) return;
    this.hideAuthModalAlert();
    if (tab === 'signin') {
      this.authTabSignIn.style.background = 'var(--rgb-gradient)';
      this.authTabSignIn.style.color = '#03070E';
      this.authTabSignIn.style.boxShadow = '0 2px 8px rgba(var(--accent-rgb), 0.3)';
      this.authTabSignUp.style.background = 'transparent';
      this.authTabSignUp.style.color = '#94A3B8';
      this.authTabSignUp.style.boxShadow = 'none';
      this.authFormSignIn.style.display = 'flex';
      this.authFormSignUp.style.display = 'none';
    } else {
      this.authTabSignUp.style.background = 'var(--rgb-gradient)';
      this.authTabSignUp.style.color = '#03070E';
      this.authTabSignUp.style.boxShadow = '0 2px 8px rgba(var(--accent-rgb), 0.3)';
      this.authTabSignIn.style.background = 'transparent';
      this.authTabSignIn.style.color = '#94A3B8';
      this.authTabSignIn.style.boxShadow = 'none';
      this.authFormSignUp.style.display = 'flex';
      this.authFormSignIn.style.display = 'none';
    }
  }

  showAuthModalAlert(msg, isError = true) {
    if (!this.authModalAlert) return;
    this.authModalAlert.style.display = 'block';
    this.authModalAlert.style.background = isError ? 'rgba(239, 68, 68, 0.15)' : 'rgba(16, 185, 129, 0.15)';
    this.authModalAlert.style.border = isError ? '1px solid rgba(239, 68, 68, 0.4)' : '1px solid rgba(16, 185, 129, 0.4)';
    this.authModalAlert.style.color = isError ? '#FCA5A5' : '#6EE7B7';
    this.authModalAlert.textContent = (isError ? '⚠️ ' : '✅ ') + msg;
  }

  hideAuthModalAlert() {
    if (this.authModalAlert) this.authModalAlert.style.display = 'none';
  }

  async handleModalAuthSubmit(e, mode) {
    if (e) e.preventDefault();
    this.hideAuthModalAlert();

    const submitBtn = mode === 'signin' ? document.getElementById('btn-modal-do-login') : document.getElementById('btn-modal-do-reg');
    const origText = submitBtn ? submitBtn.textContent : '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = mode === 'signin' ? 'Signing in...' : 'Creating account...';
    }

    try {
      const baseUrl = this.getServerBaseUrl();
      let payload = {};

      const devCreds = this.getDeviceCredentials();
      if (mode === 'signin') {
        const id = document.getElementById('modal-login-id')?.value.trim() || '';
        const pwd = document.getElementById('modal-login-pwd')?.value || '';
        if (!id) throw new Error('Please enter your email or username');

        // If email entered with no password, use 1-Tap sign in
        if (id.includes('@') && !pwd) {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = origText;
          }
          return this.loginWithEmail(id, 'modal');
        }

        payload = {
          identifier: id,
          password: pwd,
          device_id: devCreds.device_id,
          device_secret: devCreds.device_secret,
          device_name: devCreds.device_name
        };
      } else {
        payload = {
          display_name: document.getElementById('modal-reg-name')?.value.trim() || '',
          username: document.getElementById('modal-reg-username')?.value.trim() || '',
          email: document.getElementById('modal-reg-email')?.value.trim() || '',
          password: document.getElementById('modal-reg-pwd')?.value || '',
          device_id: devCreds.device_id,
          device_secret: devCreds.device_secret,
          device_name: devCreds.device_name
        };
      }

      let endpoint = mode === 'signin' ? `${baseUrl}/api/auth/login` : `${baseUrl}/api/auth/register`;
      let res;
      try {
        res = await this.authFetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }, submitBtn);
      } catch (err) {
        // Before, any network problem here signed you in as a made-up user, whatever
        // password was typed. A password can only be checked by the server.
        if (err.isAuthError) throw err;
        throw new Error("Can't reach the server. Check your internet connection and try again.");
      }

      let data = await res.json().catch(() => ({}));
      if (data.needs_code) data = await this.confirmEmailCode(endpoint, payload, data);
      if (!data) return; // cancelled
      if (!res.ok || !data.success) {
        throw new Error(data.detail || data.message || 'Authentication failed');
      }

      this.setSessionUser(data.user, data.token);
      this.showToast(mode === 'signin' ? `👋 Welcome back, ${data.user.display_name}!` : `✨ Account created! Welcome, ${data.user.display_name}!`);
      this.closeModal(this.modalAuth);
      this.hideAuthGateway();

    } catch (err) {
      this.showAuthModalAlert(err.message, true);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = origText;
      }
    }
  }

  async sendDeltaMutation(action, params = {}) {
    const token = this.getAuthToken();
    if (!token || !this.currentUser) return;
    try {
      const baseUrl = this.getServerBaseUrl();
      const res = await fetch(`${baseUrl}/api/auth/sync/mutation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ action, ...params })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.version) {
          this.libraryVersion = data.version;
          localStorage.setItem('musiqora_lib_ver', String(this.libraryVersion));
        }
      } else {
        localStorage.setItem('musiqora_pending_sync', '1');
      }
    } catch (_) {
      localStorage.setItem('musiqora_pending_sync', '1');
    }
  }

  handleSignOut() {
    // Save account backup before clearing active session
    if (this.currentUser && this.currentUser.email) {
      try {
        localStorage.setItem('musiqora_pl_backup_' + this.currentUser.email.toLowerCase().trim(), JSON.stringify(this.customPlaylists || []));
      } catch (_) { }
    }
    const prevUserId = this.currentUser && this.currentUser.id;
    if (prevUserId) {
      try {
        const tb = {
          deleted_playlist_ids: Array.from(this.deletedPlaylistIds || []),
          unliked_songs: Array.from(this.unlikedSongIds || [])
        };
        if (tb.deleted_playlist_ids.length > 0 || tb.unliked_songs.length > 0) {
          localStorage.setItem('musiqora_pending_tombstones_' + prevUserId, JSON.stringify(tb));
        }
      } catch (_) { }
    }

    const token = this.getAuthToken();
    if (token) {
      const baseUrl = this.getServerBaseUrl();
      fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      }).catch(() => {
        try {
          const queue = JSON.parse(localStorage.getItem('musiqora_pending_revocation_tokens') || '[]');
          queue.push(token);
          localStorage.setItem('musiqora_pending_revocation_tokens', JSON.stringify(Array.from(new Set(queue))));
        } catch (_) { }
      });
    }
    this.libraryVersion = 0;
    localStorage.removeItem('musiqora_lib_ver');
    if (this.deletedPlaylistIds) this.deletedPlaylistIds.clear();
    if (this.unlikedSongIds) this.unlikedSongIds.clear();
    localStorage.removeItem('musiqora_deleted_playlist_ids');
    this.storageSet('musiqora_unliked_song_ids', null);
    localStorage.removeItem('musiqora_pending_sync');
    this.forgetSyncMarks();
    this.customPlaylists = [];
    this.likedSongs = new Set();
    this.recentSearches = [];
    this.storageSet('musiqora_custom_playlists', []);
    this.storageSet('spotify_liked', []);
    this.storageSet('musiqora_recent_searches', []);
    this.renderQuickPlaylistsGrid();
    this.renderUserPlaylistsHome();
    if (typeof this.renderUnifiedLibrary === 'function') this.renderUnifiedLibrary();
    if (typeof this.renderLibraryPlaylists === 'function') this.renderLibraryPlaylists();
    this.setSessionUser(null, null);
    this.showToast('🚪 Signed out.');
    this.closeModal(this.modalAuth);
  }

  async handleCloudSync(showToast = true, explicitToken = null, attempt = 1) {
    let token = explicitToken || this.getAuthToken();
    if (!token || !this.currentUser) {
      if (showToast) this.showToast('⚠️ Sign in required to sync to cloud');
      return;
    }
    try {
      const likedArr = this.usesAccountLikes() ? Array.from(this.likedSongs || []) : [];
      const baseUrl = this.getServerBaseUrl();
      const payload = {
        liked_songs: likedArr,
        custom_playlists: this.customPlaylists || [],
        recent_searches: this.recentSearches || [],
        deleted_playlist_ids: Array.from(this.deletedPlaylistIds || []),
        unliked_songs: Array.from(this.unlikedSongIds || []),
        newly_liked: Array.from(this.newlyLikedIds),
        liked_tracks: likedArr.filter(id => this.likedTracksCache[id] && !this._cloudLikedDetails?.has(id))
          .map(id => ({ ...this.likedTracksCache[id], lyrics_data: undefined })),
        playlist_bases: Object.fromEntries((this.customPlaylists || [])
          .filter(p => p && this.playlistEditedSinceSync(p)).map(p => [p.id, this.playlistBases[p.id].ids]))
      };
      this._likedDetailsSent = new Set([...(this._likedDetailsSent || []), ...payload.liked_tracks.map(t => t.id)]);
      const userId = this.currentUser.id;
      const libraryState = () => JSON.stringify([
        Array.from(this.likedSongs || []), this.customPlaylists || [],
        Array.from(this.deletedPlaylistIds || []), Array.from(this.unlikedSongIds || [])
      ]);
      const sentState = libraryState();
      let res = await fetch(`${baseUrl}/api/auth/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(payload)
      });

      if (res.status === 401 && this.currentUser && this.currentUser.email) {
        console.warn('[Network Sync] 401 on sync. Auto-recovering token...');
        const freshToken = await this.recoverNetworkSession();
        if (freshToken) {
          token = freshToken;
          res = await fetch(`${baseUrl}/api/auth/sync`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(payload)
          });
        }
      }
      const data = await res.json();
      if (!this.currentUser || this.currentUser.id !== userId) return; // signed out or switched meanwhile
      if (data.success && libraryState() !== sentState) {
        // The library changed while this sync was running. The reply doesn't have those changes,
        // so applying it would undo them: sync again instead.
        localStorage.setItem('musiqora_pending_sync', '1');
        if (attempt < 4) return this.handleCloudSync(showToast, explicitToken && token, attempt + 1);
        return;
      }
      if (data.success) {
        if (data.version) {
          this.libraryVersion = data.version;
          localStorage.setItem('musiqora_lib_ver', String(this.libraryVersion));
        }
        // Clear synced deletions now that cloud has processed them
        if (this.deletedPlaylistIds) this.deletedPlaylistIds.clear();
        // Ingest and retain persistent deletion tombstones across devices
        if (data.merged_library && Array.isArray(data.merged_library.deleted_playlist_ids)) {
          if (!this.deletedPlaylistIds) this.deletedPlaylistIds = new Set();
          data.merged_library.deleted_playlist_ids.forEach(id => {
            if (id) this.deletedPlaylistIds.add(String(id));
          });
          localStorage.setItem('musiqora_deleted_playlist_ids', JSON.stringify(Array.from(this.deletedPlaylistIds)));
        }
        if (this.unlikedSongIds) this.unlikedSongIds.clear();
        this.newlyLikedIds.clear();
        localStorage.removeItem('musiqora_newly_liked');
        this.storageSet('musiqora_unliked_song_ids', null);
        localStorage.removeItem('musiqora_pending_sync');
        if (this.currentUser && this.currentUser.id) {
          localStorage.removeItem('musiqora_pending_tombstones_' + this.currentUser.id);
        }

        if (data.merged_library && Array.isArray(data.merged_library.custom_playlists)) {
          this.customPlaylists = data.merged_library.custom_playlists.map(p => {
            if (!p) return null;
            const pl = { ...p };
            if (!pl.name && pl.title) pl.name = pl.title;
            if (!pl.title && pl.name) pl.title = pl.name;
            if (!Array.isArray(pl.songs) && Array.isArray(pl.tracks)) pl.songs = pl.tracks;
            if (!Array.isArray(pl.songs)) pl.songs = [];
            return pl;
          }).filter(Boolean);
          this.storageSet('musiqora_custom_playlists', this.customPlaylists);
          this.rememberPlaylistBases(this.customPlaylists);
          if (Array.isArray(data.merged_library.liked_songs) && this.usesAccountLikes()) {
            this.applyCloudLikes(data.merged_library);
            this.likedSongs = new Set(data.merged_library.liked_songs);
            this.storageSet('spotify_liked', [...this.likedSongs]);
          }
          if (typeof this.renderUnifiedLibrary === 'function') this.renderUnifiedLibrary();
          if (typeof this.renderLibraryPlaylists === 'function') this.renderLibraryPlaylists();
          this.renderQuickPlaylistsGrid();
          this.renderUserPlaylistsHome();
          if (this.currentCustomPlaylistId) {
            const curPl = this.customPlaylists.find(p => p.id === this.currentCustomPlaylistId);
            if (curPl) {
              this.currentPlaylistSongs = curPl.songs || [];
              this.renderPlaylistTracklist(this.currentPlaylistSongs);
            }
          }
        }
        if (showToast) {
          const count = (this.customPlaylists || []).length;
          this.showToast(`☁️ Cloud synced! (${count} playlist${count === 1 ? '' : 's'})`);
        }
      }
    } catch (e) {
      localStorage.setItem('musiqora_pending_sync', '1');
      if (showToast) this.showToast('⚠️ Sync notice: Saved locally (Sync pending)');
    }
  }

  applyTheme(themeKey, showToast = true) {
    const themes = {
      midnight: {
        name: 'Midnight Blue',
        primary: '#7DB7FF', light: '#3D7BFF', dark: '#2450A8', amber: '#142B5C', third: '#4C6FD8',
        rgb: [110, 165, 255],
        gradient: 'linear-gradient(135deg, #7DB7FF 0%, #3D7BFF 100%)',
        rim: '0 0 25px rgba(110, 165, 255, 0.35)',
        page: '#070c18', surface: '#14203a', glow: '#1F4FB0', glow2: '#1B3A80',
      },
      blackgold: {
        name: 'Black & Gold',
        primary: '#F2C14E', light: '#D9962B', dark: '#8A6420', amber: '#4A3511', third: '#B98A3A',
        rgb: [242, 193, 78],
        gradient: 'linear-gradient(135deg, #F2C14E 0%, #D9962B 100%)',
        rim: '0 0 25px rgba(242, 193, 78, 0.35)',
        page: '#0c0b09', surface: '#221d14', glow: '#7A5520', glow2: '#4A3A1C',
      },
      graphite: {
        name: 'Graphite',
        primary: '#FFFFFF', light: '#C9CED6', dark: '#6B7280', amber: '#30343B', third: '#8A93A3',
        rgb: [210, 216, 226],
        gradient: 'linear-gradient(135deg, #FFFFFF 0%, #C9CED6 100%)',
        rim: '0 0 25px rgba(210, 216, 226, 0.35)',
        page: '#0b0c0e', surface: '#1f2126', glow: '#4A5160', glow2: '#363B46',
      },
      forest: {
        name: 'Emerald Green',
        primary: '#5BE3A5', light: '#1FB57A', dark: '#14724F', amber: '#0C3F2C', third: '#3A9C86',
        rgb: [80, 215, 155],
        gradient: 'linear-gradient(135deg, #5BE3A5 0%, #1FB57A 100%)',
        rim: '0 0 25px rgba(80, 215, 155, 0.35)',
        page: '#07100d', surface: '#12261f', glow: '#14704F', glow2: '#0F4F45',
      },
      sunset: {
        name: 'Sunset',
        primary: '#FF9F43', light: '#FF4F8B', dark: '#B8326A', amber: '#5B1F52', third: '#B04DFF',
        rgb: [255, 120, 110],
        gradient: 'linear-gradient(135deg, #FF9F43 0%, #FF4F8B 55%, #B04DFF 100%)',
        rim: '0 0 25px rgba(255, 120, 110, 0.4), 0 0 45px rgba(176, 77, 255, 0.25)',
        page: '#1a0a1f', surface: '#331537',
      },
      ocean: {
        name: 'Ocean',
        primary: '#3DF0C5', light: '#22A7FF', dark: '#0E7FA8', amber: '#0B3A66', third: '#FFD166',
        rgb: [61, 220, 220],
        gradient: 'linear-gradient(135deg, #3DF0C5 0%, #22A7FF 100%)',
        rim: '0 0 25px rgba(61, 220, 220, 0.4), 0 0 45px rgba(34, 167, 255, 0.25)',
        page: '#061426', surface: '#0e2a47', glow: '#18BEC8', glow2: '#285AF0',
      },
      festival: {
        name: 'Festival',
        primary: '#FFD23F', light: '#FF7A3D', dark: '#B8621B', amber: '#3A2A7A', third: '#19D3A2',
        rgb: [255, 190, 60],
        gradient: 'linear-gradient(135deg, #FFD23F 0%, #FF7A3D 100%)',
        rim: '0 0 25px rgba(255, 190, 60, 0.4), 0 0 45px rgba(255, 80, 150, 0.25)',
        page: '#140f2e', surface: '#2a2059', glow: '#FF5096', glow2: '#5050FF',
      },
      musiqora: {
        name: 'Classic Coral',
        primary: '#FF5A62',
        light: '#FF3D7F',
        dark: '#C7303E',
        amber: '#7A1E33',
        rgb: [255, 90, 98],
        gradient: 'linear-gradient(135deg, #FF5A62 0%, #FF3D7F 55%, #FFB3B8 100%)',
        rim: '0 0 25px rgba(255, 90, 98, 0.45), 0 0 45px rgba(255, 61, 127, 0.35)',
      },
      aurora: {
        name: 'Aurora: Green, Blue & White',
        primary: '#00FFA3',
        light: '#00D2FF',
        dark: '#00A86B',
        amber: '#005F73',
        rgb: [0, 255, 163],
        gradient: 'linear-gradient(135deg, #00FFA3 0%, #00D2FF 50%, #FFFFFF 100%)',
        rim: '0 0 25px rgba(0, 255, 163, 0.45), 0 0 45px rgba(0, 210, 255, 0.35)',
      },
      bloodmoon: {
        name: 'Fallout Blood Moon',
        primary: '#FF003F',
        light: '#FF5C7A',
        dark: '#BA002C',
        amber: '#6B0017',
        rgb: [255, 0, 63],
        gradient: 'linear-gradient(135deg, #FF5C7A 0%, #FF003F 50%, #BA002C 100%)',
        rim: '0 0 25px rgba(255, 0, 63, 0.45), 0 0 45px rgba(255, 92, 122, 0.25)',
      },
      emperor: {
        name: 'God Emperor',
        primary: '#F0CD78', light: '#C08F2B', dark: '#8D6215', amber: '#4A340A', third: '#16B46B',
        rgb: [240, 205, 120],
        gradient: 'linear-gradient(135deg, #FFF0B8 0%, #C08F2B 100%)',
        rim: '0 0 25px rgba(240, 205, 120, 0.4)',
        page: '#0b110e', surface: '#16201b', glow: '#0E7A48', glow2: '#5A4212',
      },
      emerald: {
        name: 'Electric Cyber Emerald',
        primary: '#00F59B',
        light: '#65FFC4',
        dark: '#00BA74',
        amber: '#008753',
        rgb: [0, 245, 155],
        gradient: 'linear-gradient(135deg, #65FFC4 0%, #00F59B 50%, #00BA74 100%)',
        rim: '0 0 25px rgba(0, 245, 155, 0.4), 0 0 45px rgba(101, 255, 196, 0.25)',
      },
      gold: {
        name: 'Imperial 24K Gold',
        primary: '#FFD700',
        light: '#FFF3B0',
        dark: '#D49000',
        amber: '#B8860B',
        rgb: [255, 215, 0],
        gradient: 'linear-gradient(135deg, #FFF3B0 0%, #FFD700 50%, #D49000 100%)',
        rim: '0 0 25px rgba(255, 215, 0, 0.4), 0 0 45px rgba(255, 243, 176, 0.25)',
      },
      violet: {
        name: 'Neon Aurora & Violet',
        primary: '#A855F7',
        light: '#C084FC',
        dark: '#7E22CE',
        amber: '#581C87',
        rgb: [168, 85, 247],
        gradient: 'linear-gradient(135deg, #38BDF8 0%, #A855F7 50%, #EC4899 100%)',
        rim: '0 0 25px rgba(168, 85, 247, 0.4), 0 0 45px rgba(56, 189, 248, 0.25)',
      },
      arctic: {
        name: 'Arctic Ice Blue',
        primary: '#00D2FF',
        light: '#80EAFF',
        dark: '#0099CC',
        amber: '#006699',
        rgb: [0, 210, 255],
        gradient: 'linear-gradient(135deg, #80EAFF 0%, #00D2FF 50%, #3B82F6 100%)',
        rim: '0 0 25px rgba(0, 210, 255, 0.4), 0 0 45px rgba(128, 234, 255, 0.25)',
      },
      rose: {
        name: 'Tokyo Neon Rose',
        primary: '#FF1493',
        light: '#FF69B4',
        dark: '#C71585',
        amber: '#8B0046',
        rgb: [255, 20, 147],
        gradient: 'linear-gradient(135deg, #FF69B4 0%, #FF1493 50%, #9333EA 100%)',
        rim: '0 0 25px rgba(255, 20, 147, 0.4), 0 0 45px rgba(255, 105, 180, 0.25)',
      }
    };

    if (!themes[themeKey]) themeKey = 'midnight';
    const t = themes[themeKey];
    this.currentThemeKey = themeKey;
    localStorage.setItem('musiqora_ui_theme', themeKey);

    const root = document.documentElement;
    root.dataset.theme = themeKey;
    root.style.setProperty('--gold-primary', t.primary);
    root.style.setProperty('--accent-green', t.primary);
    root.style.setProperty('--spotify-green', t.primary);
    root.style.setProperty('--liquid-emerald', t.primary);
    root.style.setProperty('--royal-emerald', t.primary);
    root.style.setProperty('--gold-light', t.light);
    root.style.setProperty('--gold-dark', t.dark);
    root.style.setProperty('--gold-amber', t.amber);
    root.style.setProperty('--rgb-gradient', t.gradient);
    root.style.setProperty('--rgb-gradient-h', t.gradient);
    root.style.setProperty('--gold-gradient', t.gradient);
    root.style.setProperty('--gold-glow', `rgba(${t.rgb[0]}, ${t.rgb[1]}, ${t.rgb[2]}, 0.45)`);
    root.style.setProperty('--accent-green-glow', `rgba(${t.rgb[0]}, ${t.rgb[1]}, ${t.rgb[2]}, 0.45)`);
    root.style.setProperty('--liquid-emerald-glow', `rgba(${t.rgb[0]}, ${t.rgb[1]}, ${t.rgb[2]}, 0.45)`);
    root.style.setProperty('--glass-border', `rgba(${t.rgb[0]}, ${t.rgb[1]}, ${t.rgb[2]}, 0.22)`);
    root.style.setProperty('--glass-border-light', `rgba(${t.rgb[0]}, ${t.rgb[1]}, ${t.rgb[2]}, 0.45)`);
    root.style.setProperty('--liquid-rim', t.rim);
    // Plain "r, g, b" lists so stylesheets can use rgba(var(--accent-rgb), alpha).
    const hexToRgb = hex => {
      const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
      return m ? `${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}` : t.rgb.join(', ');
    };
    root.style.setProperty('--accent-rgb', t.rgb.join(', '));
    root.style.setProperty('--accent-light-rgb', hexToRgb(t.light));
    // The default theme keeps its own tuned reds from styles.css
    if (themeKey === 'musiqora') {
      root.style.removeProperty('--accent-deep');
      root.style.removeProperty('--tint-rgb');
    } else {
      root.style.setProperty('--accent-deep', t.dark);
      root.style.setProperty('--tint-rgb', hexToRgb(t.dark));
    }

    // Page, card and glow colours all come from the theme, so the whole app changes together
    const channels = hex => hexToRgb(hex).split(',').map(Number);
    const blend = (base, hex, share) => {
      const a = channels(base), b = channels(hex);
      return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * share)).join(', ')})`;
    };
    const edge = blend('#FFFFFF', t.primary, 0.35).slice(4, -1);
    const look = {
      '--a1': t.primary,
      '--a2': t.light,
      '--a3': t.third || t.dark,
      '--page': t.page || blend('#0a0a0e', t.dark, 0.12),
      '--surface': t.surface || blend('#17171c', t.dark, 0.18),
      '--surface-2': `rgba(${edge}, 0.13)`,
      '--line': `rgba(${edge}, 0.2)`,
      '--glow1': `rgba(${hexToRgb(t.glow || t.light)}, 0.42)`,
      '--glow2': `rgba(${hexToRgb(t.glow2 || t.third || t.dark)}, 0.45)`,
    };
    for (const name in look) root.style.setProperty(name, look[name]);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeKey === 'emperor' ? '#ecbf66' : look['--page']);

    this.setAmbientTheme(t.rgb[0], t.rgb[1], t.rgb[2]);

    // Update UI checkmarks and cards
    this.themeOptionCards?.forEach(card => {
      const isSel = card.dataset.themeKey === themeKey;
      card.classList.toggle('active', isSel);
      const check = card.querySelector('.theme-check');
      if (check) check.style.display = isSel ? 'block' : 'none';
      if (isSel) {
        card.style.borderColor = t.primary;
        card.style.background = `rgba(${t.rgb[0]}, ${t.rgb[1]}, ${t.rgb[2]}, 0.12)`;
      } else {
        card.style.borderColor = 'rgba(255, 255, 255, 0.1)';
        card.style.background = 'rgba(255, 255, 255, 0.04)';
      }
    });

    window.musiqoraRoyal?.themeChanged();
    if (showToast) {
      this.showToast(`✨ ${t.name} applied`);
    }
  }

  initAudioEngine() {
    this.bindAudioEvents(this.audio);
    if (this.secondaryAudio) {
      this.bindAudioEvents(this.secondaryAudio);
    }

    window.addEventListener('beforeunload', () => {
      this.savePlaybackState();
    });
  }

  /** The player whose song is on screen: while two songs overlap that is already the incoming one. */
  shownAudio() {
    return this.isCrossfading && this.secondaryAudio ? this.secondaryAudio : this.audio;
  }

  /** Moves the song on screen to a time in seconds. */
  seekAudio(seconds) {
    if (this.isCrossfading && this.crossfadeTimer) this.finishCrossfade();
    try { this.audio.currentTime = seconds; } catch (ignored) { }
  }

  /** Another address for the same song: keep the place in it. */
  switchStream(audioEl, url) {
    const at = audioEl.currentTime || 0;
    audioEl.src = url;
    if (at > 1) {
      try { audioEl.currentTime = at; } catch (ignored) { }
    }
  }

  stopStallWatch() {
    clearTimeout(this._stallTimer);
    this._stallTimer = null;
    this._stallKey = null;
  }

  /**
   * The song stopped to load. After 7 s look for another copy; without one keep waiting while data
   * still arrives, because slow internet is no reason to skip a good song.
   */
  watchForStall(audioEl) {
    const track = this.currentTrack;
    const key = `${track?.id}|${audioEl.src}`;
    if (this._stallTimer && this._stallKey === key) return;
    this.stopStallWatch();
    this._stallKey = key;
    const loaded = () => (audioEl.buffered.length ? audioEl.buffered.end(audioEl.buffered.length - 1) : 0);
    let before = loaded();
    let quietRounds = 0;
    const check = first => {
      this._stallTimer = null;
      if (this._stallKey !== key || this.audio !== audioEl || this.currentTrack !== track
        || !this.isPlaying || audioEl.paused || audioEl.readyState >= 3) return;
      if (first && this._fallbackTriedFor !== track) this.attemptUniversalFallback(track, audioEl, true);
      quietRounds = loaded() > before ? 0 : quietRounds + 1;
      before = loaded();
      if (quietRounds > 3) return this.skipBrokenTrack(track, audioEl); // about 40 s without any data
      this._stallTimer = setTimeout(check, 11000);
    };
    this._stallTimer = setTimeout(() => check(true), 7000);
  }

  /** Shows on the play buttons that a song is still loading (only when it takes a moment). */
  updateLoadingUI() {
    const loading = () => {
      const el = this.shownAudio();
      if (!this.isPlaying || !this.currentTrack || !el) return false;
      return this._findingSong === this.currentTrack || (!!el.getAttribute('src') && !el.error && el.readyState < 3);
    };
    const show = on => {
      document.body.classList.toggle('song-loading', on);
      ['btn-ctrl-play-pause', 'btn-mini-play-pause'].forEach(id => document.getElementById(id)?.setAttribute('aria-busy', String(on)));
    };
    if (!loading()) {
      clearTimeout(this._loadingTimer);
      this._loadingTimer = null;
      show(false);
    } else if (!this._loadingTimer) {
      this._loadingTimer = setTimeout(() => {
        this._loadingTimer = null;
        if (loading()) show(true);
      }, 450);
    }
  }

  /** Moves past a song that cannot be played, or stops when skipping would not help. */
  skipBrokenTrack(track, audioEl) {
    const stillWanted = () => this.currentTrack === track && this.audio === audioEl;
    if (!stillWanted()) return;
    if (!navigator.onLine) {
      // Every song would fail the same way: stop instead of racing through the playlist
      this.pauseAudio();
      this.showToast('📶 No internet. Press play when you are back online.');
      return;
    }
    this._brokenInRow = (this._brokenInRow || 0) + 1;
    if (this._brokenInRow >= 5) {
      this._brokenInRow = 0;
      this.pauseAudio();
      this.showToast("⚠️ These songs can't be played right now. Try again later.");
      return;
    }
    this.showToast(`Stream unavailable for "${track.title}", playing next...`);
    setTimeout(() => { if (stillWanted() && this.isPlaying) this.playNext(); }, 1400);
  }

  /** slow: the song only loads slowly, so it stays when there is no other copy. */
  async attemptUniversalFallback(track, audioEl, slow = false) {
    if (!track || this._findingSong === track) return;
    this._fallbackTriedFor = track;
    const giveUp = () => {
      if (!slow) this.skipBrokenTrack(track, audioEl);
      else if (this.currentTrack === track && this.audio === audioEl && audioEl.readyState < 3) this.showToast('Slow internet. Still loading this song...');
    };
    if (!navigator.onLine) return giveUp();
    const hadNoLink = !track.stream_url;
    this._findingSong = track;
    this.updateLoadingUI();
    try {
      if (!slow) this.showToast(`Finding "${track.title}"...`);
      const q = encodeURIComponent(`${track.title} ${track.artist || ''}`);
      const res = await fetch(`${this.getServerBaseUrl()}/api/resolve/audio?title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}&query=${q}`);
      if (!res.ok) throw new Error('Fallback failed');
      const data = await res.json();
      if (this.currentTrack !== track || this.audio !== audioEl) return; // another song was picked while this was loading
      if (slow && audioEl.readyState >= 3) return; // it plays again by itself
      if (data.found && data.stream_url && data.stream_url !== audioEl.src) {
        track.stream_url = data.stream_url;
        track.source = data.source || 'backup';
        track.badge = data.badge || 'Studio 320k';
        this.switchStream(audioEl, data.stream_url);
        if (this.isPlaying) audioEl.play().catch(err => console.warn('Play after fallback failed', err));
        if (hadNoLink && window.musicRooms?.activeRoom && window.musicRooms.canControlPlayback()) {
          window.musicRooms.syncTrackFromPlayer(track);
        }
      } else {
        giveUp();
      }
    } catch (err) {
      console.warn('Universal fallback error', err);
      giveUp();
    } finally {
      if (this._findingSong === track) this._findingSong = null;
      this.updateLoadingUI();
    }
  }

  initAudioContext() {
    return this.ensureAudioDsp();
  }

  ensureAudioDsp() {
    if (this.audioCtx) {
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => { });
      }
      return;
    }
    try {
      const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtxClass || !this.audio) return;
      this.audioCtx = new AudioCtxClass();

      // Band 1: Sub-Bass (60 Hz LowShelf)
      this.subBassFilter = this.audioCtx.createBiquadFilter();
      this.subBassFilter.type = 'lowshelf';
      this.subBassFilter.frequency.value = 60;
      this.subBassFilter.gain.value = this.eqBands.subBass || 0;

      // Band 2: Bass (230 Hz Peaking)
      this.bassFilter = this.audioCtx.createBiquadFilter();
      this.bassFilter.type = 'peaking';
      this.bassFilter.frequency.value = 230;
      this.bassFilter.Q.value = 1.0;
      this.bassFilter.gain.value = this.eqBands.bass || 0;

      // Band 3: Midrange (910 Hz Peaking)
      this.midFilter = this.audioCtx.createBiquadFilter();
      this.midFilter.type = 'peaking';
      this.midFilter.frequency.value = 910;
      this.midFilter.Q.value = 1.0;
      this.midFilter.gain.value = this.eqBands.mid || 0;

      // Band 4: Upper Mid (3600 Hz Peaking)
      this.upperMidFilter = this.audioCtx.createBiquadFilter();
      this.upperMidFilter.type = 'peaking';
      this.upperMidFilter.frequency.value = 3600;
      this.upperMidFilter.Q.value = 1.0;
      this.upperMidFilter.gain.value = this.eqBands.upperMid || 0;

      // Band 5: Treble (14000 Hz HighShelf)
      this.trebleFilter = this.audioCtx.createBiquadFilter();
      this.trebleFilter.type = 'highshelf';
      this.trebleFilter.frequency.value = 14000;
      this.trebleFilter.gain.value = this.eqBands.treble || 0;

      // Karaoke / Sing Mode Vocal Cut Filter (Centered at 1.4 kHz - 3.2 kHz)
      this.vocalCutFilter = this.audioCtx.createBiquadFilter();
      this.vocalCutFilter.type = 'peaking';
      this.vocalCutFilter.frequency.value = 1400;
      this.vocalCutFilter.Q.value = 1.4;
      this.vocalCutFilter.gain.value = this.isSingModeActive ? -28 : 0;

      this.vocalPresenceCut = this.audioCtx.createBiquadFilter();
      this.vocalPresenceCut.type = 'peaking';
      this.vocalPresenceCut.frequency.value = 3200;
      this.vocalPresenceCut.Q.value = 1.6;
      this.vocalPresenceCut.gain.value = this.isSingModeActive ? -20 : 0;

      // Dynamic Range Compressor / Studio Loudness Normalizer (ReplayGain Leveler)
      this.compressor = this.audioCtx.createDynamicsCompressor();
      this.normGainNode = this.audioCtx.createGain();
      this.isLoudnessNormalizationEnabled = JSON.parse(localStorage.getItem('musiqora_loudness_norm') ?? 'true');

      if (this.isLoudnessNormalizationEnabled) {
        this.compressor.threshold.value = -24; // dB
        this.compressor.knee.value = 30; // Soft transparent knee
        this.compressor.ratio.value = 12; // Leveling ratio for disparate track loudnesses
        this.compressor.attack.value = 0.003; // 3ms fast peak protection
        this.compressor.release.value = 0.25; // 250ms smooth release
        this.normGainNode.gain.value = 1.15;
      } else {
        this.compressor.threshold.value = 0;
        this.compressor.ratio.value = 1;
        this.normGainNode.gain.value = 1.0;
      }

      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.78;
      this.audioDataArray = new Uint8Array(this.analyser.frequencyBinCount);

      this.primaryGainNode = this.audioCtx.createGain();
      this.primaryGainNode.gain.value = 1.0;
      this.secondaryGainNode = this.audioCtx.createGain();
      this.secondaryGainNode.gain.value = 1.0;

      this.audioSourceNode = this.audioCtx.createMediaElementSource(this.audio);
      this.audioSourceNode
        .connect(this.primaryGainNode)
        .connect(this.subBassFilter)
        .connect(this.bassFilter)
        .connect(this.midFilter)
        .connect(this.upperMidFilter)
        .connect(this.vocalCutFilter)
        .connect(this.vocalPresenceCut)
        .connect(this.trebleFilter)
        .connect(this.compressor)
        .connect(this.normGainNode)
        .connect(this.analyser)
        .connect(this.audioCtx.destination);

      if (this.secondaryAudio) {
        try {
          this.secondarySourceNode = this.audioCtx.createMediaElementSource(this.secondaryAudio);
          this.secondarySourceNode.connect(this.secondaryGainNode).connect(this.subBassFilter);
        } catch (e) { }
      }
    } catch (e) {
      console.warn('Audio DSP initialization notice:', e);
    }
  }

  setLoudnessNormalization(enabled) {
    this.isLoudnessNormalizationEnabled = !!enabled;
    localStorage.setItem('musiqora_loudness_norm', JSON.stringify(this.isLoudnessNormalizationEnabled));
    if (this.compressor && this.normGainNode) {
      if (this.isLoudnessNormalizationEnabled) {
        this.compressor.threshold.value = -24;
        this.compressor.ratio.value = 12;
        this.normGainNode.gain.value = 1.15;
      } else {
        this.compressor.threshold.value = 0;
        this.compressor.ratio.value = 1;
        this.normGainNode.gain.value = 1.0;
      }
    }
    this.showToast(this.isLoudnessNormalizationEnabled ? '🔊 Loudness Normalization enabled (ReplayGain leveler)' : '🔈 Loudness Normalization disabled');
  }

  // ================= ONLINE STREAMING & SEARCH =================

  async loadOnlineFeatured(languages = 'tamil,hindi,english,telugu') {
    // Instant home screen: show the last copy first, replace it when the fresh one arrives.
    const cacheKey = `musiqora_featured_cache_${languages}`;
    if (!this.onlineFeaturedPlaylists || this.onlineFeaturedPlaylists.length === 0) {
      const cached = this.storageGetJson(cacheKey);
      if (Array.isArray(cached) && cached.length) {
        this.onlineFeaturedPlaylists = cached;
        this.renderHomeFeatured(cached);
      }
    }
    try {
      const res = await fetch(`/api/online/featured?languages=${encodeURIComponent(languages)}`);
      if (!res.ok) return;
      const playlists = await res.json();
      if (!Array.isArray(playlists) || playlists.length === 0) return; // keep the cached copy
      try { localStorage.setItem(cacheKey, JSON.stringify(playlists)); } catch (_) { }
      this.onlineFeaturedPlaylists = playlists;
      this.renderHomeFeatured(playlists);
    } catch (e) {
      console.warn('Featured fetch error', e);
    }
  }

  recordPlaylistInteraction(item, incrementPlay = true) {
    if (!item || !item.id) return;
    if (!this.recentPlaylists) {
      this.recentPlaylists = JSON.parse(localStorage.getItem('musiqora_recent_playlists') || '[]');
    }

    const idStr = String(item.id);
    const existingIndex = this.recentPlaylists.findIndex(p => String(p.id) === idStr);

    if (existingIndex !== -1) {
      const existing = this.recentPlaylists[existingIndex];
      existing.lastPlayed = Date.now();
      if (incrementPlay) {
        existing.playCount = (existing.playCount || 1) + 1;
      }
      if (item.title) existing.title = item.title;
      if (item.cover_url) existing.cover_url = item.cover_url;
      if (item.subtitle) existing.subtitle = item.subtitle;
      if (item.type) existing.type = item.type;
      this.recentPlaylists.splice(existingIndex, 1);
      this.recentPlaylists.unshift(existing);
    } else {
      this.recentPlaylists.unshift({
        id: item.id,
        type: item.type || 'online',
        title: item.title || 'Playlist',
        cover_url: item.cover_url || 'icon.png',
        subtitle: item.subtitle || '',
        playCount: incrementPlay ? 1 : 0,
        lastPlayed: Date.now()
      });
    }

    if (this.recentPlaylists.length > 30) {
      this.recentPlaylists = this.recentPlaylists.slice(0, 30);
    }

    try {
      localStorage.setItem('musiqora_recent_playlists', JSON.stringify(this.recentPlaylists));
    } catch (e) {
      console.warn('Failed saving recent playlists', e);
    }

    this.renderQuickPlaylistsGrid();
  }

  getQuickShortcuts() {
    const shortcuts = [];
    const seenIds = new Set();

    // 1. Slot 1: ALWAYS Liked Songs (Spotify's primary personal anchor)
    const likedCount = this.getLikedCount();
    shortcuts.push({
      id: 'liked-songs',
      type: 'liked',
      title: 'Liked Songs',
      cover_url: 'liked',
      subtitle: `${likedCount} ${likedCount === 1 ? 'song' : 'tracks'}`
    });
    seenIds.add('liked-songs');

    // 2. User's Custom Playlists (Most recently created / modified first)
    if (shortcuts.length < 6 && Array.isArray(this.customPlaylists) && this.customPlaylists.length > 0) {
      const sortedPls = [...this.customPlaylists].sort((a, b) => {
        const timeA = a.updatedAt || a.createdAt || a.created_at || 0;
        const timeB = b.updatedAt || b.createdAt || b.created_at || 0;
        return timeB - timeA;
      });
      for (const pl of sortedPls) {
        if (shortcuts.length >= 6) break;
        const idStr = String(pl.id);
        if (!seenIds.has(idStr)) {
          const count = (pl.songs || []).length;
          shortcuts.push({
            id: pl.id,
            type: 'custom',
            title: pl.name,
            subtitle: `${count} ${count === 1 ? 'song' : 'tracks'}`,
            customPlaylistData: pl
          });
          seenIds.add(idStr);
        }
      }
    }

    // 3. My Taste Mix (Personalized mix based on user's interests, once filled)
    if (shortcuts.length < 6 && this.tasteProfile) {
      shortcuts.push({
        id: 'taste_mix',
        type: 'taste_mix',
        title: 'My Taste Mix',
        subtitle: 'Personalized'
      });
      seenIds.add('taste_mix');
    }

    // 4. User's Frequently & Recently Played Playlists/Albums (Sorted by recency + frequency)
    const recentList = [...(this.recentPlaylists || [])].sort((a, b) => {
      const scoreA = (a.lastPlayed || 0) + (a.playCount || 1) * 3600000;
      const scoreB = (b.lastPlayed || 0) + (b.playCount || 1) * 3600000;
      return scoreB - scoreA;
    });

    for (const item of recentList) {
      if (shortcuts.length >= 6) break;
      const idStr = String(item.id);
      if (!seenIds.has(idStr)) {
        shortcuts.push({
          ...item,
          subtitle: (item.playCount && item.playCount > 1) ? `Played ${item.playCount} times` : (item.subtitle || 'Recently played')
        });
        seenIds.add(idStr);
      }
    }

    // 5. Backfill remainder up to 6 from onlineFeaturedPlaylists so the grid is ALWAYS full (6 cards)
    if (shortcuts.length < 6 && Array.isArray(this.onlineFeaturedPlaylists)) {
      for (const pl of this.onlineFeaturedPlaylists) {
        if (shortcuts.length >= 6) break;
        const idStr = String(pl.id);
        if (!seenIds.has(idStr)) {
          shortcuts.push({
            id: pl.id,
            type: 'online',
            title: pl.title,
            cover_url: pl.cover_url || 'icon.png',
            subtitle: pl.subtitle || 'Featured'
          });
          seenIds.add(idStr);
        }
      }
    }

    return shortcuts.slice(0, 6);
  }

  isShortcutPlaying(item) {
    if (!this.isPlaying || !this.currentTrack) return false;
    if (item.type === 'liked' && (this.currentCustomPlaylistId === 'liked_songs' || this.currentCustomPlaylistId === 'liked')) return true;
    if (item.type === 'taste_mix' && this.currentCustomPlaylistId === 'taste_mix') return true;
    if (item.type === 'custom' && this.currentCustomPlaylistId === item.id) return true;
    if (item.type === 'online' && this.currentOnlinePlaylistId === item.id) return true;
    if (item.type === 'album' && this.currentAlbumId === item.id) return true;
    return false;
  }

  renderQuickCardCoverMarkup(item) {
    if (item.type === 'liked') {
      return `
        <div class="quick-card-art" style="background: linear-gradient(135deg, #450af5, #8e8ee5); display: flex; align-items: center; justify-content: center;">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="#ffffff">
            <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
          </svg>
        </div>
      `;
    }

    if (item.type === 'taste_mix') {
      return `
        <div class="quick-card-art" style="background: linear-gradient(135deg, var(--accent-green) 0%, var(--gold-light) 50%, #7928CA 100%); display: flex; align-items: center; justify-content: center; font-size: 22px; box-shadow: inset 0 0 10px rgba(0,0,0,0.3);">
          ✨
        </div>
      `;
    }

    if (item.type === 'custom') {
      const pl = item.customPlaylistData || (this.customPlaylists || []).find(p => p.id === item.id);
      if (pl) {
        if (pl.cover_url && !pl.cover_url.includes('icon.png')) {
          return `<div class="quick-card-art"><img src="${escapeHtml(pl.cover_url)}" alt="${(pl.name || '').replace(/"/g, '&quot;')}" loading="lazy"></div>`;
        }
        const songs = pl.songs || [];
        const covers = [];
        for (const s of songs) {
          if (s.cover_url && !covers.includes(s.cover_url)) {
            covers.push(s.cover_url);
            if (covers.length === 4) break;
          }
        }
        if (covers.length >= 4) {
          return `
            <div class="quick-card-art">
              <div class="quick-mosaic-grid">
                <img src="${escapeHtml(covers[0])}" alt="" loading="lazy">
                <img src="${escapeHtml(covers[1])}" alt="" loading="lazy">
                <img src="${escapeHtml(covers[2])}" alt="" loading="lazy">
                <img src="${escapeHtml(covers[3])}" alt="" loading="lazy">
              </div>
            </div>
          `;
        } else if (covers.length > 0) {
          return `<div class="quick-card-art"><img src="${escapeHtml(covers[0])}" alt="${(pl.name || '').replace(/"/g, '&quot;')}" loading="lazy"></div>`;
        }

        // Distinct colorful gradient if 0 songs or no cover
        const gradients = [
          'linear-gradient(135deg, #059669, #10b981)',
          'linear-gradient(135deg, #0284c7, #06b6d4)',
          'linear-gradient(135deg, #d97706, #f59e0b)',
          'linear-gradient(135deg, #7c3aed, #a855f7)',
          'linear-gradient(135deg, #e11d48, #f43f5e)',
          'linear-gradient(135deg, #0d9488, #14b8a6)'
        ];
        let hash = 0;
        const name = pl.name || 'Playlist';
        for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
        const grad = gradients[Math.abs(hash) % gradients.length];
        return `
          <div class="quick-card-art" style="background: ${grad}; display: flex; align-items: center; justify-content: center;">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="#ffffff" opacity="0.95">
              <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
            </svg>
          </div>
        `;
      }
    }

    return `
      <div class="quick-card-art">
        <img src="${escapeHtml(item.cover_url || 'icon.png')}" alt="${(item.title || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="this.src='icon.png'">
      </div>
    `;
  }

  renderQuickPlaylistsGrid() {
    const quickGrid = document.getElementById('quick-playlists-grid');
    if (!quickGrid) return;

    const shortcuts = this.getQuickShortcuts();
    if (shortcuts.length === 0) {
      quickGrid.innerHTML = '';
      return;
    }

    quickGrid.innerHTML = shortcuts.map(item => {
      const isPlaying = this.isShortcutPlaying(item);
      const coverMarkup = this.renderQuickCardCoverMarkup(item);
      return `
        <div class="quick-card ${isPlaying ? 'is-playing-card' : ''}" data-id="${escapeHtml(item.id)}" data-type="${item.type || 'online'}" title="${(item.title || '').replace(/"/g, '&quot;')}">
          ${coverMarkup}
          <div class="quick-card-info">
            <span class="quick-card-title">${escapeHtml(item.title || 'Playlist')}</span>
            <span class="quick-card-sub">
              ${isPlaying ? '<span class="quick-playing-eq"><span></span><span></span><span></span></span>' : ''}
              ${escapeHtml(item.subtitle || 'Playlist')}
            </span>
          </div>
          <button class="quick-card-play" title="Play ${escapeHtml(item.title || '')}" aria-label="Play ${escapeHtml(item.title || '')}">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </button>
        </div>
      `;
    }).join('');

    quickGrid.querySelectorAll('.quick-card').forEach(card => {
      card.addEventListener('click', async (e) => {
        const id = card.dataset.id;
        const type = card.dataset.type;
        const isPlayBtn = !!e.target.closest('.quick-card-play');

        if (type === 'taste_mix') {
          this.openTasteMixPlaylistView(isPlayBtn);
          return;
        }

        if (type === 'liked') {
          this.openLikedSongsView();
          if (isPlayBtn) {
            setTimeout(() => {
              if (this.currentPlaylistSongs && this.currentPlaylistSongs.length > 0) {
                this.playTrackAtIndex(0);
              }
            }, 100);
          }
        } else if (type === 'custom') {
          this.loadCustomPlaylistIntoView(id);
          if (isPlayBtn) {
            setTimeout(() => {
              if (this.currentPlaylistSongs && this.currentPlaylistSongs.length > 0) {
                this.playTrackAtIndex(0);
              }
            }, 100);
          }
        } else if (type === 'album') {
          await this.loadAlbumIntoView(id);
          if (isPlayBtn && this.currentPlaylistSongs && this.currentPlaylistSongs.length > 0) {
            this.playTrackAtIndex(0);
          }
        } else {
          this.openOnlinePlaylist(id, isPlayBtn);
        }
      });
    });
  }

  renderHomeFeatured(playlists) {
    const featShelf = document.getElementById('featured-playlists-shelf');

    if (!playlists || playlists.length === 0) return;

    // Refresh dynamic Spotify shortcuts 6-grid
    this.renderQuickPlaylistsGrid();

    // Populate Popular / Curated Playlists Shelf
    if (featShelf) {
      featShelf.innerHTML = playlists.map(pl => `
        <div class="shelf-card" data-id="${escapeHtml(pl.id)}">
          <div class="shelf-card-cover-wrap">
            <img class="shelf-card-img" src="${escapeHtml(pl.cover_url || 'icon.png')}" alt="${escapeHtml(pl.title)}" loading="lazy">
            <button class="card-floating-play" title="Play">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
            </button>
          </div>
          <div class="shelf-card-name">${escapeHtml(pl.title)}</div>
          <div class="shelf-card-desc">${escapeHtml(pl.subtitle || (pl.track_count ? pl.track_count + ' songs' : 'Curated Playlist'))}</div>
        </div>
      `).join('');

      // Attach Click Events to load playlist details
      featShelf.querySelectorAll('.shelf-card').forEach(item => {
        item.addEventListener('click', (e) => {
          const id = item.dataset.id;
          const isPlayBtn = !!e.target.closest('.card-floating-play, .quick-card-play');
          if (id) this.openOnlinePlaylist(id, isPlayBtn);
        });
      });
    }
  }

  async openOnlinePlaylist(listId, autoPlay = false) {
    const request = this._playlistRequest = {};
    try {
      this.showToast('Loading playlist...');
      const res = await fetch(`/api/online/playlist/${listId}`);
      if (this._playlistRequest !== request) return; // another playlist was opened meanwhile
      if (!res.ok) {
        this.showToast('Failed to load playlist');
        return;
      }
      const data = await res.json();

      this.currentPlaylistName = data.title;
      this.currentCustomPlaylistId = null;
      this.currentOnlinePlaylistId = listId;
      this.currentAlbumId = null;
      this.currentPlaylistSongs = data.songs || [];
      if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

      // Update Playlist Hero View
      this.heroArt.src = data.cover_url || 'icon.png';
      this.heroArt.style.borderRadius = '12px';
      if (this.artistDiscographySection) {
        this.artistDiscographySection.style.display = 'none';
      }
      this.heroTitle.innerText = data.title;
      const plCount = data.track_count || this.currentPlaylistSongs.length;
      this.heroStats.innerText = `Playlist • ${plCount} ${plCount === 1 ? 'song' : 'songs'}`;
      this.extractAndApplyAmbientTheme(data.cover_url);

      this.recordPlaylistInteraction({
        id: listId,
        type: 'online',
        title: data.title,
        cover_url: data.cover_url || 'icon.png',
        subtitle: data.subtitle || `${data.track_count || this.currentPlaylistSongs.length} songs`
      }, autoPlay);

      this.renderPlaylistTracklist(this.currentPlaylistSongs);
      this.switchTab('playlist');

      if (autoPlay && this.currentPlaylistSongs.length > 0) {
        this.playTrackAtIndex(0);
      }
    } catch (e) {
      console.warn('Playlist load error', e);
      this.showToast('Failed to load playlist');
    }
  }

  getTrackCover(track) {
    if (!track) return 'icon.png';
    if (track.offline_cover_url) return track.offline_cover_url;
    if (this.downloadedTracksMap && this.downloadedTracksMap.has(track.id)) {
      const dl = this.downloadedTracksMap.get(track.id);
      if (dl && dl.offline_cover_url) return dl.offline_cover_url;
      return `/api/offline/cover/${track.id}`;
    }
    if (track.is_offline || (typeof track.stream_url === 'string' && track.stream_url.startsWith('/api/offline/'))) {
      return `/api/offline/cover/${track.id}`;
    }
    const cover = track.cover_url || '';
    if (cover && !cover.endsWith('icon.png') && cover !== '/icon.png') {
      return cover;
    }
    const t = encodeURIComponent((track.title || '').trim());
    const a = encodeURIComponent((track.artist || '').trim());
    const alb = encodeURIComponent((track.album || '').trim());
    if (t || a) {
      return `/api/cover/resolve?title=${t}&artist=${a}&album=${alb}`;
    }
    return 'icon.png';
  }

  highlightMatch(text, query) {
    const safeText = escapeHtml(text || '');
    if (!safeText || !query) return safeText;
    // Escape the query the same way so it still matches inside the escaped text.
    const cleanQ = escapeHtml(query.trim()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!cleanQ) return safeText;
    const regex = new RegExp(`(${cleanQ})`, 'gi');
    return safeText.replace(regex, '<mark class="search-highlight">$1</mark>');
  }

  updateAutocompleteSelection(items) {
    items.forEach((item, idx) => {
      const isSelected = idx === this.autoSelectedIndex;
      item.classList.toggle('selected', isSelected);
      if (isSelected) {
        item.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  renderSongRowHtml(s, idx, isCustom = false, highlightQuery = '') {
    const isDownloaded = this.downloadedTracksMap.has(s.id);
    const isCurrentTrack = !!(this.currentTrack && s && s.id && s.id === this.currentTrack.id);
    const isPlaying = isCurrentTrack && (this.currentIndex === undefined || this.currentIndex === idx);
    const durDisplay = this.formatTrackDuration(s);
    if (durDisplay && s.duration !== durDisplay) {
      s.duration = durDisplay;
    }
    const coverUrl = this.getTrackCover(s);
    const titleHtml = highlightQuery ? this.highlightMatch(s.title, highlightQuery) : escapeHtml(s.title);
    const artistHtml = highlightQuery ? this.highlightMatch(s.artist, highlightQuery) : escapeHtml(s.artist);
    const langBadge = (s.language && s.language !== 'unknown') ? `<span class="track-source-badge" style="background: rgba(var(--accent-light-rgb), 0.12); color: var(--gold-light); border: 1px solid rgba(var(--accent-light-rgb), 0.3); text-transform: capitalize; margin-left: 6px;">${escapeHtml(s.language)}</span>` : '';
    const badgeHtml = s.badge ? `<span class="track-source-badge">${escapeHtml(s.badge)}</span>` : '';

    return `
      <div class="song-row ${isPlaying ? 'active' : ''} ${isPlaying && !this.isPlaying ? 'paused' : ''}" data-index="${idx}" data-id="${escapeHtml(s.id)}">
        <div class="song-row-swipe-indicator"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg> <span>Queue</span></div>
        <span class="song-index">${idx + 1}</span>
        <div class="equalizer-anim">
          <div class="eq-bar"></div>
          <div class="eq-bar"></div>
          <div class="eq-bar"></div>
          <div class="eq-bar"></div>
        </div>
        <img class="song-thumb" src="${escapeHtml(coverUrl)}" alt="${(s.title || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(s.title)}, ${jsAttrString(s.artist)});">
        <div class="song-info">
          <div class="song-title">${titleHtml}</div>
          <div class="song-artist">${artistHtml}${langBadge}${badgeHtml}</div>
        </div>
        ${isCustom ? `
          <div class="custom-pl-drag-handle" title="Drag to reorder" draggable="true" data-index="${idx}">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/>
              <circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/>
              <circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/>
            </svg>
          </div>
        ` : ''}
        <button class="song-play-next-btn" data-id="${escapeHtml(s.id)}" data-index="${idx}" title="Play Next (Queue without overwriting)" aria-label="Play Next">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
            <path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/>
          </svg>
        </button>
        <button class="track-download-btn ${isDownloaded ? 'downloaded' : ''}" data-id="${escapeHtml(s.id)}" title="${isDownloaded ? 'Downloaded' : 'Download for offline'}">
          ${isDownloaded
        ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>'
        : '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14l-4-4 1.41-1.41L11 13.17V7h2v6.17l2.59-2.58L17 12l-5 4z"/></svg>'}
        </button>
        <span class="song-duration">${durDisplay}</span>
        <button class="song-options-btn" data-id="${escapeHtml(s.id)}" data-index="${idx}" data-custom="${isCustom ? 'true' : 'false'}" title="More options" aria-label="More options">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/></svg>
        </button>
      </div>
    `;
  }

  // Reorder a playlist by finger: the row follows, the others make room, and the page
  // scrolls when the finger nears an edge. (Mouse uses the drag events in attachTracklistEvents.)
  bindTouchReorder(handle, row, container, {
    selector = '.song-row',
    scroller = this.viewport,
    onMove = (from, to) => this.reorderCustomPlaylistSong(this.currentCustomPlaylistId, from, to)
  } = {}) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || !e.isPrimary) return;
      e.preventDefault();
      const rows = [...container.querySelectorAll(selector)];
      const from = rows.indexOf(row);
      const height = rows.length > 1 ? rows[1].offsetTop - rows[0].offsetTop : row.offsetHeight;
      const startY = e.clientY;
      const startScroll = scroller.scrollTop;
      const area = scroller.getBoundingClientRect();
      const topEdge = Math.max(area.top + 40, 100);
      const bottomEdge = Math.min(area.bottom - 40, window.innerHeight - (scroller === this.viewport ? 150 : 60));
      let y = startY;
      let to = from;
      let frame = 0;
      handle.setPointerCapture(e.pointerId);
      row.classList.add('touch-dragging');
      container.classList.add('is-reordering');
      this.triggerHaptic(20);

      const step = () => {
        // Only scroll once the finger has headed for that edge, not just because it started there.
        if (y < topEdge && y < startY - 10) scroller.scrollTop -= 7;
        else if (y > bottomEdge && y > startY + 10) scroller.scrollTop += 7;
        const moved = y - startY + scroller.scrollTop - startScroll;
        row.style.transform = `translateY(${moved}px)`;
        const target = Math.max(0, Math.min(rows.length - 1, from + Math.round(moved / height)));
        if (target !== to) this.triggerHaptic(8);
        to = target;
        rows.forEach((r, i) => {
          if (r === row) return;
          const shift = i > from && i <= to ? -height : i < from && i >= to ? height : 0;
          r.style.transform = shift ? `translateY(${shift}px)` : '';
        });
        frame = requestAnimationFrame(step);
      };
      const move = (ev) => { y = ev.clientY; };
      const end = (ev) => {
        cancelAnimationFrame(frame);
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', end);
        handle.removeEventListener('pointercancel', end);
        row.classList.remove('touch-dragging');
        container.classList.remove('is-reordering');
        rows.forEach(r => { r.style.transform = ''; });
        if (ev.type === 'pointerup' && to !== from) {
          onMove(from, to);
        }
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
      frame = requestAnimationFrame(step);
    });
  }

  attachTracklistEvents(container, songs, isCustom = false) {
    if (!container) return;
    let draggedIndex = null;

    container.querySelectorAll('.song-row:not([data-events-bound="true"])').forEach(row => {
      row.dataset.eventsBound = "true";
      // Swipe-to-Queue Touch Handling
      let touchStartX = 0;
      let touchStartY = 0;
      let isSwipingRight = false;
      let isIntentDecided = false;

      row.addEventListener('touchstart', (e) => {
        if (e.target.closest('.song-options-btn, .song-play-next-btn, .track-download-btn, .custom-pl-drag-handle')) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        isSwipingRight = false;
        isIntentDecided = false;
      }, { passive: true });

      row.addEventListener('touchmove', (e) => {
        if (e.target.closest('.song-options-btn, .song-play-next-btn, .track-download-btn, .custom-pl-drag-handle')) return;
        const currentX = e.touches[0].clientX;
        const currentY = e.touches[0].clientY;
        const dx = currentX - touchStartX;
        const dy = currentY - touchStartY;

        if (!isIntentDecided) {
          if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
            isIntentDecided = true;
            isSwipingRight = dx > 10 && Math.abs(dx) > Math.abs(dy) * 1.2;
          }
        }

        if (isSwipingRight && dx > 0) {
          row.classList.add('swiping');
          const maxDrag = 95;
          const clamped = Math.min(maxDrag, dx);
          row.style.transform = `translateX(${clamped}px)`;

          if (dx >= 65) {
            if (!row.classList.contains('swipe-revealed')) {
              row.classList.add('swipe-revealed');
              this.triggerHaptic(18);
            }
          } else {
            row.classList.remove('swipe-revealed');
          }
        }
      }, { passive: true });

      row.addEventListener('touchend', (e) => {
        if (!isSwipingRight) return;
        const dx = e.changedTouches[0].clientX - touchStartX;
        row.classList.remove('swiping');

        if (dx >= 65) {
          const idx = parseInt(row.dataset.index);
          const song = songs[idx];
          if (song) {
            this.addTrackToQueue(song);
            row.classList.add('swipe-queued');
            this.triggerHaptic(25);
            setTimeout(() => {
              row.classList.remove('swipe-queued', 'swipe-revealed');
              row.style.transform = '';
            }, 300);
            return;
          }
        }

        row.classList.remove('swipe-revealed');
        row.style.transform = '';
      }, { passive: true });

      if (isCustom) {
        const handle = row.querySelector('.custom-pl-drag-handle');
        if (handle) {
          this.bindTouchReorder(handle, row, container);
          handle.addEventListener('dragstart', (e) => {
            draggedIndex = parseInt(row.dataset.index);
            row.classList.add('custom-pl-dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', draggedIndex);
          });
        }

        row.addEventListener('dragover', (e) => {
          if (draggedIndex === null) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          row.classList.add('custom-pl-drag-over');
        });

        row.addEventListener('dragleave', () => {
          row.classList.remove('custom-pl-drag-over');
        });

        row.addEventListener('drop', (e) => {
          e.preventDefault();
          row.classList.remove('custom-pl-drag-over');
          const targetIndex = parseInt(row.dataset.index);
          if (draggedIndex !== null && !isNaN(targetIndex) && draggedIndex !== targetIndex) {
            this.reorderCustomPlaylistSong(this.currentCustomPlaylistId, draggedIndex, targetIndex);
          }
          draggedIndex = null;
        });

        row.addEventListener('dragend', () => {
          row.classList.remove('custom-pl-dragging', 'custom-pl-drag-over');
          draggedIndex = null;
        });
      }

      row.addEventListener('click', (e) => {
        if (isSwipingRight) return;
        const idx = parseInt(row.dataset.index);
        const song = songs[idx];
        if (!song) return;

        if (e.target.closest('.song-options-btn')) {
          e.stopPropagation();
          this.openSongOptions(song, idx, isCustom);
          return;
        }

        if (e.target.closest('.song-play-next-btn')) {
          e.stopPropagation();
          const btn = e.target.closest('.song-play-next-btn');
          this.triggerHaptic(20);
          this.playNextTrackInQueue(song);
          btn.classList.add('queued-pulse');
          setTimeout(() => btn.classList.remove('queued-pulse'), 800);
          return;
        }

        if (e.target.closest('.custom-pl-drag-handle')) {
          e.stopPropagation();
          return;
        }

        if (e.target.closest('.track-download-btn')) {
          e.stopPropagation();
          const btn = e.target.closest('.track-download-btn');
          this.triggerDownload(song, btn);
          return;
        }

        this.currentPlaylistSongs = songs;
        this.playTrackAtIndex(idx);
      });
    });
  }

  renderPlaylistTracklist(songs) {
    this._viewedSongs = songs;
    const total = document.getElementById('playlist-hero-duration');
    if (total) {
      const minutes = Math.round((songs || []).reduce((sum, s) => sum + (this.getTrackDurationSeconds(s) || 0), 0) / 60);
      const time = minutes >= 60 ? `${Math.floor(minutes / 60)} hr ${minutes % 60} min` : `${minutes} min`;
      total.textContent = minutes > 0 ? ` • ${time}` : '';
    }
    this.updateShuffleUI();
    const isCustom = !!this.currentCustomPlaylistId;
    if (!songs || songs.length === 0) {
      this.playlistTracklist.innerHTML = `
        <div class="empty-playlist-box" style="text-align: center; padding: 48px 20px; color: var(--text-subdued);">
          <div style="font-size: 38px; margin-bottom: 10px;">🎵</div>
          <div style="font-size: 16px; font-weight: 700; color: #fff; margin-bottom: 6px;">This playlist is empty</div>
          <div style="font-size: 13px; margin-bottom: 20px;">Search your favorite songs and tap "Add to Playlist"</div>
          <button class="pill-btn primary" id="btn-empty-pl-search" style="padding: 10px 24px; font-size: 13px; font-weight: 700; background: var(--gold-primary); color: #000; border-radius: 24px; border: none; cursor: pointer;">Find Songs to Add</button>
        </div>
      `;
      this.playlistTracklist.querySelector('#btn-empty-pl-search')?.addEventListener('click', () => {
        this.switchTab('search');
        this.inputSearch?.focus();
      });
      this.loadPlaylistRecommendations();
      return;
    }

    if (songs.length <= 40) {
      this.playlistTracklist.innerHTML = songs.map((s, idx) => this.renderSongRowHtml(s, idx, isCustom)).join('');
      this.attachTracklistEvents(this.playlistTracklist, songs, isCustom);
      this.loadPlaylistRecommendations();
      window.musiqoraMotion?.playlistShown();
      return;
    }

    // High-performance progressive rendering for large playlists (50–200+ songs)
    const BATCH_SIZE = 35;
    let renderedCount = BATCH_SIZE;
    const initialBatch = songs.slice(0, BATCH_SIZE);
    this.playlistTracklist.innerHTML = initialBatch.map((s, idx) => this.renderSongRowHtml(s, idx, isCustom)).join('');
    this.attachTracklistEvents(this.playlistTracklist, songs, isCustom);
    this.loadPlaylistRecommendations();
    window.musiqoraMotion?.playlistShown();

    // Create sentinel for lazy-rendering subsequent batches as user scrolls
    if (this._tracklistObserver) {
      this._tracklistObserver.disconnect();
      this._tracklistObserver = null;
    }
    const sentinel = document.createElement('div');
    sentinel.className = 'tracklist-lazy-sentinel';
    sentinel.style.height = '40px';
    this.playlistTracklist.appendChild(sentinel);

    this._tracklistObserver = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && renderedCount < songs.length) {
        const nextBatch = songs.slice(renderedCount, renderedCount + BATCH_SIZE);
        const tempDiv = document.createElement('div');
        tempDiv.innerHTML = nextBatch.map((s, i) => this.renderSongRowHtml(s, renderedCount + i, isCustom)).join('');

        while (tempDiv.firstChild) {
          this.playlistTracklist.insertBefore(tempDiv.firstChild, sentinel);
        }
        renderedCount += nextBatch.length;
        this.attachTracklistEvents(this.playlistTracklist, songs, isCustom);

        if (renderedCount >= songs.length) {
          this._tracklistObserver?.disconnect();
          this._tracklistObserver = null;
          sentinel.remove();
        }
      }
    }, { rootMargin: '300px' });

    this._tracklistObserver.observe(sentinel);
  }

  // ================= SPOTIFY SEARCH ENGINE =================

  async performSearch(query, filter = 'all', page = 1, append = false) {
    return this.performSpotifySearch(query, filter, page, append);
  }

  async performOnlineSearch(query) {
    return this.performSpotifySearch(query, 'all');
  }

  // live = search-as-you-type: keeps the suggestions open and is not saved to recent searches.
  async performSpotifySearch(query, filter = 'all', page = 1, append = false, live = false) {
    const q = (query || '').trim();
    if (!q) {
      if (this.searchResultsContainer) this.searchResultsContainer.style.display = 'none';
      if (this.searchFilterChips) this.searchFilterChips.style.display = 'none';
      if (this.searchAutocompletePanel) {
        this.searchAutocompletePanel.style.display = 'none';
        this.inputSearch?.setAttribute('aria-expanded', 'false');
      }
      if (this.searchDidYouMean) this.searchDidYouMean.style.display = 'none';
      if (this.searchOfflineTag) this.searchOfflineTag.style.display = 'none';
      if (this.searchLoadMoreWrap) this.searchLoadMoreWrap.style.display = 'none';
      if (this.browseCategoriesSection) this.browseCategoriesSection.style.display = 'block';
      if (this.searchQuickPicksSection) this.searchQuickPicksSection.style.display = 'block';
      document.getElementById('search-trending-pills-section')?.style.setProperty('display', 'block');
      this.renderRecentSearches();
      return;
    }

    document.getElementById('search-trending-pills-section')?.style.setProperty('display', 'none');

    if (!append) {
      this.searchCurrentPage = 1;
      this.searchHasMore = false;
      this.autoSelectedIndex = -1;

      // Abort any in-flight search request to prevent async race conditions
      if (this.searchAbortController) {
        this.searchAbortController.abort();
      }
      this.searchAbortController = new AbortController();

      if (!live) this.saveSearchQuery(q);

      this.activeSearchFilter = filter;
      if (this.searchFilterChips) this.searchFilterChips.style.display = 'flex';
      if (this.recentSearchesSection) this.recentSearchesSection.style.display = 'none';
      if (this.browseCategoriesSection) this.browseCategoriesSection.style.display = 'none';
      if (!live && this.searchAutocompletePanel) {
        this.searchAutocompletePanel.style.display = 'none';
        this.inputSearch?.setAttribute('aria-expanded', 'false');
      }
      if (this.searchResultsContainer) this.searchResultsContainer.style.display = 'block';

      // Render modern Spotify animated skeleton loading rows
      this.searchResultsList.innerHTML = Array(6).fill(0).map(() => `
        <div class="search-skeleton-row">
          <div class="search-skeleton-thumb"></div>
          <div class="search-skeleton-lines">
            <div class="search-skeleton-line-title"></div>
            <div class="search-skeleton-line-sub"></div>
          </div>
        </div>
      `).join('');
    } else {
      this.searchIsLoadingMore = true;
      if (this.btnSearchLoadMore) {
        this.btnSearchLoadMore.innerHTML = `<span>Loading more tracks...</span>`;
      }
    }

    const currentReqId = ++this.searchRequestId;

    try {
      let data = null;
      const isOnline = navigator.onLine;

      if (!isOnline) {
        // Direct offline library retrieval
        data = await this.performOfflineSearch(q);
      } else {
        const includeYt = filter === 'youtube' ? '&include_yt=true' : '';
        // Always send the chip, including "all": without it the server falls back to the
        // preferred language only, so the "All" chip never showed other languages.
        const langParam = `&lang=${encodeURIComponent(this.activeSearchLang || 'all')}`;
        const prefLang = this.getPrimaryRecommendationLanguage();
        const prefLangParam = prefLang ? `&pref_lang=${encodeURIComponent(prefLang)}` : '';
        const res = await fetch(`/api/online/search/all?q=${encodeURIComponent(q)}&n=25&p=${page}${includeYt}${langParam}${prefLangParam}`, {
          signal: this.searchAbortController?.signal
        });
        if (!res.ok) throw new Error('Search failed');
        data = await res.json();

        // If online search returned 0 results and no top result, fall back to offline library
        if ((!data.songs || data.songs.length === 0) && !data.top_result) {
          const offlineData = await this.performOfflineSearch(q);
          if (offlineData && offlineData.songs && offlineData.songs.length > 0) {
            data = offlineData;
          }
        }
      }

      // Ignore stale response if user initiated a newer query
      if (currentReqId !== this.searchRequestId) return;

      if (this.searchResultsContainer) this.searchResultsContainer.style.opacity = '1';

      if (append && this.currentSearchData) {
        const shownIds = new Set((this.currentSearchData.songs || []).map(s => s.id));
        const newSongs = (data.songs || []).filter(s => !shownIds.has(s.id));
        this.currentSearchData.songs = (this.currentSearchData.songs || []).concat(newSongs);
        this.currentSearchData.has_more = !!data.has_more;
        this.searchHasMore = !!data.has_more;

        const renderedStartIdx = (this.currentSearchData.songs.length - newSongs.length);
        const newHtml = newSongs.map((s, idx) => this.renderSongRowHtml(s, renderedStartIdx + idx, false, q)).join('');
        this.searchResultsList.insertAdjacentHTML('beforeend', newHtml);
        this.attachTracklistEvents(this.searchResultsList, this.currentSearchData.songs, false);

        const loadingElem = document.getElementById('search-infinite-loading');
        if (loadingElem) loadingElem.style.display = 'none';

        if (this.searchLoadMoreWrap) {
          this.searchLoadMoreWrap.style.display = this.searchHasMore ? 'flex' : 'none';
        }
      } else {
        this.currentSearchData = data;
        this.searchHasMore = !!data.has_more;
        this.renderSpotifySearchResults(filter);
        if (this.searchLoadMoreWrap) {
          this.searchLoadMoreWrap.style.display = (this.searchHasMore && filter !== 'all') ? 'flex' : 'none';
        }
        this.initSearchInfiniteScroll();
      }

    } catch (e) {
      if (e.name === 'AbortError') return; // Cancelled by newer keystroke
      console.warn('Spotify search error, falling back to offline library:', e);

      try {
        const offlineData = await this.performOfflineSearch(q);
        if (currentReqId === this.searchRequestId) {
          this.currentSearchData = offlineData;
          this.searchHasMore = false;
          this.renderSpotifySearchResults(filter);
        }
      } catch (errOffline) {
        if (!this.currentSearchData) {
          this.searchResultsList.innerHTML = '<div style="padding: 24px; text-align: center; color: var(--text-subdued);">No matching results found.</div>';
        }
      }
    } finally {
      this.searchIsLoadingMore = false;
      const loadingElem = document.getElementById('search-infinite-loading');
      if (loadingElem) loadingElem.style.display = 'none';
      if (!this.searchHasMore && this._searchInfiniteObserver) {
        this._searchInfiniteObserver.disconnect();
        this._searchInfiniteObserver = null;
      }
    }
  }

  loadMoreSearchResults() {
    if (this.searchIsLoadingMore || !this.searchHasMore) return;
    // "All" previews 5 songs; appending page 2 there would skip songs 6-25.
    if ((this.activeSearchFilter || 'all') === 'all') return;
    const q = (this.inputSearch?.value || '').trim();
    if (!q) return;
    this.searchIsLoadingMore = true;
    const loadingElem = document.getElementById('search-infinite-loading');
    if (loadingElem) loadingElem.style.display = 'flex';
    if (this.btnSearchLoadMore) this.btnSearchLoadMore.style.display = 'none';

    this.searchCurrentPage++;
    this.performSpotifySearch(q, this.activeSearchFilter || 'all', this.searchCurrentPage, true);
  }

  initSearchInfiniteScroll() {
    if (this._searchInfiniteObserver) {
      this._searchInfiniteObserver.disconnect();
      this._searchInfiniteObserver = null;
    }

    const sentinel = document.getElementById('search-infinite-sentinel');
    if (!sentinel) return;

    this._searchInfiniteObserver = new IntersectionObserver((entries) => {
      const entry = entries[0];
      if (entry && entry.isIntersecting) {
        if (!this.searchIsLoadingMore && this.searchHasMore) {
          this.loadMoreSearchResults();
        }
      }
    }, {
      root: this.viewport || null,
      rootMargin: '350px'
    });

    this._searchInfiniteObserver.observe(sentinel);
  }

  async performOfflineSearch(query) {
    const q = (query || '').trim();
    try {
      const selectedLang = this.activeSearchLang || 'all';
      const prefLang = this.getPrimaryRecommendationLanguage();
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&lang=${encodeURIComponent(selectedLang)}&pref_lang=${encodeURIComponent(prefLang)}`);
      if (res.ok) {
        const data = await res.json();
        const songsList = (Array.isArray(data) ? data : (data.songs || []))
          .filter(song => this.isSearchLanguageMatch(song, q));
        if (songsList.length > 0) {
          const firstSong = songsList[0];
          const resultSongMatches = data.top_result?.song
            && this.isSearchLanguageMatch(data.top_result.song, q);
          return {
            top_result: resultSongMatches ? data.top_result : {
              type: 'song',
              id: firstSong.id,
              title: firstSong.title,
              subtitle: `Offline Song • ${firstSong.artist || 'Local'}`,
              cover_url: firstSong.cover_url || this.getTrackCover(firstSong),
              song: firstSong,
              is_offline: true
            },
            songs: songsList,
            artists: [],
            albums: [],
            playlists: [],
            is_offline: true,
            has_more: false
          };
        }
      }
    } catch (e) {
      console.warn('Server offline search error, checking client storage:', e);
    }
    return this.searchClientOfflineStorage(q);
  }

  searchClientOfflineStorage(query) {
    const q = (query || '').toLowerCase().trim();
    const matches = [];
    if (this.downloadedTracksMap) {
      for (const track of this.downloadedTracksMap.values()) {
        if (!this.isSearchLanguageMatch(track, query)) continue;
        const t = (track.title || '').toLowerCase();
        const a = (track.artist || '').toLowerCase();
        const alb = (track.album || '').toLowerCase();
        if (t.includes(q) || a.includes(q) || alb.includes(q)) {
          matches.push({
            ...track,
            badge: 'Downloaded',
            is_offline: true
          });
        }
      }
    }
    return {
      top_result: matches[0] ? {
        type: 'song',
        id: matches[0].id,
        title: matches[0].title,
        subtitle: `Downloaded Song • ${matches[0].artist || 'Local'}`,
        cover_url: matches[0].cover_url || this.getTrackCover(matches[0]),
        song: matches[0],
        is_offline: true
      } : null,
      songs: matches,
      artists: [],
      albums: [],
      playlists: [],
      is_offline: true,
      has_more: false
    };
  }

  setSearchActiveFilter(filter) {
    this.activeSearchFilter = filter;
    this.searchFilterBtns?.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.searchFilter === filter);
    });
    const q = (this.inputSearch?.value || '').trim();
    if (filter === 'youtube' && q && navigator.onLine && (!this.currentSearchData || !this.currentSearchData.yt_songs || this.currentSearchData.yt_songs.length === 0)) {
      this.performSpotifySearch(q, 'youtube', 1, false);
      return;
    }
    this.renderSpotifySearchResults(filter);
  }

  getPrimaryRecommendationLanguage() {
    try {
      const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
      if (profile && Array.isArray(profile.languages) && profile.languages.length > 0) {
        return String(profile.languages[0]).toLowerCase().trim();
      }
    } catch (_) { }
    return 'tamil';
  }

  getSearchLanguage(query) {
    const selected = (this.activeSearchLang || 'all').toLowerCase().trim();
    if (selected !== 'all') return selected;

    const languages = ['tamil', 'telugu', 'hindi', 'english', 'malayalam', 'kannada', 'punjabi', 'bengali', 'marathi', 'gujarati'];
    const q = (query || '').toLowerCase();
    const explicit = languages.find(language => new RegExp(`(^|[^a-z])${language}([^a-z]|$)`).test(q));
    return explicit || this.getPrimaryRecommendationLanguage();
  }

  isSearchLanguageMatch(song, query) {
    const aliases = {
      ta: 'tamil', te: 'telugu', hi: 'hindi', en: 'english', ml: 'malayalam',
      kn: 'kannada', pa: 'punjabi', bn: 'bengali', mr: 'marathi', gu: 'gujarati',
      'intl-ta': 'tamil', 'intl-te': 'telugu', 'intl-hi': 'hindi',
      'intl-en': 'english', 'intl-ml': 'malayalam', 'intl-kn': 'kannada',
      'intl-pa': 'punjabi', 'intl-bn': 'bengali', 'intl-mr': 'marathi',
      'intl-gu': 'gujarati'
    };
    const target = this.getSearchLanguage(query);
    const values = Array.isArray(song?.language)
      ? song.language
      : String(song?.language || '').split(/[,/|]/);
    return values.some(value => {
      const language = String(value || '').toLowerCase().trim();
      return (aliases[language] || language) === target;
    });
  }

  setSearchActiveLang(lang) {
    this.activeSearchLang = (lang || 'all').toLowerCase().trim();
    localStorage.setItem('musiqora_search_lang', this.activeSearchLang);
    this.searchLangBtns = document.querySelectorAll('.search-lang-chips .lang-chip');
    this.searchLangBtns?.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.langFilter === this.activeSearchLang);
    });
    this.triggerHaptic(15);
    const q = (this.inputSearch?.value || '').trim();
    if (q) {
      this.performSpotifySearch(q, this.activeSearchFilter || 'all', 1, false);
    } else if (this.activeSearchLang !== 'all') {
      const langNames = {
        tamil: 'Tamil Top Hits',
        telugu: 'Telugu Top Hits',
        hindi: 'Hindi Top Hits',
        english: 'English Top Hits',
        malayalam: 'Malayalam Top Hits',
        kannada: 'Kannada Top Hits',
        punjabi: 'Punjabi Top Hits'
      };
      const query = langNames[this.activeSearchLang] || `${this.activeSearchLang} hits`;
      this.inputSearch.value = query;
      this.btnSearchClear.style.display = 'block';
      this.performSpotifySearch(query, 'all', 1, false);
    }
  }

  // The movie/album the top song belongs to, shown right under the song.
  renderSongAlbumCard(album) {
    const card = this.searchSongAlbumCard;
    if (!card) return;
    if (!album) {
      card.style.display = 'none';
      return;
    }
    card.style.display = 'flex';
    card.innerHTML = `
      <img class="song-album-art" src="${escapeHtml(album.cover_url || 'icon.png')}" alt="" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(album.title)}, ${jsAttrString(album.artist)});">
      <div class="song-album-info">
        <div class="song-album-label">From the album</div>
        <div class="song-album-title">${escapeHtml(album.title)}</div>
        <div class="song-album-subtitle">${escapeHtml(album.subtitle || '')}</div>
      </div>
      <button type="button" class="song-album-play" aria-label="Play album ${escapeHtml(album.title)}">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      </button>
    `;
    card.onclick = (e) => {
      if (e.target.closest('.song-album-play') && (album.songs || []).length > 0) {
        this.currentPlaylistName = album.title;
        this.currentPlaylistSongs = album.songs;
        this.playTrackAtIndex(0);
      } else {
        this.loadAlbumIntoView(album.id);
      }
    };
  }

  renderSpotifySearchResults(filter = 'all') {
    if (!this.currentSearchData) return;
    const { top_result, songs = [], artists = [], albums = [], playlists = [], is_offline = false, did_you_mean = null } = this.currentSearchData;
    const searchQ = (this.inputSearch?.value || '').trim();

    // Offline mode badge status
    if (this.searchOfflineTag) {
      this.searchOfflineTag.style.display = is_offline ? 'inline-flex' : 'none';
    }

    // Did You Mean / Typo Suggestion Banner
    if (this.searchDidYouMean) {
      if (did_you_mean && did_you_mean.toLowerCase() !== searchQ.toLowerCase()) {
        this.searchDidYouMean.style.display = 'flex';
        this.searchDidYouMean.innerHTML = `
          <span>Did you mean:</span> <a id="search-dym-link">${escapeHtml(did_you_mean)}</a>?
        `;
        this.searchDidYouMean.querySelector('#search-dym-link')?.addEventListener('click', () => {
          this.inputSearch.value = did_you_mean;
          this.btnSearchClear.style.display = 'block';
          this.performSpotifySearch(did_you_mean, 'all');
        });
      } else {
        this.searchDidYouMean.style.display = 'none';
      }
    }

    this.searchFilterBtns?.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.searchFilter === filter);
    });

    if (filter === 'all') {
      // 1. Top Result Card (give importance to song name than artist name)
      let effectiveTopResult = top_result;
      const lowerQ = searchQ.toLowerCase();
      const songAlbum = this.currentSearchData.song_album || null;
      this.renderSongAlbumCard(songAlbum);
      // With song_album the server has already picked the song that album belongs to.
      if (!songAlbum && lowerQ && songs && songs.length > 0) {
        const titleMatch = songs.find(s => {
          const t = (s.title || '').toLowerCase().trim();
          return t === lowerQ || t.startsWith(lowerQ) || t.split(/\s+/).some(w => w.startsWith(lowerQ));
        });
        if (titleMatch && (!effectiveTopResult || effectiveTopResult.type === 'artist' || effectiveTopResult.type === 'song')) {
          effectiveTopResult = {
            type: 'song',
            id: titleMatch.raw_id || titleMatch.id,
            title: titleMatch.title,
            subtitle: `Song • ${titleMatch.artist || 'Artist'}`,
            cover_url: titleMatch.cover_url || this.getTrackCover(titleMatch),
            song: titleMatch,
            is_offline: !!titleMatch.is_offline
          };
        }
      }

      if (effectiveTopResult && (effectiveTopResult.title || effectiveTopResult.name)) {
        this.searchTopResultWrapper.style.display = 'block';
        const isArtist = effectiveTopResult.type === 'artist';
        const isMovie = effectiveTopResult.is_movie || this.currentSearchData?.is_movie_query;
        const isAlbum = effectiveTopResult.type === 'album' || effectiveTopResult.type === 'playlist';
        const artClass = isArtist ? 'artist' : (isMovie || isAlbum ? 'album' : 'song');

        let badgeLabel = 'SONG';
        if (effectiveTopResult.is_offline) {
          badgeLabel = 'OFFLINE SONG';
        } else if (isMovie) {
          badgeLabel = 'MOVIE PLAYLIST';
        } else if (effectiveTopResult.type === 'album') {
          badgeLabel = 'ALBUM PLAYLIST';
        } else if (effectiveTopResult.type === 'playlist') {
          badgeLabel = 'PLAYLIST';
        } else if (effectiveTopResult.type === 'artist') {
          badgeLabel = 'ARTIST';
        }

        const topTitle = this.highlightMatch(effectiveTopResult.title, searchQ);

        this.searchTopResultCard.innerHTML = `
          <img class="top-result-art ${artClass}" src="${escapeHtml(effectiveTopResult.cover_url || 'icon.png')}" alt="${(effectiveTopResult.title || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(effectiveTopResult.title)}, ${jsAttrString(effectiveTopResult.subtitle)});">
          <div class="top-result-title">${topTitle}</div>
          <div class="top-result-meta">
            <span class="top-result-badge">${badgeLabel}</span>
            <span class="top-result-subtitle">${(effectiveTopResult.subtitle || '').toUpperCase() === badgeLabel ? '' : escapeHtml(effectiveTopResult.subtitle || '')}</span>
          </div>
          <button class="top-result-play-btn" title="Play ${escapeHtml(effectiveTopResult.title)}" aria-label="Play">
            <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
          </button>
        `;

        this.searchTopResultCard.onclick = (e) => {
          const clickedPlay = !!e.target.closest('.top-result-play-btn');
          if (effectiveTopResult.is_movie || effectiveTopResult.type === 'album') {
            if (clickedPlay && (effectiveTopResult.songs || songs).length > 0) {
              const plSongs = effectiveTopResult.songs || songs;
              this.currentPlaylistName = effectiveTopResult.title;
              this.currentPlaylistSongs = plSongs;
              this.playTrackAtIndex(0);
            } else {
              this.loadAlbumIntoView(effectiveTopResult.id);
            }
          } else if (effectiveTopResult.type === 'playlist') {
            this.openOnlinePlaylist(effectiveTopResult.id, clickedPlay);
          } else if (effectiveTopResult.type === 'artist') {
            this.loadArtistIntoView(effectiveTopResult.id);
          } else if (effectiveTopResult.song) {
            this.currentPlaylistName = `Search: "${searchQ}"`;
            this.currentPlaylistSongs = songs;
            const songIdx = songs.findIndex(s => s.id === effectiveTopResult.song.id);
            this.playTrackAtIndex(songIdx >= 0 ? songIdx : 0);
          } else if (songs.length > 0) {
            this.currentPlaylistName = `Search: "${searchQ}"`;
            this.currentPlaylistSongs = songs;
            this.playTrackAtIndex(0);
          }
        };
      } else {
        this.searchTopResultWrapper.style.display = 'none';
      }

      // 2. Songs tracklist preview with query highlighting
      this.searchSongsSection.style.display = 'block';
      this.searchSongsHeading.innerText = is_offline ? 'Offline Songs' : 'Songs';
      const previewSongs = songs.slice(0, 5);
      this.btnSearchSeeAllSongs.style.display = songs.length > 5 ? 'block' : 'none';
      if (previewSongs.length > 0) {
        this.searchResultsList.innerHTML = previewSongs.map((s, idx) => this.renderSongRowHtml(s, idx, false, searchQ)).join('');
        this.attachTracklistEvents(this.searchResultsList, previewSongs, false);
      } else {
        this.searchResultsList.innerHTML = '<div style="padding: 16px; color: var(--text-subdued);">No matching songs found.</div>';
      }

      // 3. Artists
      if (artists.length > 0) {
        this.searchArtistsSection.style.display = 'block';
        this.searchArtistsGrid.innerHTML = artists.slice(0, 6).map(a => `
          <div class="artist-card" data-artist-id="${escapeHtml(a.id)}">
            <img class="artist-card-thumb" src="${escapeHtml(a.cover_url || 'icon.png')}" alt="${(a.name || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(a.name)}, 'Artist');">
            <div class="artist-card-name">${this.highlightMatch(a.name, searchQ)}</div>
            <div class="artist-card-label">Artist</div>
          </div>
        `).join('');

        this.searchArtistsGrid.querySelectorAll('.artist-card').forEach(card => {
          card.onclick = () => this.loadArtistIntoView(card.dataset.artistId);
        });
      } else {
        this.searchArtistsSection.style.display = 'none';
      }

      // 4. Albums
      if (albums.length > 0) {
        this.searchAlbumsSection.style.display = 'block';
        this.searchAlbumsGrid.innerHTML = albums.slice(0, 6).map(alb => `
          <div class="album-card" data-album-id="${escapeHtml(alb.id)}">
            <img class="album-card-thumb" src="${escapeHtml(alb.cover_url || 'icon.png')}" alt="${(alb.title || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(alb.title)}, ${jsAttrString(alb.subtitle || alb.artist)});">
            <div class="album-card-title">${this.highlightMatch(alb.title, searchQ)}</div>
            <div class="album-card-subtitle">${escapeHtml(alb.subtitle || alb.artist || 'Album')}</div>
          </div>
        `).join('');

        this.searchAlbumsGrid.querySelectorAll('.album-card').forEach(card => {
          card.onclick = () => this.loadAlbumIntoView(card.dataset.albumId);
        });
      } else {
        this.searchAlbumsSection.style.display = 'none';
      }

      // 5. Playlists
      if (playlists.length > 0) {
        this.searchPlaylistsSection.style.display = 'block';
        this.searchPlaylistsGrid.innerHTML = playlists.slice(0, 6).map(pl => `
          <div class="album-card" data-playlist-id="${escapeHtml(pl.id)}">
            <img class="playlist-card-thumb" src="${escapeHtml(pl.cover_url || 'icon.png')}" alt="${(pl.title || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(pl.title)}, 'Playlist');">
            <div class="playlist-card-title">${this.highlightMatch(pl.title, searchQ)}</div>
            <div class="playlist-card-subtitle">${escapeHtml(pl.subtitle || 'Playlist')}</div>
          </div>
        `).join('');

        this.searchPlaylistsGrid.querySelectorAll('.album-card').forEach(card => {
          card.onclick = () => this.openOnlinePlaylist(card.dataset.playlistId);
        });
      } else {
        this.searchPlaylistsSection.style.display = 'none';
      }

      // Load more / Infinite scroll visibility
      if (this.searchLoadMoreWrap) {
        const canLoadMore = false; // "See all" opens the full, scrollable list
        this.searchLoadMoreWrap.style.display = canLoadMore ? 'flex' : 'none';
        if (canLoadMore) {
          this.initSearchInfiniteScroll();
        } else if (this._searchInfiniteObserver) {
          this._searchInfiniteObserver.disconnect();
          this._searchInfiniteObserver = null;
        }
      }

    } else if (filter === 'songs') {
      this.searchTopResultWrapper.style.display = 'none';
      this.searchArtistsSection.style.display = 'none';
      this.searchAlbumsSection.style.display = 'none';
      this.searchPlaylistsSection.style.display = 'none';
      this.searchSongsSection.style.display = 'block';
      this.btnSearchSeeAllSongs.style.display = 'none';
      this.searchSongsHeading.innerText = is_offline ? `Offline Songs (${songs.length})` : `All Songs (${songs.length})`;

      this.currentPlaylistName = `Search: "${searchQ}"`;
      this.currentPlaylistSongs = songs;
      this.searchResultsList.innerHTML = songs.map((s, idx) => this.renderSongRowHtml(s, idx, false, searchQ)).join('');
      this.attachTracklistEvents(this.searchResultsList, songs, false);

      if (this.searchLoadMoreWrap) {
        this.searchLoadMoreWrap.style.display = this.searchHasMore ? 'flex' : 'none';
        if (this.searchHasMore) {
          this.initSearchInfiniteScroll();
        } else if (this._searchInfiniteObserver) {
          this._searchInfiniteObserver.disconnect();
          this._searchInfiniteObserver = null;
        }
      }
    } else if (filter === 'youtube') {
      this.searchTopResultWrapper.style.display = 'none';
      this.searchArtistsSection.style.display = 'none';
      this.searchAlbumsSection.style.display = 'none';
      this.searchPlaylistsSection.style.display = 'none';
      this.searchSongsSection.style.display = 'block';
      this.btnSearchSeeAllSongs.style.display = 'none';
      const ytList = this.currentSearchData.yt_songs || [];
      this.searchSongsHeading.innerText = `YouTube Music Tracks (${ytList.length})`;

      this.currentPlaylistName = `YouTube: "${searchQ}"`;
      this.currentPlaylistSongs = ytList;
      if (ytList.length > 0) {
        this.searchResultsList.innerHTML = ytList.map((s, idx) => this.renderSongRowHtml(s, idx, false, searchQ)).join('');
        this.attachTracklistEvents(this.searchResultsList, ytList, false);
      } else {
        this.searchResultsList.innerHTML = '<div style="padding: 16px; color: var(--text-subdued);">No YouTube Music tracks found.</div>';
      }
      if (this.searchLoadMoreWrap) {
        this.searchLoadMoreWrap.style.display = 'none';
      }
    } else if (filter === 'artists') {
      this.searchTopResultWrapper.style.display = 'none';
      this.searchSongsSection.style.display = 'none';
      this.searchAlbumsSection.style.display = 'none';
      this.searchPlaylistsSection.style.display = 'none';
      this.searchArtistsSection.style.display = 'block';

      this.searchArtistsGrid.innerHTML = artists.map(a => `
        <div class="artist-card" data-artist-id="${escapeHtml(a.id)}">
          <img class="artist-card-thumb" src="${escapeHtml(a.cover_url || 'icon.png')}" alt="${escapeHtml(a.name)}" loading="lazy" onerror="this.onerror=null; this.src='icon.png';">
          <div class="artist-card-name">${this.highlightMatch(a.name, searchQ)}</div>
          <div class="artist-card-label">Artist</div>
        </div>
      `).join('');

      this.searchArtistsGrid.querySelectorAll('.artist-card').forEach(card => {
        card.onclick = () => this.loadArtistIntoView(card.dataset.artistId);
      });
      if (this.searchLoadMoreWrap) {
        this.searchLoadMoreWrap.style.display = 'none';
      }
    } else if (filter === 'albums') {
      this.searchTopResultWrapper.style.display = 'none';
      this.searchSongsSection.style.display = 'none';
      this.searchArtistsSection.style.display = 'none';
      this.searchPlaylistsSection.style.display = 'none';
      this.searchAlbumsSection.style.display = 'block';

      this.searchAlbumsGrid.innerHTML = albums.map(alb => `
        <div class="album-card" data-album-id="${escapeHtml(alb.id)}">
          <img class="album-card-thumb" src="${escapeHtml(alb.cover_url || 'icon.png')}" alt="${escapeHtml(alb.title)}" loading="lazy" onerror="this.onerror=null; this.src='icon.png';">
          <div class="album-card-title">${this.highlightMatch(alb.title, searchQ)}</div>
          <div class="album-card-subtitle">${escapeHtml(alb.subtitle || alb.artist || 'Album')}</div>
        </div>
      `).join('');

      this.searchAlbumsGrid.querySelectorAll('.album-card').forEach(card => {
        card.onclick = () => this.loadAlbumIntoView(card.dataset.albumId);
      });
      if (this.searchLoadMoreWrap) {
        this.searchLoadMoreWrap.style.display = 'none';
      }
    } else if (filter === 'playlists') {
      this.searchTopResultWrapper.style.display = 'none';
      this.searchSongsSection.style.display = 'none';
      this.searchArtistsSection.style.display = 'none';
      this.searchAlbumsSection.style.display = 'none';
      this.searchPlaylistsSection.style.display = 'block';

      this.searchPlaylistsGrid.innerHTML = playlists.map(pl => `
        <div class="album-card" data-playlist-id="${escapeHtml(pl.id)}">
          <img class="playlist-card-thumb" src="${escapeHtml(pl.cover_url || 'icon.png')}" alt="${escapeHtml(pl.title)}" loading="lazy" onerror="this.onerror=null; this.src='icon.png';">
          <div class="playlist-card-title">${this.highlightMatch(pl.title, searchQ)}</div>
          <div class="playlist-card-subtitle">${escapeHtml(pl.subtitle || 'Playlist')}</div>
        </div>
      `).join('');

      this.searchPlaylistsGrid.querySelectorAll('.album-card').forEach(card => {
        card.onclick = () => this.openOnlinePlaylist(card.dataset.playlistId);
      });
      if (this.searchLoadMoreWrap) {
        this.searchLoadMoreWrap.style.display = 'none';
      }
    }
  }

  // ================= SPOTIFY SUITE: AUTOCOMPLETE & RECENT SEARCHES =================

  async performAutocomplete(query) {
    const q = (query || '').trim();
    if (q.length === 0) {
      if (this.searchAutocompletePanel) {
        this.searchAutocompletePanel.style.display = 'none';
        this.inputSearch?.setAttribute('aria-expanded', 'false');
      }
      return;
    }

    // Cancel in-flight autocomplete request
    if (this.autoAbortController) {
      this.autoAbortController.abort();
    }
    this.autoAbortController = new AbortController();
    this.autoSelectedIndex = -1;

    try {
      const prefLang = this.getPrimaryRecommendationLanguage();
      const prefParam = prefLang ? `&pref_lang=${encodeURIComponent(prefLang)}` : '';
      const langParam = `&lang=${encodeURIComponent(this.activeSearchLang || 'all')}`;
      const res = await fetch(`/api/online/search/autocomplete?q=${encodeURIComponent(q)}${langParam}${prefParam}`, {
        signal: this.autoAbortController.signal
      });
      if (!res.ok) return;
      const suggestions = await res.json();

      if (!this.inputSearch.value.trim() || suggestions.length === 0) {
        if (this.searchAutocompletePanel) {
          this.searchAutocompletePanel.style.display = 'none';
          this.inputSearch.setAttribute('aria-expanded', 'false');
        }
        return;
      }

      this.searchAutocompletePanel.style.display = 'block';
      this.inputSearch.setAttribute('aria-expanded', 'true');
      this.searchAutocompletePanel.innerHTML = suggestions.map((item, idx) => {
        const isArtist = item.type === 'artist';
        const hasThumb = !!item.cover_url;
        const highlightedTitle = this.highlightMatch(item.title, q);
        return `
          <div class="search-autocomplete-item" data-index="${idx}" data-type="${item.type}" data-id="${escapeHtml(item.id)}" data-title="${encodeURIComponent(item.title)}">
            ${hasThumb
            ? `<img class="search-autocomplete-thumb ${isArtist ? 'artist' : ''}" src="${escapeHtml(item.cover_url)}" alt="${(item.title || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(item.title)}, ${jsAttrString(item.subtitle)});">`
            : `<div class="search-autocomplete-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg></div>`}
            <div class="search-autocomplete-info">
              <div class="search-autocomplete-title">${highlightedTitle}</div>
              <div class="search-autocomplete-subtitle">${escapeHtml(item.subtitle || item.type)}</div>
            </div>
            <div class="search-autocomplete-arrow">↗</div>
          </div>
        `;
      }).join('');

      this.searchAutocompletePanel.querySelectorAll('.search-autocomplete-item').forEach(el => {
        el.onclick = () => {
          const type = el.dataset.type;
          const id = el.dataset.id;
          const title = decodeURIComponent(el.dataset.title);
          if (this.searchAutocompletePanel) {
            this.searchAutocompletePanel.style.display = 'none';
            this.inputSearch.setAttribute('aria-expanded', 'false');
          }

          if (type === 'artist') {
            this.loadArtistIntoView(id);
          } else if (type === 'album') {
            this.loadAlbumIntoView(id);
          } else {
            this.inputSearch.value = title;
            this.btnSearchClear.style.display = 'block';
            this.performSpotifySearch(title, 'all');
          }
        };
      });
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.warn('Autocomplete error', e);
      }
    }
  }

  renderRecentSearches() {
    if (!this.recentSearchesSection || !this.recentSearchesList) return;
    if (this.recentSearches.length === 0) {
      this.recentSearchesSection.style.display = 'none';
      return;
    }

    this.recentSearchesSection.style.display = 'block';
    this.recentSearchesList.innerHTML = this.recentSearches.slice(0, 10).map((item, idx) => {
      const isArtist = item.type === 'artist';
      const hasThumb = !!item.cover_url;
      return `
        <div class="recent-search-row" data-idx="${idx}">
          ${hasThumb
          ? `<img class="recent-search-thumb ${isArtist ? 'artist' : ''}" src="${escapeHtml(item.cover_url)}" alt="${(item.title || '').replace(/"/g, '&quot;')}" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(item.title)}, ${jsAttrString(item.subtitle)});">`
          : `<div class="search-autocomplete-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm4.2 14.2L11 13V7h1.5v5.2l4.5 2.7-.8 1.3z"/></svg></div>`}
          <div class="recent-search-info">
            <div class="recent-search-title">${escapeHtml(item.title)}</div>
            <div class="recent-search-subtitle">${escapeHtml(item.subtitle || 'Recent Search')}</div>
          </div>
          <button class="recent-search-remove-btn" title="Remove" aria-label="Remove">✕</button>
        </div>
      `;
    }).join('');

    this.recentSearchesList.querySelectorAll('.recent-search-row').forEach(row => {
      row.onclick = (e) => {
        const idx = parseInt(row.dataset.idx);
        const item = this.recentSearches[idx];
        if (!item) return;

        if (e.target.closest('.recent-search-remove-btn')) {
          e.stopPropagation();
          this.removeRecentSearch(idx);
          return;
        }

        if (item.type === 'artist' && item.id) {
          this.loadArtistIntoView(item.id);
        } else if (item.type === 'album' && item.id) {
          this.loadAlbumIntoView(item.id);
        } else if (item.type === 'song' && item.song) {
          this.currentPlaylistSongs = [item.song];
          this.playTrackAtIndex(0);
        } else {
          const q = item.query || item.title;
          this.inputSearch.value = q;
          this.btnSearchClear.style.display = 'block';
          this.performSpotifySearch(q, 'all');
        }
      };
    });
  }

  saveSearchQuery(q) {
    this.addToRecentSearches({ type: 'query', title: q, subtitle: 'Search query', query: q });
  }

  addToRecentSearches(item) {
    if (!item || !item.title) return;
    this.recentSearches = this.recentSearches.filter(i => (i.title || '').toLowerCase() !== item.title.toLowerCase());
    this.recentSearches.unshift(item);
    if (this.recentSearches.length > 20) this.recentSearches.pop();
    this.storageSet('musiqora_recent_searches', this.recentSearches);
    // Sync with cloud user library if authenticated
    if (this.currentUser && this.getAuthToken()) {
      this.handleCloudSync(false);
    }
  }

  removeRecentSearch(index) {
    if (index >= 0 && index < this.recentSearches.length) {
      this.recentSearches.splice(index, 1);
      localStorage.setItem('musiqora_recent_searches', JSON.stringify(this.recentSearches));
      this.renderRecentSearches();
    }
  }

  clearRecentSearches() {
    this.recentSearches = [];
    localStorage.removeItem('musiqora_recent_searches');
    if (this.recentSearchesSection) {
      this.recentSearchesSection.style.display = 'none';
    }
    this.showToast('Recent searches cleared');
  }

  // ================= SPOTIFY SUITE: ARTIST & ALBUM DETAIL LOADERS =================

  async loadArtistIntoView(artistId) {
    if (!artistId) return;
    try {
      this.showToast('Loading artist profile...');
      const res = await fetch(`/api/online/artist/${artistId}`);
      if (!res.ok) throw new Error('Artist fetch failed');
      const data = await res.json();

      this.currentPlaylistName = data.name;
      this.currentCustomPlaylistId = null;
      this.currentPlaylistSongs = data.top_songs || [];
      if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

      this.heroArt.src = data.cover_url || 'icon.png';
      this.heroArt.style.borderRadius = '50%'; // Circular artist avatar
      this.heroTitle.innerText = data.name;
      const count = data.follower_count ? `${Number(data.follower_count).toLocaleString()} monthly listeners` : `${this.currentPlaylistSongs.length} top tracks`;
      this.heroStats.innerText = `Verified Artist • ${count}`;
      this.extractAndApplyAmbientTheme(data.cover_url);

      this.renderPlaylistTracklist(this.currentPlaylistSongs);

      // Render Discography / Albums if available
      if (this.artistDiscographySection && this.artistAlbumsGrid) {
        if (data.top_albums && data.top_albums.length > 0) {
          this.artistDiscographySection.style.display = 'block';
          this.artistAlbumsGrid.innerHTML = data.top_albums.map(alb => `
            <div class="shelf-card" data-album-id="${escapeHtml(alb.id)}">
              <div class="shelf-card-cover-wrap">
                <img class="shelf-card-img" src="${escapeHtml(alb.cover_url || 'icon.png')}" alt="${escapeHtml(alb.title)}" loading="lazy">
                <button class="card-floating-play" title="Play">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                </button>
              </div>
              <div class="shelf-card-name">${escapeHtml(alb.title)}</div>
              <div class="shelf-card-desc">${alb.year ? alb.year + ' • Album' : 'Album'}</div>
            </div>
          `).join('');

          this.artistAlbumsGrid.querySelectorAll('.shelf-card').forEach(card => {
            card.onclick = () => {
              const id = card.dataset.albumId;
              if (id) this.loadAlbumIntoView(id);
            };
          });
        } else {
          this.artistDiscographySection.style.display = 'none';
        }
      }

      this.switchTab('playlist');

      this.addToRecentSearches({
        type: 'artist',
        id: data.id,
        title: data.name,
        subtitle: 'Artist',
        cover_url: data.cover_url
      });
    } catch (e) {
      console.warn('Artist load error', e);
      this.showToast('Failed to load artist');
    }
  }

  async loadAlbumIntoView(albumId) {
    if (!albumId) return;
    try {
      this.showToast('Loading album...');
      const res = await fetch(`/api/online/album/${albumId}`);
      if (!res.ok) throw new Error('Album fetch failed');
      const data = await res.json();

      this.currentPlaylistName = data.title;
      this.currentCustomPlaylistId = null;
      this.currentOnlinePlaylistId = null;
      this.currentAlbumId = data.id || albumId;
      this.currentPlaylistSongs = data.songs || [];
      if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

      this.heroArt.src = data.cover_url || 'icon.png';
      this.heroArt.style.borderRadius = '12px'; // Standard squircle for albums
      this.heroTitle.innerText = data.title;
      const albumParts = [];
      if (data.artist && data.artist.trim()) {
        albumParts.push(data.artist.trim());
      } else {
        albumParts.push('Album');
      }
      if (data.year && String(data.year).trim()) {
        albumParts.push(String(data.year).trim());
      }
      const albumSongCount = this.currentPlaylistSongs.length;
      albumParts.push(`${albumSongCount} ${albumSongCount === 1 ? 'song' : 'songs'}`);
      this.heroStats.innerText = albumParts.join(' • ');
      this.extractAndApplyAmbientTheme(data.cover_url);

      this.recordPlaylistInteraction({
        id: this.currentAlbumId,
        type: 'album',
        title: data.title,
        cover_url: data.cover_url || 'icon.png',
        subtitle: `Album • ${data.artist || ''}`
      }, false);

      if (this.artistDiscographySection) {
        this.artistDiscographySection.style.display = 'none';
      }

      this.renderPlaylistTracklist(this.currentPlaylistSongs);
      this.switchTab('playlist');

      this.addToRecentSearches({
        type: 'album',
        id: data.id,
        title: data.title,
        subtitle: `Album • ${data.year || ''}`,
        cover_url: data.cover_url
      });
    } catch (e) {
      console.warn('Album load error', e);
      this.showToast('Failed to load album');
    }
  }

  // ================= PLAYBACK CONTROLS =================

  getTargetVolume() {
    const base = (this.volume !== undefined && this.volume > 0) ? this.volume : 1.0;
    if (this.isMuted) return 0;
    return base;
  }

  savePlaybackState() {
    if (!this.currentTrack) return;
    try {
      // Save the part of the list around the current song (long playlists exceed the limit)
      const start = Math.max(0, this.currentIndex - 10);
      const songs = this.playingList().slice(start, start + 50);
      const state = {
        track: this.currentTrack,
        playlistName: this.currentPlaylistName,
        songs,
        index: this.currentIndex - start,
        currentTime: Math.floor(this.shownAudio()?.currentTime || 0),
        duration: Math.floor(this.shownAudio()?.duration || 0),
        isShuffle: this.isShuffle,
        repeatMode: this.repeatMode,
        upNextQueue: this.upNextQueue || [],
        timestamp: Date.now()
      };
      localStorage.setItem('musiqora_saved_playback_state', JSON.stringify(state));
    } catch (e) { }
  }

  restorePlaybackState() {
    try {
      const raw = localStorage.getItem('musiqora_saved_playback_state');
      if (!raw) return;
      const state = JSON.parse(raw);
      if (!state || !state.track) return;

      this.currentTrack = state.track;
      if (state.songs && state.songs.length > 0) {
        this.currentPlaylistSongs = state.songs;
      } else {
        this.currentPlaylistSongs = [state.track];
      }
      this._playingSongs = this.currentPlaylistSongs;
      this.currentIndex = state.index || 0;
      this.currentPlaylistName = state.playlistName || 'Musiqora';
      // Default to strict in-order sequential playback
      this.isShuffle = false;
      this.repeatMode = state.repeatMode || 0;
      this.upNextQueue = state.upNextQueue || [];
      this.updateShuffleUI();
      if (this.sheetRepeatBtn) {
        this.sheetRepeatBtn.classList.toggle('active', this.repeatMode > 0);
        this.sheetRepeatBtn.classList.toggle('repeat-one', this.repeatMode === 2);
      }
      this.updateLoopButtonUI();

      // Update UI displays
      this.updateTrackInfoUI(state.track);
      this.updatePlayStateUI(false);

      const cur = state.currentTime || 0;
      let dur = state.duration || 0;
      if (!dur || dur <= 0) {
        dur = this.getTrackDurationSeconds(state.track);
      }
      const pct = dur > 0 ? (cur / dur) * 100 : 0;

      this.scrubSlider.value = pct;
      this.scrubSlider.style.setProperty('--progress', pct + '%');
      this.miniProgressLine.style.width = pct + '%';
      this.timeCurrent.innerText = this.formatTime(cur);
      this.timeDuration.innerText = dur > 0 ? this.formatTime(dur) : (this.formatTrackDuration(state.track) || '0:00');

      const playUrl = state.track.stream_url;
      if (playUrl) {
        this.audio.src = playUrl;
        this.audio.currentTime = cur;
      }
    } catch (e) {
      console.warn('Playback state restore error', e);
    }
  }

  playTrack(track) {
    if (!track) return;
    this.currentPlaylistSongs = this.playingList().slice();
    const existingIndex = this.currentPlaylistSongs.findIndex(s => s && s.id === track.id);
    if (existingIndex !== -1) {
      this.currentPlaylistSongs[existingIndex] = { ...this.currentPlaylistSongs[existingIndex], ...track };
      this.playTrackAtIndex(existingIndex);
    } else {
      this.currentPlaylistSongs.unshift(track);
      this.playTrackAtIndex(0);
    }
  }

  playTrackAtIndex(index) {
    this._fallbackTriedFor = null;
    if (index < 0 || index >= this.currentPlaylistSongs.length) return;
    if (this.currentPlaylistSongs !== this._playingSongs) {
      // Play from our own copy: queueing, removing or reordering songs while playing must not
      // edit the user's saved playlist or shift the rows on screen.
      this._playingSongs = this.currentPlaylistSongs = this.currentPlaylistSongs.slice();
    }
    this.currentIndex = index;
    const track = this.currentPlaylistSongs[index];
    this.currentTrack = track;
    this.isScrubbing = false;

    // Check if downloaded offline copy exists
    const downloadedCopy = this.downloadedTracksMap.get(track.id);
    let playUrl = track.stream_url;

    if (downloadedCopy && downloadedCopy.offline_stream_url) {
      playUrl = downloadedCopy.offline_stream_url;
      if (this.playerAudioSource) this.playerAudioSource.innerText = 'Offline Storage';
    } else {
      if (this.playerAudioSource) this.playerAudioSource.innerText = '320 kbps Stream';
    }

    this.scrubSlider.value = 0;
    this.scrubSlider.style.setProperty('--progress', '0%');
    this.miniProgressLine.style.width = '0%';
    this.timeCurrent.innerText = '0:00';
    const initialDurStr = this.formatTrackDuration(track);
    this.timeDuration.innerText = initialDurStr || '0:00';

    // Cancel any in-flight crossfade
    if (this.crossfadeTimer) {
      clearInterval(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }
    this.isCrossfading = false;

    // Hard stop and reset secondary audio element immediately to prevent dual playback
    if (this.secondaryAudio) {
      try {
        this.secondaryAudio.pause();
        this.secondaryAudio.currentTime = 0;
        this.secondaryAudio.removeAttribute('src');
        this.secondaryAudio.load();
      } catch (e) { }
    }

    this.stopStallWatch();
    this.prebufferedTrackId = null;
    this.isPlaying = true;
    if (playUrl) {
      // Hard stop primary audio before loading new track to guarantee 0 ms overlap
      try {
        this.audio.pause();
        this.audio.currentTime = 0;
      } catch (e) { }
      this.audio.src = playUrl;
      this.audio.volume = this.getTargetVolume();
      this.audio.muted = false;
      this.audio.play().catch(e => console.warn('Play error:', e));
    } else {
      // No link yet: silence the old song (without a "pause", nobody paused) and look for this one
      this.audio.removeAttribute('src');
      this.audio.load();
      this.attemptUniversalFallback(track, this.audio);
    }
    this.updatePlayStateUI(true);
    this.updateLoadingUI();

    this.updateTrackInfoUI(track);
    this.updateActiveSongRows(track.id);
    this.fetchLyrics(track);

    // Sync room if user is host/DJ in an active room
    // (a song without a link is sent when its link is found)
    if (playUrl && window.musicRooms && window.musicRooms.activeRoom && window.musicRooms.canControlPlayback()) {
      window.musicRooms.syncTrackFromPlayer(track);
    }
    this.updateMediaSession(track);
    this.addToRecentlyPlayed(track);
    this.trackPlayStartTime = Date.now();
    this.trackPlaybackLogged = false;

    this.prebufferedTrackId = null;
    if (this.isPrebufferingEnabled) {
      setTimeout(() => this.prebufferNextTrack(), 3500);
    }

    // Track playlist / collection playback (Spotify shortcuts)
    if (this.currentPlaylistName === 'Liked Songs') {
      this.recordPlaylistInteraction({
        id: 'liked-songs',
        type: 'liked',
        title: 'Liked Songs'
      }, true);
    } else if (this.currentCustomPlaylistId) {
      const pl = (this.customPlaylists || []).find(p => p.id === this.currentCustomPlaylistId);
      if (pl) {
        this.recordPlaylistInteraction({
          id: pl.id,
          type: 'custom',
          title: pl.name,
          cover_url: pl.cover_url || (pl.songs && pl.songs[0] ? pl.songs[0].cover_url : 'icon.png'),
          subtitle: `${(pl.songs || []).length} songs`
        }, true);
      }
    } else if (this.currentOnlinePlaylistId) {
      this.recordPlaylistInteraction({
        id: this.currentOnlinePlaylistId,
        type: 'online',
        title: this.currentPlaylistName || 'Playlist',
        cover_url: this.heroArt ? this.heroArt.src : 'icon.png'
      }, true);
    } else if (this.currentAlbumId) {
      this.recordPlaylistInteraction({
        id: this.currentAlbumId,
        type: 'album',
        title: this.currentPlaylistName || 'Album',
        cover_url: this.heroArt ? this.heroArt.src : 'icon.png'
      }, true);
    }

    this.savePlaybackState();
  }

  updateTrackInfoUI(track) {
    const isDownloaded = this.downloadedTracksMap.has(track.id);
    const isLiked = this.likedSongs.has(track.id);

    const coverUrl = this.getTrackCover(track);

    // Mini Player
    delete this.miniThumb.dataset.fallbackTried;
    this.miniThumb.src = coverUrl;
    this.miniThumb.onerror = () => {
      if (!this.miniThumb.dataset.fallbackTried && (track.title || track.artist)) {
        this.miniThumb.dataset.fallbackTried = '1';
        this.miniThumb.src = `/api/cover/resolve?title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}`;
      } else {
        this.miniThumb.src = 'icon.png';
      }
    };
    this.miniTitle.innerText = track.title;
    this.miniArtist.innerText = track.artist;
    this.miniPlayer.classList.add('visible');
    window.musiqoraMotion?.trackChanged(track);

    // Update mini player download state
    this.miniDownloadBtn.classList.toggle('downloaded', isDownloaded);

    // Now Playing Sheet: Instant cover with dynamic Hero & Heroine cinematic still resolution
    delete this.sheetArtwork.dataset.fallbackTried;
    this.sheetArtwork.src = coverUrl;
    this.sheetArtworkGlow.style.backgroundImage = `url("${coverUrl}")`;

    const apiBase = this.getServerBaseUrl();
    const cleanTitle = (track.title || '').trim();
    const cleanArtist = (track.artist || '').trim();
    const cleanAlbum = (track.album || '').trim();
    const wallpaperEndpoint = `${apiBase}/api/wallpaper/resolve?title=${encodeURIComponent(cleanTitle)}&artist=${encodeURIComponent(cleanArtist)}&album=${encodeURIComponent(cleanAlbum)}`;

    const currentTrackId = track.id || track.title;
    const heroImg = new Image();
    heroImg.onload = () => {
      const activeId = this.currentTrack ? (this.currentTrack.id || this.currentTrack.title) : null;
      if (activeId === currentTrackId) {
        this.sheetArtwork.style.opacity = '0.5';
        setTimeout(() => {
          this.sheetArtwork.src = wallpaperEndpoint;
          this.sheetArtworkGlow.style.backgroundImage = `url("${wallpaperEndpoint}")`;
          this.sheetArtwork.style.opacity = '1';
        }, 120);
      }
    };
    heroImg.src = wallpaperEndpoint;

    this.sheetArtwork.onerror = () => {
      if (!this.sheetArtwork.dataset.fallbackTried && (track.title || track.artist)) {
        this.sheetArtwork.dataset.fallbackTried = '1';
        this.sheetArtwork.src = `${apiBase}/api/cover/resolve?title=${encodeURIComponent(cleanTitle)}&artist=${encodeURIComponent(cleanArtist)}`;
      } else {
        this.sheetArtwork.src = 'icon.png';
      }
    };
    this.sheetTitle.innerText = track.title;
    this.sheetArtist.innerText = track.artist;
    const cardTitle = document.getElementById('sheet-title-card');
    if (cardTitle) cardTitle.innerText = track.title || 'Musiqora';
    const cardArtist = document.getElementById('sheet-artist-card');
    if (cardArtist) {
      cardArtist.innerText = track.artist || 'Unknown artist';
    }
    this.sheetPlaylistName.innerText = this.currentPlaylistName;
    const headerTitle = document.getElementById('sheet-header-title');
    if (headerTitle) {
      headerTitle.innerText = track.title || 'Musiqora';
    }
    const headerSub = document.getElementById('sheet-header-subtitle');
    if (headerSub) {
      const cleanArtist = (track.artist || 'Musiqora').split(',')[0].split('&')[0].trim();
      headerSub.innerText = cleanArtist;
    }
    this.renderRadialTrackArc();
    this.sheetDownloadBtn.classList.toggle('downloaded', isDownloaded);

    // Duration Display at end of timeline
    const activeDur = this.getActiveDuration();
    if (activeDur > 0 && this.audio && this.audio.duration && !isNaN(this.audio.duration)) {
      this.timeDuration.innerText = this.formatTime(activeDur);
    } else {
      this.timeDuration.innerText = this.formatTrackDuration(track) || '0:00';
    }

    // Adaptive Ambient Theming
    this.extractAndApplyAmbientTheme(coverUrl);

    // Live In-Sheet Lyrics Preview Reset
    if (this.lyricsPrevCurr) this.lyricsPrevCurr.innerText = 'Tap to open lyrics';
    if (this.lyricsPrevNext) this.lyricsPrevNext.innerText = '';

    // Like States
    this.miniLikeBtn?.classList.toggle('active', isLiked);
    this.miniLikeBtn?.classList.toggle('liked', isLiked);
    this.sheetLikeBtn?.classList.toggle('active', isLiked);
    this.sheetLikeBtn?.classList.toggle('liked', isLiked);

    // An open queue follows the song
    const refreshQueue = () => {
      if (!this.modalQueue?.classList.contains('active')) return;
      if (this.queueList.querySelector('.touch-dragging, .dragging, .swiping')) setTimeout(refreshQueue, 300); // wait for the finger
      else this.renderQueueModal();
    };
    setTimeout(refreshQueue, 0);

    this.updateCarModeUI();

    // Dynamic Island & AndroidBridge Sync
    this.updateDynamicIslandUI();
    if (window.AndroidBridge?.updatePlaybackState) {
      window.AndroidBridge.updatePlaybackState(
        this.isPlaying,
        track.title || '',
        track.artist || '',
        coverUrl || ''
      );
    }
  }

  updateActiveSongRows(songId) {
    const activeTrack = this.currentTrack;
    const curId = songId || activeTrack?.id;
    const curIdx = this.currentIndex;

    // 1. Strictly remove active and paused from ALL rows across the entire DOM
    document.querySelectorAll('.song-row, .track-row').forEach(row => {
      row.classList.remove('active', 'paused');
    });

    if (!curId) return;

    // 2. Locate strictly at most ONE row to be marked active across the entire application
    let singleSelectedRow = null;

    // A. Check playlist tracklist first
    if (this.playlistTracklist) {
      const playlistRows = this.playlistTracklist.querySelectorAll('.song-row');
      if (playlistRows.length > 0) {
        if (curIdx !== undefined && curIdx >= 0 && curIdx < playlistRows.length) {
          const rowAtIdx = playlistRows[curIdx];
          if (rowAtIdx && rowAtIdx.dataset.id === curId) {
            singleSelectedRow = rowAtIdx;
          }
        }
        if (!singleSelectedRow) {
          for (const row of playlistRows) {
            if (row.dataset.id === curId) {
              singleSelectedRow = row;
              break;
            }
          }
        }
      }
    }

    // B. If not in playlist tracklist, check secondary lists (Search results, Library, Local, Storage)
    if (!singleSelectedRow) {
      const secondaryRows = document.querySelectorAll(
        '#search-results-list .song-row, #library-tracks-list .song-row, #local-tracks-list .song-row, #storage-tracks-list .song-row'
      );
      for (const row of secondaryRows) {
        if (row.dataset.id === curId) {
          singleSelectedRow = row;
          break; // Stop immediately at 1 row!
        }
      }
    }

    // C. Activate EXCLUSIVELY this single row
    if (singleSelectedRow) {
      singleSelectedRow.classList.add('active');
      singleSelectedRow.classList.toggle('paused', !this.isPlaying);
    }
  }

  updatePlayStateUI(isPlaying) {
    window.musiqoraMotion?.playStateChanged(isPlaying);
    const playSvg = '<path d="M8 5v14l11-7z"/>';
    const pauseSvg = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';

    this.miniPlayIcon.innerHTML = isPlaying ? pauseSvg : playSvg;
    this.sheetPlayIcon.innerHTML = isPlaying ? pauseSvg : playSvg;
    const discWrap = document.getElementById('sheet-disc-wrap');
    if (discWrap) {
      discWrap.classList.toggle('playing', isPlaying);
      discWrap.classList.toggle('paused', !isPlaying);
    }
    this.queueList?.querySelector('.queue-now-playing-card')?.classList.toggle('is-playing', isPlaying);
    if (this.nowPlayingSheet) {
      this.nowPlayingSheet.classList.toggle('is-playing', isPlaying);
    }
    const waveContainer = document.getElementById('waveform-container');
    if (waveContainer) {
      waveContainer.classList.toggle('playing', isPlaying);
    }
    if (this.heroPlayIcon) this.heroPlayIcon.innerHTML = isPlaying ? pauseSvg : playSvg;
    if (this.lyricsMiniPlayIcon) this.lyricsMiniPlayIcon.innerHTML = isPlaying ? pauseSvg : playSvg;

    document.querySelectorAll('.song-row.active, .track-row.active').forEach(row => {
      row.classList.toggle('paused', !isPlaying);
    });

    if (this.islandSoundwave) {
      this.islandSoundwave.classList.toggle('playing', isPlaying);
    }
    if (this.islandPlayIcon) {
      this.islandPlayIcon.innerHTML = isPlaying ? pauseSvg : playSvg;
    }

    if (window.AndroidBridge?.updatePlaybackState && this.currentTrack) {
      window.AndroidBridge.updatePlaybackState(
        isPlaying,
        this.currentTrack.title || '',
        this.currentTrack.artist || '',
        this.getTrackCover(this.currentTrack) || ''
      );
    }

    // Update active playing state & soundwaves in shortcuts grid
    const quickGrid = document.getElementById('quick-playlists-grid');
    if (quickGrid) {
      const shortcuts = this.getQuickShortcuts();
      quickGrid.querySelectorAll('.quick-card').forEach((card, idx) => {
        const item = shortcuts[idx];
        if (item) {
          const isCardPlaying = isPlaying && this.isShortcutPlaying(item);
          card.classList.toggle('is-playing-card', isCardPlaying);
          const eqEl = card.querySelector('.quick-playing-eq');
          if (isCardPlaying && !eqEl) {
            const subEl = card.querySelector('.quick-card-sub');
            if (subEl) subEl.insertAdjacentHTML('afterbegin', '<span class="quick-playing-eq"><span></span><span></span><span></span></span>');
          } else if (!isCardPlaying && eqEl) {
            eqEl.remove();
          }
        }
      });
    }
  }

  togglePlayPause() {
    this.triggerHaptic(20);
    if (!this.currentTrack) {
      if (this.currentPlaylistSongs && this.currentPlaylistSongs.length > 0) {
        this.playTrackAtIndex(0);
      }
      return;
    }
    // True 1-click toggle based on actual audio playback state
    // (in a crossfade the old song may have ended already while the new one plays)
    if (this.audio && (!this.audio.paused || (this.isPlaying && (this.isCrossfading || this._findingSong === this.currentTrack)))) {
      this.pauseAudio();
    } else {
      this.playAudio();
    }
  }

  play() {
    this.playAudio();
  }

  pause() {
    this.pauseAudio();
  }

  playAudio() {
    if (!this.currentTrack) {
      if (this.currentPlaylistSongs && this.currentPlaylistSongs.length > 0) {
        this.playTrackAtIndex(0);
      }
      return;
    }

    this.isPlaying = true;
    this.updatePlayStateUI(true);

    if (window.musicRooms && window.musicRooms.activeRoom && window.musicRooms.canControlPlayback()) {
      const curMs = Math.round((this.audio?.currentTime || 0) * 1000);
      window.musicRooms.sendPlaybackSync(curMs, true);
    }

    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => { });
    }
    if (this.audio) {
      this.audio.muted = false;
      this.audio.volume = this.getTargetVolume();

      // Ensure audio src is present
      if (!this.audio.src || this.audio.src === '' || this.audio.src === window.location.href) {
        if (this.currentTrack.stream_url) {
          this.audio.src = this.currentTrack.stream_url;
        } else {
          this.attemptUniversalFallback(this.currentTrack, this.audio);
          return;
        }
      }

      const p = this.audio.play();
      if (p !== undefined) {
        p.catch(err => {
          console.warn('Playback play() caught:', err);
          if (err && err.name === 'AbortError') {
            // Rapid tap abort is benign; keep playing state
            return;
          }
          // If connection timed out while paused, reload stream at current timestamp
          if (this.currentTrack.stream_url && (this.audio.error || this.audio.readyState === 0)) {
            const curTime = this.audio.currentTime || 0;
            this.audio.src = this.currentTrack.stream_url;
            if (curTime > 0) {
              try { this.audio.currentTime = curTime; } catch (e) { }
            }
            this.audio.play().catch(() => {
              this.isPlaying = false;
              this.updatePlayStateUI(false);
            });
          } else {
            this.isPlaying = false;
            this.updatePlayStateUI(false);
          }
        });
      }
    }
  }

  pauseAudio() {
    // Paused mid-crossfade: the screen already shows the new song, so that is the one to keep
    if (this.isCrossfading && this.crossfadeTimer) this.finishCrossfade();
    this.isPlaying = false;
    this.updatePlayStateUI(false);
    this.updateLoadingUI();
    if (window.musicRooms && window.musicRooms.activeRoom && window.musicRooms.canControlPlayback()) {
      const curMs = Math.round((this.audio?.currentTime || 0) * 1000);
      window.musicRooms.sendPlaybackSync(curMs, false);
    }
    if (this.audio) {
      try { this.audio.pause(); } catch (e) { }
    }
    if (this.secondaryAudio) {
      try { this.secondaryAudio.pause(); } catch (e) { }
    }
  }

  setAudioVolume(vol) {
    const v = Math.max(0, Math.min(1, parseFloat(vol)));
    const targetVol = isNaN(v) ? 1 : v;
    this.volume = targetVol; // kept for the next songs too
    this.isMuted = targetVol === 0;
    if (this.audio) {
      this.audio.volume = targetVol;
    }
    if (this.secondaryAudio && !this.isCrossfading) {
      this.secondaryAudio.volume = targetVol;
    }
    this.updateVolumeUI(targetVol);
  }

  seekToTime(seconds) {
    const dur = this.getActiveDuration();
    if (this.audio && dur > 0) {
      const s = Math.max(0, Math.min(dur, parseFloat(seconds)));
      this.seekAudio(s);
      const pct = (s / dur) * 100;
      this.scrubSlider.value = pct;
      this.scrubSlider.style.setProperty('--progress', pct + '%');
      this.miniProgressLine.style.width = pct + '%';
      this.timeCurrent.innerText = this.formatTime(s);
      this.timeDuration.innerText = this.formatTime(dur);
      this.updateRadialScrubber(s / dur);
    }
  }

  // ================= DUAL-DECK AUDIO ENGINE: CROSSFADE & GAPLESS PRE-BUFFERING =================

  updateCrossfadeUI() {
    if (this.valCrossfade) {
      this.valCrossfade.innerText = this.crossfadeSeconds === 0 ? 'Off' : `${this.crossfadeSeconds}s`;
    }
    if (this.sliderCrossfade) {
      this.sliderCrossfade.value = this.crossfadeSeconds;
      const pct = (this.crossfadeSeconds / 12) * 100;
      this.sliderCrossfade.style.setProperty('--progress', `${pct}%`);
    }
  }

  // Opening another playlist replaces currentPlaylistSongs. Playback carries on with the
  // list the current song came from, which is kept here (see playTrackAtIndex).
  playingList() {
    return (this.currentTrack && this._playingSongs) || this.currentPlaylistSongs || [];
  }

  // Call before changing or stepping through the list that is playing.
  usePlayingList() {
    this.currentPlaylistSongs = this.playingList();
  }

  // Index in playingList() of the song that follows, ignoring the "Up next" queue. -1: none.
  getNextTrackIndex() {
    const list = this.playingList();
    if (list.length <= 1) return -1;
    if (this.isShuffle) {
      // Keep the pick until the song changes, so the song pre-loaded is the one that plays.
      const pick = this._shufflePick;
      if (pick && pick.list === list && pick.length === list.length && pick.from === this.currentIndex) return pick.idx;
      // Every song once before any song comes again
      if (this._shuffleHeard?.list !== list) this._shuffleHeard = { list, ids: new Set() };
      const heard = this._shuffleHeard.ids;
      heard.add(this.currentTrack?.id);
      const others = list.map((_, i) => i).filter(i => i !== this.currentIndex);
      let choice = others.filter(i => !heard.has(list[i]?.id));
      if (!choice.length) {
        heard.clear();
        choice = others;
      }
      const idx = choice[Math.floor(Math.random() * choice.length)];
      this._shufflePick = { list, length: list.length, from: this.currentIndex, idx };
      return idx;
    }
    if (this.currentIndex >= list.length - 1) return this.repeatMode === 1 ? 0 : -1;
    return this.currentIndex + 1;
  }

  // The song that will follow by itself. null: this one repeats, or the list ends.
  // Hidden songs and blocked artists: take them out of what is playing and what is on screen.
  dropSongs(isUnwanted) {
    const playing = this.playingList();
    const current = playing[this.currentIndex];
    this._playingSongs = this.currentPlaylistSongs = playing.filter(t => t === current || !isUnwanted(t));
    if (this._shuffleHeard?.list === playing) this._shuffleHeard.list = this._playingSongs;
    if (current) this.currentIndex = this.currentPlaylistSongs.indexOf(current);
    this.upNextQueue = (this.upNextQueue || []).filter(t => !isUnwanted(t));
    this.updateQueueBadge();
    if (this._viewedSongs) this.renderPlaylistTracklist(this._viewedSongs.filter(t => !isUnwanted(t)));
  }

  peekNextTrack() {
    if (this.repeatMode === 2) return null;
    if (this.upNextQueue && this.upNextQueue.length > 0) return this.upNextQueue[0];
    return this.playingList()[this.getNextTrackIndex()] || null;
  }

  prebufferNextTrack() {
    if (!this.isPrebufferingEnabled || this.isCrossfading || !this.secondaryAudio) return;
    if (window.musicRooms && window.musicRooms.activeRoom) return;
    const nextTrack = this.peekNextTrack();
    if (!nextTrack || nextTrack.id === this.prebufferedTrackId) return;

    let nextUrl = nextTrack.stream_url;
    const downloadedCopy = this.downloadedTracksMap.get(nextTrack.id);
    if (downloadedCopy && downloadedCopy.offline_stream_url) {
      nextUrl = downloadedCopy.offline_stream_url;
    }

    if (!nextUrl) return;

    this.prebufferedTrackId = nextTrack.id;
    this.secondaryAudio.src = nextUrl;
    this.secondaryAudio.preload = 'auto';
    this.secondaryAudio.volume = 0;
    this.secondaryAudio.load();
    console.log('[Musiqora Pre-buffer] Preloading upcoming track:', nextTrack.title);
  }

  startCrossfadeToNext() {
    if (window.musicRooms && window.musicRooms.activeRoom) return;
    if (this.isCrossfading || !this.secondaryAudio) return;
    const nextTrack = this.peekNextTrack();
    if (!nextTrack) return;

    this.isCrossfading = true;
    const fadeDurationMs = Math.max(1000, this.crossfadeSeconds * 1000);
    const startTime = Date.now();
    const targetVol = this.getTargetVolume();

    let nextUrl = nextTrack.stream_url;
    const downloadedCopy = this.downloadedTracksMap.get(nextTrack.id);
    if (downloadedCopy && downloadedCopy.offline_stream_url) {
      nextUrl = downloadedCopy.offline_stream_url;
    }

    if (!nextUrl) {
      this.isCrossfading = false;
      return;
    }

    if (this.secondaryAudio.src !== nextUrl) {
      this.secondaryAudio.src = nextUrl;
      this.secondaryAudio.load();
    }
    this.secondaryAudio.currentTime = 0;
    this.secondaryAudio.volume = 0;
    if (this.secondaryGainNode && this.audioCtx) {
      this.secondaryGainNode.gain.setValueAtTime(0, this.audioCtx.currentTime);
    }
    this.secondaryAudio.play().catch(e => console.warn('Crossfade secondary play error:', e));

    // Smoothly update track info & ambient aura to incoming song
    this.usePlayingList();
    if (this.upNextQueue && this.upNextQueue[0] === nextTrack) {
      this.upNextQueue.shift();
      this.currentPlaylistSongs.splice(this.currentIndex + 1, 0, nextTrack);
      this.currentIndex += 1;
      this.updateQueueBadge();
    } else {
      this.currentIndex = this.getNextTrackIndex();
    }
    this.trackPlayStartTime = Date.now();
    this.trackPlaybackLogged = false;
    this.currentTrack = nextTrack;
    this.updateTrackInfoUI(nextTrack);
    this.updateActiveSongRows(nextTrack.id);
    this.fetchLyrics(nextTrack);
    this.updateMediaSession(nextTrack);
    this.addToRecentlyPlayed(nextTrack);

    if (this.crossfadeTimer) clearInterval(this.crossfadeTimer);

    this.crossfadeTimer = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const progress = Math.min(1.0, elapsed / fadeDurationMs);

      // Smooth equal-power crossfade curve
      const outVol = Math.max(0, targetVol * Math.cos(progress * 0.5 * Math.PI));
      const inVol = Math.min(targetVol, targetVol * Math.sin(progress * 0.5 * Math.PI));

      try { this.audio.volume = outVol; } catch (e) { }
      try { this.secondaryAudio.volume = inVol; } catch (e) { }
      if (this.primaryGainNode && this.secondaryGainNode && this.audioCtx) {
        const gScale = targetVol > 0 ? (1.0 / targetVol) : 1.0;
        this.primaryGainNode.gain.setValueAtTime(outVol * gScale, this.audioCtx.currentTime);
        this.secondaryGainNode.gain.setValueAtTime(inVol * gScale, this.audioCtx.currentTime);
      }

      if (progress >= 1.0) {
        this.finishCrossfade(targetVol);
      }
    }, 40);
  }

  /** Makes the incoming song the main player. */
  finishCrossfade(targetVol = this.getTargetVolume()) {
    clearInterval(this.crossfadeTimer);
    this.crossfadeTimer = null;
    try {
      this.audio.pause();
      this.audio.currentTime = 0;
      this.audio.volume = targetVol;
    } catch (e) { }
    try {
      this.secondaryAudio.volume = targetVol;
    } catch (e) { }
    if (this.primaryGainNode && this.secondaryGainNode && this.audioCtx) {
      this.primaryGainNode.gain.setValueAtTime(1.0, this.audioCtx.currentTime);
      this.secondaryGainNode.gain.setValueAtTime(1.0, this.audioCtx.currentTime);
    }

    // Swap audio elements & GainNodes so this.audio remains primary
    const temp = this.audio;
    this.audio = this.secondaryAudio;
    this.secondaryAudio = temp;
    const tempGain = this.primaryGainNode;
    this.primaryGainNode = this.secondaryGainNode;
    this.secondaryGainNode = tempGain;

    this.isCrossfading = false;
    this.prebufferedTrackId = null;
    // Errors on the incoming player are not handled until it is the main one
    if (this.audio.error) this.audio.dispatchEvent(new Event('error'));
    else if (this.isPlaying && this.audio.readyState < 3) this.watchForStall(this.audio);
    this.updateLoadingUI();
    setTimeout(() => this.prebufferNextTrack(), 3000);
  }

  playNextTrack(isUserInitiated = true) {
    return this.playNext(isUserInitiated);
  }

  playNext(isUserInitiated = false) {
    this.triggerHaptic(25);

    if (window.musicRooms && window.musicRooms.activeRoom) {
      window.musicRooms.handleTrackEnded(isUserInitiated);
      return;
    }

    // Track skip feedback if user skipped rapidly (< 15 seconds)
    if (isUserInitiated && this.currentTrack && this.trackPlayStartTime) {
      const elapsedSec = (Date.now() - this.trackPlayStartTime) / 1000;
      if (elapsedSec < 15) {
        this.recordTrackSkipFeedback(this.currentTrack);
      }
    } else if (!isUserInitiated && this.trackEndedNaturally && this.currentTrack) {
      // Played to the end without skipping: a stronger signal than 30 seconds of listening.
      this.recordArtistAffinityFeedback(this.currentTrack, 1);
    }
    this.trackEndedNaturally = false;
    this.usePlayingList();

    // Cancel in-flight crossfade if user clicked Next
    if (this.crossfadeTimer) {
      clearInterval(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }
    this.isCrossfading = false;
    if (this.secondaryAudio) {
      try {
        this.secondaryAudio.pause();
        this.secondaryAudio.currentTime = 0;
        this.secondaryAudio.removeAttribute('src');
        this.secondaryAudio.load();
      } catch (e) { }
    }
    if (this.upNextQueue && this.upNextQueue.length > 0) {
      const nextTrack = this.upNextQueue.shift();
      this.updateQueueBadge();
      this.currentPlaylistSongs.splice(this.currentIndex + 1, 0, nextTrack);
      this.playTrackAtIndex(this.currentIndex + 1);
      return;
    }

    if (!this.currentPlaylistSongs || this.currentPlaylistSongs.length <= 1) {
      // Find candidate tracks from recently played or downloaded maps
      const candidates = (this.recentlyPlayed || [])
        .concat(Array.from(this.downloadedTracksMap ? this.downloadedTracksMap.values() : []))
        .filter(s => s && s.id !== this.currentTrack?.id);

      if (!isUserInitiated && !this.isAutoplay && this.currentTrack) {
        if (this.repeatMode === 1) return this.playTrackAtIndex(Math.max(0, this.currentIndex));
        this.pauseAudio();
        try { this.audio.currentTime = 0; } catch (e) { }
        this.showToast('Reached end of playlist');
        return;
      }

      if (candidates.length > 0) {
        if (!this.currentPlaylistSongs) this.currentPlaylistSongs = [];
        if (this.currentTrack && !this.currentPlaylistSongs.some(s => s.id === this.currentTrack.id)) {
          this.currentPlaylistSongs.push(this.currentTrack);
        }
        this.currentPlaylistSongs.push(...candidates);
        this.currentIndex = 0;
        this.playTrackAtIndex(1);
        return;
      }

      if (this.currentTrack) {
        this.triggerAutoplayRadio(this.currentTrack);
        return;
      }
      return;
    }

    if (this.isShuffle) {
      this.playTrackAtIndex(this.getNextTrackIndex());
      return;
    }

    const isLastTrack = (this.currentIndex >= this.currentPlaylistSongs.length - 1);
    if (isLastTrack) {
      if (this.repeatMode === 1 || isUserInitiated) {
        // Repeat All or User-clicked Next: Loop back to first song
        this.playTrackAtIndex(0);
        return;
      } else if (this.repeatMode === 0) {
        // Repeat Off (natural track ended):
        if (this.isAutoplay && this.currentTrack) {
          this.triggerAutoplayRadio(this.currentTrack);
          return;
        }
        this.pauseAudio();
        try { this.audio.currentTime = 0; } catch (e) { }
        this.updatePlayStateUI(false);
        this.showToast('Reached end of playlist');
        return;
      }
    }
    const nextIdx = (this.currentIndex + 1) % this.currentPlaylistSongs.length;
    this.playTrackAtIndex(nextIdx);
  }

  playPreviousTrack(forcePrevious = true) {
    return this.playPrev(forcePrevious);
  }

  playPrev(forcePrevious = false) {
    this.triggerHaptic(25);
    this.usePlayingList();
    if (!this.currentPlaylistSongs || this.currentPlaylistSongs.length === 0) {
      if (this.recentlyPlayed && this.recentlyPlayed.length > 1) {
        this.currentPlaylistSongs = this.recentlyPlayed;
        this.playTrackAtIndex(1);
      }
      return;
    }

    // Only restart current song if > 3s AND NOT forced by next/prev controls
    if (!forcePrevious && this.audio && this.shownAudio().currentTime > 3) {
      this.seekAudio(0);
      return;
    }

    if (this.currentPlaylistSongs.length <= 1) {
      const candidates = (this.recentlyPlayed || [])
        .filter(s => s && s.id !== this.currentTrack?.id);
      if (candidates.length > 0) {
        this.currentPlaylistSongs.unshift(candidates[0]);
        this.playTrackAtIndex(0);
        return;
      }
      if (this.audio) this.audio.currentTime = 0;
      return;
    }

    if (this.isShuffle) {
      // The song heard before this one, not its neighbour in the list
      const heard = this._playedOrder || [];
      while (heard.length && heard[heard.length - 1] === this.currentTrack?.id) heard.pop();
      const lastIdx = this.currentPlaylistSongs.findIndex(s => s && s.id === heard[heard.length - 1]);
      if (lastIdx !== -1) {
        heard.pop();
        this.playTrackAtIndex(lastIdx);
        return;
      }
    }

    const prevIdx = (this.currentIndex - 1 + this.currentPlaylistSongs.length) % this.currentPlaylistSongs.length;
    this.playTrackAtIndex(prevIdx);
  }

  seekRelative(seconds) {
    const dur = this.getActiveDuration();
    if (!this.audio || dur <= 0) return;
    const targetTime = Math.max(0, Math.min(dur, (this.shownAudio().currentTime || 0) + seconds));
    this.seekAudio(targetTime);
    const pct = (targetTime / dur) * 100;
    this.scrubSlider.value = pct;
    this.scrubSlider.style.setProperty('--progress', pct + '%');
    this.miniProgressLine.style.width = pct + '%';
    this.timeCurrent.innerText = this.formatTime(targetTime);
    this.timeDuration.innerText = this.formatTime(dur);
    this.showToast(seconds > 0 ? `+${seconds}s` : `${seconds}s`);
  }

  toggleShuffle(explicitState = null) {
    this.triggerHaptic(20);
    this.isShuffle = (explicitState !== null) ? !!explicitState : !this.isShuffle;
    this.updateShuffleUI();
    this.showToast(this.isShuffle ? '🔀 Shuffle play turned on' : '▶ Playing in order (1, 2, 3...)');
    this.savePlaybackState();
  }

  updateShuffleUI() {
    if (this.sheetShuffleBtn) {
      this.sheetShuffleBtn.classList.toggle('active', !!this.isShuffle);
      document.querySelector('[data-press="btn-ctrl-shuffle"]')?.classList.toggle('active', !!this.isShuffle);
      this.sheetShuffleBtn.title = this.isShuffle ? 'Shuffle on (Tap to play in order)' : 'Play in order (Tap to shuffle)';
    }
    if (this.btnPlaylistShuffle) {
      this.btnPlaylistShuffle.classList.toggle('active', !!this.isShuffle);
      this.btnPlaylistShuffle.title = this.isShuffle ? 'Shuffle on (Tap to play in order)' : 'Play in order (Tap to shuffle)';
    }
    if (this.playlistOrderBadge) {
      this.playlistOrderBadge.innerHTML = this.isShuffle
        ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style="margin-right:4px;"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg> Shuffle'
        : '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style="margin-right:4px;"><path d="M8 5v14l11-7z"/></svg> In Order';
      this.playlistOrderBadge.classList.toggle('active', !!this.isShuffle);
    }
  }

  toggleSongLoop() {
    this.triggerHaptic(20);
    // Dedicated Single-Song Loop toggle:
    // If not currently looping this song, activate loop (mode 2)
    // If already looping, deactivate loop (mode 0)
    if (this.repeatMode !== 2) {
      this.repeatMode = 2;
      this.showToast('🔂 Looping current song');
    } else {
      this.repeatMode = 0;
      this.showToast('Loop off');
    }
    this.updateLoopButtonUI();
    this.savePlaybackState();
  }

  updateLoopButtonUI() {
    if (this.sheetLoopBtn) {
      const isLooping = (this.repeatMode === 2);
      this.sheetLoopBtn.classList.toggle('active', isLooping);
      document.querySelector('[data-press="btn-ctrl-loop"]')?.classList.toggle('active', isLooping);
      this.sheetLoopBtn.title = isLooping ? 'Looping current song (Tap to turn off)' : 'Loop this song';
    }
  }

  toggleRepeat() {
    this.toggleSongLoop();
  }

  isSongLiked(trackId) {
    if (!trackId || !this.likedSongs) return false;
    return this.likedSongs.has(trackId);
  }

  saveLikedSongs() {
    try {
      this.storageSet('spotify_liked', [...(this.likedSongs || [])]);
      this.storageSet('musiqora_liked_tracks_cache', this.likedTracksCache || {});
      if (this.currentUser && this.getAuthToken()) {
        this.handleCloudSync(false);
      }
    } catch (e) {
      console.warn('saveLikedSongs failed', e);
    }
  }

  toggleLike(track) {
    if (!track) return;
    const wasLiked = this.likedSongs.has(track.id);
    const forAccount = this.usesAccountLikes();
    if (wasLiked) {
      this.likedSongs.delete(track.id);
      delete this.likedTracksCache[track.id];
      if (!this.unlikedSongIds) this.unlikedSongIds = new Set();
      if (forAccount) this.unlikedSongIds.add(track.id);
      this.newlyLikedIds.delete(track.id);
      this.saveLocal('musiqora_newly_liked', JSON.stringify([...this.newlyLikedIds]));
      this.storageSet('musiqora_unliked_song_ids', Array.from(this.unlikedSongIds));
      if (forAccount && this.currentUser && this.currentUser.id) {
        try {
          const key = 'musiqora_pending_tombstones_' + this.currentUser.id;
          const tb = JSON.parse(localStorage.getItem(key) || '{"deleted_playlist_ids":[],"unliked_songs":[]}');
          if (!tb.unliked_songs.includes(track.id)) tb.unliked_songs.push(track.id);
          localStorage.setItem(key, JSON.stringify(tb));
        } catch (_) { }
      }
      this.storageSet('musiqora_liked_tracks_cache', this.likedTracksCache);
      this.recordArtistAffinityFeedback(track, -2);
      this.showToast('Removed from Liked Songs');
      this.triggerHaptic(18);
      if (forAccount) this.sendDeltaMutation('UNLIKE_SONG', { track_id: track.id });
    } else {
      this.likedSongs.add(track.id);
      if (forAccount) this.newlyLikedIds.add(track.id);
      this.saveLocal('musiqora_newly_liked', JSON.stringify([...this.newlyLikedIds]));
      if (forAccount && this.unlikedSongIds) {
        this.unlikedSongIds.delete(track.id);
        this.storageSet('musiqora_unliked_song_ids', Array.from(this.unlikedSongIds));
      }
      this.likedTracksCache[track.id] = track;
      this.storageSet('musiqora_liked_tracks_cache', this.likedTracksCache);
      this.recordArtistAffinityFeedback(track, 3);
      this.showToast('Added to Liked Songs');
      if (localStorage.getItem('musiqora_auto_download_likes') === '1' && window.AndroidBridge
        && !this.downloadedTracksMap?.has(track.id)) {
        this.triggerDownload(track);
      }
      this.triggerHaptic(35);
      if (forAccount) this.sendDeltaMutation('LIKE_SONG', { track });
      window.musiqoraMotion?.liked();
    }
    this.saveLikedSongs();
    const isLiked = this.likedSongs.has(track.id);
    this.miniLikeBtn?.classList.toggle('active', isLiked);
    this.sheetLikeBtn?.classList.toggle('active', isLiked);

    if (isLiked) {
      this.sheetLikeBtn?.classList.remove('liked');
      if (this.sheetLikeBtn) void this.sheetLikeBtn.offsetWidth;
      this.sheetLikeBtn?.classList.add('liked');
      this.miniLikeBtn?.classList.remove('liked');
      if (this.miniLikeBtn) void this.miniLikeBtn.offsetWidth;
      this.miniLikeBtn?.classList.add('liked');
    } else {
      this.sheetLikeBtn?.classList.remove('liked');
      this.miniLikeBtn?.classList.remove('liked');
    }
    this.updateLibraryPinnedCounts();
    this.renderQuickPlaylistsGrid();
  }

  // ================= OFFLINE DOWNLOAD ENGINE =================

  loadOfflineCatalog() {
    try {
      if (window.AndroidBridge && window.AndroidBridge.getOfflineCatalog) {
        const jsonStr = window.AndroidBridge.getOfflineCatalog();
        const arr = JSON.parse(jsonStr || '[]');
        this.downloadedTracksMap.clear();
        arr.forEach(t => this.downloadedTracksMap.set(t.id, t));
        this.updateOfflineStorageInfo();
      } else {
        // Older versions of the website listed songs here without saving any audio
        localStorage.removeItem('spotify_offline_catalog');
        this.downloadedTracksMap.clear();
      }
      this.updateLibraryPinnedCounts();
    } catch (e) {
      console.warn('Error loading offline catalog', e);
    }
  }

  async resolveTrackAudio(track) {
    if (!track) return null;
    if (track.stream_url && track.stream_url.trim()) {
      return track.stream_url;
    }
    try {
      const baseUrl = this.getServerBaseUrl();
      const q = encodeURIComponent(`${track.title || ''} ${track.artist || ''}`.trim());
      const res = await fetch(`${baseUrl}/api/resolve/audio?title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}&query=${q}`);
      if (res.ok) {
        const data = await res.json();
        if (data.found && data.stream_url) {
          track.stream_url = data.stream_url;
          track.source = data.source || 'resolved';
          track.badge = data.badge || 'Studio 320k';
          return data.stream_url;
        }
      }
    } catch (e) {
      console.warn('resolveTrackAudio failed', e);
    }
    return null;
  }

  /** Only the Android app can store songs; a website cannot, so say so instead of pretending. */
  canDownload() {
    if (window.AndroidBridge && window.AndroidBridge.downloadTrack) return true;
    this.showToast('📱 Downloads work in the Musiqora Android app');
    return false;
  }

  async triggerDownload(track, buttonEl = null) {
    if (!track) return;

    if (this.downloadedTracksMap.has(track.id)) {
      this.showToast('Already downloaded offline!');
      return;
    }
    if (!this.canDownload()) return;

    if (buttonEl) {
      buttonEl.classList.add('downloading');
    }

    // If stream_url is missing, resolve it or construct direct fallback
    if (!track.stream_url) {
      this.showToast(`Resolving 320 kbps stream for "${track.title}"...`);
      await this.resolveTrackAudio(track);
      if (!track.stream_url) {
        const base = this.getServerBaseUrl();
        track.stream_url = `${base}/api/resolve/audio?title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}&redirect=true`;
      }
    }

    this.showToast('Downloading in 320 kbps...');
    this.cacheTrackLyricsForOffline(track);

    if (window.AndroidBridge && window.AndroidBridge.downloadTrack) {
      window.AndroidBridge.downloadTrack(JSON.stringify(track));
    }
  }

  downloadCurrentPlaylist() {
    const shown = this._viewedSongs || this.currentPlaylistSongs || [];
    if (shown.length === 0) {
      this.showToast('No tracks in playlist to download');
      return;
    }
    if (!this.canDownload()) return;

    const base = this.getServerBaseUrl();
    const songs = shown.map(s => {
      if (!s.stream_url && (s.title || s.artist)) {
        return {
          ...s,
          stream_url: `${base}/api/resolve/audio?title=${encodeURIComponent(s.title || '')}&artist=${encodeURIComponent(s.artist || '')}&redirect=true`
        };
      }
      return s;
    });

    const total = songs.length;
    songs.forEach(s => this.cacheTrackLyricsForOffline(s));

    // Show Real-time Animated Download Banner
    if (this.playlistDownloadProgressBar) {
      this.playlistDownloadProgressBar.style.display = 'block';
      this.dlProgressText.innerText = `Preparing download of ${total} songs...`;
      this.dlProgressPercent.innerText = '0%';
      this.dlProgressFill.style.width = '0%';
    }

    this.showToast(`Downloading ${total} songs in 320 kbps...`);

    if (window.AndroidBridge && window.AndroidBridge.downloadPlaylist) {
      window.AndroidBridge.downloadPlaylist(JSON.stringify(songs));
    }
  }

  onPlaylistDownloadProgress(cur, total, trackId, trackTitle, saved = true) {
    const pct = Math.round((cur / total) * 100);
    if (this.playlistDownloadProgressBar) {
      this.playlistDownloadProgressBar.style.display = 'block';
      this.dlProgressText.innerText = `Downloading ${cur} of ${total}: ${trackTitle}`;
      this.dlProgressPercent.innerText = `${pct}%`;
      this.dlProgressFill.style.width = `${pct}%`;
    }

    if (!saved) return;

    // Mark matching track row download buttons in DOM
    document.querySelectorAll(`.track-download-btn[data-id="${CSS.escape(trackId)}"]`).forEach(btn => {
      btn.classList.remove('downloading');
      btn.classList.add('downloaded');
      btn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>';
    });

    if (this.currentTrack && this.currentTrack.id === trackId) {
      this.sheetDownloadBtn.classList.add('downloaded');
      this.miniDownloadBtn.classList.add('downloaded');
    }
  }

  onPlaylistDownloadComplete(total, failed = 0) {
    if (this.playlistDownloadProgressBar) {
      this.dlProgressText.innerText = failed ? `Downloaded ${total - failed} of ${total} songs` : `Downloaded all ${total} songs! ✓`;
      this.dlProgressPercent.innerText = '100%';
      this.dlProgressFill.style.width = '100%';
      setTimeout(() => {
        if (this.playlistDownloadProgressBar) {
          this.playlistDownloadProgressBar.style.display = 'none';
        }
      }, 3000);
    }
    this.loadOfflineCatalog();
    this.updateOfflineStorageInfo();
    this.showToast(failed
      ? `⚠️ ${failed} of ${total} songs could not be saved. Tap download to try again.`
      : `All ${total} tracks saved for offline listening! ✓`);
  }

  onTrackDownloadSuccess(trackId) {
    this.loadOfflineCatalog();
    this.showToast('Downloaded to offline storage! ✓');

    // Update all matching download buttons in DOM
    document.querySelectorAll(`.track-download-btn[data-id="${CSS.escape(trackId)}"]`).forEach(btn => {
      btn.classList.remove('downloading');
      btn.classList.add('downloaded');
      btn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>';
    });

    if (this.currentTrack && this.currentTrack.id === trackId) {
      this.sheetDownloadBtn.classList.add('downloaded');
      this.miniDownloadBtn.classList.add('downloaded');
    }
  }

  deleteOfflineTrack(trackId) {
    if (window.AndroidBridge && window.AndroidBridge.deleteTrack) {
      window.AndroidBridge.deleteTrack(trackId);
    } else {
      this.downloadedTracksMap.delete(trackId);
      localStorage.setItem('spotify_offline_catalog', JSON.stringify([...this.downloadedTracksMap.values()]));
      this.onTrackDeleted(trackId);
    }
  }

  onTrackDeleted(trackId) {
    this.loadOfflineCatalog();
    this.showToast('Removed from offline downloads ✓');
    this.renderLibraryDownloaded();
    this.updateStorageManagerUI();

    document.querySelectorAll(`.track-download-btn[data-id="${CSS.escape(trackId)}"]`).forEach(btn => {
      btn.classList.remove('downloaded', 'downloading');
      btn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14l-4-4 1.41-1.41L11 13.17V7h2v6.17l2.59-2.58L17 12l-5 4z"/></svg>';
    });

    if (this.currentTrack && this.currentTrack.id === trackId) {
      this.sheetDownloadBtn?.classList.remove('downloaded');
      this.miniDownloadBtn?.classList.remove('downloaded');
    }
  }

  clearAllDownloads() {
    if (window.AndroidBridge && window.AndroidBridge.clearAllDownloads) {
      window.AndroidBridge.clearAllDownloads();
    } else {
      this.downloadedTracksMap.clear();
      localStorage.removeItem('spotify_offline_catalog');
      this.onAllDownloadsCleared();
    }
  }

  onAllDownloadsCleared() {
    this.loadOfflineCatalog();
    this.showToast('Offline cache cleared');
    this.renderLibraryDownloaded();
    this.updateStorageManagerUI();
  }

  updateOfflineStorageInfo() {
    let bytes = 0;
    if (window.AndroidBridge && window.AndroidBridge.getOfflineStorageBytes) {
      bytes = window.AndroidBridge.getOfflineStorageBytes();
    } else {
      bytes = this.downloadedTracksMap.size * 8.5 * 1024 * 1024;
    }
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    const count = this.downloadedTracksMap.size;
    if (this.offlineStorageText) {
      this.offlineStorageText.innerText = `${count} songs • ${mb} MB used`;
    }
  }

  // ================= LIBRARY VIEW =================

  setLibraryActiveChip(tab) {
    this.currentLibraryFilter = tab;
    [this.chipLibPlaylists, this.chipLibArtists, this.chipLibDownloaded, this.chipLibLiked].forEach(c => {
      if (c) c.classList.remove('active');
    });
    if (tab === 'playlists' && this.chipLibPlaylists) this.chipLibPlaylists.classList.add('active');
    if (tab === 'artists' && this.chipLibArtists) this.chipLibArtists.classList.add('active');
    if (tab === 'downloaded' && this.chipLibDownloaded) this.chipLibDownloaded.classList.add('active');
    if (tab === 'liked' && this.chipLibLiked) this.chipLibLiked.classList.add('active');
  }

  toggleLibraryFilter(filter) {
    if (this.currentLibraryFilter === filter) {
      this.currentLibraryFilter = null; // deselect, return to all items (like in screenshot)
    } else {
      this.currentLibraryFilter = filter;
    }
    this.setLibraryActiveChip(this.currentLibraryFilter);
    this.renderUnifiedLibrary();
  }

  applyLibraryViewMode() {
    if (this.libCustomContainer) {
      this.libCustomContainer.classList.remove('list-layout', 'grid-layout');
      this.libCustomContainer.classList.add(`${this.libraryViewMode}-layout`);
    }
    if (this.svgLibViewList && this.svgLibViewGrid) {
      if (this.libraryViewMode === 'grid') {
        this.svgLibViewList.style.display = 'block';
        this.svgLibViewGrid.style.display = 'none';
      } else {
        this.svgLibViewList.style.display = 'none';
        this.svgLibViewGrid.style.display = 'block';
      }
    }
  }

  updateSortLabel() {
    if (!this.libSortLabel) return;
    if (this.librarySortMode === 'alphabetical') {
      this.libSortLabel.innerText = 'Alphabetical';
    } else if (this.librarySortMode === 'creator') {
      this.libSortLabel.innerText = 'Creator';
    } else {
      this.libSortLabel.innerText = 'Recents';
    }
  }

  renderCurrentLibraryView() {
    this.renderUnifiedLibrary();
  }

  bindLibraryContainerDelegation() {
    if (!this.libCustomContainer || this.libCustomContainer._hasDelegatedEvents) return;
    this.libCustomContainer._hasDelegatedEvents = true;

    // 1. Delegated click handler
    this.libCustomContainer.addEventListener('click', (e) => {
      // Check liked songs row
      if (e.target.closest('#row-lib-liked')) {
        if (!this.isPlaylistSelectionMode) {
          this.renderLibraryLiked();
        }
        return;
      }

      // Check more options button
      const moreBtn = e.target.closest('.lib-pl-more-btn');
      if (moreBtn) {
        e.stopPropagation();
        e.preventDefault();
        const plId = moreBtn.dataset.plId;
        if (plId) this.openCustomPlaylistOptionsMenu(plId);
        return;
      }

      // Check artist row
      const artistRow = e.target.closest('.lib-playlist-row.is-artist');
      if (artistRow) {
        const artistName = artistRow.dataset.artistName;
        this.switchTab('search');
        if (this.inputSearch) {
          this.inputSearch.value = artistName;
          if (this.btnSearchClear) this.btnSearchClear.style.display = 'block';
          this.performSpotifySearch(artistName, 'all');
        }
        return;
      }

      // Check playlist row
      const plRow = e.target.closest('.lib-playlist-row[data-pl-id]');
      if (plRow) {
        const plId = plRow.dataset.plId;
        if (this.isPlaylistSelectionMode) {
          if (this.selectedPlaylistIds.has(plId)) {
            this.selectedPlaylistIds.delete(plId);
          } else {
            this.selectedPlaylistIds.add(plId);
          }
          this.updatePlaylistSelectionUI();
        } else {
          this.loadCustomPlaylistIntoView(plId);
        }
      }
    });

    // 2. Delegated Long-press / Touch-hold to enter selection mode
    let pressTimer = null;
    let startX = 0, startY = 0;
    let pressTargetPlId = null;

    const startPress = (e) => {
      if (this.isPlaylistSelectionMode) return;
      if (e.target.closest('.lib-pl-more-btn, #row-lib-liked, .is-artist')) return;
      const plRow = e.target.closest('.lib-playlist-row[data-pl-id]');
      if (!plRow) return;

      pressTargetPlId = plRow.dataset.plId;
      if (e.touches && e.touches.length > 0) {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
      }

      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        if (navigator.vibrate) navigator.vibrate(40);
        this.togglePlaylistSelectionMode(true);
        if (pressTargetPlId) {
          this.selectedPlaylistIds.add(pressTargetPlId);
          this.updatePlaylistSelectionUI();
        }
      }, 450);
    };

    const cancelPress = () => {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
      pressTargetPlId = null;
    };

    const movePress = (e) => {
      if (!pressTimer) return;
      if (e.touches && e.touches.length > 0) {
        const dx = Math.abs(e.touches[0].clientX - startX);
        const dy = Math.abs(e.touches[0].clientY - startY);
        if (dx > 10 || dy > 10) {
          cancelPress();
        }
      }
    };

    this.libCustomContainer.addEventListener('touchstart', startPress, { passive: true });
    this.libCustomContainer.addEventListener('touchend', cancelPress, { passive: true });
    this.libCustomContainer.addEventListener('touchcancel', cancelPress, { passive: true });
    this.libCustomContainer.addEventListener('touchmove', movePress, { passive: true });
    this.libCustomContainer.addEventListener('mousedown', (e) => {
      if (e.button === 0) startPress(e);
    });
    this.libCustomContainer.addEventListener('mouseup', cancelPress);
    this.libCustomContainer.addEventListener('mouseleave', cancelPress);
  }

  renderLibraryItemHtml(item) {
    if (item.type === 'playlist') {
      const pl = item.data;
      const isHighlighted = !!pl.is_highlighted;
      const isDownloaded = !!pl.is_downloaded;
      const isSelected = this.selectedPlaylistIds.has(pl.id);

      if (this.isPlaylistSelectionMode) {
        return `
          <div class="lib-playlist-row ${isSelected ? 'is-selected-pl' : ''}" data-pl-id="${escapeHtml(pl.id)}">
            <div class="lib-select-checkbox ${isSelected ? 'checked' : ''}">
              ${isSelected ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>' : ''}
            </div>
            <div class="lib-pl-thumb">
              ${this.renderPlaylistCoverMarkup(pl)}
            </div>
            <div class="lib-pl-info">
              <div class="lib-pl-title ${isSelected ? 'is-green' : ''}">${escapeHtml(pl.name || pl.title || 'Custom Playlist')}</div>
              <div class="lib-pl-subtitle">
                <span>${pl.is_shared ? `Shared by ${escapeHtml(pl.owner_name || 'Friend')}` : 'Playlist'} • ${pl.songs ? pl.songs.length : 0} ${pl.songs && pl.songs.length === 1 ? 'song' : 'songs'}</span>
              </div>
            </div>
          </div>
        `;
      } else {
        return `
          <div class="lib-playlist-row ${isHighlighted ? 'is-active-pl' : ''}" data-pl-id="${escapeHtml(pl.id)}">
            <div class="lib-pl-thumb">
              ${this.renderPlaylistCoverMarkup(pl)}
            </div>
            <div class="lib-pl-info">
              <div class="lib-pl-title ${isHighlighted ? 'is-green' : ''}">${escapeHtml(pl.name || pl.title || 'Custom Playlist')}</div>
              <div class="lib-pl-subtitle">
                ${isDownloaded ? `<svg class="lib-download-svg" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14l-4-4 1.41-1.41L11 13.17V7h2v6.17l2.59-2.58L17 12l-5 4z"/></svg>` : ''}
                <span>${pl.is_shared ? `Shared by ${escapeHtml(pl.owner_name || 'Friend')}` : `Playlist • ${escapeHtml(pl.creator || 'You')}`} • ${pl.songs ? pl.songs.length : 0} songs</span>
              </div>
            </div>
            <button class="lib-pl-more-btn" data-pl-id="${escapeHtml(pl.id)}" title="Playlist Options">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/></svg>
            </button>
          </div>
        `;
      }
    } else if (item.type === 'artist') {
      const artist = item.data;
      return `
        <div class="lib-playlist-row is-artist" data-artist-id="${escapeHtml(artist.id)}" data-artist-name="${escapeHtml(artist.name)}">
          <div class="lib-pl-thumb">
            <img src="${escapeHtml(artist.cover_url || 'icon.png')}" alt="${escapeHtml(artist.name)}" data-artist="${escapeHtml(artist.name)}" loading="lazy" onerror="window.musiqoraArtistImageFallback ? window.musiqoraArtistImageFallback(this) : (this.src='icon.png')">
          </div>
          <div class="lib-pl-info">
            <div class="lib-pl-title">${escapeHtml(artist.name)}</div>
            <div class="lib-pl-subtitle">Artist</div>
          </div>
        </div>
      `;
    }
    return '';
  }

  renderUnifiedLibrary() {
    this.applyLibraryViewMode();
    this.updateSortLabel();
    if (!this.libCustomContainer) return;
    this.bindLibraryContainerDelegation();

    if (this._libObserver) {
      this._libObserver.disconnect();
      this._libObserver = null;
    }

    const likedCount = this.getLikedCount();

    if (this.libraryTracksList) {
      this.libraryTracksList.style.display = 'none';
      this.libraryTracksList.innerHTML = '';
    }
    this.libCustomContainer.style.display = (this.libraryViewMode === 'grid') ? 'grid' : 'flex';

    let initialHtml = '';

    // 1. Liked Songs row (shown when filter is null, 'playlists', or 'downloaded')
    const showLiked = (!this.currentLibraryFilter || this.currentLibraryFilter === 'playlists' || this.currentLibraryFilter === 'downloaded');
    const matchesLikedQuery = !this.librarySearchQuery || 'liked songs'.includes(this.librarySearchQuery);

    if (showLiked && matchesLikedQuery) {
      initialHtml += `
        <div class="lib-playlist-row" id="row-lib-liked">
          <div class="lib-pl-thumb liked-songs-thumb">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="#ffffff"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
          </div>
          <div class="lib-pl-info">
            <div class="lib-pl-title">Liked Songs</div>
            <div class="lib-pl-subtitle">
              <svg class="lib-pin-svg" viewBox="0 0 24 24" fill="currentColor"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>
              <span>Playlist • ${likedCount} ${likedCount === 1 ? 'song' : 'songs'}</span>
            </div>
          </div>
        </div>
      `;
    }

    // 2. Custom Playlists & Followed Artists
    const showPlaylists = (!this.currentLibraryFilter || this.currentLibraryFilter === 'playlists' || this.currentLibraryFilter === 'downloaded');
    let playlists = (this.customPlaylists || []).map(p => {
      if (p && !p.name && p.title) p.name = p.title;
      return p;
    }).filter(p => p && (p.name || p.title));

    if (this.currentLibraryFilter === 'downloaded') {
      playlists = playlists.filter(p => p.is_downloaded || (p.songs && p.songs.some(s => this.downloadedTracksMap.has(s.id))));
    }

    if (this.librarySearchQuery) {
      const q = this.librarySearchQuery.toLowerCase();
      playlists = playlists.filter(p => (p.name || p.title || '').toLowerCase().includes(q));
    }

    const showArtists = (!this.currentLibraryFilter || this.currentLibraryFilter === 'artists');
    let artists = [...(this.followedArtists || [])];

    if (this.librarySearchQuery) {
      const q = this.librarySearchQuery.toLowerCase();
      artists = artists.filter(a => (a.name || '').toLowerCase().includes(q));
    }

    // Combine into unified list
    let items = [];
    if (showPlaylists) {
      playlists.forEach(p => items.push({ type: 'playlist', data: p }));
    }
    if (showArtists) {
      artists.forEach(a => items.push({ type: 'artist', data: a }));
    }

    if (this.librarySortMode === 'alphabetical') {
      items.sort((a, b) => (a.data.name || a.data.title || '').localeCompare(b.data.name || b.data.title || ''));
    } else if (this.librarySortMode === 'creator') {
      items.sort((a, b) => {
        const cA = a.type === 'playlist' ? (a.data.creator || 'You') : 'Artist';
        const cB = b.type === 'playlist' ? (b.data.creator || 'You') : 'Artist';
        return cA.localeCompare(cB);
      });
    } else {
      // Recents order: by most recently added or modified
      items.sort((a, b) => (b.data.updatedAt || b.data.createdAt || b.data.created_at || 0) - (a.data.updatedAt || a.data.createdAt || a.data.created_at || 0));
    }

    if (!initialHtml && items.length === 0) {
      this.libCustomContainer.innerHTML = `
        <div style="grid-column: 1 / -1; padding: 40px 20px; text-align: center; color: var(--text-subdued);">
          <div style="font-size: 32px; margin-bottom: 8px;">🔍</div>
          <div style="font-weight: 700; color: #fff;">No matching items found</div>
          <div style="font-size: 13px; margin-top: 4px;">Try searching for a different playlist or artist.</div>
        </div>
      `;
      return;
    }

    // Nothing saved yet: show how to get started
    if (items.length === 0 && !this.librarySearchQuery && !this.currentLibraryFilter) {
      initialHtml += `
        <div class="lib-starter-card">
          <div class="lib-starter-art" aria-hidden="true"><i></i><i></i><i></i></div>
          <div class="lib-starter-title">Build your collection</div>
          <div class="lib-starter-sub">Create a playlist, or bring one over from Spotify, Apple Music or JioSaavn.</div>
          <div class="lib-starter-actions">
            <button type="button" class="lib-starter-btn primary" onclick="window.app.openCreatePlaylistModal()">Create playlist</button>
            <button type="button" class="lib-starter-btn" onclick="window.app.openCreatePlaylistModal('import')">Import</button>
          </div>
        </div>`;
    }

    const LIB_BATCH_SIZE = 30;
    if (items.length <= LIB_BATCH_SIZE) {
      this.libCustomContainer.innerHTML = initialHtml + items.map(item => this.renderLibraryItemHtml(item)).join('');
      return;
    }

    // High-performance progressive rendering for large libraries
    let renderedCount = LIB_BATCH_SIZE;
    const initialBatch = items.slice(0, LIB_BATCH_SIZE);
    this.libCustomContainer.innerHTML = initialHtml + initialBatch.map(item => this.renderLibraryItemHtml(item)).join('');

    const sentinel = document.createElement('div');
    sentinel.className = 'lib-lazy-sentinel';
    sentinel.style.cssText = 'grid-column: 1 / -1; height: 30px; width: 100%;';
    this.libCustomContainer.appendChild(sentinel);

    this._libObserver = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && renderedCount < items.length) {
        const nextBatch = items.slice(renderedCount, renderedCount + LIB_BATCH_SIZE);
        const tempDiv = document.createElement('div');
        tempDiv.innerHTML = nextBatch.map(item => this.renderLibraryItemHtml(item)).join('');
        while (tempDiv.firstChild) {
          this.libCustomContainer.insertBefore(tempDiv.firstChild, sentinel);
        }
        renderedCount += nextBatch.length;
        if (renderedCount >= items.length) {
          this._libObserver?.disconnect();
          this._libObserver = null;
          sentinel.remove();
        }
      }
    }, { rootMargin: '250px' });
    this._libObserver.observe(sentinel);
  }

  // ================= LOCAL DEVICE AUDIO SCANNER =================

  renderLibraryLocal() {
    this.setLibraryActiveChip('local');
    if (this.localTracks && this.localTracks.length > 0) {
      if (this.localScannerStatus) {
        this.localScannerStatus.innerText = `Found ${this.localTracks.length} device audio files`;
      }
      this.renderLocalTracksList(this.localTracks);
    } else {
      if (this.localScannerStatus) {
        this.localScannerStatus.innerText = 'Scan your phone for MP3, M4A & FLAC files';
      }
      if (this.localTracksList) {
        this.localTracksList.innerHTML = `
          <div style="padding: 40px 10px; text-align: center; color: var(--text-subdued);">
            <div style="font-size: 36px; margin-bottom: 8px;">📂</div>
            <div style="font-weight: 700; color: #fff; font-size: 15px;">No local device songs loaded</div>
            <div style="font-size: 13px; margin-top: 4px;">Tap "Scan Device" or "Import" to listen to music stored on your phone!</div>
          </div>
        `;
      }
    }
  }

  triggerLocalAudioScan() {
    if (this.localScannerStatus) {
      this.localScannerStatus.innerText = 'Scanning phone storage for music...';
    }
    this.showToast('Scanning phone for audio files...');

    if (window.AndroidBridge && window.AndroidBridge.scanLocalAudio) {
      window.AndroidBridge.scanLocalAudio();
    } else {
      // Browser fallback: trigger file input
      this.inputLocalFiles?.click();
    }
  }

  onLocalAudioScanned(jsonString) {
    try {
      const tracks = JSON.parse(jsonString) || [];
      this.localTracks = tracks;
      localStorage.setItem('musiqora_local_tracks', JSON.stringify(tracks));
      if (this.localScannerStatus) {
        this.localScannerStatus.innerText = `Found ${tracks.length} device audio files`;
      }
      this.showToast(`Found ${tracks.length} songs on your device! ✓`);
      this.renderLocalTracksList(tracks);
      this.updateLibraryPinnedCounts();
    } catch (e) {
      console.warn('Local scan error', e);
      this.showToast('Failed to parse local audio scan');
    }
  }

  /** Imported songs are kept in the browser's file store; the links to them last only until the page closes. */
  async importedFiles(action, id, file) {
    try {
      const db = await (this._importDb ||= new Promise((resolve, reject) => {
        const open = indexedDB.open('musiqora_files', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('songs');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      }));
      return await new Promise((resolve, reject) => {
        const store = db.transaction('songs', action === 'get' ? 'readonly' : 'readwrite').objectStore('songs');
        const req = action === 'put' ? store.put(file, id) : store.get(id);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch (e) {
      console.warn('Imported song store failed', e);
      return null;
    }
  }

  async restoreImportedFiles() {
    const imported = (this.localTracks || []).filter(t => t && String(t.id).startsWith('local_imp_'));
    if (!imported.length) return;
    const gone = new Set();
    for (const track of imported) {
      const file = await this.importedFiles('get', track.id);
      if (file) track.stream_url = URL.createObjectURL(file);
      else gone.add(track.id);
    }
    if (gone.size) this.localTracks = this.localTracks.filter(t => !gone.has(t.id));
    this.saveLocal('musiqora_local_tracks', JSON.stringify(this.localTracks));
    this.updateLibraryPinnedCounts();
  }

  handleLocalFilesImport(files) {
    if (!files || files.length === 0) return;
    const newTracks = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file.type.startsWith('audio/') && !file.name.match(/\.(mp3|m4a|flac|wav|ogg|aac)$/i)) continue;

      const title = file.name.replace(/\.[^/.]+$/, "");
      const blobUrl = URL.createObjectURL(file);
      newTracks.push({
        id: 'local_imp_' + Date.now() + '_' + i,
        title: title,
        artist: 'Device Storage',
        album: 'Imported Files',
        duration: '3:30',
        duration_seconds: 210,
        stream_url: blobUrl,
        cover_url: 'icon.png',
        is_local: true,
        size_bytes: file.size,
        has_320kbps: true
      });
      this.importedFiles('put', newTracks[newTracks.length - 1].id, file);
    }

    if (newTracks.length > 0) {
      this.localTracks = [...newTracks, ...this.localTracks];
      this.saveLocal('musiqora_local_tracks', JSON.stringify(this.localTracks));
      this.showToast(`Imported ${newTracks.length} local songs! ✓`);
      if (this.localScannerStatus) {
        this.localScannerStatus.innerText = `Found ${this.localTracks.length} device audio files`;
      }
      this.renderLocalTracksList(this.localTracks);
      this.updateLibraryPinnedCounts();
    }
  }

  renderLocalTracksList(tracks) {
    if (!this.localTracksList) return;
    this.currentPlaylistName = 'Local Device Audio';
    this.currentCustomPlaylistId = null;
    this.currentPlaylistSongs = tracks;

    this.localTracksList.innerHTML = tracks.map((s, idx) => this.renderSongRowHtml(s, idx, false)).join('');
    this.attachTracklistEvents(this.localTracksList, tracks, false);
  }

  // ================= STORAGE & CACHE MANAGER =================

  renderLibraryStorage() {
    this.setLibraryActiveChip('storage');
    this.updateStorageManagerUI();
  }

  updateStorageManagerUI() {
    let totalBytes = 0;
    let audioBytes = 0;
    let artBytes = 0;
    let tracks = [];

    if (window.AndroidBridge && window.AndroidBridge.getStorageInfo) {
      try {
        const infoStr = window.AndroidBridge.getStorageInfo();
        const info = JSON.parse(infoStr);
        totalBytes = info.total_bytes || 0;
        audioBytes = info.audio_bytes || 0;
        artBytes = info.art_bytes || 0;
        tracks = info.tracks || [];
      } catch (e) {
        console.warn('Storage info parse error', e);
      }
    }

    if (tracks.length === 0 && this.downloadedTracksMap.size > 0) {
      tracks = [...this.downloadedTracksMap.values()].map(t => {
        const estBytes = (t.duration_seconds || 210) * 40000;
        audioBytes += estBytes;
        artBytes += 85000;
        return {
          id: t.id,
          title: t.title,
          artist: t.artist,
          cover_url: t.cover_url,
          size_bytes: estBytes,
          size_mb: (estBytes / (1024 * 1024)).toFixed(1) + ' MB'
        };
      });
      totalBytes = audioBytes + artBytes;
    }

    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    const audioMb = (audioBytes / (1024 * 1024)).toFixed(1);
    const artMb = (artBytes / (1024 * 1024)).toFixed(1);

    if (this.storageTotalStat) this.storageTotalStat.innerText = `${totalMb} MB`;
    if (this.storageSongsStat) this.storageSongsStat.innerText = `${tracks.length} tracks saved offline • 320 kbps`;
    if (this.legendAudioText) this.legendAudioText.innerText = `Audio (${audioMb} MB)`;
    if (this.legendArtText) this.legendArtText.innerText = `Artwork (${artMb} MB)`;

    // Storage Multi-bar percentages
    const maxVisual = Math.max(500 * 1024 * 1024, totalBytes * 1.4);
    const audioPct = totalBytes > 0 ? (audioBytes / maxVisual) * 100 : 0;
    const artPct = totalBytes > 0 ? (artBytes / maxVisual) * 100 : 0;
    const freePct = Math.max(0, 100 - audioPct - artPct);

    if (this.barSegAudio) this.barSegAudio.style.width = `${audioPct}%`;
    if (this.barSegArt) this.barSegArt.style.width = `${artPct}%`;
    if (this.barSegFree) this.barSegFree.style.width = `${freePct}%`;

    // Render individual storage tracks
    if (this.storageTracksList) {
      if (tracks.length === 0) {
        this.storageTracksList.innerHTML = `
          <div style="padding: 30px 10px; text-align: center; color: var(--text-subdued);">
            <div style="font-size: 28px; margin-bottom: 6px;">💾</div>
            <div style="font-weight: 700; color: #fff;">Offline storage is empty</div>
            <div style="font-size: 12px; margin-top: 4px;">Songs downloaded for offline listening will appear here.</div>
          </div>
        `;
      } else {
        this.storageTracksList.innerHTML = tracks.map(t => `
          <div class="song-row" data-id="${escapeHtml(t.id)}" style="display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; background: rgba(255,255,255,0.03); border-radius: 10px; margin-bottom: 6px;">
            <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
              <img src="${escapeHtml(t.cover_url || 'icon.png')}" style="width: 44px; height: 44px; border-radius: 8px; object-fit: cover; flex-shrink: 0;" alt="${escapeHtml(t.title)}">
              <div style="min-width: 0;">
                <div style="color: #fff; font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(t.title)}</div>
                <div style="color: var(--text-subdued); font-size: 12px;">${escapeHtml(t.artist)} • <span style="color: var(--liquid-emerald);">${t.size_mb}</span></div>
              </div>
            </div>
            <button class="icon-btn btn-del-storage-track" data-id="${escapeHtml(t.id)}" title="Delete offline file" style="color: #ff5252; background: rgba(255,82,82,0.1); width: 34px; height: 34px; flex-shrink: 0;">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
            </button>
          </div>
        `).join('');

        this.storageTracksList.querySelectorAll('.btn-del-storage-track').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const tid = btn.dataset.id;
            this.deleteOfflineTrack(tid);
            setTimeout(() => this.updateStorageManagerUI(), 200);
          });
        });
      }
    }
  }

  clearArtworkCache() {
    this.showToast('Clearing artwork cache...');
    setTimeout(() => {
      this.showToast('Artwork cache cleared! ✓');
      this.updateStorageManagerUI();
    }, 400);
  }

  // ================= CUSTOM PLAYLIST MANAGEMENT =================

  openCustomPlaylistOptionsMenu(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    this.currentCustomPlaylistId = pl.id;
    this.currentPlaylistName = pl.name;
    if (this.customPlOptionsTitle) {
      this.customPlOptionsTitle.innerText = pl.name;
    }
    this.openModal(this.modalCustomPlOptions);
  }

  shareQrUrl(code) {
    return `${this.getServerBaseUrl()}/api/qr?text=${encodeURIComponent(`${this.getPublicShareBase()}/?share=${code}`)}`;
  }

  // What friends would see. Compared with the last version sent, to know when to update it.
  sharedVersion(pl) {
    return JSON.stringify([pl.name, pl.description || '', (pl.cover_url || '').length, (pl.songs || []).map(s => s.id)]);
  }

  rememberSharedVersion(pl) {
    const sent = this.storageGet('musiqora_shared_versions', {}) || {};
    sent[pl.share_code] = this.sharedVersion(pl);
    this.storageSet('musiqora_shared_versions', sent);
  }

  // Playlists you shared: send changes to the server, so friends get them.
  pushSharedPlaylists() {
    clearTimeout(this._sharePushTimer);
    this._sharePushTimer = setTimeout(async () => {
      const token = this.getAuthToken();
      const sent = this.storageGet('musiqora_shared_versions', {}) || {};
      for (const pl of [...(this.customPlaylists || [])]) {
        if (!pl.share_code || pl.is_shared || sent[pl.share_code] === this.sharedVersion(pl)) continue;
        const version = this.sharedVersion(pl);
        try {
          const res = await fetch(`${this.getServerBaseUrl()}/api/playlist/share`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ playlist: pl, update_only: true })
          });
          if (res.ok && version === this.sharedVersion(pl)) this.rememberSharedVersion(pl);
        } catch (e) {
          return; // offline: sent with the next change
        }
      }
    }, 1200);
  }

  // Playlists a friend shared with you: bring in what they added or removed since last time.
  // Songs you added or removed yourself stay the way you left them.
  async refreshSharedPlaylist(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl || !pl.is_shared || !pl.share_code) return;
    this._sharedCheckedAt = this._sharedCheckedAt || {};
    if (Date.now() - (this._sharedCheckedAt[playlistId] || 0) < 30000) return;
    this._sharedCheckedAt[playlistId] = Date.now();
    try {
      const res = await fetch(`${this.getServerBaseUrl()}/api/playlist/shared/${encodeURIComponent(pl.share_code)}`);
      if (!res.ok) return;
      const theirs = (await res.json()).playlist?.songs;
      const mine = this.customPlaylists.find(p => p.id === playlistId); // a sync may have replaced it
      if (!mine || !Array.isArray(theirs)) return;
      const theirIds = new Set(theirs.map(s => s.id));
      const seen = new Set(mine.shared_song_ids || []);
      const have = new Set((mine.songs || []).map(s => s.id));
      const added = theirs.filter(s => !seen.has(s.id) && !have.has(s.id));
      const kept = (mine.songs || []).filter(s => !seen.has(s.id) || theirIds.has(s.id));
      const removed = (mine.songs || []).length - kept.length;
      if (!added.length && !removed && mine.shared_song_ids) return;
      mine.songs = [...kept, ...added];
      mine.shared_song_ids = [...theirIds];
      mine.updatedAt = Date.now();
      this.saveCustomPlaylists();
      if (!added.length && !removed) return;
      if (this.currentCustomPlaylistId === playlistId) this.loadCustomPlaylistIntoView(playlistId);
      const parts = [added.length && `${added.length} added`, removed && `${removed} removed`].filter(Boolean);
      this.showToast(`"${mine.name}" was updated by ${mine.owner_name || 'your friend'}: ${parts.join(', ')}`);
    } catch (e) { /* offline: keep the saved copy */ }
  }

  async openSharePlaylistModal(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    this.triggerHaptic(15);

    if (this.sharePlName) this.sharePlName.innerText = pl.name || 'Custom Playlist';
    const count = (pl.songs || []).length;
    if (this.sharePlMeta) this.sharePlMeta.innerText = `${count} ${count === 1 ? 'song' : 'songs'}`;
    if (this.sharePlCover) this.sharePlCover.src = pl.cover_url || (pl.songs?.[0]?.cover_url) || 'icon.png';
    if (this.shareCodeDisplay) this.shareCodeDisplay.innerText = pl.share_code || 'GENERATING...';
    if (this.sharePlQrImg) {
      if (pl.share_code) {
        this.sharePlQrImg.src = this.shareQrUrl(pl.share_code);
      } else {
        this.sharePlQrImg.src = '';
      }
    }

    this.openModal(this.modalSharePlaylist);

    // Someone else's playlist: pass on their link, so friends follow the original.
    if (pl.is_shared && pl.share_code) return;

    try {
      const baseUrl = this.getServerBaseUrl();
      const token = this.getAuthToken();
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(`${baseUrl}/api/playlist/share`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ playlist: pl })
      });
      const data = await res.json();
      if (data.success && data.share_code) {
        pl.share_code = data.share_code;
        this.rememberSharedVersion(pl);
        this.saveCustomPlaylists();
        if (this.shareCodeDisplay) this.shareCodeDisplay.innerText = data.share_code;
        if (this.sharePlQrImg) {
          this.sharePlQrImg.src = this.shareQrUrl(data.share_code);
        }
        const fullUrl = `${this.getPublicShareBase()}/?share=${data.share_code}`;
        navigator.clipboard?.writeText(fullUrl).catch(() => { });
        this.showToast(`✨ Share link ready! Code: ${data.share_code}`);
      } else {
        if (this.shareCodeDisplay) this.shareCodeDisplay.innerText = 'PL-ERROR';
        this.showToast('Could not generate share code');
      }
    } catch (e) {
      if (this.shareCodeDisplay) this.shareCodeDisplay.innerText = 'PL-OFFLINE';
      this.showToast('Server not reachable to generate share link');
    }
  }

  displaySharedPlaylistPreview(pl) {
    if (!pl) return;
    this.pendingReceivedPlaylist = pl;
    if (this.receivedPlTitle) this.receivedPlTitle.innerText = pl.name;
    if (this.receivedPlSubtitle) this.receivedPlSubtitle.innerText = `Shared by ${pl.owner_name || 'Friend'} • ${pl.track_count || pl.songs?.length || 0} songs`;
    if (this.receivedPlCover) this.receivedPlCover.src = pl.cover_url || pl.songs?.[0]?.cover_url || 'icon.png';

    if (this.receivedTracksPreview) {
      const previewList = (pl.songs || []).slice(0, 5);
      const remaining = (pl.songs || []).length - previewList.length;
      this.receivedTracksPreview.innerHTML = previewList.map((t, idx) => `
        <div style="display:flex; justify-content:space-between; align-items:center; padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,0.06);">
          <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:82%;">
            <span style="color:var(--text-subdued); margin-right:6px; font-size:11px;">${idx + 1}.</span>
            <span style="font-weight:600; color:#fff;">${escapeHtml(t.title)}</span>
            <span style="color:var(--text-subdued); font-size:11px;"> - ${escapeHtml(t.artist)}</span>
          </div>
          <span style="color:var(--text-subdued); font-size:11px;">${t.duration || ''}</span>
        </div>
      `).join('') + (remaining > 0 ? `<div style="text-align:center; padding-top:8px; font-size:11.5px; color:var(--theme-primary, var(--accent-green)); font-weight:700;">+ ${remaining} more songs in playlist</div>` : '');
    }

    this.openModal(this.modalSharedReceived);
    this.triggerHaptic(25);
  }

  async promptImportSharedPlaylist(shareCode) {
    if (!shareCode) return;
    const cleanCode = shareCode.trim().replace(/^.*share=/, '').replace(/^.*shared\//, '').replace(/[&#].*$/, '').trim();
    this._sharedPlaylistCache = this._sharedPlaylistCache || new Map();
    try {
      this.showToast('Fetching shared playlist...');
      const baseUrl = this.getServerBaseUrl();
      const res = await fetch(`${baseUrl}/api/playlist/shared/${encodeURIComponent(cleanCode)}`);
      if (!res.ok) throw new Error('Shared playlist not found');
      const data = await res.json();
      if (data.success && data.playlist) {
        this._sharedPlaylistCache.set(cleanCode, data.playlist);
        this.displaySharedPlaylistPreview(data.playlist);
      }
    } catch (e) {
      console.warn('Import shared playlist notice:', e);
      if (this._sharedPlaylistCache.has(cleanCode)) {
        this.displaySharedPlaylistPreview(this._sharedPlaylistCache.get(cleanCode));
        return;
      }
      this.showToast(e.message || 'Shared playlist not found');
    }
  }

  openEditPlaylistModal(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    this.editingPlaylistId = playlistId;
    if (this.inputEditPlaylistName) this.inputEditPlaylistName.value = pl.name;
    if (this.inputEditPlaylistDesc) this.inputEditPlaylistDesc.value = pl.description || '';
    this.openModal(this.modalEditPlaylist);
    setTimeout(() => this.inputEditPlaylistName?.focus(), 150);
  }

  saveEditedPlaylist() {
    if (!this.editingPlaylistId) return;
    const pl = this.customPlaylists.find(p => p.id === this.editingPlaylistId);
    if (!pl) return;

    const newName = this.inputEditPlaylistName.value.trim();
    const newDesc = this.inputEditPlaylistDesc.value.trim();
    if (!newName) {
      this.showToast('Please enter a playlist name');
      return;
    }

    pl.name = newName;
    pl.title = newName;
    pl.description = newDesc || 'Custom Musiqora Playlist';
    pl.updatedAt = Date.now();
    this.saveCustomPlaylists();
    this.sendDeltaMutation('UPDATE_PLAYLIST', {
      playlist_id: pl.id,
      name: pl.name,
      description: pl.description,
      cover_url: pl.cover_url,
      updatedAt: pl.updatedAt
    });
    this.closeModal(this.modalEditPlaylist);
    this.showToast(`Saved "${pl.name}" ✓`);

    if (this.currentCustomPlaylistId === pl.id) {
      this.loadCustomPlaylistIntoView(pl.id);
    }
  }

  deleteCustomPlaylist(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    const name = pl.name;
    this.customPlaylists = this.customPlaylists.filter(p => p.id !== playlistId);
    if (!this.deletedPlaylistIds) this.deletedPlaylistIds = new Set();
    this.deletedPlaylistIds.add(playlistId);
    localStorage.setItem('musiqora_deleted_playlist_ids', JSON.stringify(Array.from(this.deletedPlaylistIds)));
    if (this.currentUser && this.currentUser.id) {
      try {
        const key = 'musiqora_pending_tombstones_' + this.currentUser.id;
        const tb = JSON.parse(localStorage.getItem(key) || '{"deleted_playlist_ids":[],"unliked_songs":[]}');
        if (!tb.deleted_playlist_ids.includes(playlistId)) tb.deleted_playlist_ids.push(playlistId);
        localStorage.setItem(key, JSON.stringify(tb));
      } catch (_) { }
    }
    if (this.currentUser && this.currentUser.email) {
      try {
        const bkpKey = 'musiqora_pl_backup_' + this.currentUser.email.toLowerCase().trim();
        const bkp = localStorage.getItem(bkpKey);
        if (bkp) {
          const parsed = (JSON.parse(bkp) || []).filter(p => p.id !== playlistId);
          localStorage.setItem(bkpKey, JSON.stringify(parsed));
        }
      } catch (_) { }
    }
    this.saveCustomPlaylists();
    this.sendDeltaMutation('DELETE_PLAYLIST', { playlist_id: playlistId });
    this.handleCloudSync(false);
    if (this.currentCustomPlaylistId === playlistId) {
      this.currentCustomPlaylistId = null;
      this.currentPlaylistSongs = [];
    }
    this.showToast(`Deleted "${name}" ✓`);
    this.switchTab('library');
    this.renderUnifiedLibrary();
    this.renderLibraryPlaylists();
  }

  openDeleteConfirmationModal(title, message, onConfirm) {
    if (this.confirmDeleteTitle) this.confirmDeleteTitle.innerText = title;
    if (this.confirmDeleteMessage) this.confirmDeleteMessage.innerText = message;
    this.onConfirmDeleteAction = onConfirm;
    this.openModal(this.modalConfirmDelete);
  }

  togglePlaylistSelectionMode(forceState) {
    if (typeof forceState === 'boolean') {
      this.isPlaylistSelectionMode = forceState;
    } else {
      this.isPlaylistSelectionMode = !this.isPlaylistSelectionMode;
    }

    if (!this.isPlaylistSelectionMode) {
      this.selectedPlaylistIds.clear();
      if (this.libSelectionBar) this.libSelectionBar.style.display = 'none';
      if (this.btnLibSelectMode) this.btnLibSelectMode.classList.remove('active');
      if (this.libSelectBtnText) this.libSelectBtnText.innerText = 'Select';
    } else {
      if (this.libSelectionBar) this.libSelectionBar.style.display = 'block';
      if (this.btnLibSelectMode) this.btnLibSelectMode.classList.add('active');
      if (this.libSelectBtnText) this.libSelectBtnText.innerText = 'Done';
      this.updatePlaylistSelectionUI();
    }

    this.renderUnifiedLibrary();
  }

  toggleSelectAllPlaylists() {
    const allSelected = this.customPlaylists.length > 0 && this.selectedPlaylistIds.size === this.customPlaylists.length;
    if (allSelected) {
      this.selectedPlaylistIds.clear();
    } else {
      this.customPlaylists.forEach(p => this.selectedPlaylistIds.add(p.id));
    }
    this.updatePlaylistSelectionUI();
  }

  updatePlaylistSelectionUI() {
    const count = this.selectedPlaylistIds.size;
    if (this.libSelectionCount) {
      this.libSelectionCount.innerText = `${count} selected`;
    }
    if (this.libDeleteBtnText) {
      this.libDeleteBtnText.innerText = count > 0 ? `Delete (${count})` : 'Delete';
    }
    if (this.btnDeleteSelectedPlaylists) {
      this.btnDeleteSelectedPlaylists.disabled = (count === 0);
      this.btnDeleteSelectedPlaylists.classList.toggle('disabled', count === 0);
    }
    if (this.btnLibSelectAll) {
      const allSelected = this.customPlaylists.length > 0 && this.selectedPlaylistIds.size === this.customPlaylists.length;
      this.btnLibSelectAll.innerText = allSelected ? 'Deselect all' : 'Select all';
    }
    document.querySelectorAll('.lib-playlist-row[data-pl-id]').forEach(row => {
      const id = row.dataset.plId;
      const isSel = this.selectedPlaylistIds.has(id);
      row.classList.toggle('is-selected-pl', isSel);
      const cb = row.querySelector('.lib-select-checkbox');
      if (cb) {
        cb.classList.toggle('checked', isSel);
        cb.innerHTML = isSel ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>` : '';
      }
    });
  }

  requestDeleteSelectedPlaylists() {
    if (this.selectedPlaylistIds.size === 0) {
      this.showToast('Please select at least one playlist');
      return;
    }
    const count = this.selectedPlaylistIds.size;
    let title = `Delete ${count} Playlists?`;
    let message = `This will permanently delete the selected ${count} playlists from Your Library.`;
    if (count === 1) {
      const plId = [...this.selectedPlaylistIds][0];
      const pl = this.customPlaylists.find(p => p.id === plId);
      const name = pl ? pl.name : 'this playlist';
      title = `Delete "${name}"?`;
      message = `This will permanently delete "${name}" from Your Library.`;
    }
    this.openDeleteConfirmationModal(title, message, () => {
      this.confirmDeleteSelectedPlaylists();
    });
  }

  confirmDeleteSelectedPlaylists() {
    if (this.selectedPlaylistIds.size === 0) return;
    const count = this.selectedPlaylistIds.size;
    if (!this.deletedPlaylistIds) this.deletedPlaylistIds = new Set();
    this.selectedPlaylistIds.forEach(id => this.deletedPlaylistIds.add(id));
    const toDelete = Array.from(this.selectedPlaylistIds);
    toDelete.forEach(id => {
      this.deletedPlaylistIds.add(id);
      this.sendDeltaMutation('DELETE_PLAYLIST', { playlist_id: id });
    });
    localStorage.setItem('musiqora_deleted_playlist_ids', JSON.stringify(Array.from(this.deletedPlaylistIds)));
    if (this.currentUser && this.currentUser.id) {
      try {
        const key = 'musiqora_pending_tombstones_' + this.currentUser.id;
        const tb = JSON.parse(localStorage.getItem(key) || '{"deleted_playlist_ids":[],"unliked_songs":[]}');
        toDelete.forEach(id => {
          if (!tb.deleted_playlist_ids.includes(id)) tb.deleted_playlist_ids.push(id);
        });
        localStorage.setItem(key, JSON.stringify(tb));
      } catch (_) { }
    }
    if (this.currentUser && this.currentUser.email) {
      try {
        const bkpKey = 'musiqora_pl_backup_' + this.currentUser.email.toLowerCase().trim();
        const bkp = localStorage.getItem(bkpKey);
        if (bkp) {
          const parsed = (JSON.parse(bkp) || []).filter(p => !this.selectedPlaylistIds.has(p.id));
          localStorage.setItem(bkpKey, JSON.stringify(parsed));
        }
      } catch (_) { }
    }
    this.customPlaylists = this.customPlaylists.filter(p => !this.selectedPlaylistIds.has(p.id));
    this.saveCustomPlaylists();
    this.handleCloudSync(false);

    if (this.currentCustomPlaylistId && this.selectedPlaylistIds.has(this.currentCustomPlaylistId)) {
      this.currentCustomPlaylistId = null;
      this.currentPlaylistSongs = [];
      this.switchTab('library');
    }

    this.showToast(`Deleted ${count} playlist${count > 1 ? 's' : ''} ✓`);
    this.togglePlaylistSelectionMode(false);
    this.renderUnifiedLibrary();
    this.renderLibraryPlaylists();
  }

  updateLibraryPinnedCounts() {
    try {
      const likedCount = this.getLikedCount();
      const dlCount = this.downloadedTracksMap ? this.downloadedTracksMap.size : 0;
      const likedBadge = document.getElementById('lib-pinned-liked-count');
      if (likedBadge) likedBadge.innerText = `${likedCount} songs`;
      const dlBadge = document.getElementById('lib-pinned-download-count');
      if (dlBadge) dlBadge.innerText = `${dlCount} downloaded`;
    } catch (e) {
      console.warn('updateLibraryPinnedCounts error:', e);
    }
  }

  renderLibrary() {
    if (typeof this.renderUnifiedLibrary === 'function') {
      this.renderUnifiedLibrary();
    } else if (typeof this.renderLibraryPlaylists === 'function') {
      this.renderLibraryPlaylists();
    }
  }

  renderLibraryPlaylists() {
    this.setLibraryActiveChip('playlists');
    this.renderUnifiedLibrary();
  }

  renderLibraryDownloaded() {
    this.setLibraryActiveChip('downloaded');
    this.updateSortLabel();
    this.updateOfflineStorageInfo();
    let tracks = [...this.downloadedTracksMap.values()];

    if (this.librarySearchQuery) {
      tracks = tracks.filter(t =>
        (t.title && t.title.toLowerCase().includes(this.librarySearchQuery)) ||
        (t.artist && t.artist.toLowerCase().includes(this.librarySearchQuery))
      );
    }

    if (this.librarySortMode === 'alphabetical') {
      tracks.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    } else if (this.librarySortMode === 'creator') {
      tracks.sort((a, b) => (a.artist || '').localeCompare(b.artist || ''));
    }

    if (tracks.length === 0) {
      this.libraryTracksList.innerHTML = `
        <div style="padding: 40px 20px; text-align: center; color: var(--text-subdued);">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="currentColor" style="opacity: 0.3; margin-bottom: 12px;"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14l-4-4 1.41-1.41L11 13.17V7h2v6.17l2.59-2.58L17 12l-5 4z"/></svg>
          <div style="font-weight: 700; color: #fff; margin-bottom: 4px;">${this.librarySearchQuery ? 'No matching downloaded songs' : 'No downloaded songs yet'}</div>
          <div style="font-size: 13px;">${this.librarySearchQuery ? `No results for "${this.librarySearchQuery}"` : 'Tap the download button on any song to save it for offline listening!'}</div>
        </div>
      `;
      return;
    }

    this.currentPlaylistName = 'Downloaded Songs';
    this.currentCustomPlaylistId = null;
    this.currentPlaylistSongs = tracks;

    if (this._libDownloadedObserver) {
      this._libDownloadedObserver.disconnect();
      this._libDownloadedObserver = null;
    }

    const BATCH_SIZE = 35;
    if (tracks.length <= BATCH_SIZE) {
      this.libraryTracksList.innerHTML = tracks.map((s, idx) => this.renderSongRowHtml(s, idx, false)).join('');
      this.attachTracklistEvents(this.libraryTracksList, tracks, false);
      return;
    }

    let renderedCount = BATCH_SIZE;
    const initialBatch = tracks.slice(0, BATCH_SIZE);
    this.libraryTracksList.innerHTML = initialBatch.map((s, idx) => this.renderSongRowHtml(s, idx, false)).join('');
    this.attachTracklistEvents(this.libraryTracksList, tracks, false);

    const sentinel = document.createElement('div');
    sentinel.className = 'tracklist-lazy-sentinel';
    sentinel.style.height = '40px';
    this.libraryTracksList.appendChild(sentinel);

    this._libDownloadedObserver = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && renderedCount < tracks.length) {
        const nextBatch = tracks.slice(renderedCount, renderedCount + BATCH_SIZE);
        const tempDiv = document.createElement('div');
        tempDiv.innerHTML = nextBatch.map((s, i) => this.renderSongRowHtml(s, renderedCount + i, false)).join('');
        while (tempDiv.firstChild) {
          this.libraryTracksList.insertBefore(tempDiv.firstChild, sentinel);
        }
        renderedCount += nextBatch.length;
        this.attachTracklistEvents(this.libraryTracksList, tracks, false);

        if (renderedCount >= tracks.length) {
          this._libDownloadedObserver?.disconnect();
          this._libDownloadedObserver = null;
          sentinel.remove();
        }
      }
    }, { rootMargin: '300px' });
    this._libDownloadedObserver.observe(sentinel);
  }

  renderLibraryLiked() {
    this.openLikedSongsView();
  }

  getLikedTracksList() {
    const likedTracks = [];
    if (!this.likedSongs) return likedTracks;
    const findInCustomPlaylists = (id) => {
      for (const pl of (this.customPlaylists || [])) {
        const hit = (pl.songs || []).find(s => s && s.id === id);
        if (hit) return hit;
      }
      return null;
    };
    this.likedSongs.forEach(id => {
      const cached = this.likedTracksCache && this.likedTracksCache[id];
      if (cached) {
        likedTracks.push(cached);
      } else {
        const t = (this.downloadedTracksMap && this.downloadedTracksMap.get(id)) ||
          (this.recentlyPlayed || []).find(s => s && s.id === id) ||
          (this.currentPlaylistSongs || []).find(s => s && s.id === id) ||
          findInCustomPlaylists(id);
        if (t) likedTracks.push(t);
      }
    });
    return likedTracks;
  }

  getLikedCount() {
    return this.getLikedTracksList().length;
  }

  openLikedSongsView() {
    const likedTracks = this.getLikedTracksList();

    this.currentPlaylistName = 'Liked Songs';
    this.currentCustomPlaylistId = null;
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;
    this.currentPlaylistSongs = likedTracks;
    if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';
    if (this.artistDiscographySection) this.artistDiscographySection.style.display = 'none';

    this.recordPlaylistInteraction({
      id: 'liked-songs',
      type: 'liked',
      title: 'Liked Songs',
      cover_url: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="%23450af5"/><stop offset="100%" stop-color="%238e8ee5"/></linearGradient></defs><rect width="300" height="300" rx="16" fill="url(%23g)"/><path d="M150 220l-14.5-13.2C84 160 50 129 50 91.5 50 60.7 74.2 36.5 105 36.5c17.4 0 34.1 8.1 45 20.9 10.9-12.8 27.6-20.9 45-20.9 30.8 0 55 24.2 55 55 0 37.5-34 68.5-85.5 115.3L150 220z" fill="%23ffffff"/></svg>',
      subtitle: `${likedTracks.length} songs`
    }, false);

    this.heroArt.style.borderRadius = '12px';
    this.heroTitle.innerText = 'Liked Songs';
    this.heroStats.innerText = `${likedTracks.length} ${likedTracks.length === 1 ? 'song' : 'songs'}`;
    this.heroArt.src = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="%23450af5"/><stop offset="100%" stop-color="%238e8ee5"/></linearGradient></defs><rect width="300" height="300" rx="16" fill="url(%23g)"/><path d="M150 220l-14.5-13.2C84 160 50 129 50 91.5 50 60.7 74.2 36.5 105 36.5c17.4 0 34.1 8.1 45 20.9 10.9-12.8 27.6-20.9 45-20.9 30.8 0 55 24.2 55 55 0 37.5-34 68.5-85.5 115.3L150 220z" fill="%23ffffff"/></svg>';
    this.extractAndApplyAmbientTheme('#450af5');
    this.renderPlaylistTracklist(likedTracks);
    this.switchTab('playlist');
  }

  renderLibraryHistory() {
    this.setLibraryActiveChip('history');
    if (this.recentlyPlayed.length === 0) {
      this.libraryTracksList.innerHTML = `
        <div style="padding: 40px 20px; text-align: center; color: var(--text-subdued);">
          <div style="font-size: 32px; margin-bottom: 8px;">🕒</div>
          <div style="font-weight: 700; color: #fff; margin-bottom: 4px;">Listening history is empty</div>
          <div style="font-size: 13px;">Play your favorite songs and they will appear here!</div>
        </div>
      `;
      return;
    }

    this.currentPlaylistName = 'Listening History';
    this.currentCustomPlaylistId = null;
    this.currentPlaylistSongs = this.recentlyPlayed;

    this.libraryTracksList.innerHTML = this.recentlyPlayed.map((s, idx) => this.renderSongRowHtml(s, idx, false)).join('');
    this.attachTracklistEvents(this.libraryTracksList, this.recentlyPlayed, false);
  }

  // ================= SYNCHRONIZED KARAOKE LYRICS =================

  async fetchLyrics(track) {
    if (!track) return;
    this.lyricsLines = [];
    this.hasSyncedLyrics = false;
    this.currentLyricIndex = -1;
    this.lyricsTrackId = track.id;

    const cacheKey = `musiqora_lyrics_${track.id}`;
    let cached = null;

    // 1. Check offline cache or track's embedded lyrics_data first
    if (track.lyrics_data) {
      cached = track.lyrics_data;
    } else {
      try {
        const raw = localStorage.getItem(cacheKey);
        if (raw) cached = JSON.parse(raw);
      } catch (e) { }
    }

    if (cached) {
      this.parseAndSetLyricsData(cached, true);
    }

    // An open lyrics screen must not keep showing the previous song's words
    if (!this.lyricsLines.length && this.modalLyrics?.classList.contains('active')) this.renderLyrics();

    // 2. Fetch fresh lyrics from network if online
    try {
      const res = await fetch(`/api/online/lyrics?track=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}`);
      if (!res.ok) {
        if (cached && this.lyricsOfflineBadge) {
          this.lyricsOfflineBadge.style.display = 'inline-block';
        }
        return;
      }
      const data = await res.json();
      if (this.lyricsTrackId !== track.id) return; // the song changed while this was loading

      if ((data.lines && data.lines.length > 0) || data.plain) {
        try {
          localStorage.setItem(cacheKey, JSON.stringify(data));
        } catch (storageErr) {
          console.warn('Lyrics cache storage failed', storageErr);
        }

        // If track is in downloaded catalog, persist lyrics data with it
        if (this.downloadedTracksMap.has(track.id)) {
          const dTrack = this.downloadedTracksMap.get(track.id);
          dTrack.lyrics_data = data;
          this.downloadedTracksMap.set(track.id, dTrack);
          localStorage.setItem('spotify_offline_catalog', JSON.stringify([...this.downloadedTracksMap.values()]));
        }

        this.parseAndSetLyricsData(data, false);
      }
    } catch (e) {
      console.warn('Lyrics fetch network error', e);
      if (cached && this.lyricsOfflineBadge) {
        this.lyricsOfflineBadge.style.display = 'inline-block';
      }
    }
  }

  parseAndSetLyricsData(data, isOfflineSource = false) {
    if (!data) return;
    if (data.synced && data.lines && data.lines.length > 0) {
      this.lyricsLines = data.lines;
      this.hasSyncedLyrics = true;
    } else if (data.lines && data.lines.length > 0) {
      this.lyricsLines = data.lines.map(l => ({
        time: typeof l.time === 'number' ? l.time : -1,
        text: l.text || (typeof l === 'string' ? l : '')
      }));
      this.hasSyncedLyrics = false;
    } else if (data.plain) {
      this.lyricsLines = data.plain.split('\n').map(l => ({ time: -1, text: l.trim() })).filter(l => l.text);
      this.hasSyncedLyrics = false;
    }

    if (this.lyricsOfflineBadge) {
      this.lyricsOfflineBadge.style.display = isOfflineSource ? 'inline-block' : 'none';
    }

    if (this.lyricsPrevCurr && this.lyricsLines.length > 0) {
      this.lyricsPrevCurr.innerText = this.lyricsLines[0].text || '♪';
    }
    if (this.lyricsPrevNext && this.lyricsLines.length > 1) {
      this.lyricsPrevNext.innerText = this.lyricsLines[1].text || '';
    }

    if (this.modalLyrics && this.modalLyrics.classList.contains('active')) {
      this.renderLyrics();
    }
  }

  async cacheTrackLyricsForOffline(track) {
    if (!track || !track.id) return;
    const cacheKey = `musiqora_lyrics_${track.id}`;
    if (localStorage.getItem(cacheKey)) return; // already cached
    try {
      const res = await fetch(`/api/online/lyrics?track=${encodeURIComponent(track.title)}&artist=${encodeURIComponent(track.artist)}`);
      if (!res.ok) return;
      const data = await res.json();
      if ((data.lines && data.lines.length > 0) || data.plain) {
        localStorage.setItem(cacheKey, JSON.stringify(data));
        if (this.downloadedTracksMap.has(track.id)) {
          const dTrack = this.downloadedTracksMap.get(track.id);
          dTrack.lyrics_data = data;
          this.downloadedTracksMap.set(track.id, dTrack);
          localStorage.setItem('spotify_offline_catalog', JSON.stringify([...this.downloadedTracksMap.values()]));
        }
      }
    } catch (e) {
      console.warn('Background lyrics cache error:', e);
    }
  }

  renderLyrics() {
    this.lyricsSongTitle.innerText = this.currentTrack ? this.currentTrack.title : 'Lyrics';
    if (this.lyricsScrollBox) {
      this.lyricsScrollBox.style.setProperty('--lyrics-scale', this.lyricsFontSizeScale || 1.0);
    }

    // Dynamic Ambient Glow from Track dominant color
    if (this.lyricsAmbientBackdrop) {
      const color1 = this.currentDominantColor || 'rgba(var(--accent-rgb), 0.35)';
      const color2 = this.accentColor || 'rgba(168, 85, 247, 0.28)';
      this.lyricsAmbientBackdrop.style.setProperty('--lyrics-glow-1', color1);
      this.lyricsAmbientBackdrop.style.setProperty('--lyrics-glow-2', color2);
    }

    if (this.lyricsLines.length === 0) {
      this.lyricsScrollBox.innerHTML = `
        <div class="lyric-line active" style="text-align: center; margin-top: 40px;">
          No lyrics for this song yet
        </div>
      `;
      return;
    }

    this.lyricsScrollBox.innerHTML = this.lyricsLines.map((l, i) => {
      const displayTxt = this.isRomanScriptActive ? this.transliterateToRoman(l.text) : (l.text || '♪');
      return `
        <div class="lyric-line" id="lyric-${i}" data-time="${l.time}">
          ${escapeHtml(displayTxt)}
        </div>
      `;
    }).join('');

    // Clicking a lyric seeks to that time
    this.lyricsScrollBox.querySelectorAll('.lyric-line').forEach((line, idx) => {
      line.addEventListener('click', () => {
        const t = parseFloat(line.dataset.time);
        const dur = this.getActiveDuration();
        if (t >= 0 && this.audio && dur > 0) {
          this.triggerHaptic(15);
          this.seekAudio(t);
          const pct = (t / dur) * 100;
          this.scrubSlider.value = pct;
          this.scrubSlider.style.setProperty('--progress', pct + '%');
          this.miniProgressLine.style.width = pct + '%';
          this.timeCurrent.innerText = this.formatTime(t);
          this.timeDuration.innerText = this.formatTime(dur);
        }
      });
    });
  }

  updateActiveLyric(currentTime) {
    // Update In-Lyrics Mini Transport Bar scrubber & timers
    const dur = this.getActiveDuration();
    if (dur > 0 && this.lyricsMiniProgressFill) {
      const pct = Math.min(100, Math.max(0, (currentTime / dur) * 100));
      this.lyricsMiniProgressFill.style.width = pct + '%';
      if (this.lyricsMiniTimeCurr) this.lyricsMiniTimeCurr.innerText = this.formatTime(currentTime);
      if (this.lyricsMiniTimeDur) this.lyricsMiniTimeDur.innerText = this.formatTime(dur);
    }

    if (!this.hasSyncedLyrics || this.lyricsLines.length === 0) return;

    let activeIdx = -1;
    for (let i = 0; i < this.lyricsLines.length; i++) {
      if (currentTime >= this.lyricsLines[i].time) {
        activeIdx = i;
      } else {
        break;
      }
    }

    if (activeIdx !== this.currentLyricIndex && activeIdx !== -1) {
      this.currentLyricIndex = activeIdx;

      document.querySelectorAll('.lyric-line').forEach((el, i) => {
        el.classList.toggle('active', i === activeIdx);
        el.classList.toggle('past', i < activeIdx);
      });

      const activeEl = document.getElementById(`lyric-${activeIdx}`);
      if (activeEl && this.lyricsScrollBox && !this.isUserScrollingLyrics) {
        activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }

      // Update In-Sheet Live Lyrics Preview Card
      if (this.lyricsPrevCurr) {
        const text = this.isRomanScriptActive ? this.transliterateToRoman(this.lyricsLines[activeIdx].text) : (this.lyricsLines[activeIdx].text || '♪');
        this.lyricsPrevCurr.innerText = text;
      }
      if (this.lyricsPrevNext) {
        const nextLine = this.lyricsLines[activeIdx + 1];
        const nextText = nextLine ? (this.isRomanScriptActive ? this.transliterateToRoman(nextLine.text) : (nextLine.text || '♪')) : '';
        this.lyricsPrevNext.innerText = nextText;
      }
    }

    // Check if user has scrolled away from playing line
    if (this.btnLyricsJumpSync && this.currentLyricIndex >= 0 && this.lyricsScrollBox) {
      const activeEl = document.getElementById(`lyric-${this.currentLyricIndex}`);
      if (activeEl) {
        const boxRect = this.lyricsScrollBox.getBoundingClientRect();
        const lineRect = activeEl.getBoundingClientRect();
        const dist = Math.abs((lineRect.top + lineRect.height / 2) - (boxRect.top + boxRect.height / 2));
        if (dist > 130) {
          this.btnLyricsJumpSync.style.display = 'inline-flex';
        } else {
          this.btnLyricsJumpSync.style.display = 'none';
        }
      }
    }
  }

  jumpToActiveLyric() {
    this.isUserScrollingLyrics = false;
    const activeEl = document.getElementById(`lyric-${this.currentLyricIndex}`);
    if (activeEl && this.lyricsScrollBox) {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (this.btnLyricsJumpSync) {
      this.btnLyricsJumpSync.style.display = 'none';
    }
    this.triggerHaptic(15);
  }

  toggleSingMode() {
    this.ensureAudioDsp();
    this.isSingModeActive = !this.isSingModeActive;
    this.triggerHaptic(25);
    if (this.btnLyricsSing) {
      this.btnLyricsSing.classList.toggle('sing-active', this.isSingModeActive);
    }
    if (this.audioCtx && this.vocalCutFilter && this.vocalPresenceCut) {
      const targetCut1 = this.isSingModeActive ? -28 : 0;
      const targetCut2 = this.isSingModeActive ? -20 : 0;
      const now = this.audioCtx.currentTime;
      this.vocalCutFilter.gain.cancelScheduledValues(now);
      this.vocalCutFilter.gain.setTargetAtTime(targetCut1, now, 0.08);
      this.vocalPresenceCut.gain.cancelScheduledValues(now);
      this.vocalPresenceCut.gain.setTargetAtTime(targetCut2, now, 0.08);
    }
    if (this.isSingModeActive) {
      this.showToast('🎤 Sing Mode Active: Vocals Reduced for Karaoke!');
    } else {
      this.showToast('Sing Mode OFF: Original Vocals Restored');
    }
  }

  toggleScriptMode() {
    this.isRomanScriptActive = !this.isRomanScriptActive;
    this.triggerHaptic(20);
    if (this.btnLyricsScript) {
      this.btnLyricsScript.classList.toggle('active', this.isRomanScriptActive);
    }
    this.renderLyrics();
    this.showToast(this.isRomanScriptActive ? '🔤 Tanglish / Roman Script Active' : 'Original Script Active');
  }

  transliterateToRoman(text) {
    if (!text) return '';

    const TAMIL_CONSONANTS = {
      '\u0B95': 'k', '\u0B99': 'ng', '\u0B9A': 'ch', '\u0B9C': 'j', '\u0B9E': 'nj',
      '\u0B9F': 't', '\u0BA3': 'n', '\u0BA4': 'th', '\u0BA8': 'n', '\u0BA9': 'n',
      '\u0BAA': 'p', '\u0BAE': 'm', '\u0BAF': 'y', '\u0BB0': 'r', '\u0BB1': 'r',
      '\u0BB2': 'l', '\u0BB3': 'l', '\u0BB4': 'zh', '\u0BB5': 'v', '\u0BB6': 'sh',
      '\u0BB7': 'sh', '\u0BB8': 's', '\u0BB9': 'h'
    };

    const TAMIL_VOWELS = {
      '\u0B85': 'a', '\u0B86': 'aa', '\u0B87': 'i', '\u0B88': 'ee',
      '\u0B89': 'u', '\u0B8A': 'oo', '\u0B8E': 'e', '\u0B8F': 'ae',
      '\u0B90': 'ai', '\u0B92': 'o', '\u0B93': 'oa', '\u0B94': 'au',
      '\u0B83': 'ah'
    };

    const TAMIL_VOWEL_SIGNS = {
      '\u0BBE': 'aa', '\u0BBF': 'i', '\u0BC0': 'ee', '\u0BC1': 'u',
      '\u0BC2': 'oo', '\u0BC6': 'e', '\u0BC7': 'ae', '\u0BC8': 'ai',
      '\u0BCA': 'o', '\u0BCB': 'oa', '\u0BCC': 'au', '\u0BCD': ''
    };

    const HINDI_CONSONANTS = {
      '\u0915': 'k', '\u0916': 'kh', '\u0917': 'g', '\u0918': 'gh',
      '\u091A': 'ch', '\u091B': 'chh', '\u091C': 'j', '\u091D': 'jh',
      '\u091F': 't', '\u0920': 'th', '\u0921': 'd', '\u0922': 'dh', '\u0923': 'n',
      '\u0924': 't', '\u0925': 'th', '\u0926': 'd', '\u0927': 'dh', '\u0928': 'n',
      '\u092A': 'p', '\u092B': 'ph', '\u092C': 'b', '\u092D': 'bh', '\u092E': 'm',
      '\u092F': 'y', '\u0930': 'r', '\u0932': 'l', '\u0935': 'v', '\u0936': 'sh',
      '\u0937': 'sh', '\u0938': 's', '\u0939': 'h'
    };

    const HINDI_VOWELS = {
      '\u0905': 'a', '\u0906': 'aa', '\u0907': 'i', '\u0908': 'ee',
      '\u0909': 'u', '\u090A': 'oo', '\u090F': 'e', '\u0910': 'ai',
      '\u0913': 'o', '\u0914': 'au'
    };

    const HINDI_VOWEL_SIGNS = {
      '\u093E': 'aa', '\u093F': 'i', '\u0940': 'ee', '\u0941': 'u',
      '\u0942': 'oo', '\u0947': 'e', '\u0948': 'ai', '\u094B': 'o',
      '\u094C': 'au', '\u094D': ''
    };

    let out = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1];

      if (TAMIL_CONSONANTS[ch]) {
        const base = TAMIL_CONSONANTS[ch];
        if (next === '\u0BCD') {
          out += base;
          i++;
        } else if (TAMIL_VOWEL_SIGNS[next] !== undefined) {
          out += base + TAMIL_VOWEL_SIGNS[next];
          i++;
        } else {
          out += base + 'a';
        }
        continue;
      }
      if (TAMIL_VOWELS[ch]) {
        out += TAMIL_VOWELS[ch];
        continue;
      }

      if (HINDI_CONSONANTS[ch]) {
        const base = HINDI_CONSONANTS[ch];
        if (next === '\u094D') {
          out += base;
          i++;
        } else if (HINDI_VOWEL_SIGNS[next] !== undefined) {
          out += base + HINDI_VOWEL_SIGNS[next];
          i++;
        } else {
          out += base + 'a';
        }
        continue;
      }
      if (HINDI_VOWELS[ch]) {
        out += HINDI_VOWELS[ch];
        continue;
      }

      out += ch;
    }

    return out.charAt(0).toUpperCase() + out.slice(1);
  }

  // ================= MEDIA SESSION (LOCK SCREEN) =================

  updateMediaSession(track) {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album || 'Musiqora',
        artwork: [
          { src: this.getTrackCover(track) || 'icon.png', sizes: '500x500', type: 'image/jpeg' }
        ]
      });

      navigator.mediaSession.setActionHandler('play', () => this.playAudio());
      navigator.mediaSession.setActionHandler('pause', () => this.pauseAudio());
      navigator.mediaSession.setActionHandler('previoustrack', () => this.playPrev(true));
      navigator.mediaSession.setActionHandler('nexttrack', () => this.playNext(true));
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        const dur = this.getActiveDuration();
        if (details.seekTime !== undefined && dur > 0) {
          const targetTime = Math.max(0, Math.min(dur, details.seekTime));
          this.seekAudio(targetTime);
          const pct = (targetTime / dur) * 100;
          this.scrubSlider.value = pct;
          this.scrubSlider.style.setProperty('--progress', pct + '%');
          this.miniProgressLine.style.width = pct + '%';
          this.timeCurrent.innerText = this.formatTime(targetTime);
          this.timeDuration.innerText = this.formatTime(dur);
        }
      });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        this.seekRelative(-(details?.seekOffset || 15));
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        this.seekRelative(details?.seekOffset || 15);
      });
    }
  }

  // ================= UI HELPERS & NAVIGATION =================

  handleBackButton() {
    // 1. Close any open popup sheets or modals first
    const modals = [
      this.modalLyrics,
      this.modalEq,
      this.modalTimer,
      this.modalQueue,
      this.modalStorageManager,
      this.modalCustomPlOptions,
      this.modalSharePlaylist,
      this.modalSharedReceived,
      this.modalEditPlaylist,
      this.modalConfirmDelete,
      this.modalSongOptions,
      this.modalAddToPlaylist,
      this.modalCreatePlaylist,
      this.modalDuplicateConfirm
    ];
    for (const m of modals) {
      if (m && (m.classList.contains('active') || m.style.display === 'flex' || m.style.display === 'block')) {
        this.closeModal(m);
        this.triggerHaptic(15);
        return true;
      }
    }

    const anyActiveModal = document.querySelector('.modal.active, .popup-sheet.active, .options-sheet.active, .popup-sheet-overlay.active');
    if (anyActiveModal) {
      this.closeModal(anyActiveModal);
      this.triggerHaptic(15);
      return true;
    }

    // 2. Collapse Now Playing sheet if expanded
    if (this.nowPlayingSheet && (this.nowPlayingSheet.classList.contains('open') || this.nowPlayingSheet.classList.contains('expanded'))) {
      this.closeNowPlayingSheet();
      this.triggerHaptic(15);
      return true;
    }

    // 3. If in Playlist detail view, return to previous tab or home
    if (this.viewPlaylist && this.viewPlaylist.classList.contains('active')) {
      this.switchTab(this.previousTab && this.previousTab !== 'playlist' ? this.previousTab : 'home');
      return true;
    }

    // 4. If in Search or Library tab, return to Home tab
    if ((this.viewSearch && this.viewSearch.classList.contains('active')) ||
      (this.viewLibrary && this.viewLibrary.classList.contains('active'))) {
      this.switchTab('home');
      return true;
    }

    // 5. Already at Home tab with no sheets open; allow native minimize
    return false;
  }

  switchView(target) {
    return this.switchTab(target);
  }

  switchTab(target) {
    if (target === 'create') {
      this.openCreatePlaylistModal();
      return;
    }
    if (target === 'profile') {
      if (!this.isUserLoggedIn()) {
        this.showAuthGateway();
      } else {
        this.refreshAuthModalView();
        this.openModal(this.modalAuth);
      }
      return;
    }

    this.triggerHaptic(10);
    if (target !== 'playlist') {
      if (target !== 'search') {
        this.lastTabBeforeSearch = target;
      }
      this.previousTab = target;
    }
    this.navTabs.forEach(t => t.classList.toggle('active', t.dataset.target === target));
    [this.viewHome, this.viewPlaylist, this.viewSearch, this.viewLibrary, this.viewRooms].forEach(v => {
      if (v) v.classList.remove('active');
    });

    if (target === 'home') {
      if (this.viewHome) this.viewHome.classList.add('active');
      if (this.isUserLoggedIn()) this.syncCloudLibrary();
    } else if (target === 'playlist') {
      if (this.viewPlaylist) this.viewPlaylist.classList.add('active');
    } else if (target === 'search') {
      if (this.viewSearch) {
        this.viewSearch.classList.add('active');
        if (!this.inputSearch.value.trim()) {
          document.getElementById('search-trending-pills-section')?.style.setProperty('display', 'block');
          this.renderRecentSearches();
        }
      }
    } else if (target === 'library') {
      if (this.viewLibrary) {
        this.viewLibrary.classList.add('active');
        this.renderUnifiedLibrary();
        if (this.isUserLoggedIn()) this.syncCloudLibrary();
      }
    } else if (target === 'rooms') {
      if (this.viewRooms) {
        this.viewRooms.classList.add('active');
        if (window.musicRooms) window.musicRooms.loadDiscovery();
      }
    }

    if (this.viewport) this.viewport.scrollTop = 0;
    if (target === 'search') window.musiqoraArtistPhotos?.(this.genreTiles);
    window.musiqoraMotion?.tabChanged(target);
  }

  openNowPlayingSheet() {
    if (!this.nowPlayingSheet?.classList.contains('open')) window.musiqoraMotion?.sheetOpening();
    if (this.nowPlayingSheet) this.nowPlayingSheet.classList.toggle('is-playing', this.isPlaying);
    const wc = document.getElementById('waveform-container');
    if (wc) wc.classList.toggle('playing', this.isPlaying);
    this.triggerHaptic(15);
    this.nowPlayingSheet.classList.add('open', 'expanded');
    this.nowPlayingSheet.style.transform = '';
    const dur = this.getActiveDuration();
    if (dur > 0 && this.audio) {
      this.updateWaveformProgress(this.shownAudio().currentTime / dur);
    }
  }

  initRadialScrubber() {
    this.initSeekBar();
    this.initPlayerExtras();
  }

  initSeekBar() {
    const bar = document.getElementById('waveform-container');
    if (!bar) return;

    let isSeeking = false;
    const seekTo = (clientX) => {
      const rect = bar.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const dur = this.getActiveDuration();
      this.updateWaveformProgress(pct);
      if (dur > 0) this.seekToTime(pct * dur);
    };
    const stop = () => {
      if (!isSeeking) return;
      isSeeking = false;
      bar.classList.remove('is-seeking');
      setTimeout(() => { this.isScrubbing = false; }, 60);
    };

    bar.addEventListener('pointerdown', (e) => {
      isSeeking = true;
      this.isScrubbing = true;
      bar.classList.add('is-seeking');
      try { bar.setPointerCapture(e.pointerId); } catch (_) { }
      seekTo(e.clientX);
    });
    bar.addEventListener('pointermove', (e) => { if (isSeeking) seekTo(e.clientX); });
    bar.addEventListener('pointerup', stop);
    bar.addEventListener('pointercancel', stop);
    bar.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -5, ArrowRight: 5 }[e.key];
      if (!step) return;
      e.preventDefault();
      e.stopPropagation();
      this.seekRelative(step);
    });
  }

  updateWaveformProgress(progress) {
    const bar = document.getElementById('waveform-container');
    if (!bar) return;
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    bar.style.setProperty('--p', p.toFixed(4));
    bar.setAttribute('aria-valuenow', Math.round(p * 100));
  }

  initPlayerExtras() {
    document.getElementById('btn-ctrl-rw10')?.addEventListener('click', () => this.seekRelative(-10));
    document.getElementById('btn-ctrl-ff10')?.addEventListener('click', () => this.seekRelative(10));

    // The computer's player bar presses the same buttons as the full player
    this.miniPlayer?.querySelectorAll('[data-press]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        document.getElementById(btn.dataset.press)?.click();
      });
    });

    this.barVolume = document.getElementById('bar-volume');
    this.barVolume?.addEventListener('input', () => this.setAudioVolume(this.barVolume.value));
    this.updateVolumeUI(this.audio ? this.audio.volume : 1);
  }

  updateVolumeUI(volume) {
    if (!this.barVolume) return;
    this.barVolume.value = volume;
    this.barVolume.style.setProperty('--p', volume);
  }

  updateRadialScrubber(progress) {
    this.updateWaveformProgress(progress);
  }

  renderRadialTrackArc() {
    return;
  }

  closeNowPlayingSheet() {
    if (this.nowPlayingSheet.classList.contains('open')) window.musiqoraMotion?.sheetClosing();
    this.nowPlayingSheet.classList.remove('open', 'expanded');
    this.nowPlayingSheet.style.transform = '';
  }

  // ================= UI, UX & VISUAL POLISH SUITE =================

  triggerHaptic(duration = 20) {
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.hapticFeedback === 'function') {
        window.AndroidBridge.hapticFeedback(duration);
      } else if (navigator.vibrate) {
        navigator.vibrate(duration);
      }
    } catch (e) { }
  }

  extractAndApplyAmbientTheme(imgUrl) {
    if (!imgUrl) return;
    const palette = [
      [0, 245, 155],   // Electric Cyber Emerald
      [29, 185, 84],   // Spotify Iconic Green
      [101, 255, 196], // Neon Mint Glow
      [0, 186, 116],   // Deep Emerald
      [16, 185, 129],  // Cyber Green
      [5, 150, 105]    // Rich Forest Emerald
    ];
    let hash = 0;
    for (let i = 0; i < imgUrl.length; i++) {
      hash = ((hash << 5) - hash) + imgUrl.charCodeAt(i);
      hash |= 0;
    }
    const fallback = palette[Math.abs(hash) % palette.length];

    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 16;
        canvas.height = 16;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, 16, 16);
        const imgData = ctx.getImageData(0, 0, 16, 16).data;
        let rTot = 0, gTot = 0, bTot = 0, count = 0;
        for (let i = 0; i < imgData.length; i += 4) {
          const r = imgData[i], g = imgData[i + 1], b = imgData[i + 2];
          const max = Math.max(r, g, b), min = Math.min(r, g, b);
          if (max > 225 && min > 225) continue;
          if (max < 30) continue;
          const saturation = max - min;
          const weight = saturation > 30 ? 2 : 1;
          rTot += r * weight;
          gTot += g * weight;
          bTot += b * weight;
          count += weight;
        }
        if (count > 0) {
          const r = Math.round(rTot / count);
          const g = Math.round(gTot / count);
          const b = Math.round(bTot / count);
          this.setAmbientTheme(r, g, b);
          return;
        }
      } catch (err) { }
      this.setAmbientTheme(...fallback);
    };
    img.onerror = () => {
      this.setAmbientTheme(...fallback);
    };
    img.src = imgUrl;
  }

  setAmbientTheme(r, g, b) {
    this.ambientR = r;
    this.ambientG = g;
    this.ambientB = b;
    document.documentElement.style.setProperty('--ambient-r', r);
    document.documentElement.style.setProperty('--ambient-g', g);
    document.documentElement.style.setProperty('--ambient-b', b);
    document.documentElement.style.setProperty('--ambient-color', `rgb(${r}, ${g}, ${b})`);
    document.documentElement.style.setProperty('--ambient-color-glow', `rgba(${r}, ${g}, ${b}, 0.55)`);

    if (this.nowPlayingSheet) {
      this.nowPlayingSheet.style.background = '';
    }
    if (this.viewCarMode && this.viewCarMode.classList.contains('active')) {
      this.viewCarMode.style.background = `radial-gradient(circle at 50% 20%, rgba(${r}, ${g}, ${b}, 0.28) 0%, #030305 78%)`;
    }
  }

  // ================= 1. CAR MODE (DRIVING INTERFACE) =================
  openCarMode() {
    if (!this.viewCarMode) return;
    this.viewCarMode.classList.add('active');
    this.updateCarModeUI();
    this.triggerHaptic(35);
    this.showToast('🚗 Car Mode activated');
    if ('wakeLock' in navigator && navigator.wakeLock.request) {
      navigator.wakeLock.request('screen').then(wl => {
        this.carWakeLock = wl;
      }).catch(() => { });
    }
  }

  closeCarMode() {
    if (!this.viewCarMode) return;
    this.viewCarMode.classList.remove('active');
    this.triggerHaptic(20);
    if (this.carWakeLock) {
      try { this.carWakeLock.release(); } catch (e) { }
      this.carWakeLock = null;
    }
  }

  updateCarModeUI() {
    if (!this.viewCarMode) return;
    const track = this.currentTrack;
    if (!track) return;
    if (this.carModeTitle) this.carModeTitle.innerText = track.title || 'Musiqora';
    if (this.carModeArtist) this.carModeArtist.innerText = track.artist || 'Artist';
    if (this.carModeArtwork) {
      this.carModeArtwork.src = this.getTrackCover(track);
    }
    if (this.carPlayIcon) {
      this.carPlayIcon.innerHTML = this.isPlaying ?
        '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>' :
        '<path d="M8 5v14l11-7z"/>';
    }
    const isLiked = this.isSongLiked(track.id);
    if (this.btnCarLike) {
      this.btnCarLike.classList.toggle('active', isLiked);
    }
  }

  // ================= 3. VOICE SEARCH =================
  startVoiceSearch() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      this.showToast('🎙️ Voice search not supported on this browser');
      return;
    }
    // Android app: ask for the microphone the first time voice search is used.
    const bridge = window.AndroidBridge;
    if (bridge && typeof bridge.hasMicPermission === 'function' && !bridge.hasMicPermission()) {
      window.onMicPermissionResult = (granted) => {
        window.onMicPermissionResult = null;
        if (granted) this.startVoiceSearch();
        else this.showToast('🎤 Allow microphone access in Settings to use voice search');
      };
      bridge.requestMicPermission();
      return;
    }

    try {
      if (this.voiceRecognizer) {
        try { this.voiceRecognizer.abort(); } catch (e) { }
      }
      this.voiceRecognizer = new SpeechRec();
      this.voiceRecognizer.lang = 'en-US';
      this.voiceRecognizer.interimResults = true;
      this.voiceRecognizer.maxAlternatives = 1;

      if (this.voiceSearchIndicator) this.voiceSearchIndicator.classList.add('active');
      if (this.voiceTranscriptPreview) this.voiceTranscriptPreview.innerText = 'Listening... Speak now';
      this.triggerHaptic(40);

      this.voiceRecognizer.onresult = (event) => {
        const transcript = event.results[0][0].transcript;
        if (this.voiceTranscriptPreview) this.voiceTranscriptPreview.innerText = `"${transcript}"`;
        if (event.results[0].isFinal) {
          this.stopVoiceSearch();
          if (this.inputSearch) {
            this.inputSearch.value = transcript;
            if (this.btnSearchClear) this.btnSearchClear.style.display = 'block';
            this.switchTab('search');
            this.performSpotifySearch(transcript, 'all');
            this.showToast(`🎙️ Searching: "${transcript}"`);
          }
        }
      };

      this.voiceRecognizer.onerror = (err) => {
        console.warn('Voice recognition error:', err);
        this.stopVoiceSearch();
        this.showToast('Voice recognition canceled');
      };

      this.voiceRecognizer.onend = () => {
        if (this.voiceSearchIndicator?.classList.contains('active')) {
          this.stopVoiceSearch();
        }
      };

      this.voiceRecognizer.start();
    } catch (err) {
      console.warn('Voice search failed:', err);
      this.stopVoiceSearch();
      this.showToast('Could not access microphone');
    }
  }

  stopVoiceSearch() {
    if (this.voiceSearchIndicator) this.voiceSearchIndicator.classList.remove('active');
    if (this.voiceRecognizer) {
      try { this.voiceRecognizer.stop(); } catch (e) { }
      this.voiceRecognizer = null;
    }
  }

  // ================= 4. SPOTIFY-STYLE LYRICS STORY CARD SHARE =================
  openLyricsCardModal() {
    const track = this.currentTrack;
    if (!track) {
      this.showToast('Play a song to create lyrics story card');
      return;
    }

    let textLines = [];
    const activeEl = document.querySelector('#modal-lyrics .lyric-line.active');
    if (activeEl && activeEl.innerText && !activeEl.innerText.includes('No lyrics for this song')) {
      textLines.push(activeEl.innerText.trim());
      const nextEl = activeEl.nextElementSibling;
      if (nextEl && nextEl.innerText && !nextEl.innerText.includes('No lyrics for this song')) {
        textLines.push(nextEl.innerText.trim());
      }
    } else {
      textLines = [
        track.title || 'Musiqora',
        `by ${track.artist || 'Artist'}`
      ];
    }

    this.renderLyricsStoryCardCanvas(track, textLines);
    this.openModal(this.modalLyricsCard);
  }

  renderLyricsStoryCardCanvas(track, lines) {
    const canvas = this.lyricsStoryCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = 720;
    const H = 1280;
    canvas.width = W;
    canvas.height = H;

    const r = this.ambientR || 0;
    const g = this.ambientG || 255;
    const b = this.ambientB || 163;

    // 1. Dark glowing atmospheric mesh gradient background
    const bgGrad = ctx.createRadialGradient(W / 2, H * 0.35, 60, W / 2, H * 0.45, W * 0.95);
    bgGrad.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0.55)`);
    bgGrad.addColorStop(0.5, `rgba(${Math.round(r * 0.3)}, ${Math.round(g * 0.3)}, ${Math.round(b * 0.3)}, 0.25)`);
    bgGrad.addColorStop(1, '#050508');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = 'rgba(0, 0, 0, 0.4)';
    ctx.fillRect(0, 0, W, H);

    // 2. Musiqora Top Header Badge
    ctx.save();
    // Canvas can't read CSS variables directly: use the current theme accent.
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent-green').trim() || '#FF5A62';
    ctx.font = 'bold 24px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('🎵 MUSIQORA  •  LYRICS', W / 2, 100);
    ctx.restore();

    // 3. Album Cover Artwork
    const coverImg = new Image();
    coverImg.crossOrigin = 'Anonymous';
    coverImg.onload = () => {
      ctx.save();
      const artSize = 340;
      const artX = (W - artSize) / 2;
      const artY = 160;

      ctx.shadowColor = `rgba(${r}, ${g}, ${b}, 0.65)`;
      ctx.shadowBlur = 45;
      ctx.shadowOffsetY = 15;

      ctx.beginPath();
      const rad = 28;
      ctx.roundRect(artX, artY, artSize, artSize, rad);
      ctx.clip();
      ctx.drawImage(coverImg, artX, artY, artSize, artSize);
      ctx.restore();

      drawTextAndQuotes();
    };
    coverImg.onerror = () => {
      drawTextAndQuotes();
    };
    coverImg.src = this.getTrackCover(track);

    const drawTextAndQuotes = () => {
      // 4. Song Metadata
      ctx.save();
      ctx.textAlign = 'center';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
      ctx.shadowBlur = 12;

      ctx.fillStyle = '#FFFFFF';
      ctx.font = '900 36px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      const cleanTitle = (track.title || '').length > 28 ? (track.title.substring(0, 26) + '…') : track.title;
      ctx.fillText(cleanTitle, W / 2, 570);

      ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
      ctx.font = '600 24px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillText(track.artist || '', W / 2, 615);
      ctx.restore();

      // 5. Quote Mark Icon
      ctx.save();
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.85)`;
      ctx.font = '900 80px Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillText('“', W / 2, 720);
      ctx.restore();

      // 6. Selected Lyrics Quote Lines
      ctx.save();
      ctx.textAlign = 'center';
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '800 34px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

      let textY = 780;
      lines.forEach(line => {
        const words = line.split(' ');
        let currentLine = '';
        words.forEach(word => {
          const testLine = currentLine + word + ' ';
          const metrics = ctx.measureText(testLine);
          if (metrics.width > 620 && currentLine.length > 0) {
            ctx.fillText(currentLine.trim(), W / 2, textY);
            currentLine = word + ' ';
            textY += 48;
          } else {
            currentLine = testLine;
          }
        });
        if (currentLine) {
          ctx.fillText(currentLine.trim(), W / 2, textY);
          textY += 56;
        }
      });
      ctx.restore();

      // 7. Footer Quality Mark
      ctx.save();
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillText('Studio Sound 320 kbps  •  musiqora.local', W / 2, 1200);
      ctx.restore();
    };
  }

  downloadLyricsStoryCard() {
    const canvas = this.lyricsStoryCanvas;
    if (!canvas) return;
    const track = this.currentTrack || { title: 'Musiqora', artist: 'Lyrics' };
    const a = document.createElement('a');
    a.download = `${track.title} - Musiqora Lyrics Story.png`;
    a.href = canvas.toDataURL('image/png');
    a.click();
    this.showToast('Lyrics card saved to Downloads! 🖼️');
    this.triggerHaptic(50);
  }

  async shareLyricsStoryCard() {
    const canvas = this.lyricsStoryCanvas;
    if (!canvas) return;
    const track = this.currentTrack || { title: 'Musiqora', artist: 'Lyrics' };

    canvas.toBlob(async (blob) => {
      if (!blob) return;
      const file = new File([blob], `${track.title} - Lyrics.png`, { type: 'image/png' });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: `${track.title} Lyrics`,
            text: `Listen to "${track.title}" on Musiqora!`
          });
          return;
        } catch (e) { }
      }
      this.downloadLyricsStoryCard();
    }, 'image/png');
  }

  // ================= 5. SMART AUTO-PLAYLISTS =================
  openSmartPlaylist(type) {
    if (type === 'on_repeat') {
      const history = this.playHistory || [];
      const counts = {};
      history.forEach(t => {
        if (!t || !t.id) return;
        counts[t.id] = counts[t.id] ? { count: counts[t.id].count + 1, track: t } : { count: 1, track: t };
      });
      const topTracks = Object.values(counts)
        .sort((a, b) => b.count - a.count)
        .map(x => x.track)
        .slice(0, 25);

      if (topTracks.length === 0) {
        this.showToast('Play more songs to build your On Repeat mix!');
        return;
      }

      this.currentPlaylistName = '🔁 On Repeat (Top 25)';
      this.currentPlaylistSongs = topTracks;
      this.currentCustomPlaylistId = null;
      this.currentOnlinePlaylistId = null;
      this.currentAlbumId = null;
      this.renderPlaylistTracklist(this.currentPlaylistSongs);
      this.switchTab('playlist');
      this.showToast('Opened "On Repeat" Top 25 🔁');
    } else if (type === 'rediscover') {
      const liked = Array.from(this.likedSongs ? this.likedSongs.values() : []);
      const historyIds = new Set((this.playHistory || []).slice(0, 50).map(t => t.id));
      const rediscoverTracks = liked.filter(t => !historyIds.has(t.id));

      if (rediscoverTracks.length === 0) {
        this.showToast('Like more songs to unlock Rediscover mix!');
        return;
      }

      this.currentPlaylistName = '⏳ Rediscover Favorites';
      this.currentPlaylistSongs = rediscoverTracks.slice(0, 30);
      this.currentCustomPlaylistId = null;
      this.currentOnlinePlaylistId = null;
      this.currentAlbumId = null;
      this.renderPlaylistTracklist(this.currentPlaylistSongs);
      this.switchTab('playlist');
      this.showToast('Rediscover your old favorites ⏳');
    } else if (type === 'recent') {
      const liked = Array.from(this.likedSongs ? this.likedSongs.values() : []).reverse().slice(0, 25);
      if (liked.length === 0) {
        this.showToast('No recently liked songs yet');
        return;
      }
      this.currentPlaylistName = '🆕 Recently Added';
      this.currentPlaylistSongs = liked;
      this.currentCustomPlaylistId = null;
      this.currentOnlinePlaylistId = null;
      this.currentAlbumId = null;
      this.renderPlaylistTracklist(this.currentPlaylistSongs);
      this.switchTab('playlist');
      this.showToast('Opened Recently Added 🆕');
    }
  }

  // ================= 6. PLAYLIST M3U & JSON EXPORT / IMPORT =================
  exportPlaylistM3U(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    const songs = pl.songs || [];
    let content = '#EXTM3U\n';
    content += `#PLAYLIST:${pl.name}\n\n`;
    songs.forEach(s => {
      const dur = s.duration_seconds || 180;
      content += `#EXTINF:${dur},${s.artist || 'Unknown'} - ${s.title || 'Unknown'}\n`;
      content += `${s.stream_url || s.preview_url || ''}\n\n`;
    });

    const blob = new Blob([content], { type: 'audio/x-mpegurl;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${pl.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.m3u`;
    a.click();
    this.showToast(`Exported "${pl.name}.m3u" 📁`);
    this.triggerHaptic(40);
  }

  exportPlaylistJSON(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    const jsonStr = JSON.stringify(pl, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${pl.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
    a.click();
    this.showToast(`Exported "${pl.name}.json" 📁`);
    this.triggerHaptic(40);
  }

  handlePlaylistFileImport(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const text = e.target.result;
        if (file.name.endsWith('.json')) {
          const data = JSON.parse(text);
          const newPl = {
            id: 'custom_pl_' + Date.now(),
            name: data.name || file.name.replace(/\.[^/.]+$/, ''),
            description: data.description || 'Imported from JSON',
            created_at: Date.now(),
            cover_url: data.cover_url || (data.songs && data.songs[0] ? data.songs[0].cover_url : 'icon.png'),
            songs: data.songs || []
          };
          this.customPlaylists.unshift(newPl);
          this.saveCustomPlaylists();
          this.renderLibraryPlaylists();
          this.closeModal(this.modalCreatePlaylist);
          this.loadCustomPlaylistIntoView(newPl.id);
          this.showToast(`Imported "${newPl.name}" (${newPl.songs.length} songs) 🎉`);
        } else if (file.name.endsWith('.m3u') || file.name.endsWith('.m3u8')) {
          const lines = text.split('\n');
          const songs = [];
          let currentTitle = '';
          let currentArtist = '';

          lines.forEach(l => {
            const line = l.trim();
            if (line.startsWith('#EXTINF:')) {
              const meta = line.substring(8);
              const commaIdx = meta.indexOf(',');
              const rawTitle = commaIdx !== -1 ? meta.substring(commaIdx + 1).trim() : meta;
              const parts = rawTitle.split(' - ');
              if (parts.length >= 2) {
                currentArtist = parts[0].trim();
                currentTitle = parts.slice(1).join(' - ').trim();
              } else {
                currentTitle = rawTitle;
                currentArtist = 'Various Artists';
              }
            } else if (line && !line.startsWith('#')) {
              songs.push({
                id: 'm3u_' + Math.random().toString(36).substring(2, 9),
                title: currentTitle || 'Unknown Track',
                artist: currentArtist || 'Unknown Artist',
                stream_url: line,
                duration_seconds: 200,
                cover_url: 'icon.png'
              });
              currentTitle = '';
              currentArtist = '';
            }
          });

          const plName = file.name.replace(/\.[^/.]+$/, '');
          const newPl = {
            id: 'custom_pl_' + Date.now(),
            name: plName,
            description: `Imported from ${file.name}`,
            created_at: Date.now(),
            cover_url: 'icon.png',
            songs: songs
          };
          this.customPlaylists.unshift(newPl);
          this.saveCustomPlaylists();
          this.renderLibraryPlaylists();
          this.closeModal(this.modalCreatePlaylist);
          this.loadCustomPlaylistIntoView(newPl.id);
          this.showToast(`Imported "${newPl.name}" (${songs.length} tracks) 🎉`);
        }
      } catch (err) {
        console.warn('Playlist file import error:', err);
        this.showToast('Could not parse playlist file');
      }
    };
    reader.readAsText(file);
  }

  renderPlaylistCoverMarkup(pl) {
    if (pl.cover_url) {
      return `<img src="${escapeHtml(pl.cover_url)}" alt="${escapeHtml(pl.name)}" loading="lazy">`;
    }
    const songs = pl.songs || [];
    const covers = [];
    for (const s of songs) {
      if (s.cover_url && !covers.includes(s.cover_url)) {
        covers.push(s.cover_url);
        if (covers.length === 4) break;
      }
    }
    if (covers.length >= 4) {
      return `
        <div class="mosaic-cover-grid">
          <img src="${escapeHtml(covers[0])}" alt="" loading="lazy">
          <img src="${escapeHtml(covers[1])}" alt="" loading="lazy">
          <img src="${escapeHtml(covers[2])}" alt="" loading="lazy">
          <img src="${escapeHtml(covers[3])}" alt="" loading="lazy">
        </div>
      `;
    } else if (covers.length > 0) {
      return `<img src="${escapeHtml(covers[0])}" alt="${escapeHtml(pl.name)}" loading="lazy">`;
    }
    return `
      <div class="custom-pl-thumb-empty" style="width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: #282828;">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="#888888">
          <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
        </svg>
      </div>
    `;
  }

  generateMosaicDataUrl(covers, callback) {
    if (!covers || covers.length < 4) {
      if (callback) callback(null);
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 300;
    canvas.height = 300;
    const ctx = canvas.getContext('2d');
    let loaded = 0;
    const positions = [
      [0, 0],
      [150, 0],
      [0, 150],
      [150, 150]
    ];
    covers.slice(0, 4).forEach((src, idx) => {
      const img = new Image();
      img.crossOrigin = 'Anonymous';
      img.onload = () => {
        ctx.drawImage(img, positions[idx][0], positions[idx][1], 150, 150);
        loaded++;
        if (loaded === 4) {
          try {
            callback(canvas.toDataURL('image/jpeg', 0.85));
          } catch (e) {
            callback(null);
          }
        }
      };
      img.onerror = () => {
        loaded++;
        if (loaded === 4) {
          try {
            callback(canvas.toDataURL('image/jpeg', 0.85));
          } catch (e) {
            callback(null);
          }
        }
      };
      img.src = src;
    });
  }

  openModal(modal) {
    if (modal) {
      modal.classList.add('active', 'open');
      modal.style.display = 'flex';
      if (modal === this.modalLyrics) {
        this.btnCtrlLyrics?.classList.add('active');
        this.btnToolLyrics?.classList.add('active');
        this.renderLyrics();
        if (this.audio) {
          this.updateActiveLyric(this.shownAudio().currentTime || 0);
          setTimeout(() => {
            if (this.currentLyricIndex >= 0) {
              const activeEl = document.getElementById(`lyric-${this.currentLyricIndex}`);
              activeEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          }, 120);
        }
      }
    }
  }

  closeModal(modal) {
    if (modal) {
      if (modal === this.modalAuth) this.answerEmailCode?.(null);
      modal.classList.remove('active', 'open');
      modal.style.display = 'none';
      if (modal === this.modalLyrics) {
        this.btnCtrlLyrics?.classList.remove('active');
        this.btnToolLyrics?.classList.remove('active');
      }
    }
  }

  applySpeed(speed) {
    // Loading a new song puts the speed back to the default one, so set both
    [this.audio, this.secondaryAudio].forEach(a => {
      if (a) a.defaultPlaybackRate = a.playbackRate = speed;
    });
  }

  /** Rooms play at normal speed, or people would drift apart. */
  resetSpeed() {
    this.currentSpeedIndex = Math.max(0, this.speeds.indexOf(1));
    this.applySpeed(1);
    if (this.speedBadge) this.speedBadge.innerText = '1x';
  }

  cycleSpeed() {
    this.currentSpeedIndex = (this.currentSpeedIndex + 1) % this.speeds.length;
    const speed = this.speeds[this.currentSpeedIndex];
    this.applySpeed(speed);
    if (this.speedBadge) this.speedBadge.innerText = speed + 'x';
    this.showToast(`Speed: ${speed}x`);
  }

  fadeAudioAndPause(durationMs = 0, message = 'Sleep timer: Audio stopped') {
    this.pauseAudio();
    if (this.timerBadge) this.timerBadge.innerText = '';
    this.showToast(message);
  }

  setSleepTimer(minutes) {
    clearTimeout(this.sleepTimerId);
    clearInterval(this.sleepTimerTickInterval);
    // The old timer may have been fading the sound out already
    if (this.sleepTimerMode === 'minutes' && this.audio && !this.isCrossfading) this.audio.volume = this.getTargetVolume();
    const sheetBadge = document.getElementById('sheet-timer-badge');
    if (sheetBadge) sheetBadge.style.display = 'none';

    if (minutes === '0') {
      this.sleepTimerMode = null;
      this.sleepTimerEndTimestamp = null;
      if (this.timerBadge) this.timerBadge.innerText = '';
      if (window.AndroidBridge?.setNativeSleepTimer) window.AndroidBridge.setNativeSleepTimer(0);
      this.showToast('Sleep timer turned off');
    } else if (minutes === 'track') {
      this.sleepTimerMode = 'track';
      this.sleepTimerEndTimestamp = null;
      if (this.timerBadge) this.timerBadge.innerText = 'End Track';
      if (window.AndroidBridge?.setNativeSleepTimer) window.AndroidBridge.setNativeSleepTimer(0);
      this.showToast('Sleep timer: Stops at end of song');
    } else {
      const mins = parseInt(minutes);
      this.sleepTimerMode = 'minutes';
      const totalMs = mins * 60 * 1000;
      this.sleepTimerEndTimestamp = Date.now() + totalMs;

      if (this.timerBadge) this.timerBadge.innerText = `${mins}m`;
      if (window.AndroidBridge?.setNativeSleepTimer) window.AndroidBridge.setNativeSleepTimer(mins);
      this.showToast(`Sleep timer set for ${mins} minutes`);

      this.sleepTimerId = setTimeout(() => {
        this.pauseAudio();
        if (this.audio) this.audio.volume = this.getTargetVolume();
        clearInterval(this.sleepTimerTickInterval);
        this.sleepTimerMode = null;
        this.sleepTimerEndTimestamp = null;
        if (this.timerBadge) this.timerBadge.innerText = '';
        const sheetTimerBadge = document.getElementById('sheet-timer-badge');
        if (sheetTimerBadge) sheetTimerBadge.style.display = 'none';
        this.updateSleepTimerUI();
        this.showToast('🌙 Sleep timer finished. Goodnight!');
      }, totalMs);

      // Real-time countdown updates with gentle volume fade-out
      this.sleepTimerTickInterval = setInterval(() => {
        if (!this.sleepTimerEndTimestamp || this.sleepTimerMode !== 'minutes') {
          clearInterval(this.sleepTimerTickInterval);
          return;
        }
        const remainingMs = this.sleepTimerEndTimestamp - Date.now();

        // OPTION D: Gentle volume fade-out over final 45 seconds
        if (remainingMs <= 45000 && remainingMs > 0) {
          const fadeFraction = Math.max(0.05, remainingMs / 45000);
          if (this.audio) this.audio.volume = this.getTargetVolume() * fadeFraction;
        }

        if (remainingMs <= 0) {
          clearInterval(this.sleepTimerTickInterval);
          this.pauseAudio();
          if (this.audio) this.audio.volume = this.getTargetVolume();
          this.sleepTimerMode = null;
          this.sleepTimerEndTimestamp = null;
          if (this.timerBadge) this.timerBadge.innerText = '';
          const sheetTimerBadge = document.getElementById('sheet-timer-badge');
          if (sheetTimerBadge) sheetTimerBadge.style.display = 'none';
          this.updateSleepTimerUI();
          this.showToast('🌙 Sleep timer finished. Goodnight!');
          return;
        }
        const remainingMin = Math.ceil(remainingMs / 60000);
        if (this.timerBadge) {
          this.timerBadge.innerText = `${remainingMin}m`;
        }
        const sheetTimerBadge = document.getElementById('sheet-timer-badge');
        if (sheetTimerBadge) {
          sheetTimerBadge.innerText = `${remainingMin}m`;
          sheetTimerBadge.style.display = 'inline-block';
        }

        if (this.sleepTimerStatus && this.modalTimer?.classList.contains('active')) {
          const totalSec = Math.floor(remainingMs / 1000);
          const m = Math.floor(totalSec / 60);
          const s = String(totalSec % 60).padStart(2, '0');
          this.sleepTimerStatus.innerHTML = `
            <span>⏳ <b>${m}:${s}</b> remaining • Gentle fade-out</span>
            <button class="text-action-btn" style="color: var(--gold-primary); font-size: 11px; text-decoration: underline; background: none; border: none; cursor: pointer;">Cancel</button>
          `;
          this.sleepTimerStatus.querySelector('button')?.addEventListener('click', () => {
            this.setSleepTimer('0');
          });
        }
      }, 1000);
    }

    this.updateSleepTimerUI();
  }

  openSleepTimerModal() {
    try {
      this.updateSleepTimerUI();
      if (!this.modalTimer) {
        this.modalTimer = document.getElementById('modal-sleep-timer');
      }
      this.openModal(this.modalTimer);
    } catch (err) {
      console.error('openSleepTimerModal error:', err);
    }
  }

  updateSleepTimerUI() {
    if (!this.modalTimer) return;
    const currentMode = this.sleepTimerMode;
    const options = this.modalTimer.querySelectorAll('.sheet-option-item');

    options.forEach(opt => {
      const val = opt.dataset.timer;
      let isSel = false;
      if (!currentMode && val === '0') isSel = true;
      else if (currentMode === 'track' && val === 'track') isSel = true;
      else if (currentMode === 'minutes' && this.sleepTimerEndTimestamp) {
        const minsLeft = Math.ceil((this.sleepTimerEndTimestamp - Date.now()) / 60000);
        if (String(minsLeft) === val) isSel = true;
      }
      opt.classList.toggle('selected', isSel);
    });

    if (this.sleepTimerStatus) {
      if (!currentMode) {
        this.sleepTimerStatus.style.display = 'none';
      } else if (currentMode === 'track') {
        this.sleepTimerStatus.style.display = 'flex';
        this.sleepTimerStatus.innerHTML = `
          <span>⏳ Stops gently at end of current song</span>
          <button class="text-action-btn" style="color: var(--gold-primary); font-size: 11px; text-decoration: underline; background: none; border: none; cursor: pointer;">Cancel</button>
        `;
        this.sleepTimerStatus.querySelector('button')?.addEventListener('click', () => {
          this.setSleepTimer('0');
        });
      } else if (currentMode === 'minutes' && this.sleepTimerEndTimestamp) {
        const remainingMs = Math.max(0, this.sleepTimerEndTimestamp - Date.now());
        const totalSec = Math.floor(remainingMs / 1000);
        const m = Math.floor(totalSec / 60);
        const s = String(totalSec % 60).padStart(2, '0');
        this.sleepTimerStatus.style.display = 'flex';
        this.sleepTimerStatus.innerHTML = `
          <span>⏳ <b>${m}:${s}</b> remaining • Gentle fade-out</span>
          <button class="text-action-btn" style="color: var(--gold-primary); font-size: 11px; text-decoration: underline; background: none; border: none; cursor: pointer;">Cancel</button>
        `;
        this.sleepTimerStatus.querySelector('button')?.addEventListener('click', () => {
          this.setSleepTimer('0');
        });
      }
    }
  }

  applyEqPreset(preset, customBands = null) {
    const presets = {
      flat: { subBass: 0, bass: 0, mid: 0, upperMid: 0, treble: 0 },
      bass: { subBass: 6, bass: 4, mid: 0, upperMid: 0, treble: -1 },
      vocal: { subBass: -2, bass: 0, mid: 4, upperMid: 3, treble: 2 },
      acoustic: { subBass: 2, bass: 1, mid: 2, upperMid: 3, treble: 4 },
      rock: { subBass: 5, bass: 3, mid: -1, upperMid: 3, treble: 4 },
      electronic: { subBass: 7, bass: 4, mid: -1, upperMid: 2, treble: 5 },
      hiphop: { subBass: 6, bass: 5, mid: 0, upperMid: 2, treble: 1 },
      classical: { subBass: 3, bass: 2, mid: -1, upperMid: 2, treble: 3 }
    };

    const p = (preset === 'custom' && customBands) || presets[preset] || presets.flat;
    this.eqBands = { ...p };
    this.eqPreset = preset;
    localStorage.setItem('musiqora_eq_bands', JSON.stringify(this.eqBands));
    localStorage.setItem('musiqora_eq_preset', preset);

    const setBand = (slider, valEl, val, filterProp) => {
      this.ensureAudioDsp();
      const f = this[filterProp];
      if (slider && valEl) {
        slider.value = val;
        valEl.innerText = `${val > 0 ? '+' : ''}${val} dB`;
        if (f) {
          try { f.gain.setValueAtTime(val, this.audioCtx ? this.audioCtx.currentTime : 0); } catch (err) { f.gain.value = val; }
        }
      }
    };

    setBand(this.sliderSubBass, this.valSubBass, p.subBass, 'subBassFilter');
    setBand(this.sliderBass, this.valBass, p.bass, 'bassFilter');
    setBand(this.sliderMid, this.valMid, p.mid, 'midFilter');
    setBand(this.sliderUpperMid, this.valUpperMid, p.upperMid, 'upperMidFilter');
    setBand(this.sliderTreble, this.valTreble, p.treble, 'trebleFilter');

    this.modalEq?.querySelectorAll('.sheet-option-item[data-preset]').forEach(o => {
      o.classList.toggle('selected', o.dataset.preset === preset);
    });

    this.showToast(`EQ Preset: ${preset.toUpperCase()}`);
  }

  updateQueueBadge() {
    const badge = document.getElementById('queue-badge-count');
    if (!badge) return;
    const count = (this.upNextQueue || []).length;
    if (count > 0) {
      badge.innerText = count > 99 ? '99+' : count;
      badge.style.display = 'flex';
    } else {
      badge.style.display = 'none';
    }
  }

  bindQueueContainerDelegation() {
    if (!this.queueList || this.queueList._hasDelegatedEvents) return;
    this.queueList._hasDelegatedEvents = true;

    this.queueList.addEventListener('click', (e) => {
      this.usePlayingList();

      // 1. Remove item from queue
      const removeBtn = e.target.closest('.btn-queue-remove');
      if (removeBtn) {
        e.stopPropagation();
        const type = removeBtn.dataset.queueType;
        const offset = parseInt(removeBtn.dataset.removeOffset);
        if (type === 'user') {
          const [removed] = this.upNextQueue.splice(offset, 1);
          if (removed) this.showToast(`Removed "${removed.title}" from queue`);
        } else {
          const targetIdx = this.currentIndex + 1 + offset;
          if (this.currentPlaylistSongs && this.currentPlaylistSongs[targetIdx]) {
            const [removed] = this.currentPlaylistSongs.splice(targetIdx, 1);
            if (removed) this.showToast(`Removed "${removed.title}" from upcoming tracks`);
          }
        }
        this.triggerHaptic(15);
        this.savePlaybackState();
        this.updateQueueBadge();
        this.renderQueueModal();
        return;
      }

      if (e.target.closest('.queue-now-playing-card')) {
        this.togglePlayPause();
        return;
      }

      // 2. Play item immediately (tapping anywhere on the row except its handle)
      const row = e.target.closest('.queue-drag-handle') ? null : e.target.closest('.queue-item');
      const meta = row?.querySelector('.queue-meta');
      if (meta) {
        const type = meta.dataset.queueType;
        const offset = parseInt(meta.dataset.playOffset);
        if (type === 'user') {
          const [track] = this.upNextQueue.splice(offset, 1);
          if (track) {
            this.currentPlaylistSongs.splice(this.currentIndex + 1, 0, track);
            this.playTrackAtIndex(this.currentIndex + 1);
          }
        } else {
          const targetIdx = this.currentIndex + 1 + offset;
          this.playTrackAtIndex(targetIdx);
        }
        this.savePlaybackState();
        this.updateQueueBadge();
        this.closeModal(this.modalQueue);
      }
    });
  }

  queueRowHtml(s, type, idx) {
    const length = this.formatTrackDuration(s);
    return `
        <div class="queue-item" draggable="true" data-queue-type="${type}" data-queue-offset="${idx}" data-track-id="${escapeHtml(s.id)}">
          <img class="queue-thumb" src="${escapeHtml(this.getTrackCover(s))}" alt="" draggable="false" loading="lazy" onerror="window.handleSongImageError(this, ${jsAttrString(s.title)}, ${jsAttrString(s.artist)});">
          <div class="queue-meta" data-queue-type="${type}" data-play-offset="${idx}">
            <div class="queue-title">${escapeHtml(s.title)}</div>
            <div class="queue-artist">${length ? `${escapeHtml(length)} · ` : ''}${escapeHtml(s.artist)}</div>
          </div>
          <button class="btn-queue-remove" data-queue-type="${type}" data-remove-offset="${idx}" title="Remove from queue" aria-label="Remove ${escapeHtml(s.title)}">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
          <div class="queue-drag-handle" title="Drag to reorder">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 9h14M5 15h14"/></svg>
          </div>
        </div>`;
  }

  renderQueueModal() {
    if (!this.queueList) return;
    this.bindQueueContainerDelegation();
    this.updateQueueBadge();

    const playing = this.playingList();
    const currentTrack = this.currentTrack || playing[this.currentIndex];
    const userQueue = this.upNextQueue || [];
    const upcomingPlaylist = playing.slice(this.currentIndex + 1);
    const upcoming = [...userQueue, ...upcomingPlaylist];

    // Clear removes the songs you added first, then the rest of the list
    const clearBtn = document.getElementById('btn-queue-clear');
    if (clearBtn) {
      clearBtn.style.display = upcoming.length ? '' : 'none';
      clearBtn.innerText = userQueue.length && upcomingPlaylist.length ? 'Clear added' : 'Clear all';
    }

    if (this.queueCountSub) {
      const lengths = upcoming.map(s => this.getTrackDurationSeconds(s) || 0);
      const minutes = lengths.every(Boolean) ? Math.round(lengths.reduce((a, b) => a + b, 0) / 60) : 0;
      const time = minutes >= 60 ? `${Math.floor(minutes / 60)} hr ${minutes % 60} min` : minutes ? `${minutes} min` : '';
      this.queueCountSub.innerText = upcoming.length
        ? `${upcoming.length} song${upcoming.length === 1 ? '' : 's'}${time ? ` · ${time}` : ''}`
        : 'No songs waiting';
    }

    let html = '';
    if (currentTrack) {
      html += `
        <div class="queue-section-header"><span>Now playing</span></div>
        <div class="queue-now-playing-card${this.isPlaying ? ' is-playing' : ''}">
          <img class="queue-thumb" src="${escapeHtml(this.getTrackCover(currentTrack))}" alt="" onerror="window.handleSongImageError(this, ${jsAttrString(currentTrack.title)}, ${jsAttrString(currentTrack.artist)});">
          <div class="queue-meta">
            <div class="queue-title">${escapeHtml(currentTrack.title)}</div>
            <div class="queue-artist">${escapeHtml(currentTrack.artist)}</div>
          </div>
          <div class="queue-bars" aria-hidden="true"><i></i><i></i><i></i></div>
          <button type="button" class="queue-play-btn" aria-label="Play or pause">
            <svg class="icon-play" width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
            <svg class="icon-pause" width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>
          </button>
        </div>
      `;
    }

    const section = (label, songs, type) => songs.length ? `
        <div class="queue-section-header"><span>${label}</span><span class="queue-section-count">${songs.length}</span></div>
        ${songs.map((s, idx) => this.queueRowHtml(s, type, idx)).join('')}` : '';
    html += section('Added by you', userQueue, 'user');
    html += section(`Next from ${escapeHtml(this.currentPlaylistName || 'your list')}`, upcomingPlaylist, 'playlist');

    if (!upcoming.length) {
      html += `
        <div class="queue-empty">
          <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h11M4 11h11M4 16h6"/><path d="M14 14.5v6l5-3z" fill="currentColor"/></svg>
          <b>Nothing up next</b>
          <span>Open the menu on any song and choose “Add to queue”.</span>
        </div>`;
    }

    this.queueList.innerHTML = html;

    // Swipe-to-Dismiss on Queue Items
    this.queueList.querySelectorAll('.queue-item').forEach(item => {
      let qStartX = 0, qStartY = 0;
      let isQSwiping = false;

      item.addEventListener('touchstart', (e) => {
        if (e.target.closest('.queue-drag-handle, .btn-queue-remove')) return;
        qStartX = e.touches[0].clientX;
        qStartY = e.touches[0].clientY;
        isQSwiping = false;
      }, { passive: true });

      item.addEventListener('touchmove', (e) => {
        if (e.target.closest('.queue-drag-handle, .btn-queue-remove')) return;
        const dx = e.touches[0].clientX - qStartX;
        const dy = e.touches[0].clientY - qStartY;
        if (dx < -10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          isQSwiping = true;
          item.classList.add('swiping');
          item.style.transform = `translateX(${Math.max(-100, dx)}px)`;
        }
      }, { passive: true });

      item.addEventListener('touchend', (e) => {
        if (!isQSwiping) return;
        isQSwiping = false;
        item.classList.remove('swiping');
        const dx = e.changedTouches[0].clientX - qStartX;
        if (dx < -70) {
          item.classList.add('dismissed');
          this.triggerHaptic(20);
          setTimeout(() => {
            const type = item.dataset.queueType;
            const offset = parseInt(item.dataset.queueOffset);
            if (type === 'user') {
              const [removed] = this.upNextQueue.splice(offset, 1);
              this.showToast(`Removed "${removed.title}" from queue`);
            } else {
              const targetIdx = this.currentIndex + 1 + offset;
              const [removed] = this.currentPlaylistSongs.splice(targetIdx, 1);
              this.showToast(`Removed "${removed.title}" from upcoming tracks`);
            }
            this.savePlaybackState();
            this.updateQueueBadge();
            this.renderQueueModal();
          }, 200);
        } else {
          item.style.transform = '';
        }
      }, { passive: true });
    });

    // Setup Drag-and-Drop
    this.setupQueueDragAndDrop();
  }

  setupQueueDragAndDrop() {
    let draggedItem = null;
    let draggedIndex = -1;
    let draggedType = null;

    const items = this.queueList.querySelectorAll('.queue-item');
    // Whichever box scrolls: the list itself or the sheet around it
    let scroller = this.queueList;
    while (scroller.parentElement && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;

    // Desktop HTML5 Drag & Drop
    items.forEach((item) => {
      item.addEventListener('dragstart', (e) => {
        draggedItem = item;
        draggedIndex = parseInt(item.dataset.queueOffset);
        draggedType = item.dataset.queueType;
        item.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', `${draggedType}:${draggedIndex}`);
      });

      item.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (item.dataset.queueType === draggedType) {
          e.dataTransfer.dropEffect = 'move';
          item.classList.add('drag-over');
        }
      });

      item.addEventListener('dragleave', () => {
        item.classList.remove('drag-over');
      });

      item.addEventListener('drop', (e) => {
        e.preventDefault();
        item.classList.remove('drag-over');
        const targetType = item.dataset.queueType;
        const targetIndex = parseInt(item.dataset.queueOffset);
        if (draggedType === targetType && draggedIndex >= 0 && targetIndex >= 0 && draggedIndex !== targetIndex) {
          this.reorderQueue(draggedType, draggedIndex, targetIndex);
        }
      });

      item.addEventListener('dragend', () => {
        items.forEach(i => i.classList.remove('dragging', 'drag-over'));
        draggedItem = null;
        draggedIndex = -1;
        draggedType = null;
      });

      const handle = item.querySelector('.queue-drag-handle');
      if (handle) {
        const type = item.dataset.queueType;
        this.bindTouchReorder(handle, item, this.queueList, {
          selector: `.queue-item[data-queue-type="${type}"]`,
          scroller,
          onMove: (from, to) => this.reorderQueue(type, from, to)
        });
      }
    });
  }

  reorderQueue(type, fromOffset, toOffset) {
    this.usePlayingList();
    if (fromOffset === toOffset) return;
    if (type === 'user') {
      if (!this.upNextQueue || fromOffset < 0 || fromOffset >= this.upNextQueue.length) return;
      if (toOffset < 0 || toOffset >= this.upNextQueue.length) return;
      const [moved] = this.upNextQueue.splice(fromOffset, 1);
      this.upNextQueue.splice(toOffset, 0, moved);
      this.triggerHaptic(20);
      this.savePlaybackState();
      this.renderQueueModal();
      this.showToast(`Moved "${moved.title}"`);
    } else {
      const fromIdx = this.currentIndex + 1 + fromOffset;
      const toIdx = this.currentIndex + 1 + toOffset;
      if (fromIdx < 0 || fromIdx >= this.currentPlaylistSongs.length) return;
      if (toIdx < 0 || toIdx >= this.currentPlaylistSongs.length) return;
      const [moved] = this.currentPlaylistSongs.splice(fromIdx, 1);
      this.currentPlaylistSongs.splice(toIdx, 0, moved);
      this.triggerHaptic(20);
      this.savePlaybackState();
      this.renderQueueModal();
      this.showToast(`Moved "${moved.title}"`);
    }
  }

  clearUpNextQueue() {
    let cleared = false;
    this.usePlayingList();
    if (this.upNextQueue && this.upNextQueue.length > 0) {
      this.upNextQueue = [];
      cleared = true;
    } else if (this.currentPlaylistSongs && this.currentPlaylistSongs.length > this.currentIndex + 1) {
      this._playingSongs = this.currentPlaylistSongs = this.currentPlaylistSongs.slice(0, this.currentIndex + 1);
      cleared = true;
    }

    if (!cleared) {
      this.showToast('Queue is already empty');
      return;
    }
    this.savePlaybackState();
    this.updateQueueBadge();
    this.renderQueueModal();
    this.showToast('Queue cleared');
  }

  formatTime(seconds) {
    if (!seconds || isNaN(seconds) || seconds < 0) return '0:00';
    const total = Math.round(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) {
      return `${h}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
    }
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  getTrackDurationSeconds(track) {
    if (!track) return 0;
    if (typeof track.duration_seconds === 'number' && track.duration_seconds > 0) {
      return track.duration_seconds;
    }
    if (typeof track.duration_seconds === 'string') {
      const parsed = parseFloat(track.duration_seconds);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    if (typeof track.duration === 'string') {
      const parts = track.duration.trim().split(':');
      if (parts.length === 2) {
        const m = parseInt(parts[0], 10);
        const s = parseInt(parts[1], 10);
        if (!isNaN(m) && !isNaN(s)) return m * 60 + s;
      } else if (parts.length === 3) {
        const h = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10);
        const s = parseInt(parts[2], 10);
        if (!isNaN(h) && !isNaN(m) && !isNaN(s)) return h * 3600 + m * 60 + s;
      } else {
        const parsed = parseFloat(track.duration);
        if (!isNaN(parsed) && parsed > 0) return parsed;
      }
    }
    if (typeof track.duration === 'number' && track.duration > 0) {
      return track.duration;
    }
    if (typeof track.duration_ms === 'number' && track.duration_ms > 0) {
      return Math.round(track.duration_ms / 1000);
    }
    return 0;
  }

  formatTrackDuration(track) {
    if (!track) return '';
    if (typeof track.duration === 'string') {
      const trimmed = track.duration.trim();
      if (/^\d+:\d{2}(:\d{2})?$/.test(trimmed) && trimmed !== '0:00') {
        const parts = trimmed.split(':');
        if (parts.length === 2) {
          const m = parseInt(parts[0], 10);
          const s = parseInt(parts[1], 10);
          if (!isNaN(m) && !isNaN(s) && s < 60) {
            return `${m}:${s < 10 ? '0' : ''}${s}`;
          }
        }
        return trimmed;
      }
    }
    const sec = this.getTrackDurationSeconds(track);
    if (sec > 0) {
      return this.formatTime(sec);
    }
    return (track.duration && track.duration !== '0:00') ? track.duration : '';
  }

  syncTrackDurationAcrossApp(formattedDur, durSec) {
    if (!this.currentTrack || !formattedDur) return;
    const trackId = this.currentTrack.id;

    this.currentTrack.duration = formattedDur;
    if (durSec > 0) this.currentTrack.duration_seconds = durSec;

    // 1. Current playlist list
    if (this.currentPlaylistSongs) {
      const plTrack = this.currentPlaylistSongs.find(t => t && t.id === trackId);
      if (plTrack) {
        plTrack.duration = formattedDur;
        if (durSec > 0) plTrack.duration_seconds = durSec;
      }
    }

    // 2. Offline / downloaded tracks
    if (this.downloadedTracksMap && this.downloadedTracksMap.has(trackId)) {
      const dlTrack = this.downloadedTracksMap.get(trackId);
      if (dlTrack) {
        dlTrack.duration = formattedDur;
        if (durSec > 0) dlTrack.duration_seconds = durSec;
      }
    }

    // 3. Recently played
    if (this.recentlyPlayed) {
      const rpTrack = this.recentlyPlayed.find(t => t && t.id === trackId);
      if (rpTrack) {
        rpTrack.duration = formattedDur;
        if (durSec > 0) rpTrack.duration_seconds = durSec;
      }
    }

    // 4. Custom playlists
    if (this.customPlaylists) {
      this.customPlaylists.forEach(pl => {
        if (pl && pl.songs) {
          const s = pl.songs.find(x => x && x.id === trackId);
          if (s) {
            s.duration = formattedDur;
            if (durSec > 0) s.duration_seconds = durSec;
          }
        }
      });
    }

    // 5. Update every matching song row in the DOM across all views
    document.querySelectorAll(`.song-row[data-id="${CSS.escape(trackId)}"] .song-duration, .track-row[data-id="${CSS.escape(trackId)}"] .song-duration`).forEach(el => {
      el.innerText = formattedDur;
    });
  }

  getActiveDuration() {
    const dur = this.shownAudio()?.duration;
    if (dur > 0 && isFinite(dur)) return dur;
    return this.getTrackDurationSeconds(this.currentTrack);
  }

  showToast(msg) {
    if (!this.toastNotification) return;
    this.toastText.innerText = String(msg ?? '').replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+\s*/u, '');
    this.toastNotification.classList.add('show');
    clearTimeout(this.toastTimeout);
    this.toastTimeout = setTimeout(() => {
      this.toastNotification.classList.remove('show');
    }, 2400);
  }
  // ================= SPOTIFY SUITE: RECENTLY PLAYED =================

  addToRecentlyPlayed(track) {
    if (!track || !track.id) return;
    this._playedOrder = [...(this._playedOrder || []).slice(-99), track.id];
    this.recentlyPlayed = this.recentlyPlayed.filter(t => t.id !== track.id);
    this.recentlyPlayed.unshift({
      ...track,
      played_at: Date.now()
    });
    if (this.recentlyPlayed.length > 30) this.recentlyPlayed.pop();
    this.saveLocal('musiqora_recently_played', JSON.stringify(this.recentlyPlayed));
    this.renderRecentlyPlayedHome();
    this.loadHomeRecommendations();
  }

  renderRecentlyPlayedHome() {
    if (!this.recentlyPlayedSection || !this.recentScrollRow) return;
    const starter = document.getElementById('home-starter-section');
    if (starter) starter.classList.toggle('is-done', this.recentlyPlayed.length > 0);
    if (this.recentlyPlayed.length === 0) {
      this.recentlyPlayedSection.style.display = 'none';
      return;
    }
    this.recentlyPlayedSection.style.display = 'block';
    this.recentScrollRow.innerHTML = this.recentlyPlayed.slice(0, 10).map((t, idx) => `
      <div class="recent-card" data-recent-idx="${idx}">
        <img class="recent-card-thumb" src="${escapeHtml(t.cover_url || 'icon.png')}" alt="${escapeHtml(t.title)}" loading="lazy">
        <div class="recent-card-title">${escapeHtml(t.title)}</div>
        <div class="recent-card-artist">${escapeHtml(t.artist)}</div>
      </div>
    `).join('');

    this.recentScrollRow.querySelectorAll('.recent-card').forEach(card => {
      card.addEventListener('click', () => {
        const idx = parseInt(card.dataset.recentIdx);
        this.currentPlaylistName = 'Recently Played';
        this.currentCustomPlaylistId = null;
        this.currentPlaylistSongs = this.recentlyPlayed;
        this.playTrackAtIndex(idx);
      });
    });
  }

  // ================= SPOTIFY SUITE: 3-DOTS SONG OPTIONS =================

  showMoreSongOptions(show) {
    if (!this.optMoreGroup || !this.optMoreToggle) return;
    this.optMoreGroup.hidden = !show;
    this.optMoreToggle.hidden = show;
    this.optMoreToggle.setAttribute('aria-expanded', String(show));
    if (show) this.optMoreGroup.querySelector('button')?.focus({ preventScroll: true });
  }

  openSongOptions(track, index, isCustom = false) {
    this.showMoreSongOptions(false);
    this.activeSongOptionTrack = track;
    this.activeSongOptionIndex = index;
    this.activeSongOptionIsCustom = isCustom;

    if (this.optSongThumb) this.optSongThumb.src = track.cover_url || 'icon.png';
    if (this.optSongTitle) this.optSongTitle.innerText = track.title;
    if (this.optSongArtist) this.optSongArtist.innerText = track.artist;

    const isLiked = this.likedSongs.has(track.id);
    if (this.optLikeText) {
      this.optLikeText.innerText = isLiked ? 'Remove from Liked Songs' : 'Add to Liked Songs';
    }
    this.optActionLike?.classList.toggle('active', isLiked);
    this.optActionLike?.classList.toggle('liked', isLiked);

    const isDownloaded = this.downloadedTracksMap.has(track.id);
    if (this.optDownloadText) {
      this.optDownloadText.innerText = isDownloaded ? 'Delete Offline Copy' : 'Download for Offline';
    }

    if (this.optActionRemoveCustom) {
      this.optActionRemoveCustom.style.display = isCustom ? 'flex' : 'none';
    }

    const currentPl = this.currentCustomPlaylistId ? this.customPlaylists.find(p => p.id === this.currentCustomPlaylistId) : null;
    const plSongsCount = currentPl && currentPl.songs ? currentPl.songs.length : 0;

    if (this.optActionMoveUp) {
      this.optActionMoveUp.style.display = (isCustom && index > 0) ? 'flex' : 'none';
    }
    if (this.optActionMoveDown) {
      this.optActionMoveDown.style.display = (isCustom && index < plSongsCount - 1) ? 'flex' : 'none';
    }

    const primaryArtist = (track.artist || '').split(',')[0].trim();
    if (this.optBlockArtistText) {
      const isBlocked = this.blockedContentManager ? this.blockedContentManager.isArtistBlocked(primaryArtist) : (this.blacklistedArtists && this.blacklistedArtists.has(primaryArtist));
      this.optBlockArtistText.innerText = isBlocked ? `Unblock artist (${primaryArtist})` : `Don't play this artist (${primaryArtist})`;
    }
    const optHideSongText = document.getElementById('opt-hide-song-text');
    if (optHideSongText) {
      const isHidden = this.blockedContentManager ? this.blockedContentManager.isSongHidden(track.id) : (this.hiddenSongs && this.hiddenSongs.has(track.id));
      optHideSongText.innerText = isHidden ? 'Unhide this song' : 'Hide this song';
    }

    const optAddRoomQueue = document.getElementById('opt-action-add-room-queue');
    if (optAddRoomQueue) {
      optAddRoomQueue.style.display = (window.musicRooms && window.musicRooms.activeRoom) ? 'flex' : 'none';
      optAddRoomQueue.onclick = () => {
        this.closeModal(this.modalSongOptions);
        window.musicRooms.addToRoomQueue(track);
      };
    }

    this.openModal(this.modalSongOptions);
  }

  hideSong(track) {
    if (!track) return;
    this.triggerHaptic(30);

    if (this.blockedContentManager) {
      if (this.blockedContentManager.isSongHidden(track.id)) {
        this.blockedContentManager.unhideSong(track.id);
      } else {
        this.blockedContentManager.hideSong(track);
      }
      return;
    }

    if (!this.hiddenSongs) this.hiddenSongs = new Set();
    const trackId = track.id;

    if (this.hiddenSongs.has(trackId)) {
      this.hiddenSongs.delete(trackId);
      this.showToast(`Unhid "${track.title}"`);
    } else {
      this.hiddenSongs.add(trackId);
      this.showToast(`⛔ Hidden "${track.title}". You won't hear this in mixes.`);

      if (this.currentTrack && this.currentTrack.id === trackId) {
        this.playNext(true);
      }

      if (this.currentPlaylistSongs) {
        this.currentPlaylistSongs = this.currentPlaylistSongs.filter(s => s.id !== trackId);
        this.renderPlaylistTracklist(this.currentPlaylistSongs);
      }
    }

    try {
      localStorage.setItem('musiqora_hidden_songs', JSON.stringify([...this.hiddenSongs]));
    } catch (e) { }
  }

  blockArtist(artistRaw) {
    if (!artistRaw) return;
    this.triggerHaptic(40);

    const primaryArtist = artistRaw.split(',')[0].trim();
    if (!primaryArtist) return;

    if (this.blockedContentManager) {
      if (this.blockedContentManager.isArtistBlocked(primaryArtist)) {
        this.blockedContentManager.unblockArtist(primaryArtist);
      } else {
        this.blockedContentManager.blockArtist(primaryArtist);
      }
      return;
    }

    if (!this.blacklistedArtists) this.blacklistedArtists = new Set();
    if (!this.sessionSkippedArtists) this.sessionSkippedArtists = new Set();

    if (this.blacklistedArtists.has(primaryArtist)) {
      this.blacklistedArtists.delete(primaryArtist);
      this.sessionSkippedArtists.delete(primaryArtist);
      this.showToast(`Unblocked artist "${primaryArtist}"`);
    } else {
      this.blacklistedArtists.add(primaryArtist);
      this.sessionSkippedArtists.add(primaryArtist);
      if (!this.tasteAffinities) this.tasteAffinities = {};
      this.tasteAffinities[primaryArtist] = -10;
      this.showToast(`🚫 Blocked "${primaryArtist}". They won't be recommended again.`);

      if (this.currentTrack && (this.currentTrack.artist || '').toLowerCase().includes(primaryArtist.toLowerCase())) {
        this.playNext(true);
      }

      if (this.currentPlaylistSongs) {
        this.currentPlaylistSongs = this.currentPlaylistSongs.filter(s =>
          !(s.artist || '').toLowerCase().includes(primaryArtist.toLowerCase())
        );
        this.renderPlaylistTracklist(this.currentPlaylistSongs);
      }

      this.renderDailyMixesShelf(true);
      this.renderSpotlightDiscovery(true);
      this.renderTimeContextShelf(true);
    }

    try {
      localStorage.setItem('musiqora_blacklisted_artists', JSON.stringify([...this.blacklistedArtists]));
      localStorage.setItem('musiqora_taste_affinities', JSON.stringify(this.tasteAffinities));
    } catch (e) { }
  }

  playNextTrackInQueue(track) {
    if (!track) return;
    if (!this.currentTrack || this.playingList().length === 0) {
      this.currentPlaylistSongs = [track];
      this.playTrackAtIndex(0);
      return;
    }
    this.upNextQueue.unshift(track);
    this.savePlaybackState();
    this.updateQueueBadge();
    this.showToast(`⏭️ Playing next: "${track.title}"`);
  }

  addTrackToQueue(track) {
    if (!track) return;
    if (this.jamState?.roomCode && this.jamState.isGuest) {
      this.sendTrackToJamQueue(track); // the host's phone plays it
      return;
    }
    if (!this.currentTrack || this.playingList().length === 0) {
      this.currentPlaylistSongs = [track];
      this.playTrackAtIndex(0);
      return;
    }
    if (this.jamState && this.jamState.roomCode) {
      this.sendTrackToJamQueue(track);
    }
    this.upNextQueue.push(track);
    this.savePlaybackState();
    this.updateQueueBadge();
    this.showToast(`➕ Added to queue: "${track.title}"`);
  }

  startAudioPreview(track) {
    if (!track) return;
    this.closeModal(this.modalSongOptions);
    // A second preview must still remember that the main song was playing before the first
    const mainWasPlaying = this.activePreviewTrack ? this.wasMainPlayingBeforePreview : this.isPlaying;
    this.stopAudioPreview(false);

    if (!this.previewAudio) {
      this.previewAudio = new Audio();
      this.previewAudio.preload = 'auto';
    }

    const previewBar = document.getElementById('floating-audio-preview-bar');
    const previewThumb = document.getElementById('preview-bar-thumb');
    const previewTitle = document.getElementById('preview-bar-title');
    const previewFill = document.getElementById('preview-progress-fill');
    const previewTimer = document.getElementById('preview-timer-text');
    const btnPlayFull = document.getElementById('btn-preview-play-full');
    const btnQueueNext = document.getElementById('btn-preview-queue-next');
    const btnStop = document.getElementById('btn-preview-stop');

    if (previewBar) previewBar.style.display = 'flex';
    if (previewThumb) previewThumb.src = track.cover_url || this.getTrackCover(track) || 'icon.png';
    if (previewTitle) previewTitle.innerText = `${track.title} • ${track.artist || 'Musiqora'}`;
    if (previewFill) previewFill.style.width = '0%';
    if (previewTimer) previewTimer.innerText = '0:30';

    this.showToast(`🎧 30s Preview: "${track.title}"`);
    this.activePreviewTrack = track;

    // Temporarily pause main audio if playing
    this.wasMainPlayingBeforePreview = mainWasPlaying;
    if (this.audio && !this.audio.paused) {
      this.audio.pause();
    }

    const streamUrl = track.stream_url || `/api/stream?id=${track.id}`;
    this.previewAudio.src = streamUrl;

    let secondsLeft = 30;
    this.previewAudio.onloadedmetadata = () => {
      if (this.previewAudio.duration > 60) {
        this.previewAudio.currentTime = 30;
      }
      this.previewAudio.play().catch(e => console.warn('Preview play error:', e));
    };

    if (this._previewInterval) clearInterval(this._previewInterval);
    this._previewInterval = setInterval(() => {
      secondsLeft--;
      if (previewTimer) previewTimer.innerText = `0:${secondsLeft < 10 ? '0' : ''}${Math.max(0, secondsLeft)}`;
      if (previewFill) {
        const pct = ((30 - secondsLeft) / 30) * 100;
        previewFill.style.width = `${Math.min(100, pct)}%`;
      }
      if (secondsLeft <= 0) {
        this.stopAudioPreview(true);
      }
    }, 1000);

    this.previewAudio.onended = () => this.stopAudioPreview(true);
    this.previewAudio.onerror = () => {
      this.showToast('Preview not available for this song');
      this.stopAudioPreview(true);
    };

    if (btnStop) {
      btnStop.onclick = () => this.stopAudioPreview(true);
    }
    if (btnQueueNext) {
      btnQueueNext.onclick = () => {
        this.playNextTrackInQueue(track);
        this.stopAudioPreview(true);
      };
    }
    if (btnPlayFull) {
      btnPlayFull.onclick = () => {
        this.stopAudioPreview(false);
        this.currentPlaylistSongs = [track, ...this.playingList()];
        this.playTrackAtIndex(0);
      };
    }
  }

  stopAudioPreview(resumeMain = false) {
    if (this._previewInterval) {
      clearInterval(this._previewInterval);
      this._previewInterval = null;
    }
    if (this.previewAudio) {
      try {
        this.previewAudio.pause();
        this.previewAudio.currentTime = 0;
        this.previewAudio.removeAttribute('src');
      } catch (e) { }
    }
    const previewBar = document.getElementById('floating-audio-preview-bar');
    if (previewBar) previewBar.style.display = 'none';

    if (resumeMain && this.wasMainPlayingBeforePreview && this.audio) {
      this.audio.play().catch(() => { });
    }
    this.activePreviewTrack = null;
  }

  /**
   * Address friends can open. The phone may be connected to a home-PC server
   * (192.168.x.x) or, inside the Android app, have an internal page address; neither
   * works for someone else, so those fall back to the cloud server.
   */
  getPublicShareBase() {
    const cloud = 'https://musiqora-backend.onrender.com';
    const base = (this.getServerBaseUrl && this.getServerBaseUrl()) || '';
    try {
      const host = new URL(base).hostname;
      const isPrivate = host.endsWith('.local') || host === 'localhost' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
        || host === 'appassets.androidplatform.net';
      return isPrivate ? cloud : base.replace(/\/+$/, '');
    } catch (_) {
      return cloud;
    }
  }

  /** A link that opens this song: by id for JioSaavn songs, otherwise as a search. */
  getSongShareUrl(track) {
    const base = this.getPublicShareBase();
    const raw = String(track.raw_id || (String(track.id || '').startsWith('saavn_') ? String(track.id).slice(6) : '') || '');
    if (raw && /^[A-Za-z0-9_-]{1,40}$/.test(raw)) return `${base}/?song=${encodeURIComponent(raw)}`;
    return `${base}/?q=${encodeURIComponent(`${track.title || ''} ${String(track.artist || '').split(',')[0]}`.trim())}`;
  }

  shareSong(track) {
    if (!track) return;
    const url = this.getSongShareUrl(track);
    const text = `Listen to "${track.title}" by ${track.artist} on Musiqora!`;
    if (window.AndroidBridge && typeof window.AndroidBridge.shareTrack === 'function') {
      try {
        window.AndroidBridge.shareTrack(track.title, track.artist, url); // native adds "Listen to ..."
        return;
      } catch (err) {
        console.warn('AndroidBridge shareTrack failed', err);
      }
    }

    if (navigator.share) {
      navigator.share({ title: `${track.title} - Musiqora`, text, url }).catch(() => { });
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(`${text}\n${url}`)
        .then(() => this.showToast('Song link copied! ✓'))
        .catch(() => this.showToast(url));
    } else {
      this.showToast(url);
    }
  }

  /** Opens a shared song link (?song=<id>) or search link (?q=...). */
  async openSharedSongFromUrl(params) {
    const songId = params.get('song');
    const q = params.get('q');
    try {
      if (songId) {
        const res = await fetch(`${this.getServerBaseUrl() || ''}/api/online/song/${encodeURIComponent(songId)}`);
        if (res.ok) {
          const song = await res.json();
          this.showToast(`🎵 Shared with you: "${song.title}"`);
          this.playSingleSong(song);
          return;
        }
        this.showToast('That shared song is no longer available');
      } else if (q) {
        this.switchTab('search');
        if (this.inputSearch) this.inputSearch.value = q;
        this.performSearch(q);
      }
    } catch (e) {
      console.warn('Shared song link failed', e);
    }
  }

  // ================= SPOTIFY SUITE: CUSTOM PLAYLISTS =================

  saveCustomPlaylists() {
    this.storageSet('musiqora_custom_playlists', this.customPlaylists);
    this.pushSharedPlaylists();
    if (this.currentUser && this.currentUser.email) {
      try {
        localStorage.setItem('musiqora_pl_backup_' + this.currentUser.email.toLowerCase().trim(), JSON.stringify(this.customPlaylists || []));
      } catch (_) { }
    }
    this.renderQuickPlaylistsGrid();
    this.renderUserPlaylistsHome();
    if (typeof this.renderUnifiedLibrary === 'function') {
      this.renderUnifiedLibrary();
    }
    if (typeof this.renderLibraryPlaylists === 'function') {
      this.renderLibraryPlaylists();
    }
    // High-performance non-blocking debounced cloud sync (instant local-first, batched remote)
    if (this._cloudSyncTimer) clearTimeout(this._cloudSyncTimer);
    this._cloudSyncTimer = setTimeout(() => {
      this.handleCloudSync(false);
    }, 200);
  }

  renderCustomPlaylists() {
    this.renderQuickPlaylistsGrid();
    this.renderUserPlaylistsHome();
    if (typeof this.renderUnifiedLibrary === 'function') {
      this.renderUnifiedLibrary();
    }
    if (typeof this.renderLibraryPlaylists === 'function') {
      this.renderLibraryPlaylists();
    }
  }

  renderUserPlaylistsHome() {
    const section = document.getElementById('user-playlists-section');
    const container = document.getElementById('user-playlists-scroll-row');
    if (!section || !container) return;

    if (!Array.isArray(this.customPlaylists) || this.customPlaylists.length === 0) {
      section.style.display = 'none';
      container.innerHTML = '';
      return;
    }

    section.style.display = 'block';
    container.innerHTML = this.customPlaylists.map(pl => {
      const songCount = (pl.songs || []).length;
      return `
        <div class="recent-card user-playlist-card" data-pl-id="${escapeHtml(pl.id)}" style="cursor: pointer; min-width: 130px; max-width: 140px;">
          <div style="position: relative; width: 100%; aspect-ratio: 1; border-radius: 8px; overflow: hidden; background: #282828; margin-bottom: 8px;">
            ${this.renderPlaylistCoverMarkup(pl)}
            <div class="recent-play-hover-btn" style="position: absolute; bottom: 8px; right: 8px; width: 36px; height: 36px; border-radius: 50%; background: var(--accent-green, var(--accent-green)); display: flex; align-items: center; justify-content: center; color: #0b0b0b; font-size: 16px; box-shadow: 0 4px 12px rgba(0,0,0,0.5);">▶</div>
          </div>
          <div class="recent-card-title" style="font-weight: 700; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #fff;">${escapeHtml(pl.name)}</div>
          <div class="recent-card-artist" style="font-size: 12px; color: var(--text-subdued);">${songCount} ${songCount === 1 ? 'song' : 'songs'}</div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.user-playlist-card').forEach(card => {
      const plId = card.dataset.plId;
      card.addEventListener('click', () => {
        this.triggerHaptic(20);
        this.loadCustomPlaylistIntoView(plId);
      });
    });
  }

  async checkImportClipboardLink() {
    if (!navigator.clipboard || !navigator.clipboard.readText) return;
    try {
      const text = await navigator.clipboard.readText();
      const trimmed = (text || '').trim();
      if (/https?:\/\/(?:[a-zA-Z0-9-]+\.)*(?:spotify|apple|jiosaavn|saavn|youtu\.?be|youtube)\.[a-zA-Z]+/i.test(trimmed)) {
        this.clipboardMusicUrl = trimmed;
        if (this.importClipboardChip) {
          this.importClipboardChip.style.display = 'flex';
          const btn = document.getElementById('btn-import-use-clipboard');
          if (btn) btn.innerText = `Use ${trimmed.length > 28 ? trimmed.slice(0, 28) + '…' : trimmed}`;
        }
      } else if (this.importClipboardChip) {
        this.importClipboardChip.style.display = 'none';
      }
    } catch (_) { }
  }

  updateImportPlatformBadges(url) {
    const v = (url || '').toLowerCase().trim();
    const badges = document.querySelectorAll('.import-badge');
    badges.forEach(b => b.classList.remove('active'));
    if (/spotify|spoti\.fi/i.test(v)) {
      document.querySelector('.import-badge[data-platform="spotify"]')?.classList.add('active');
    } else if (/apple\.com|itunes/i.test(v)) {
      document.querySelector('.import-badge[data-platform="apple"]')?.classList.add('active');
    } else if (/youtu\.?be|youtube\.com/i.test(v)) {
      document.querySelector('.import-badge[data-platform="youtube"]')?.classList.add('active');
    } else if (/saavn/i.test(v)) {
      document.querySelector('.import-badge[data-platform="jiosaavn"]')?.classList.add('active');
    }
  }

  setImportProgress(percent, label) {
    if (this.importProgressWrap) this.importProgressWrap.style.display = 'block';
    if (this.importProgressFill) this.importProgressFill.style.width = `${percent}%`;
    if (this.importProgressCount) this.importProgressCount.innerText = `${percent}%`;
    if (this.importStatusText) this.importStatusText.innerText = label;
  }

  openCreatePlaylistModal(initialTab = 'name') {
    this.pendingPlaylistTrack = null;
    if (this.importPlaylistStatus) this.importPlaylistStatus.style.display = 'none';
    if (this.importProgressWrap) this.importProgressWrap.style.display = 'none';
    if (this.importProgressFill) this.importProgressFill.style.width = '0%';
    if (this.inputImportPlaylistUrl) this.inputImportPlaylistUrl.value = '';
    if (this.checkImportAutoDownload) this.checkImportAutoDownload.checked = false;
    this.updateImportPlatformBadges('');

    if (initialTab === 'import') {
      this.tabBtnImportUrl?.click();
    } else {
      this.tabBtnCreateName?.click();
      if (this.inputNewPlaylistName) {
        this.inputNewPlaylistName.value = '';
      }
    }

    const clearBtn = document.getElementById('btn-clear-pl-name');
    if (clearBtn) clearBtn.style.display = 'none';

    this.openModal(this.modalCreatePlaylist);
    this.checkImportClipboardLink();
  }

  createCustomPlaylist(name) {
    const finalName = name.trim() || `My Playlist #${this.customPlaylists.length + 1}`;
    const vibe = this.selectedCreateVibe || 'emerald';
    const now = Date.now();
    const pl = {
      id: 'custom_pl_' + now,
      name: finalName,
      title: finalName,
      description: 'Custom Musiqora Playlist',
      created_at: now,
      createdAt: now,
      updatedAt: now,
      creator: (this.currentUser && (this.currentUser.display_name || this.currentUser.username)) || 'You',
      vibe: vibe,
      cover_url: `/api/cover/resolve?title=${encodeURIComponent(finalName)}&artist=Musiqora`,
      songs: []
    };
    if (this.deletedPlaylistIds) {
      this.deletedPlaylistIds.delete(pl.id);
      localStorage.setItem('musiqora_deleted_playlist_ids', JSON.stringify(Array.from(this.deletedPlaylistIds)));
    }
    this.customPlaylists.unshift(pl);
    this.saveCustomPlaylists();
    this.sendDeltaMutation('CREATE_PLAYLIST', { playlist: pl });
    this.handleCloudSync(false);
    this.showToast(`Created "${pl.name}"`);

    if (this.pendingPlaylistTrack) {
      this.addToCustomPlaylist(pl.id, this.pendingPlaylistTrack);
      this.pendingPlaylistTrack = null;
    }

    if (typeof this.renderUnifiedLibrary === 'function') {
      this.renderUnifiedLibrary();
    }
    if (typeof this.renderLibraryPlaylists === 'function') {
      this.renderLibraryPlaylists();
    }
    this.loadCustomPlaylistIntoView(pl.id);
  }

  async importExternalPlaylist(url) {
    let cleanUrl = (url || '').trim().replace(/[\.\,\s;:]+$/, '');
    if (!cleanUrl) {
      this.showToast('Please paste a Spotify, Apple Music, YouTube, or JioSaavn link');
      return;
    }

    const isMusiqora = /PL-[A-Za-z0-9]+/i.test(cleanUrl) || /share=/i.test(cleanUrl);
    const isSpotify = /spotify|spoti\.fi/i.test(cleanUrl);
    const isApple = /apple\.com/i.test(cleanUrl);
    const isYouTube = /youtu\.?be|youtube\.com/i.test(cleanUrl);
    const isSaavn = /saavn/i.test(cleanUrl);
    const platformName = isMusiqora ? 'Musiqora Shared Playlist' : isSpotify ? 'Spotify' : isApple ? 'Apple Music' : isYouTube ? 'YouTube Music' : isSaavn ? 'JioSaavn' : 'Music Service';

    this.updateImportPlatformBadges(cleanUrl);

    if (this.importPlaylistStatus) {
      this.importPlaylistStatus.style.display = 'flex';
      this.importPlaylistStatus.innerHTML = `<span class="spin">⏳</span> Connecting to ${platformName} & analyzing tracks...`;
    }
    if (this.btnConfirmImportPlaylist) this.btnConfirmImportPlaylist.disabled = true;
    if (this.importBtnSpinner) this.importBtnSpinner.style.display = 'inline';
    if (this.importBtnText) this.importBtnText.innerText = 'Extracting tracks...';

    this.setImportProgress(10, `Connecting to ${platformName}...`);

    const finishImport = (imported, matchReport) => {
      this.setImportProgress(100, `Complete! Imported "${imported.name}" (${imported.songs.length} tracks) 🎉`);

      const shouldAutoDl = !!(this.checkImportAutoDownload && this.checkImportAutoDownload.checked);

      // Check for duplicate playlist conflict
      const existingIdx = this.customPlaylists.findIndex(p =>
        p.name?.toLowerCase().trim() === imported.name?.toLowerCase().trim()
      );

      if (existingIdx !== -1) {
        setTimeout(() => {
          this.closeModal(this.modalCreatePlaylist);
          this.triggerHaptic(40);
          this.promptPlaylistConflict(imported, matchReport, existingIdx, shouldAutoDl);
        }, 350);
        return;
      }

      this.customPlaylists.unshift(imported);
      this.saveCustomPlaylists();
      this.refreshLibraryViewsSafe();

      setTimeout(() => {
        this.closeModal(this.modalCreatePlaylist);
        this.triggerHaptic(40);
        this.showImportMatchReport(imported, matchReport || imported.match_report || {});

        if (shouldAutoDl) {
          setTimeout(() => {
            this.showToast(`📥 Auto-downloading "${imported.name}" for offline listening...`);
            this.downloadCurrentPlaylist();
          }, 800);
        }
      }, 350);
    };

    // Try EventSource streaming for real per-track progress
    const baseUrl = this.getServerBaseUrl() || '';
    const langSelect = document.getElementById('select-import-playlist-lang');
    const selectedLang = (langSelect && langSelect.value) ? langSelect.value.trim() : '';
    const langQuery = selectedLang ? `&lang=${encodeURIComponent(selectedLang)}` : '';
    const streamUrl = `${baseUrl}/api/playlist/import/stream?url=${encodeURIComponent(cleanUrl)}${langQuery}`;

    if (window.EventSource) {
      let isCompleted = false;
      let evtSource = null;
      try {
        evtSource = new EventSource(streamUrl);
        evtSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'start') {
              this.setImportProgress(15, `Found ${data.total} tracks in "${data.name}". Matching audio...`);
            } else if (data.type === 'progress') {
              const displayPct = Math.max(15, Math.min(99, data.percent));
              const srcLabel = data.source ? ` • ${data.source}` : '';
              const langLabel = data.language ? ` • [${data.language.toUpperCase()}]` : '';
              const statusBadge = data.verification_status ? ` • ${data.verification_status}` : '';
              this.setImportProgress(displayPct, `[${data.current}/${data.total}] ${data.song || 'Matching track'}${statusBadge}${langLabel}${srcLabel}`);
            } else if (data.type === 'complete') {
              isCompleted = true;
              evtSource.close();
              if (this.btnConfirmImportPlaylist) this.btnConfirmImportPlaylist.disabled = false;
              if (this.importBtnSpinner) this.importBtnSpinner.style.display = 'none';
              if (this.importBtnText) this.importBtnText.innerText = 'Import Playlist';
              finishImport(data.playlist, data.match_report);
            } else if (data.type === 'error') {
              evtSource.close();
              throw new Error(data.message || 'Import error');
            }
          } catch (pe) {
            console.error('Error handling SSE event:', pe);
          }
        };

        evtSource.onerror = (err) => {
          if (isCompleted) return;
          console.warn('EventSource failed, falling back to standard fetch:', err);
          evtSource.close();
          this.importViaFetchFallback(cleanUrl, finishImport, langQuery);
        };
        return;
      } catch (sseErr) {
        if (evtSource) evtSource.close();
        console.warn('SSE initialization failed, fallback to fetch:', sseErr);
      }
    }

    // Direct fallback if EventSource unavailable
    await this.importViaFetchFallback(cleanUrl, finishImport, langQuery);
  }

  async importViaFetchFallback(cleanUrl, finishImport, langQuery = '') {
    this.setImportProgress(25, 'Matching high-fidelity audio streams...');
    let fakePct = 25;
    const progressTimer = setInterval(() => {
      if (fakePct < 85) {
        fakePct += 8;
        this.setImportProgress(fakePct, 'Resolving 320kbps Studio audio...');
      }
    }, 400);

    try {
      let res;
      const baseUrl = this.getServerBaseUrl();
      try {
        res = await fetch(`/api/playlist/import?url=${encodeURIComponent(cleanUrl)}${langQuery}`);
        if (!res.ok && baseUrl) {
          res = await fetch(`${baseUrl}/api/playlist/import?url=${encodeURIComponent(cleanUrl)}${langQuery}`);
        }
      } catch (localErr) {
        if (baseUrl) {
          res = await fetch(`${baseUrl}/api/playlist/import?url=${encodeURIComponent(cleanUrl)}${langQuery}`);
        } else {
          throw localErr;
        }
      }
      clearInterval(progressTimer);

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to import playlist');
      }

      const imported = await res.json();
      if (!imported || !imported.songs || imported.songs.length === 0) {
        throw new Error('No songs could be found or resolved in this link.');
      }
      finishImport(imported, imported.match_report);
    } catch (e) {
      clearInterval(progressTimer);
      console.error('Playlist import failed:', e);
      this.setImportProgress(0, `⚠️ Error: ${e.message || 'Import failed'}`);
      if (this.importPlaylistStatus) {
        this.importPlaylistStatus.style.display = 'flex';
        this.importPlaylistStatus.innerHTML = `<span style="color: #ff5555;">⚠️ ${escapeHtml(e.message || 'Import failed. Check link and try again.')}</span>`;
      }
      this.showToast(e.message || 'Import failed');
    } finally {
      if (this.btnConfirmImportPlaylist) this.btnConfirmImportPlaylist.disabled = false;
      if (this.importBtnSpinner) this.importBtnSpinner.style.display = 'none';
      if (this.importBtnText) this.importBtnText.innerText = 'Import Playlist';
    }
  }

  async importTracksFromUrlIntoExistingPlaylist(playlistId, url) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    const cleanUrl = (url || '').trim().replace(/[\.\,\s;:]+$/, '');
    if (!cleanUrl) {
      this.showToast('Please enter a valid Spotify, Apple Music, YouTube, or JioSaavn link');
      return;
    }

    this.showToast(`🔍 Verifying URL tracks and language...`);
    const baseUrl = this.getServerBaseUrl() || '';
    const langSelect = document.getElementById('select-import-playlist-lang');
    const selectedLang = (langSelect && langSelect.value) ? langSelect.value.trim() : '';
    const langQuery = selectedLang ? `&lang=${encodeURIComponent(selectedLang)}` : '';
    try {
      const res = await fetch(`${baseUrl}/api/playlist/import?url=${encodeURIComponent(cleanUrl)}${langQuery}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to extract tracks from URL');
      }
      const data = await res.json();
      if (!data || !data.songs || data.songs.length === 0) {
        throw new Error('No playable songs found in this link');
      }

      if (!pl.songs) pl.songs = [];
      let addedCount = 0;
      let dupCount = 0;

      for (const track of data.songs) {
        const isDup = pl.songs.some(s => s.id === track.id || (s.title && s.title.toLowerCase() === (track.title || '').toLowerCase() && s.artist && s.artist.toLowerCase() === (track.artist || '').toLowerCase()));
        if (!isDup) {
          pl.songs.push(track);
          addedCount++;
        } else {
          dupCount++;
        }
      }

      pl.updatedAt = Date.now();
      if (!pl.cover_url && data.songs[0]?.cover_url) {
        pl.cover_url = data.songs[0].cover_url;
      }
      this.saveCustomPlaylists();
      this.handleCloudSync(false);
      this.loadCustomPlaylistIntoView(pl.id);
      this.showImportMatchReport(pl, data.match_report || {});

      const langInfo = data.match_report?.languages?.length ? ` (${data.match_report.languages.join(', ')})` : '';
      if (dupCount > 0) {
        this.showToast(`✓ Added ${addedCount} verified song${addedCount === 1 ? '' : 's'}${langInfo} (${dupCount} duplicate skipped)`);
      } else {
        this.showToast(`✓ Added ${addedCount} verified song${addedCount === 1 ? '' : 's'}${langInfo} to "${pl.name}"`);
      }
    } catch (e) {
      this.showToast(`⚠️ ${e.message || 'Import failed'}`);
    }
  }

  showImportMatchReport(playlist, report) {
    if (!this.modalImportReport) {
      this.modalImportReport = document.getElementById('modal-import-report');
    }
    const coverEl = document.getElementById('import-report-cover');
    const titleEl = document.getElementById('import-report-title');
    const platEl = document.getElementById('import-report-platform');
    const subEl = document.getElementById('import-report-subtitle');
    const accEl = document.getElementById('import-report-accuracy');
    const sumEl = document.getElementById('import-report-summary-text');
    const studioEl = document.getElementById('import-stat-studio');
    const ytEl = document.getElementById('import-stat-yt');
    const itunesEl = document.getElementById('import-stat-itunes');
    const matchEl = document.getElementById('import-stat-matched');
    const langVerEl = document.getElementById('import-stat-lang-verified');
    const langMisEl = document.getElementById('import-stat-lang-mismatch');
    const unvEl = document.getElementById('import-stat-unverified');
    const unmEl = document.getElementById('import-stat-unmatched');
    const qualEl = document.getElementById('import-stat-quality-verified');
    const tracklistEl = document.getElementById('import-report-tracklist');

    if (coverEl) coverEl.src = playlist.cover_url || (playlist.songs && playlist.songs[0] ? playlist.songs[0].cover_url : 'icon.png');
    if (titleEl) titleEl.textContent = playlist.name || 'Imported Playlist';
    if (platEl) platEl.textContent = playlist.source_platform || 'Spotify';
    const total = report?.total ?? (playlist.songs ? playlist.songs.length : 0);
    if (subEl) subEl.textContent = `${total} song${total === 1 ? '' : 's'} imported`;

    const accuracy = report?.accuracy ?? 100;
    if (accEl) accEl.textContent = `${accuracy}%`;
    const matchedCount = report?.matched ?? total;
    const langVerifiedCount = report?.language_verified ?? report?.verified_count ?? 0;
    const langMismatchCount = report?.language_mismatches ?? 0;
    const unverifiedCount = report?.unverified ?? 0;
    const unmatchedCount = report?.unmatched ?? (total - matchedCount);
    const qualVerifiedCount = report?.audio_quality_verified ?? matchedCount;
    const langList = report?.languages && report.languages.length ? report.languages.join(', ') : '';
    const langNote = langList ? ` • Verified Languages: ${langList}` : '';
    if (sumEl) {
      sumEl.textContent = `${matchedCount}/${total} matched (${qualVerifiedCount} HQ) • ${langVerifiedCount} verified, ${langMismatchCount} mismatch, ${unverifiedCount} unverified${langNote}`;
    }

    if (studioEl) studioEl.textContent = report?.studio_320k ?? 0;
    if (ytEl) ytEl.textContent = report?.yt_hd ?? 0;
    if (itunesEl) itunesEl.textContent = report?.itunes_hd ?? 0;
    if (matchEl) matchEl.textContent = matchedCount;
    if (langVerEl) langVerEl.textContent = langVerifiedCount;
    if (langMisEl) langMisEl.textContent = langMismatchCount;
    if (unvEl) unvEl.textContent = unverifiedCount;
    if (unmEl) unmEl.textContent = unmatchedCount;
    if (qualEl) qualEl.textContent = qualVerifiedCount;

    if (tracklistEl) {
      tracklistEl.innerHTML = '';
      const statusStyles = {
        VERIFIED: 'background: rgba(46, 213, 115, 0.18); color: #2ed573; border: 1px solid rgba(46, 213, 115, 0.4);',
        MISMATCH: 'background: rgba(255, 71, 87, 0.18); color: #ff6b81; border: 1px solid rgba(255, 71, 87, 0.45);',
        UNVERIFIED: 'background: rgba(255, 165, 2, 0.18); color: #ffa502; border: 1px solid rgba(255, 165, 2, 0.4);',
        MULTILINGUAL: 'background: rgba(55, 66, 250, 0.18); color: #70a1ff; border: 1px solid rgba(55, 66, 250, 0.4);',
        NOT_APPLICABLE: 'background: rgba(164, 176, 190, 0.18); color: #ced6e0; border: 1px solid rgba(164, 176, 190, 0.4);'
      };
      (playlist.songs || []).forEach(s => {
        const item = document.createElement('div');
        item.className = 'import-track-chip';
        const src = s.resolution_source || (s.matched === false ? 'Unmatched' : 'Studio 320k');
        const badgeCls = src.includes('320k') ? 'import-source-studio' : (src.includes('HD') ? 'import-source-yt' : 'import-source-fallback');
        const status = (s.verification_status || s.verification?.verification_status || (s.verified ? 'VERIFIED' : 'UNVERIFIED')).toUpperCase();
        const origLang = (s.original_language || s.verification?.original_language || 'unknown').toUpperCase();
        const resLang = (s.resolved_language || s.verification?.resolved_language || (s.matched === false ? 'none' : 'unknown')).toUpperCase();
        const langPairText = `${origLang} → ${resLang}`;
        const statusStyle = statusStyles[status] || statusStyles.UNVERIFIED;
        const esc = (v) => (this.escapeHtml ? this.escapeHtml(v || '') : (v || ''));
        item.innerHTML = `
          <div class="import-track-meta">
            <div class="import-track-title">${esc(s.title)}</div>
            <div class="import-track-sub">${esc(s.artist)} • ${esc(langPairText)}</div>
          </div>
          <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap; justify-content: flex-end;">
            <span class="import-source-badge" style="${statusStyle} font-size: 10px;">${status}</span>
            <span class="import-source-badge ${badgeCls}">${esc(src)}</span>
          </div>
        `;
        tracklistEl.appendChild(item);
      });
    }

    // Play Now
    const btnPlay = document.getElementById('btn-report-play-now');
    if (btnPlay) {
      btnPlay.onclick = () => {
        this.closeModal(this.modalImportReport);
        this.loadCustomPlaylistIntoView(playlist.id);
        setTimeout(() => {
          this.isShuffle = false;
          this.updateShuffleUI();
          this.playTrackAtIndex(0);
          this.showToast(`▶ Playing "${playlist.name}"`);
        }, 200);
      };
    }

    // Download Offline
    const btnDl = document.getElementById('btn-report-download');
    if (btnDl) {
      btnDl.onclick = () => {
        this.closeModal(this.modalImportReport);
        this.loadCustomPlaylistIntoView(playlist.id);
        setTimeout(() => {
          this.showToast(`📥 Downloading "${playlist.name}" for offline playback...`);
          this.downloadCurrentPlaylist();
        }, 300);
      };
    }

    // View in Library
    const btnLib = document.getElementById('btn-report-view-library');
    if (btnLib) {
      btnLib.onclick = () => {
        this.closeModal(this.modalImportReport);
        this.loadCustomPlaylistIntoView(playlist.id);
      };
    }

    // Close button
    const btnClose = document.getElementById('btn-close-import-report');
    if (btnClose) {
      btnClose.onclick = () => {
        this.closeModal(this.modalImportReport);
        this.loadCustomPlaylistIntoView(playlist.id);
      };
    }

    this.openModal(this.modalImportReport);
  }

  promptPlaylistConflict(imported, matchReport, existingIdx, shouldAutoDl = false) {
    if (!this.modalPlaylistConflict) {
      this.modalPlaylistConflict = document.getElementById('modal-playlist-conflict');
    }
    const existing = this.customPlaylists[existingIdx];
    const nameEl = document.getElementById('conflict-playlist-name');
    const existCountEl = document.getElementById('conflict-existing-count');
    const inCountEl = document.getElementById('conflict-incoming-count');
    const copyTitleEl = document.getElementById('conflict-copy-title');

    if (nameEl) nameEl.textContent = imported.name;
    const existTotal = existing.songs?.length || 0;
    const inTotal = imported.songs?.length || 0;
    if (existCountEl) existCountEl.textContent = `${existTotal} song${existTotal === 1 ? '' : 's'}`;
    if (inCountEl) inCountEl.textContent = `${inTotal} song${inTotal === 1 ? '' : 's'}`;

    // Compute next unique copy name: e.g. "Name (2)"
    let copyNum = 2;
    let candidateName = `${imported.name} (${copyNum})`;
    while (this.customPlaylists.some(p => p.name?.toLowerCase().trim() === candidateName.toLowerCase().trim())) {
      copyNum++;
      candidateName = `${imported.name} (${copyNum})`;
    }
    if (copyTitleEl) copyTitleEl.textContent = `Save as "${candidateName}"`;

    // 1. Merge option: adds only new songs, skipping duplicates
    const btnMerge = document.getElementById('btn-conflict-merge');
    if (btnMerge) {
      btnMerge.onclick = () => {
        this.closeModal(this.modalPlaylistConflict);
        const seenIds = new Set((existing.songs || []).map(s => s.id));
        const seenKeys = new Set((existing.songs || []).map(s => `${(s.title || '').toLowerCase().trim()}::${(s.artist || '').toLowerCase().trim()}`));
        let addedCount = 0;
        (imported.songs || []).forEach(s => {
          const k = `${(s.title || '').toLowerCase().trim()}::${(s.artist || '').toLowerCase().trim()}`;
          if (!seenIds.has(s.id) && !seenKeys.has(k)) {
            existing.songs.push(s);
            seenIds.add(s.id);
            seenKeys.add(k);
            addedCount++;
          }
        });
        this.saveCustomPlaylists();
        this.refreshLibraryViewsSafe();
        this.showToast(`Merged ${addedCount} new songs into "${existing.name}"! 🎉`);
        this.showImportMatchReport(existing, matchReport || imported.match_report || {});
        if (shouldAutoDl) {
          setTimeout(() => this.downloadCurrentPlaylist(), 600);
        }
      };
    }

    // 2. Create New Copy option
    const btnCopy = document.getElementById('btn-conflict-copy');
    if (btnCopy) {
      btnCopy.onclick = () => {
        this.closeModal(this.modalPlaylistConflict);
        imported.id = 'custom_pl_' + Date.now();
        imported.name = candidateName;
        this.customPlaylists.unshift(imported);
        this.saveCustomPlaylists();
        this.refreshLibraryViewsSafe();
        this.showToast(`Created new copy: "${imported.name}"! 🎉`);
        this.showImportMatchReport(imported, matchReport || imported.match_report || {});
        if (shouldAutoDl) {
          setTimeout(() => this.downloadCurrentPlaylist(), 600);
        }
      };
    }

    // 3. Replace & Overwrite option
    const btnReplace = document.getElementById('btn-conflict-replace');
    if (btnReplace) {
      btnReplace.onclick = () => {
        this.closeModal(this.modalPlaylistConflict);
        imported.id = this.customPlaylists[existingIdx].id;
        this.customPlaylists[existingIdx] = imported;
        this.saveCustomPlaylists();
        this.refreshLibraryViewsSafe();
        this.showToast(`Replaced "${imported.name}" with imported tracks!`);
        this.showImportMatchReport(imported, matchReport || imported.match_report || {});
        if (shouldAutoDl) {
          setTimeout(() => this.downloadCurrentPlaylist(), 600);
        }
      };
    }

    // 4. Cancel option
    const btnCancel = document.getElementById('btn-conflict-cancel');
    if (btnCancel) {
      btnCancel.onclick = () => {
        this.closeModal(this.modalPlaylistConflict);
        this.showToast('Import cancelled');
      };
    }

    this.openModal(this.modalPlaylistConflict);
  }

  refreshLibraryViewsSafe() {
    try {
      if (typeof this.renderLibraryPlaylists === 'function') {
        this.renderLibraryPlaylists();
      }
      if (typeof this.renderUnifiedLibrary === 'function') {
        this.renderUnifiedLibrary();
      }
    } catch (e) {
      console.warn('Library render error:', e);
    }
  }

  setImportTextProgress(percent, label) {
    if (this.importTextProgressWrap) this.importTextProgressWrap.style.display = 'block';
    if (this.importTextProgressFill) this.importTextProgressFill.style.width = `${percent}%`;
    if (this.importTextProgressCount) this.importTextProgressCount.innerText = `${percent}%`;
    if (this.importTextStatusText) this.importTextStatusText.innerText = label;
  }

  async importFromTextList() {
    const rawContent = (this.inputImportTextContent?.value || '').trim();
    if (!rawContent) {
      this.showToast('Please paste at least one song title or list');
      return;
    }

    const plName = (this.inputImportTextName?.value || '').trim() || `Song List #${this.customPlaylists.length + 1}`;

    if (this.btnConfirmImportText) this.btnConfirmImportText.disabled = true;
    if (this.importTextSpinner) this.importTextSpinner.style.display = 'inline';
    if (this.importTextBtnLabel) this.importTextBtnLabel.innerText = 'Parsing songs...';

    this.setImportTextProgress(10, 'Analyzing song lines...');

    const finishImport = (imported, matchReport) => {
      this.setImportTextProgress(100, `Complete! Imported "${imported.name}" (${imported.songs.length} tracks) 🎉`);

      // Add to custom playlists
      this.customPlaylists.unshift(imported);
      this.saveCustomPlaylists();
      try {
        if (typeof this.renderLibraryPlaylists === 'function') {
          this.renderLibraryPlaylists();
        }
        if (typeof this.renderUnifiedLibrary === 'function') {
          this.renderUnifiedLibrary();
        }
      } catch (renderErr) {
        console.warn('Library render error:', renderErr);
      }

      setTimeout(() => {
        this.closeModal(this.modalCreatePlaylist);
        this.triggerHaptic(40);
        this.showImportMatchReport(imported, matchReport || imported.match_report || {});
      }, 350);
    };

    const baseUrl = this.getServerBaseUrl() || '';
    const streamUrl = `${baseUrl}/api/playlist/import/text/stream?name=${encodeURIComponent(plName)}&text=${encodeURIComponent(rawContent)}`;

    if (window.EventSource && rawContent.length < 1500) {
      let isCompleted = false;
      let evtSource = null;
      try {
        evtSource = new EventSource(streamUrl);
        evtSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'start') {
              this.setImportTextProgress(15, `Found ${data.total} songs. Resolving 320kbps audio...`);
            } else if (data.type === 'progress') {
              const displayPct = Math.max(15, Math.min(99, data.percent));
              const srcLabel = data.source ? ` • ${data.source}` : '';
              const langLabel = data.language ? ` • [${data.language.toUpperCase()}]` : '';
              const verIcon = data.verified ? ' ✓' : '';
              this.setImportTextProgress(displayPct, `[${data.current}/${data.total}] ${data.song || 'Matching track'}${verIcon}${langLabel}${srcLabel}`);
            } else if (data.type === 'complete') {
              isCompleted = true;
              evtSource.close();
              if (this.btnConfirmImportText) this.btnConfirmImportText.disabled = false;
              if (this.importTextSpinner) this.importTextSpinner.style.display = 'none';
              if (this.importTextBtnLabel) this.importTextBtnLabel.innerText = 'Convert to Playlist';
              finishImport(data.playlist, data.match_report);
            } else if (data.type === 'error') {
              evtSource.close();
              throw new Error(data.message || 'Import error');
            }
          } catch (pe) {
            console.error('Error handling SSE event:', pe);
          }
        };

        evtSource.onerror = (err) => {
          if (isCompleted) return;
          console.warn('SSE text import failed, falling back to POST fetch:', err);
          evtSource.close();
          this.importTextViaPostFallback(plName, rawContent, finishImport);
        };
        return;
      } catch (sseErr) {
        if (evtSource) evtSource.close();
        console.warn('SSE init failed, fallback:', sseErr);
      }
    }

    // Direct POST fallback (handles large text lists with 100+ songs)
    await this.importTextViaPostFallback(plName, rawContent, finishImport);
  }

  async importTextViaPostFallback(plName, rawContent, finishImport) {
    this.setImportTextProgress(25, 'Matching high-fidelity audio streams...');
    let fakePct = 25;
    const progressTimer = setInterval(() => {
      if (fakePct < 88) {
        fakePct += 7;
        this.setImportTextProgress(fakePct, 'Resolving 320kbps Studio audio streams...');
      }
    }, 450);

    try {
      const baseUrl = this.getServerBaseUrl() || '';
      const targetUrl = baseUrl ? `${baseUrl}/api/playlist/import/text` : '/api/playlist/import/text';
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: plName, text: rawContent })
      });
      clearInterval(progressTimer);

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to convert song list');
      }

      const imported = await res.json();
      if (!imported || !imported.songs || imported.songs.length === 0) {
        throw new Error('No valid songs could be recognized or resolved.');
      }
      finishImport(imported, imported.match_report);
    } catch (e) {
      clearInterval(progressTimer);
      console.error('Text import failed:', e);
      this.setImportTextProgress(0, `⚠️ Error: ${e.message || 'Import failed'}`);
      this.showToast(e.message || 'Import failed');
    } finally {
      if (this.btnConfirmImportText) this.btnConfirmImportText.disabled = false;
      if (this.importTextSpinner) this.importTextSpinner.style.display = 'none';
      if (this.importTextBtnLabel) this.importTextBtnLabel.innerText = 'Convert to Playlist';
    }
  }

  openAddToPlaylistModal(track) {
    this.activeSongOptionTrack = track;
    this.openModal(this.modalAddToPlaylist);

    if (this.customPlaylists.length === 0) {
      this.playlistPickerItems.innerHTML = '<div style="padding: 16px; text-align: center; color: var(--text-subdued); font-size: 13px;">No playlists yet. Create one above!</div>';
      return;
    }

    this.playlistPickerItems.innerHTML = this.customPlaylists.map(pl => `
      <div class="playlist-picker-item" data-pl-id="${escapeHtml(pl.id)}">
        <div class="picker-item-thumb">
          ${this.renderPlaylistCoverMarkup(pl)}
        </div>
        <div style="flex:1;">
          <div style="font-weight: 700; font-size: 14px; color: #fff;">${escapeHtml(pl.name)}</div>
          <div style="font-size: 12px; color: var(--text-subdued);">${pl.songs ? pl.songs.length : 0} songs</div>
        </div>
      </div>
    `).join('');

    this.playlistPickerItems.querySelectorAll('.playlist-picker-item').forEach(item => {
      item.addEventListener('click', () => {
        const plId = item.dataset.plId;
        this.addToCustomPlaylist(plId, this.activeSongOptionTrack);
        this.closeModal(this.modalAddToPlaylist);
      });
    });
  }

  addToCustomPlaylist(playlistId, track) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;
    if (!pl.songs) pl.songs = [];

    const isDuplicate = pl.songs.some(s => s.id === track.id || (s.title && s.title.toLowerCase() === (track.title || '').toLowerCase() && s.artist && s.artist.toLowerCase() === (track.artist || '').toLowerCase()));
    if (isDuplicate) {
      this.pendingDuplicatePlaylistId = playlistId;
      this.pendingDuplicateTrack = track;
      if (this.dupModalTitle) this.dupModalTitle.innerText = `Already in "${pl.name}"`;
      if (this.dupModalDesc) this.dupModalDesc.innerText = `"${track.title}" is already in this playlist. Do you want to add it again as a duplicate?`;
      this.openModal(this.modalDuplicateConfirm);
      return;
    }

    pl.songs.push(track);
    pl.updatedAt = Date.now();
    if (!pl.cover_url && track.cover_url) {
      pl.cover_url = track.cover_url;
    }
    this.saveCustomPlaylists();
    this.sendDeltaMutation('ADD_TRACK', { playlist_id: playlistId, track });
    this.showToast(`Added to "${pl.name}"`);
    if (this.currentCustomPlaylistId === playlistId) {
      this.loadCustomPlaylistIntoView(playlistId);
    }
  }

  reorderCustomPlaylistSong(playlistId, fromIdx, toIdx) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl || !pl.songs) return;
    if (fromIdx < 0 || fromIdx >= pl.songs.length || toIdx < 0 || toIdx >= pl.songs.length) return;
    const [movedSong] = pl.songs.splice(fromIdx, 1);
    pl.songs.splice(toIdx, 0, movedSong);
    pl.updatedAt = Date.now();
    this.saveCustomPlaylists();
    this.sendDeltaMutation('REORDER_TRACKS', { playlist_id: playlistId, songs: pl.songs, updatedAt: pl.updatedAt });
    this.currentPlaylistSongs = pl.songs;
    this.renderPlaylistTracklist(pl.songs);
    this.showToast(`Moved "${movedSong.title}" to position #${toIdx + 1}`);
    this.triggerHaptic(25);
  }

  exportLibraryBackup() {
    try {
      const backupData = {
        app: 'Musiqora',
        version: '2.5',
        exportedAt: new Date().toISOString(),
        customPlaylists: this.customPlaylists || [],
        likedSongs: Array.from(this.likedSongs || []),
        likedTracks: this.getLikedTracksList().map(t => ({ ...t, lyrics_data: undefined })),
        settings: {
          eqPreset: this.eqPreset,
          eqBands: this.eqBands
        }
      };

      const jsonStr = JSON.stringify(backupData, null, 2);
      const dateStr = new Date().toISOString().slice(0, 10);
      const filename = `musiqora_library_backup_${dateStr}.json`;

      if (window.AndroidBridge && typeof window.AndroidBridge.saveBackupJson === 'function') {
        try {
          window.AndroidBridge.saveBackupJson(jsonStr, filename);
        } catch (bridgeErr) {
          console.warn('AndroidBridge saveBackupJson failed:', bridgeErr);
        }
      }

      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      this.showToast('Library backup exported! 📁');
      this.triggerHaptic(40);
    } catch (err) {
      console.error('Backup export failed:', err);
      this.showToast('Failed to export backup');
    }
  }

  async importLibraryBackup(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);

      if (!data || (!data.customPlaylists && !data.playlists)) {
        throw new Error('Invalid Musiqora backup file format');
      }

      const importedPlaylists = data.customPlaylists || data.playlists || [];
      let restoredCount = 0;

      importedPlaylists.forEach(importedPl => {
        if (!importedPl || !importedPl.name) return;
        const existingIdx = this.customPlaylists.findIndex(p => p.id === importedPl.id || p.name.toLowerCase() === importedPl.name.toLowerCase());
        if (existingIdx !== -1) {
          const existing = this.customPlaylists[existingIdx];
          const existingIds = new Set((existing.songs || []).map(s => s.id));
          (importedPl.songs || []).forEach(s => {
            if (!existingIds.has(s.id)) {
              existing.songs.push(s);
              existingIds.add(s.id);
            }
          });
        } else {
          // A playlist deleted earlier is remembered as deleted, so it returns under a new id
          const id = importedPl.id && !this.deletedPlaylistIds?.has(importedPl.id)
            ? importedPl.id : `custom_pl_${Date.now()}_${restoredCount}`;
          this.customPlaylists.push({ ...importedPl, id, songs: Array.isArray(importedPl.songs) ? importedPl.songs : [] });
        }
        restoredCount++;
      });

      if (Array.isArray(data.likedTracks)) {
        data.likedTracks.forEach(t => {
          if (t && t.id && !this.likedTracksCache[t.id]) this.likedTracksCache[t.id] = t;
        });
      }
      if (Array.isArray(data.likedSongs)) {
        data.likedSongs.forEach(id => {
            if (!this.likedSongs.has(id) && this.usesAccountLikes()) this.newlyLikedIds.add(id);
            this.likedSongs.add(id);
          });
          this.saveLocal('musiqora_newly_liked', JSON.stringify([...this.newlyLikedIds]));
        this.saveLikedSongs();
      }

      if (data.settings && data.settings.eqPreset) {
        this.applyEqPreset(data.settings.eqPreset, data.settings.eqBands);
      }

      this.saveCustomPlaylists();
      this.renderLibraryPlaylists();
      this.renderUnifiedLibrary();
      this.showToast(`Restored ${restoredCount} playlist${restoredCount === 1 ? '' : 's'}! 🎉`);
      this.triggerHaptic(50);
    } catch (err) {
      console.error('Backup restore failed:', err);
      this.showToast('Invalid backup file: ' + (err.message || 'Error parsing'));
    }
  }

  removeFromCustomPlaylist(playlistId, trackId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl || !pl.songs) return;
    pl.songs = pl.songs.filter(s => s.id !== trackId);
    pl.updatedAt = Date.now();
    if (pl.songs.length === 0) pl.cover_url = '';
    this.saveCustomPlaylists();
    this.sendDeltaMutation('REMOVE_TRACK', { playlist_id: playlistId, track_id: trackId });
    this.showToast(`Removed from "${pl.name}"`);
    this.loadCustomPlaylistIntoView(playlistId);
  }

  loadCustomPlaylistIntoView(playlistId) {
    const pl = this.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return;

    this.currentPlaylistName = pl.name;
    this.currentCustomPlaylistId = pl.id;
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;
    this.currentPlaylistSongs = pl.songs || [];
    this.refreshSharedPlaylist(pl.id);
    if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'flex';

    this.recordPlaylistInteraction({
      id: pl.id,
      type: 'custom',
      title: pl.name,
      cover_url: pl.cover_url || (pl.songs && pl.songs[0] ? pl.songs[0].cover_url : 'icon.png'),
      subtitle: `${this.currentPlaylistSongs.length} songs`
    }, false);

    this.heroArt.style.borderRadius = '12px';
    if (this.artistDiscographySection) {
      this.artistDiscographySection.style.display = 'none';
    }
    this.heroTitle.innerText = pl.name;
    const plSongCount = this.currentPlaylistSongs.length;
    this.heroStats.innerText = pl.description ? `${pl.description} • ${plSongCount} ${plSongCount === 1 ? 'song' : 'songs'}` : `Playlist • ${plSongCount} ${plSongCount === 1 ? 'song' : 'songs'}`;

    if (pl.cover_url) {
      this.heroArt.src = pl.cover_url;
      this.extractAndApplyAmbientTheme(pl.cover_url);
    } else {
      const covers = [];
      for (const s of this.currentPlaylistSongs) {
        if (s.cover_url && !covers.includes(s.cover_url)) {
          covers.push(s.cover_url);
          if (covers.length === 4) break;
        }
      }
      if (covers.length === 4) {
        this.generateMosaicDataUrl(covers, (mosaicUrl) => {
          if (mosaicUrl) {
            this.heroArt.src = mosaicUrl;
            this.extractAndApplyAmbientTheme(covers[0]);
          } else {
            this.heroArt.src = covers[0] || 'icon.png';
            this.extractAndApplyAmbientTheme(covers[0]);
          }
        });
      } else if (covers.length > 0) {
        this.heroArt.src = covers[0];
        this.extractAndApplyAmbientTheme(covers[0]);
      } else {
        this.heroArt.src = 'icon.png';
      }
    }

    this.renderPlaylistTracklist(this.currentPlaylistSongs);
    this.switchTab('playlist');
  }

  // ================= SPOTIFY SUITE: AUTOPLAY RADIO & RECOMMENDATIONS =================

  updateAutoplayUI() {
    if (this.btnToolAutoplay) {
      this.btnToolAutoplay.classList.toggle('active', this.isAutoplay);
    }
  }

  inferTrackVibe(track) {
    if (window.RecommendationEngine) {
      return window.RecommendationEngine.inferTrackVibe(track);
    }
    if (!track) return { class: 'medium', score: 0.55, tag: '🎵 Groove Pop', label: 'Balanced Tempo' };

    if (track.energy_class) {
      if (track.energy_class === 'high') {
        return { class: 'high', score: 0.85, tag: track.vibe_tag || '⚡ High Energy', label: 'Energetic & Fast' };
      }
      if (track.energy_class === 'mellow') {
        return { class: 'mellow', score: 0.25, tag: track.vibe_tag || '🌙 Mellow Acoustic', label: 'Mellow & Melancholy' };
      }
      return { class: 'medium', score: 0.55, tag: track.vibe_tag || '🎵 Groove Pop', label: 'Groove & Upbeat' };
    }

    const text = `${track.title || ''} ${track.artist || ''} ${track.album || ''} ${track.genre || ''}`.toLowerCase();
    const mellowWords = ['acoustic', 'unplugged', 'lullaby', 'melody', 'melodies', 'lofi', 'chill', 'slow', 'sad', 'classical', 'piano', 'soul', 'calm', 'sleep', 'relax', 'ambient', 'rain', 'night', 'flute', 'violin', 'kural', 'paattu', 'pathos', 'poove', 'kanmani', 'kanave', 'uyire'];
    const highWords = ['remix', 'edm', 'party', 'dance', 'club', 'bass', 'trap', 'dj', 'drill', 'beat', 'kuthu', 'fast', 'rap', 'hip hop', 'rock', 'metal', 'anthem', 'festival', 'mass', 'theme', 'danga', 'marana', 'thara', 'fire', 'blast'];

    let mellowHits = 0;
    let highHits = 0;
    for (const w of mellowWords) { if (text.includes(w)) mellowHits++; }
    for (const w of highWords) { if (text.includes(w)) highHits++; }

    if (highHits > mellowHits) {
      return { class: 'high', score: 0.85, tag: '⚡ High Energy', label: 'Energetic & Fast' };
    } else if (mellowHits > highHits) {
      return { class: 'mellow', score: 0.25, tag: '🌙 Mellow Acoustic', label: 'Mellow & Melancholy' };
    }
    return { class: 'medium', score: 0.55, tag: '🎵 Groove Pop', label: 'Groove & Upbeat' };
  }

  isTrackAllowed(track) {
    if (window.RecommendationEngine) {
      return window.RecommendationEngine.isTrackAllowed(track, this.hiddenSongs, this.blacklistedArtists);
    }
    if (!track) return false;
    if (this.hiddenSongs && this.hiddenSongs.has(track.id)) return false;
    if (this.blacklistedArtists && this.blacklistedArtists.size > 0) {
      const artist = (track.artist || '').toLowerCase();
      for (const blocked of this.blacklistedArtists) {
        if (blocked && artist.includes(blocked.toLowerCase())) return false;
      }
    }
    return true;
  }

  /** The song playNext() would pick, when it is predictable (not shuffle). */
  /**
   * Runs near the end of a song. Looks up the next song's stream now (YouTube and
   * re-resolved songs otherwise wait on the server when they start) or, at the end of
   * a playlist, warms the autoplay recommendations so the radio starts without a gap.
   */
  async prepareNextTrack() {
    if (!navigator.onLine || (window.musicRooms && window.musicRooms.activeRoom)) return;
    try {
      const next = this.peekNextTrack();
      if (next) {
        if (!next.stream_url && !this.downloadedTracksMap?.has(next.id)) {
          await this.resolveTrackAudio(next);
        }
        // Warm the server's lyrics cache too, so lyrics appear at once (lrclib can take 3 s+).
        if (next.title) {
          fetch(`/api/online/lyrics?track=${encodeURIComponent(next.title)}&artist=${encodeURIComponent(next.artist || '')}`).catch(() => { });
        }
        return;
      }
      const track = this.currentTrack;
      const atPlaylistEnd = !this.isShuffle && this.repeatMode === 0 && this.isAutoplay && track;
      if (atPlaylistEnd) {
        // Same request triggerAutoplayRadio makes; the server caches the answer.
        const prefLang = this.getPrimaryRecommendationLanguage ? (this.getPrimaryRecommendationLanguage() || '') : '';
        const songId = track.raw_id || track.id || '';
        fetch(`/api/online/recommendations?song_id=${encodeURIComponent(songId)}&title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}&pref_lang=${encodeURIComponent(prefLang)}&limit=20`).catch(() => { });
      }
    } catch (e) {
      console.warn('Preparing next track failed', e);
    }
  }

  async triggerAutoplayRadio(track) {
    if (!track) return;
    const curVibe = this.inferTrackVibe(track);
    this.showToast(`🎧 DJ Autoplay: Matching tempo & mood to "${track.title}"...`);

    let candidateTracks = [];
    const songId = track.raw_id || track.id || '';

    // Check offline / airplane mode
    if (!navigator.onLine) {
      candidateTracks = this.getOfflineRecommendationPool(20);
      this.showToast('📶 Offline Mode: Using pre-cached recommendations');
    } else {
      try {
        const prefLang = this.getPrimaryRecommendationLanguage ? (this.getPrimaryRecommendationLanguage() || '') : '';
        const res = await fetch(`/api/online/recommendations?song_id=${encodeURIComponent(songId)}&title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}&pref_lang=${encodeURIComponent(prefLang)}&limit=20`);
        if (res.ok) {
          const data = await res.json();
          candidateTracks = data.recommendations || [];
        }
      } catch (e) {
        console.warn('Autoplay online fetch error, falling back to cache/search', e);
      }

      if (!candidateTracks || candidateTracks.length === 0) {
        try {
          const query = track.artist || track.title || 'trending hits';
          const res = await fetch(`/api/online/search?q=${encodeURIComponent(query)}&n=20`);
          const data = await res.json();
          candidateTracks = Array.isArray(data) ? data : (data.results || data.songs || []);
        } catch (err) {
          candidateTracks = this.getOfflineRecommendationPool(20);
        }
      }
    }

    if (this.currentTrack !== track) return; // another song was picked while this was loading

    if (!candidateTracks || candidateTracks.length === 0) {
      candidateTracks = this.getOfflineRecommendationPool(20);
    }

    // Filter out: hidden songs, blacklisted artists, already in playlist
    let newTracks = candidateTracks.filter(nt =>
      this.isTrackAllowed(nt) &&
      !this.currentPlaylistSongs.some(s => s.id === nt.id || (s.title && s.title.toLowerCase() === (nt.title || '').toLowerCase()))
    );

    if (newTracks.length === 0) {
      // If all filtered, relax current playlist filter except current track
      newTracks = candidateTracks.filter(nt => this.isTrackAllowed(nt) && nt.id !== track.id);
    }

    if (newTracks.length > 0) {
      // DJ-Style Harmonic Tempo & Energy Matching
      newTracks.sort((a, b) => {
        const distA = Math.abs(this.inferTrackVibe(a).score - curVibe.score);
        const distB = Math.abs(this.inferTrackVibe(b).score - curVibe.score);
        return distA - distB;
      });

      const nextTrack = newTracks[0];
      const nextVibe = this.inferTrackVibe(nextTrack);

      // Adaptive DJ Crossfade based on transition mood
      if (curVibe.class === 'mellow' && nextVibe.class === 'mellow') {
        this.crossfadeDuration = 4.0; // gentle acoustic blend
      } else if (curVibe.class === 'high' && nextVibe.class === 'high') {
        this.crossfadeDuration = 2.0; // tight punchy beat blend
      } else {
        this.crossfadeDuration = 3.0; // standard balanced crossfade
      }

      this.usePlayingList();
      const startIdx = this.currentPlaylistSongs.length;
      this.currentPlaylistSongs.push(...newTracks);
      this.showToast(`🎚️ DJ Match: "${nextTrack.title}" (${nextVibe.tag} • ${nextVibe.label})`);
      this.playTrackAtIndex(startIdx);
    } else {
      this.playTrackAtIndex(0);
    }
  }

  async startSongRadio(seedTrack) {
    if (!seedTrack) return;
    this.showToast(`Starting ${seedTrack.title} Radio...`);
    const seedId = seedTrack.raw_id || seedTrack.id || '';
    const seedVibe = this.inferTrackVibe(seedTrack);

    let recos = [];
    if (navigator.onLine) {
      try {
        const res = await fetch(`/api/online/recommendations?song_id=${encodeURIComponent(seedId)}&title=${encodeURIComponent(seedTrack.title || '')}&artist=${encodeURIComponent(seedTrack.artist || '')}&limit=30`);
        if (res.ok) {
          const data = await res.json();
          recos = data.recommendations || [];
        }
      } catch (e) {
        console.warn('Failed to fetch radio online', e);
      }
    }

    if (!recos || recos.length === 0) {
      recos = this.getOfflineRecommendationPool(30);
      this.showToast('📶 Airplane/Offline: Playing pre-cached Radio station');
    }

    // Filter hidden songs and blacklisted artists
    let validRecos = recos.filter(r =>
      this.isTrackAllowed(r) &&
      r.id !== seedTrack.id &&
      (r.title || '').toLowerCase() !== (seedTrack.title || '').toLowerCase()
    );

    // Harmonic DJ energy sorting from seed track
    validRecos.sort((a, b) => {
      const distA = Math.abs(this.inferTrackVibe(a).score - seedVibe.score);
      const distB = Math.abs(this.inferTrackVibe(b).score - seedVibe.score);
      return distA - distB;
    });

    const radioList = [seedTrack, ...validRecos];

    this.currentPlaylistName = `${seedTrack.title} Radio`;
    this.currentCustomPlaylistId = null;
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;
    this.currentPlaylistSongs = radioList;
    if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

    // Setup Hero View
    const cover = this.getTrackCover(seedTrack);
    this.heroArt.src = cover;
    this.heroArt.style.borderRadius = '12px';
    if (this.artistDiscographySection) {
      this.artistDiscographySection.style.display = 'none';
    }
    this.heroTitle.innerText = `${seedTrack.title} Radio`;
    this.heroStats.innerText = `Radio • ${radioList.length} ${radioList.length === 1 ? 'song' : 'songs'} • Harmonically matched (${seedVibe.tag})`;
    this.extractAndApplyAmbientTheme(cover);

    this.renderPlaylistTracklist(this.currentPlaylistSongs);
    this.switchTab('playlist');

    // Auto-play seed track
    this.playTrackAtIndex(0);
  }

  async loadPlaylistRecommendations(forceRefresh = false) {
    if (!this.playlistRecommendationsSection || !this.playlistRecoTracklist) return;

    if (this.artistDiscographySection && this.artistDiscographySection.style.display !== 'none') {
      this.playlistRecommendationsSection.style.display = 'none';
      return;
    }

    const songs = this.currentPlaylistSongs || [];
    let seedTrack = null;

    if (songs.length > 0) {
      if (this.currentTrack && songs.some(s => s.id === this.currentTrack.id)) {
        seedTrack = this.currentTrack;
      } else {
        seedTrack = songs[Math.floor(Math.random() * songs.length)];
      }
    } else if (this.currentPlaylistName) {
      seedTrack = { title: this.currentPlaylistName, artist: '' };
    }

    if (!seedTrack) {
      this.playlistRecommendationsSection.style.display = 'none';
      return;
    }

    const subtitleEl = document.getElementById('reco-section-subtitle');
    if (subtitleEl) {
      subtitleEl.innerText = seedTrack.title ? `Based on "${seedTrack.title}"` : `Based on this playlist`;
    }

    this.playlistRecommendationsSection.style.display = 'block';
    if (forceRefresh || this.playlistRecoTracklist.children.length === 0) {
      this.playlistRecoTracklist.innerHTML = `
        <div style="padding: 16px; text-align: center; color: var(--text-subdued); font-size: 13px;">
          Finding recommended songs...
        </div>
      `;

      try {
        const seedId = seedTrack.raw_id || seedTrack.id || '';
        const prefLang = this.getPrimaryRecommendationLanguage ? (this.getPrimaryRecommendationLanguage() || '') : '';
        const res = await fetch(`/api/online/recommendations?song_id=${encodeURIComponent(seedId)}&title=${encodeURIComponent(seedTrack.title || '')}&artist=${encodeURIComponent(seedTrack.artist || '')}&pref_lang=${encodeURIComponent(prefLang)}&limit=8`);
        if (!res.ok) throw new Error('Failed to fetch recommendations');
        const data = await res.json();
        const recos = (data.recommendations || []).filter(r => this.isTrackAllowed(r) && !songs.some(s => s.id === r.id || (s.title && s.title.toLowerCase() === (r.title || '').toLowerCase())));

        if (recos.length === 0) {
          this.playlistRecommendationsSection.style.display = 'none';
          return;
        }

        this.renderPlaylistRecommendations(recos);
      } catch (e) {
        console.warn('Playlist reco error:', e);
        this.playlistRecommendationsSection.style.display = 'none';
      }
    }
  }

  renderPlaylistRecommendations(recos) {
    if (!this.playlistRecoTracklist) return;
    const isCustom = !!this.currentCustomPlaylistId;

    this.playlistRecoTracklist.innerHTML = recos.map((song, i) => `
      <div class="reco-song-row" data-idx="${i}">
        <img class="reco-song-thumb" src="${escapeHtml(song.cover_url || 'icon.png')}" alt="${escapeHtml(song.title)}" loading="lazy">
        <div class="reco-song-info">
          <div class="reco-song-title">${escapeHtml(song.title)}</div>
          <div class="reco-song-artist">${escapeHtml(song.artist)}</div>
        </div>
        <button class="reco-add-btn" data-idx="${i}" title="${isCustom ? 'Add to playlist' : 'Add to queue'}" aria-label="Add to playlist">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
        </button>
      </div>
    `).join('');

    this.playlistRecoTracklist.querySelectorAll('.reco-song-row').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.reco-add-btn')) return;
        const idx = parseInt(row.dataset.idx, 10);
        const song = recos[idx];
        if (song) {
          this.playSingleSong(song);
        }
      });
    });

    this.playlistRecoTracklist.querySelectorAll('.reco-add-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.idx, 10);
        const song = recos[idx];
        if (!song) return;

        if (isCustom && this.currentCustomPlaylistId) {
          this.addToCustomPlaylist(this.currentCustomPlaylistId, song);
          btn.classList.add('added');
          btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
          btn.disabled = true;
        } else {
          this.addTrackToQueue(song);
          btn.classList.add('added');
          btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
          btn.disabled = true;
          this.showToast(`Added "${song.title}" to queue`);
        }
      });
    });
  }

  async loadHomeRecommendations() {
    if (!this.homeRecommendationsSection || !this.homeRecoScrollRow) return;

    let seedTrack = null;
    if (this.recentlyPlayed && this.recentlyPlayed.length > 0) {
      seedTrack = this.recentlyPlayed[0];
    } else if (this.customPlaylists && this.customPlaylists.length > 0) {
      const plWithSongs = this.customPlaylists.find(p => p.songs && p.songs.length > 0);
      if (plWithSongs) seedTrack = plWithSongs.songs[0];
    }

    const seedId = seedTrack ? (seedTrack.raw_id || seedTrack.id || '') : '';
    const seedTitle = seedTrack ? (seedTrack.title || '') : 'Top Hits';
    const seedArtist = seedTrack ? (seedTrack.artist || '') : '';

    // Show the last list straight away (instant home screen), then refresh it.
    const cached = this.storageGetJson('musiqora_home_recos_cache');
    if (cached && Array.isArray(cached.recos) && !this.homeRecoScrollRow.children.length) {
      this.renderHomeRecommendations(cached.recos.filter(s => this.isTrackAllowed(s)));
    }

    try {
      const prefLang = this.getPrimaryRecommendationLanguage ? (this.getPrimaryRecommendationLanguage() || '') : '';
      const res = await fetch(`/api/online/recommendations?song_id=${encodeURIComponent(seedId)}&title=${encodeURIComponent(seedTitle)}&artist=${encodeURIComponent(seedArtist)}&pref_lang=${encodeURIComponent(prefLang)}&limit=10`);
      if (!res.ok) return;
      const data = await res.json();
      const recos = (data.recommendations || []).filter(s => this.isTrackAllowed(s));
      if (recos.length === 0) return;
      try {
        localStorage.setItem('musiqora_home_recos_cache', JSON.stringify({ seedId, saved_at: Date.now(), recos }));
      } catch (_) { }
      this.renderHomeRecommendations(recos);
    } catch (e) {
      console.warn('Home recommendations load notice:', e);
    }
  }

  storageGetJson(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch (_) {
      return null;
    }
  }

  renderHomeRecommendations(recos) {
    if (!recos || recos.length === 0) return;
    try {
      this.homeRecommendationsSection.style.display = 'block';
      this.homeRecoScrollRow.innerHTML = recos.map((s, idx) => `
        <div class="recent-card home-reco-card" data-idx="${idx}">
          <img class="recent-card-thumb" src="${escapeHtml(s.cover_url || 'icon.png')}" alt="${escapeHtml(s.title || '')}" loading="lazy">
          <div class="recent-card-title">${escapeHtml(s.title)}</div>
          <div class="recent-card-artist">${escapeHtml(s.artist)}</div>
        </div>
      `).join('');

      this.homeRecoScrollRow.querySelectorAll('.home-reco-card').forEach(card => {
        card.addEventListener('click', () => {
          const idx = parseInt(card.dataset.idx, 10);
          const song = recos[idx];
          if (song) {
            this.currentPlaylistName = 'Recommended For You';
            this.currentCustomPlaylistId = null;
            this.currentOnlinePlaylistId = null;
            this.currentAlbumId = null;
            this.currentPlaylistSongs = [...recos];
            this.playTrackAtIndex(idx);
          }
        });
      });
    } catch (e) {
      console.warn('Home recommendations render notice:', e);
    }
  }

  playSingleSong(song) {
    if (!song) return;
    this.currentPlaylistName = song.title;
    this.currentCustomPlaylistId = null;
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;
    this.currentPlaylistSongs = [song];
    this.playTrackAtIndex(0);
  }

  // ================= SPOTIFY SUITE: SMART RECOMMENDATIONS & DAILY MIXES =================

  /**
   * Per-artist taste scores sent with every mix request, so the server can drop artists
   * the listener keeps skipping and favour the ones they play through or like.
   * Only the 40 strongest signals are sent.
   */
  getArtistAffinities() {
    const scores = this.tasteAffinities || {};
    return Object.fromEntries(
      Object.entries(scores)
        .filter(([name, score]) => name && Number.isFinite(score) && score !== 0)
        .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
        .slice(0, 40)
    );
  }

  recordTrackSkipFeedback(track) {
    if (!track || !track.artist) return;
    const primaryArtist = track.artist.split(',')[0].trim();
    if (!primaryArtist) return;

    if (!this.sessionSkippedArtists) this.sessionSkippedArtists = new Set();
    this.sessionSkippedArtists.add(primaryArtist);

    if (!this.tasteAffinities) this.tasteAffinities = {};
    this.tasteAffinities[primaryArtist] = Math.max(-5, (this.tasteAffinities[primaryArtist] || 0) - 2);
    try {
      localStorage.setItem('musiqora_taste_affinities', JSON.stringify(this.tasteAffinities));
    } catch (e) { }

    console.log(`[Smart Reco] Artist "${primaryArtist}" flagged as skipped in session (Affinity: ${this.tasteAffinities[primaryArtist]})`);
  }

  recordTrackPlaySuccessFeedback(track) {
    if (!track || !track.artist) return;
    const primaryArtist = track.artist.split(',')[0].trim();
    if (!primaryArtist) return;

    if (!this.tasteAffinities) this.tasteAffinities = {};
    this.tasteAffinities[primaryArtist] = Math.min(25, (this.tasteAffinities[primaryArtist] || 0) + 1);
    try {
      localStorage.setItem('musiqora_taste_affinities', JSON.stringify(this.tasteAffinities));
    } catch (e) { }
  }

  recordArtistAffinityFeedback(track, delta) {
    if (!track || !track.artist) return;
    const primaryArtist = track.artist.split(',')[0].trim();
    if (!primaryArtist) return;

    if (!this.tasteAffinities) this.tasteAffinities = {};
    this.tasteAffinities[primaryArtist] = Math.max(-5, Math.min(30, (this.tasteAffinities[primaryArtist] || 0) + delta));
    try {
      localStorage.setItem('musiqora_taste_affinities', JSON.stringify(this.tasteAffinities));
    } catch (e) { }
  }

  // ================= SPOTIFY SUITE: DISCOVER WEEKLY & RELEASE RADAR =================

  renderSpotlightDiscovery(forceRefresh = false) {
    if (!this.spotlightCardsRow) return;
    if (this.spotlightSection) this.spotlightSection.style.display = 'block';

    const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
    const artists = (this.followedArtists && this.followedArtists.length > 0)
      ? this.followedArtists.slice(0, 3).map(a => a.name).join(', ')
      : ((profile && profile.artists) ? profile.artists.slice(0, 3).join(', ') : 'Your favorite artists');

    const html = `
      <div class="spotlight-card discover" data-spotlight="discover-weekly">
        <div class="spotlight-art-wrap" style="background: linear-gradient(135deg, #059669 0%, #047857 50%, #064e3b 100%);">
          <div class="spotlight-tag discover"><span>📅</span> DISCOVER WEEKLY</div>
          <div style="font-size: 38px; align-self: center; margin-top: 10px; filter: drop-shadow(0 4px 12px rgba(0,0,0,0.4));">🎧</div>
          <div class="spotlight-play-btn" data-play-spotlight="discover-weekly" title="Play Discover Weekly">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </div>
        </div>
        <div class="spotlight-info">
          <div class="spotlight-title">Discover Weekly</div>
          <div class="spotlight-desc">30 tracks refreshed every Monday. Songs you haven't heard, perfectly tuned to your taste profile.</div>
          <div class="vibe-match-badge">📅 Refreshed Mondays • 30 Tracks</div>
        </div>
      </div>

      <div class="spotlight-card radar" data-spotlight="release-radar">
        <div class="spotlight-art-wrap" style="background: linear-gradient(135deg, #7c3aed 0%, #db2777 50%, #4c1d95 100%);">
          <div class="spotlight-tag radar"><span>🚀</span> RELEASE RADAR</div>
          <div style="font-size: 38px; align-self: center; margin-top: 10px; filter: drop-shadow(0 4px 12px rgba(0,0,0,0.4));">⚡</div>
          <div class="spotlight-play-btn" data-play-spotlight="release-radar" title="Play Release Radar">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </div>
        </div>
        <div class="spotlight-info">
          <div class="spotlight-title">Release Radar</div>
          <div class="spotlight-desc">Never miss a new single or album drop from ${artists}. Fresh every Friday.</div>
          <div class="vibe-match-badge" style="color: #ec4899; background: rgba(236,72,153,0.12); border-color: rgba(236,72,153,0.25);">🚀 Fresh Drops • Followed Artists</div>
        </div>
      </div>
    `;

    this.spotlightCardsRow.innerHTML = html;

    this.spotlightCardsRow.querySelectorAll('.spotlight-card').forEach(card => {
      card.addEventListener('click', (e) => {
        const isPlayBtn = !!e.target.closest('.spotlight-play-btn');
        const type = card.dataset.spotlight;
        this.triggerHaptic(isPlayBtn ? 40 : 25);
        if (type === 'discover-weekly') {
          this.openDiscoverWeeklyView(isPlayBtn);
        } else if (type === 'release-radar') {
          this.openReleaseRadarView(isPlayBtn);
        }
      });
    });
  }

  async openDiscoverWeeklyView(autoPlay = false) {
    this.showToast('📅 Loading Discover Weekly (30 tracks)...');
    if (!this.spotlightTracksCache) this.spotlightTracksCache = {};

    let tracks = this.spotlightTracksCache['discover_weekly'];
    if (!tracks || tracks.length === 0) {
      if (navigator.onLine) {
        try {
          const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
          const followedNames = (this.followedArtists || []).map(a => a.name);
          const profileArtists = (profile && profile.artists) || [];
          const allArtists = Array.from(new Set([...followedNames, ...profileArtists]));
          const playedIds = (this.recentlyPlayed || []).map(r => r.id).concat([...this.hiddenSongs || []]);

          const res = await fetch(`${this.getServerBaseUrl()}/api/online/discover-weekly`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              favorite_artists: allArtists,
              artist_affinities: this.getArtistAffinities(),
              played_song_ids: playedIds,
              blocked_artists: Array.from(this.blacklistedArtists || []),
              preferred_languages: (profile && profile.languages) || ['Tamil', 'Hindi', 'English'],
              limit: 30
            })
          });

          if (res.ok) {
            const data = await res.json();
            tracks = (data.tracks || []).filter(t => this.isTrackAllowed(t));
            if (tracks.length > 0) {
              this.spotlightTracksCache['discover_weekly'] = tracks;
              this.cacheTracksIntoOfflinePool(tracks);
            }
          }
        } catch (e) {
          console.warn('Discover Weekly online fetch error:', e);
        }
      }
    }

    if (!tracks || tracks.length === 0) {
      tracks = this.getOfflineRecommendationPool(30);
      this.showToast('📶 Offline Mode: Playing pre-cached Discover Weekly');
    }

    if (!tracks || tracks.length === 0) {
      this.showToast('Could not load Discover Weekly tracks');
      return;
    }

    this.currentPlaylistSongs = tracks;
    this.currentPlaylistName = 'Discover Weekly';
    this.currentCustomPlaylistId = 'spotlight_discover_weekly';
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;

    if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

    const cover = tracks[0]?.cover_url || 'icon.png';
    this.heroArt.src = cover;
    this.heroArt.style.borderRadius = '12px';
    if (this.artistDiscographySection) {
      this.artistDiscographySection.style.display = 'none';
    }
    this.heroTitle.innerText = 'Discover Weekly';
    this.heroStats.innerText = `Made For You • ${tracks.length} songs • Refreshed every Monday`;
    this.extractAndApplyAmbientTheme(cover);

    this.renderPlaylistTracklist(this.currentPlaylistSongs);
    this.switchTab('playlist');

    if (autoPlay) {
      this.playTrackAtIndex(0);
    }
  }

  async openReleaseRadarView(autoPlay = false) {
    this.showToast('🚀 Loading Release Radar...');
    if (!this.spotlightTracksCache) this.spotlightTracksCache = {};

    let tracks = this.spotlightTracksCache['release_radar'];
    if (!tracks || tracks.length === 0) {
      if (navigator.onLine) {
        try {
          const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
          const followedNames = (this.followedArtists || []).map(a => a.name);
          const profileArtists = (profile && profile.artists) || [];
          const allArtists = Array.from(new Set([...followedNames, ...profileArtists]));

          const res = await fetch(`${this.getServerBaseUrl()}/api/online/release-radar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              favorite_artists: allArtists,
              artist_affinities: this.getArtistAffinities(),
              blocked_artists: Array.from(this.blacklistedArtists || []),
              preferred_languages: (profile && profile.languages) || ['Tamil', 'Hindi', 'English'],
              limit: 25
            })
          });

          if (res.ok) {
            const data = await res.json();
            tracks = (data.tracks || []).filter(t => this.isTrackAllowed(t));
            if (tracks.length > 0) {
              this.spotlightTracksCache['release_radar'] = tracks;
              this.cacheTracksIntoOfflinePool(tracks);
            }
          }
        } catch (e) {
          console.warn('Release Radar online fetch error:', e);
        }
      }
    }

    if (!tracks || tracks.length === 0) {
      tracks = this.getOfflineRecommendationPool(25);
      this.showToast('📶 Offline Mode: Playing pre-cached Release Radar');
    }

    if (!tracks || tracks.length === 0) {
      this.showToast('Could not load Release Radar tracks');
      return;
    }

    this.currentPlaylistSongs = tracks;
    this.currentPlaylistName = 'Release Radar';
    this.currentCustomPlaylistId = 'spotlight_release_radar';
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;

    if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

    const cover = tracks[0]?.cover_url || 'icon.png';
    this.heroArt.src = cover;
    this.heroArt.style.borderRadius = '12px';
    if (this.artistDiscographySection) {
      this.artistDiscographySection.style.display = 'none';
    }
    this.heroTitle.innerText = 'Release Radar';
    this.heroStats.innerText = `New Drops • ${tracks.length} songs • From your followed artists`;
    this.extractAndApplyAmbientTheme(cover);

    this.renderPlaylistTracklist(this.currentPlaylistSongs);
    this.switchTab('playlist');

    if (autoPlay) {
      this.playTrackAtIndex(0);
    }
  }

  // ================= SPOTIFY SUITE: OFFLINE RECOMMENDATION PRE-CACHING =================

  initOfflineRecommendationCache() {
    try {
      this.offlineRecoPool = JSON.parse(localStorage.getItem('musiqora_offline_reco_pool') || '[]');
    } catch (e) {
      this.offlineRecoPool = [];
    }

    // Refresh if empty or small pool
    if (!this.offlineRecoPool || this.offlineRecoPool.length < 15) {
      setTimeout(() => this.refreshOfflineRecommendationPool(), 2500);
    }

    window.addEventListener('online', () => {
      console.log('📶 Online restored: refreshing offline recommendation cache pool...');
      this.refreshOfflineRecommendationPool();
    });
  }

  cacheTracksIntoOfflinePool(newTracks) {
    if (!newTracks || !Array.isArray(newTracks)) return;
    if (!this.offlineRecoPool) this.offlineRecoPool = [];

    for (const t of newTracks) {
      if (this.isTrackAllowed(t) && !this.offlineRecoPool.some(cached => cached.id === t.id)) {
        this.offlineRecoPool.push(t);
      }
    }
    // Keep max 50 tracks pre-cached
    if (this.offlineRecoPool.length > 50) {
      this.offlineRecoPool = this.offlineRecoPool.slice(0, 50);
    }
    try {
      localStorage.setItem('musiqora_offline_reco_pool', JSON.stringify(this.offlineRecoPool));
    } catch (e) { }
  }

  async refreshOfflineRecommendationPool() {
    if (!navigator.onLine) return;
    try {
      const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
      const artists = (profile && profile.artists && profile.artists.length > 0)
        ? profile.artists
        : ((this.followedArtists && this.followedArtists.length > 0) ? this.followedArtists.map(a => a.name) : []); // empty: server picks defaults for the language
      const lang = (profile && profile.languages && profile.languages[0]) || 'Tamil';

      const res = await fetch(`${this.getServerBaseUrl()}/api/online/smart-recommendations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          favorite_artists: artists,
          artist_affinities: this.getArtistAffinities(),
          blocked_artists: Array.from(this.blacklistedArtists || []),
          cluster: 'all_day',
          context: 'general',
          language: lang,
          limit: 30
        })
      });

      if (res.ok) {
        const data = await res.json();
        const recos = (data.recommendations || []).filter(t => this.isTrackAllowed(t));
        if (recos.length > 0) {
          this.offlineRecoPool = recos;
          localStorage.setItem('musiqora_offline_reco_pool', JSON.stringify(this.offlineRecoPool));
          localStorage.setItem('musiqora_offline_reco_pool_time', Date.now().toString());
          console.log(`📶 Pre-cached ${this.offlineRecoPool.length} offline recommendation tracks into storage.`);
        }
      }
    } catch (err) {
      console.warn('Could not refresh offline recommendation pool', err);
    }
  }

  getOfflineRecommendationPool(limit = 20) {
    let pool = (this.offlineRecoPool || []).filter(t => this.isTrackAllowed(t));

    // If pool is sparse, supplement with offline catalog or recently played
    if (pool.length < limit) {
      if (this.offlineCatalog && Array.isArray(this.offlineCatalog)) {
        for (const catTrack of this.offlineCatalog) {
          if (this.isTrackAllowed(catTrack) && !pool.some(p => p.id === catTrack.id)) {
            pool.push(catTrack);
            if (pool.length >= limit) break;
          }
        }
      }
    }

    if (pool.length < limit && this.recentlyPlayed && Array.isArray(this.recentlyPlayed)) {
      for (const recTrack of this.recentlyPlayed) {
        if (this.isTrackAllowed(recTrack) && !pool.some(p => p.id === recTrack.id)) {
          pool.push(recTrack);
          if (pool.length >= limit) break;
        }
      }
    }

    return pool.slice(0, limit);
  }

  async renderDailyMixesShelf(forceRefresh = false) {
    if (!this.dailyMixesScrollRow) return;

    const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
    const languages = (profile && profile.languages && profile.languages.length > 0) ? profile.languages : ['Tamil'];
    const primaryLang = languages[0] || 'Tamil';
    const chosenArtists = (profile && profile.artists && profile.artists.length > 0)
      ? profile.artists
      : this.defaultArtistsForLanguage(primaryLang, 6);

    const mixConfigs = [
      {
        id: 'mix1',
        number: '1',
        tag: 'DAILY MIX 1',
        title: 'Daily Mix 1',
        cluster: 'mass_energy',
        context: 'evening',
        gradient: '#2f7a4f',
        seedArtist: chosenArtists[0] || 'Anirudh Ravichander',
        artists: [chosenArtists[0] || 'Anirudh Ravichander', chosenArtists[4] || 'Yuvan Shankar Raja'],
      },
      {
        id: 'mix2',
        number: '2',
        tag: 'DAILY MIX 2',
        title: 'Daily Mix 2',
        cluster: 'melodies',
        context: 'morning',
        gradient: '#a83263',
        seedArtist: chosenArtists[1] || 'A.R. Rahman',
        artists: [chosenArtists[1] || 'A.R. Rahman', chosenArtists[2] || 'Sid Sriram'],
      },
      {
        id: 'mix3',
        number: '3',
        tag: 'DAILY MIX 3',
        title: 'Daily Mix 3',
        cluster: 'chill',
        context: 'afternoon',
        gradient: '#6b46b8',
        seedArtist: chosenArtists[2] || 'Sid Sriram',
        artists: [chosenArtists[2] || 'Sid Sriram', chosenArtists[5] || 'Harris Jayaraj'],
      },
      {
        id: 'mix4',
        number: '4',
        tag: 'DAILY MIX 4',
        title: 'Daily Mix 4',
        cluster: 'classics',
        context: 'morning',
        gradient: '#3558a0',
        seedArtist: chosenArtists[3] || 'Ilaiyaraaja',
        artists: [chosenArtists[3] || 'Ilaiyaraaja', 'S. P. Balasubrahmanyam'],
      },
      {
        id: 'mix5',
        number: '5',
        tag: 'DAILY MIX 5',
        title: 'Daily Mix 5',
        cluster: 'workout',
        context: 'workout',
        gradient: '#a8672a',
        seedArtist: chosenArtists[4] || 'Yuvan Shankar Raja',
        artists: [chosenArtists[4] || 'Yuvan Shankar Raja', 'Santhosh Narayanan'],
      },
      {
        id: 'mix6',
        number: '6',
        tag: 'DAILY MIX 6',
        title: 'Daily Mix 6',
        cluster: 'melodies',
        context: 'night',
        gradient: '#23776c',
        seedArtist: chosenArtists[5] || 'Harris Jayaraj',
        artists: [chosenArtists[5] || 'Harris Jayaraj', chosenArtists[1] || 'A.R. Rahman'],
      }
    ];

    if (this.madeForYouSection) this.madeForYouSection.style.display = 'block';

    this.dailyMixesScrollRow.innerHTML = mixConfigs.map((mix, idx) => {
      const summary = mix.artists.join(', ') + ' and more';
      return `
        <div class="daily-mix-card" data-idx="${idx}">
          <div class="daily-mix-art-wrap" style="background: ${mix.gradient};">
            <img alt="" data-artist="${escapeHtml(mix.artists[0])}" hidden>
            <div class="daily-mix-tag">Mix ${mix.number}</div>
            <div class="daily-mix-play-btn" data-play-idx="${idx}" title="Play ${escapeHtml(mix.title)}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
            </div>
          </div>
          <div class="daily-mix-title">${escapeHtml(mix.title)}</div>
          <div class="daily-mix-artists">${summary}</div>
        </div>
      `;
    }).join('');

    window.musiqoraArtistPhotos?.(this.dailyMixesScrollRow);
    this.dailyMixesScrollRow.querySelectorAll('.daily-mix-card').forEach(card => {
      card.addEventListener('click', (e) => {
        const isPlayBtn = !!e.target.closest('.daily-mix-play-btn');
        const idx = parseInt(card.dataset.idx, 10);
        const mix = mixConfigs[idx];
        if (mix) {
          mix.artistsSummary = mix.artists.join(', ') + ' and more';
          mix.primaryLang = primaryLang;
          this.triggerHaptic(isPlayBtn ? 35 : 20);
          this.openDailyMixPlaylistView(mix, isPlayBtn);
        }
      });
    });
  }

  async openDailyMixPlaylistView(mix, autoPlay = false) {
    if (!mix) return;
    this.showToast(`Loading ${mix.title}...`);

    if (!this.dailyMixesTrackCache) this.dailyMixesTrackCache = {};

    let songs = this.dailyMixesTrackCache[mix.id];
    if (!songs || songs.length === 0) {
      if (navigator.onLine) {
        try {
          const res = await fetch(`${this.getServerBaseUrl()}/api/online/smart-recommendations`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              favorite_artists: mix.artists || [mix.seedArtist],
              artist_affinities: this.getArtistAffinities(),
              blocked_artists: Array.from(new Set([...(this.sessionSkippedArtists || []), ...(this.blacklistedArtists || [])])),
              cluster: mix.cluster || '',
              context: mix.context || 'general',
              language: mix.primaryLang || 'Tamil',
              limit: 25
            })
          });
          if (res.ok) {
            const data = await res.json();
            songs = (data.recommendations || []).filter(s => this.isTrackAllowed(s));
            if (songs.length > 0) {
              this.dailyMixesTrackCache[mix.id] = songs;
              this.cacheTracksIntoOfflinePool(songs);
            }
          }
        } catch (e) {
          console.warn('Daily Mix fetch error:', e);
        }
      }
    }

    if (!songs || songs.length === 0) {
      // Offline / airplane fallback to pre-cached recommendation pool
      const offlinePool = this.getOfflineRecommendationPool(20);
      if (offlinePool.length > 0) {
        songs = offlinePool;
        this.showToast('📶 Airplane/Offline: Playing pre-cached Daily Mix');
      }
    }

    if (!songs || songs.length === 0) {
      // Fallback: search for top hits of the primary artist
      try {
        const fallbackRes = await fetch(`/api/online/search?q=${encodeURIComponent(mix.seedArtist + ' hits')}&n=20`);
        const searchHits = await fallbackRes.json();
        songs = (Array.isArray(searchHits) ? searchHits : (searchHits.results || [])).filter(s => this.isTrackAllowed(s));
      } catch (err) {
        songs = [];
      }
    }

    if (!songs || songs.length === 0) {
      this.showToast(`Could not load tracks for ${mix.title}`);
      return;
    }

    this.currentPlaylistSongs = songs;
    this.currentPlaylistName = mix.title;
    this.currentCustomPlaylistId = `daily_mix_${mix.number}`;
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;

    if (this.btnCustomPlMenu) this.btnCustomPlMenu.style.display = 'none';

    // Setup Hero View
    const cover = songs[0]?.cover_url || 'icon.png';
    this.heroArt.src = cover;
    this.heroArt.style.borderRadius = '12px';
    if (this.artistDiscographySection) {
      this.artistDiscographySection.style.display = 'none';
    }
    this.heroTitle.innerText = mix.title;
    this.heroStats.innerText = `Made For You • ${songs.length} songs • ${mix.artistsSummary || mix.seedArtist}`;
    this.extractAndApplyAmbientTheme(cover);

    this.renderPlaylistTracklist(this.currentPlaylistSongs);
    this.switchTab('playlist');

    if (autoPlay) {
      this.playTrackAtIndex(0);
    }
  }

  async renderTimeContextShelf(forceRefresh = false) {
    if (!this.timeContextScrollRow) return;

    const hour = new Date().getHours();
    let contextName = 'night';
    let icon = '🌙';
    let title = 'Late Night Melodies';
    let subtitle = 'Mellow, soulful sounds tailored for right now';

    if (hour >= 5 && hour < 12) {
      contextName = 'morning';
      icon = '🌅';
      title = 'Morning Melodies & Acoustic';
      subtitle = 'Gentle wake-up songs tailored for your morning';
    } else if (hour >= 12 && hour < 17) {
      contextName = 'afternoon';
      icon = '☀️';
      title = 'Afternoon Focus & Energy';
      subtitle = 'Uplifting tunes and focus beats to power your afternoon';
    } else if (hour >= 17 && hour < 21) {
      contextName = 'evening';
      icon = '🌆';
      title = 'Sunset Vibes & Trending Hits';
      subtitle = 'Unwind with your favorite evening grooves';
    }

    if (this.timeContextShelfTitle) this.timeContextShelfTitle.innerText = `${icon} ${title}`;
    if (this.timeContextShelfSubtitle) this.timeContextShelfSubtitle.innerText = subtitle;

    const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
    const languages = (profile && profile.languages && profile.languages.length > 0) ? profile.languages : ['Tamil'];
    const primaryLang = languages[0] || 'Tamil';
    const chosenArtists = (profile && profile.artists && profile.artists.length > 0)
      ? profile.artists.slice(0, 3)
      : this.defaultArtistsForLanguage(primaryLang, 3);

    try {
      let recos = [];
      if (navigator.onLine) {
        const res = await fetch(`${this.getServerBaseUrl()}/api/online/smart-recommendations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            context: contextName,
            favorite_artists: chosenArtists,
            artist_affinities: this.getArtistAffinities(),
            blocked_artists: Array.from(new Set([...(this.sessionSkippedArtists || []), ...(this.blacklistedArtists || [])])),
            language: primaryLang,
            limit: 14
          })
        });

        if (res.ok) {
          const data = await res.json();
          recos = (data.recommendations || []).filter(s => this.isTrackAllowed(s));
          if (recos.length > 0) {
            this.cacheTracksIntoOfflinePool(recos);
          }
        }
      }

      if (recos.length === 0) {
        recos = this.getOfflineRecommendationPool(14);
      }

      if (recos.length === 0) return;

      this.timeContextSongs = recos;
      if (this.timeContextSection) this.timeContextSection.style.display = 'block';

      this.timeContextScrollRow.innerHTML = recos.map((song, idx) => `
        <div class="recent-card time-context-card" data-idx="${idx}">
          <div style="position: relative;">
            <img class="recent-card-thumb" src="${escapeHtml(song.cover_url || 'icon.png')}" alt="${escapeHtml(song.title)}" loading="lazy" onerror="this.src='icon.png'">
            <div class="recent-play-hover-btn">▶</div>
          </div>
          <div class="recent-card-title">${escapeHtml(song.title)}</div>
          <div class="recent-card-artist">${escapeHtml(song.artist)}</div>
          <div class="reco-reason-badge">${escapeHtml(song.recommendation_reason || 'Curated for you')}</div>
        </div>
      `).join('');

      this.timeContextScrollRow.querySelectorAll('.time-context-card').forEach(card => {
        card.addEventListener('click', () => {
          const idx = parseInt(card.dataset.idx, 10);
          this.triggerHaptic(20);
          this.currentPlaylistSongs = [...this.timeContextSongs];
          this.currentPlaylistName = title;
          this.currentCustomPlaylistId = null;
          this.currentOnlinePlaylistId = null;
          this.playTrackAtIndex(idx);
        });
      });
    } catch (e) {
      console.warn('Time context shelf error:', e);
    }
  }

  playTimeContextRadio() {
    if (!this.timeContextSongs || this.timeContextSongs.length === 0) {
      this.showToast('Loading contextual radio...');
      this.renderTimeContextShelf().then(() => {
        if (this.timeContextSongs && this.timeContextSongs.length > 0) {
          this.currentPlaylistSongs = [...this.timeContextSongs];
          this.currentPlaylistName = this.timeContextShelfTitle ? this.timeContextShelfTitle.innerText : 'Time-of-Day Vibe';
          this.playTrackAtIndex(0);
        }
      });
      return;
    }
    this.triggerHaptic(25);
    this.currentPlaylistSongs = [...this.timeContextSongs];
    this.currentPlaylistName = this.timeContextShelfTitle ? this.timeContextShelfTitle.innerText : 'Time-of-Day Vibe';
    this.playTrackAtIndex(0);
  }

  // ================= SPOTIFY SUITE: VOLUME CONTROLS =================

  initVolumeControls() {
    if (!this.volSlider || !this.volBtn) return;

    this.volSlider.value = this.audio.volume;

    this.volSlider.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      this.audio.volume = val;
      this.volume = val;
      this.isMuted = (val === 0);
      this.updateVolumeIcon();
    });

    this.volBtn.addEventListener('click', () => {
      if (this.isMuted || this.audio.volume === 0) {
        this.audio.volume = this.volume > 0 ? this.volume : 1.0;
        this.isMuted = false;
      } else {
        this.volume = this.audio.volume;
        this.audio.volume = 0;
        this.isMuted = true;
      }
      this.volSlider.value = this.audio.volume;
      this.updateVolumeIcon();
    });
  }

  updateVolumeIcon() {
    if (!this.volIcon) return;
    if (this.isMuted || this.audio.volume === 0) {
      this.volIcon.innerHTML = '<path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>';
    } else {
      this.volIcon.innerHTML = '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>';
    }
  }

  // ================= SPOTIFY SUITE: DYNAMIC ISLAND MINIMIZE CAPSULE =================

  toggleDynamicIsland(enable) {
    document.body.classList.toggle('dynamic-island-mode', !!enable);
    if (this.islandOverlay) {
      this.islandOverlay.style.display = enable ? 'flex' : 'none';
    }
    this.updateDynamicIslandUI();
  }

  updateDynamicIslandUI() {
    if (!this.islandArt || !this.islandSoundwave) return;
    if (this.currentTrack) {
      this.islandArt.src = this.currentTrack.cover_url || 'icon.png';
    }
    this.islandSoundwave.classList.toggle('playing', !!this.isPlaying);
    if (this.islandPlayIcon) {
      const playSvg = '<path d="M8 5v14l11-7z"/>';
      const pauseSvg = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
      this.islandPlayIcon.innerHTML = this.isPlaying ? pauseSvg : playSvg;
    }
    const islandTimer = document.getElementById('island-time-current');
    if (islandTimer && this.audio) {
      islandTimer.innerText = this.formatTime(this.shownAudio().currentTime || 0);
    }
  }

  // ================= 3-STEP MUSIC TASTE ONBOARDING & PERSONALIZATION =================

  initTasteOnboarding() {
    this.modalTasteOnboarding = document.getElementById('modal-taste-onboarding');
    this.btnOpenTasteModal = document.getElementById('btn-open-taste-modal');
    this.btnTasteBannerTune = document.getElementById('btn-taste-banner-tune');
    this.btnProfileEditTaste = document.getElementById('btn-profile-edit-taste');
    this.homeTasteBanner = document.getElementById('home-taste-banner');

    this.tasteBtnBack = document.getElementById('taste-btn-back');
    this.tasteBtnClose = document.getElementById('taste-btn-close');
    this.tasteBtnNext = document.getElementById('taste-btn-next');
    this.tasteBtnNextText = document.getElementById('taste-btn-next-text');
    this.tasteSelectionPill = document.getElementById('taste-selection-pill');
    this.tasteProgressBar = document.getElementById('taste-progress-fill');
    this.tasteStepNumber = document.getElementById('taste-step-number');

    this.tasteLanguagesGrid = document.getElementById('taste-languages-grid');
    this.tasteMoodsGrid = document.getElementById('taste-moods-grid');
    this.tasteArtistsGrid = document.getElementById('taste-artists-grid');

    this.tasteArtistSearchInput = document.getElementById('taste-artist-search-input');
    this.tasteArtistSearchClear = document.getElementById('taste-artist-search-clear');
    this.tasteCustomArtistBox = document.getElementById('taste-custom-artist-box');
    this.tasteCustomArtistName = document.getElementById('taste-custom-artist-name');
    this.btnTasteAddCustomArtist = document.getElementById('btn-taste-add-custom-artist');

    this.tasteTabs = [
      document.getElementById('taste-tab-1'),
      document.getElementById('taste-tab-2'),
      document.getElementById('taste-tab-3')
    ];

    this.tasteStepViews = [
      document.getElementById('taste-step-view-1'),
      document.getElementById('taste-step-view-2'),
      document.getElementById('taste-step-view-3')
    ];

    // Load or initialize taste profile
    this.tasteProfile = JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
    this.currentTasteStep = 1;

    // If already saved, load their saved preferences; otherwise start clean for first-time selection
    this.selectedTasteLanguages = new Set(this.tasteProfile?.languages || []);
    this.selectedTasteMoods = new Set(this.tasteProfile?.moods || []);
    this.selectedTasteArtists = new Set(this.tasteProfile?.artists || []);

    // Data lists
    this.tasteLanguagesList = [
      { id: 'tamil', name: 'Tamil', script: 'தமிழ்', sub: 'Kollywood & Indie' },
      { id: 'hindi', name: 'Hindi', script: 'हिंदी', sub: 'Bollywood & Pop' },
      { id: 'english', name: 'English', script: 'English', sub: 'Global Hits' },
      { id: 'telugu', name: 'Telugu', script: 'తెలుగు', sub: 'Tollywood Hits' },
      { id: 'malayalam', name: 'Malayalam', script: 'മലയാളം', sub: 'Mollywood Melodies' },
      { id: 'punjabi', name: 'Punjabi', script: 'ਪੰਜਾਬੀ', sub: 'Bhangra & Hip-Hop' },
      { id: 'kannada', name: 'Kannada', script: 'ಕನ್ನಡ', sub: 'Sandalwood Hits' },
      { id: 'korean', name: 'Korean', script: '한국어', sub: 'K-Pop & OSTs' },
      { id: 'spanish', name: 'Spanish', script: 'Español', sub: 'Latin & Reggaeton' },
      { id: 'bengali', name: 'Bengali', script: 'বাংলা', sub: 'Rabindra & Folk' }
    ];

    this.tasteMoodsList = [
      { id: 'vibe', title: 'Vibe & Chill', emoji: '⚡', desc: 'Smooth beats, lo-fi rhythms & groovy chill' },
      { id: 'romance', title: 'Romance & Love', emoji: '💖', desc: 'Heartfelt love songs, duets & acoustic passion' },
      { id: 'sad', title: 'Sad & Emotional', emoji: '🌧️', desc: 'Soulful heartbreak, late-night tears & deep acoustic' },
      { id: 'party', title: 'Party & Dance', emoji: '🎉', desc: 'High BPM, club bangers & festival dance rhythms' },
      { id: 'workout', title: 'Workout & Energy', emoji: '🔥', desc: 'Heavy bass boost, adrenaline & beast mode gym' },
      { id: 'focus', title: 'Focus & Study', emoji: '🎧', desc: 'Ambient peace, deep focus, piano & rain' },
      { id: 'nostalgia', title: '90s & 2000s Nostalgia', emoji: '📻', desc: 'Golden era classics & timeless retro melodies' },
      { id: 'hiphop', title: 'Hip-Hop & Rap', emoji: '🎙️', desc: 'Heavy 808s, street flow, bars & desi rap' },
      { id: 'rock', title: 'Rock & Indie', emoji: '🎸', desc: 'Alternative guitars & raw indie band anthems' },
      { id: 'devotional', title: 'Devotional & Spiritual', emoji: '🧘', desc: 'Soulful chants, morning tranquility & peace' }
    ];

    this.tasteArtistsList = [
      { id: 'anirudh', name: 'Anirudh Ravichander', tag: 'Composer & Singer', img: 'https://c.saavncdn.com/artists/Anirudh_Ravichander_002_20240318070954_500x500.jpg' },
      { id: 'ar_rahman', name: 'A.R. Rahman', tag: 'Oscar Maestro', img: 'https://c.saavncdn.com/artists/A_R_Rahman_002_20210319082744_500x500.jpg' },
      { id: 'sid_sriram', name: 'Sid Sriram', tag: 'Playback Singer', img: 'https://c.saavncdn.com/artists/Sid_Sriram_003_20230206124438_500x500.jpg' },
      { id: 'arijit_singh', name: 'Arijit Singh', tag: 'Melody King', img: 'https://c.saavncdn.com/artists/Arijit_Singh_002_20230323062147_500x500.jpg' },
      { id: 'yuvan', name: 'Yuvan Shankar Raja', tag: 'U1 • Drugs', img: 'https://c.saavncdn.com/artists/Yuvan_Shankar_Raja_002_20210603091937_500x500.jpg' },
      { id: 'harris_jayaraj', name: 'Harris Jayaraj', tag: 'Music Director', img: 'https://c.saavncdn.com/artists/Harris_Jayaraj_002_20200812061406_500x500.jpg' },
      { id: 'taylor_swift', name: 'Taylor Swift', tag: 'Global Pop Icon', img: 'https://c.saavncdn.com/artists/Taylor_Swift_003_20230707092100_500x500.jpg' },
      { id: 'the_weeknd', name: 'The Weeknd', tag: 'R&B & Pop', img: 'https://c.saavncdn.com/artists/The_Weeknd_002_20200812061406_500x500.jpg' },
      { id: 'pritam', name: 'Pritam', tag: 'Bollywood Hitmaker', img: 'https://c.saavncdn.com/artists/Pritam_002_20200812061406_500x500.jpg' },
      { id: 'shreya_ghoshal', name: 'Shreya Ghoshal', tag: 'Queen of Melody', img: 'https://c.saavncdn.com/artists/Shreya_Ghoshal_002_20200812061406_500x500.jpg' },
      { id: 'vijay_antony', name: 'Vijay Antony', tag: 'Composer & Actor', img: 'https://c.saavncdn.com/artists/Vijay_Antony_002_20200812061406_500x500.jpg' },
      { id: 'santhosh_narayanan', name: 'Santhosh Narayanan', tag: 'SaNa • Composer', img: 'https://c.saavncdn.com/artists/Santhosh_Narayanan_002_20200812061406_500x500.jpg' },
      { id: 'ilaiyaraaja', name: 'Ilaiyaraaja', tag: 'Isaignani Maestro', img: 'https://c.saavncdn.com/artists/Ilaiyaraaja_002_20200812061406_500x500.jpg' },
      { id: 'spb', name: 'S.P. Balasubrahmanyam', tag: 'SPB • Legend', img: 'https://c.saavncdn.com/artists/S_P_Balasubrahmanyam_002_20200925143306_500x500.jpg' },
      { id: 'ks_chithra', name: 'K.S. Chithra', tag: 'Nightingale of South', img: 'https://c.saavncdn.com/artists/K_S_Chithra_002_20200812061406_500x500.jpg' },
      { id: 'd_imman', name: 'D. Imman', tag: 'Music Director', img: 'https://c.saavncdn.com/artists/D_Imman_002_20200812061406_500x500.jpg' },
      { id: 'ed_sheeran', name: 'Ed Sheeran', tag: 'Acoustic & Pop', img: 'https://c.saavncdn.com/artists/Ed_Sheeran_002_20200812061406_500x500.jpg' },
      { id: 'billie_eilish', name: 'Billie Eilish', tag: 'Alt Pop', img: 'https://c.saavncdn.com/artists/Billie_Eilish_002_20200812061406_500x500.jpg' },
      { id: 'drake', name: 'Drake', tag: 'Hip-Hop & Rap', img: 'https://c.saavncdn.com/artists/Drake_002_20200812061406_500x500.jpg' },
      { id: 'dua_lipa', name: 'Dua Lipa', tag: 'Disco & Pop', img: 'https://c.saavncdn.com/artists/Dua_Lipa_002_20200812061406_500x500.jpg' },
      { id: 'justin_bieber', name: 'Justin Bieber', tag: 'Pop & R&B', img: 'https://c.saavncdn.com/artists/Justin_Bieber_002_20200812061406_500x500.jpg' },
      { id: 'bts', name: 'BTS', tag: 'K-Pop Sensation', img: 'https://c.saavncdn.com/artists/BTS_002_20200812061406_500x500.jpg' },
      { id: 'badshah', name: 'Badshah', tag: 'Desi Hip-Hop', img: 'https://c.saavncdn.com/artists/Badshah_002_20200812061406_500x500.jpg' },
      { id: 'diljit_dosanjh', name: 'Diljit Dosanjh', tag: 'Punjabi Icon', img: 'https://c.saavncdn.com/artists/Diljit_Dosanjh_002_20200812061406_500x500.jpg' },
      { id: 'armaan_malik', name: 'Armaan Malik', tag: 'Singer & Songwriter', img: 'https://c.saavncdn.com/artists/Armaan_Malik_002_20200812061406_500x500.jpg' },
      { id: 'karthik', name: 'Karthik', tag: 'Playback Singer', img: 'https://c.saavncdn.com/artists/Karthik_002_20200812061406_500x500.jpg' },
      { id: 'pradeep_kumar', name: 'Pradeep Kumar', tag: 'Soulful Singer', img: 'https://c.saavncdn.com/artists/Pradeep_Kumar_002_20200812061406_500x500.jpg' },
      { id: 'atif_aslam', name: 'Atif Aslam', tag: 'Rock & Romance', img: 'https://c.saavncdn.com/artists/Atif_Aslam_002_20200812061406_500x500.jpg' },
      { id: 'jonita_gandhi', name: 'Jonita Gandhi', tag: 'Singer', img: 'https://c.saavncdn.com/artists/Jonita_Gandhi_002_20200812061406_500x500.jpg' },
      { id: 'thaman_s', name: 'Thaman S', tag: 'Tollywood Beats', img: 'https://c.saavncdn.com/artists/Thaman_S_002_20200812061406_500x500.jpg' }
    ];

    // Trigger buttons
    this.btnOpenTasteModal?.addEventListener('click', () => {
      this.openTasteModal(1);
    });
    this.btnTasteBannerTune?.addEventListener('click', () => {
      this.openTasteModal(1);
    });
    this.btnProfileEditTaste?.addEventListener('click', () => {
      this.closeModal(this.modalAuth);
      this.openTasteModal(1);
    });

    // Close & Navigation
    this.tasteBtnClose?.addEventListener('click', () => {
      this.closeTasteModal();
    });
    this.tasteBtnBack?.addEventListener('click', () => {
      if (this.currentTasteStep > 1) {
        this.setTasteStep(this.currentTasteStep - 1);
      }
    });
    this.tasteBtnNext?.addEventListener('click', () => {
      if (this.currentTasteStep < 3) {
        this.setTasteStep(this.currentTasteStep + 1);
      } else {
        this.saveTasteProfileAndPersonalize();
      }
    });

    // Tab buttons
    this.tasteTabs.forEach((tab, idx) => {
      tab?.addEventListener('click', () => {
        this.setTasteStep(idx + 1);
      });
    });

    // Artist Search Input
    this.tasteArtistSearchInput?.addEventListener('input', (e) => {
      const q = e.target.value.trim();
      if (this.tasteArtistSearchClear) {
        this.tasteArtistSearchClear.style.display = q ? 'block' : 'none';
      }
      this.renderTasteArtists(q);
    });
    this.tasteArtistSearchClear?.addEventListener('click', () => {
      if (this.tasteArtistSearchInput) this.tasteArtistSearchInput.value = '';
      if (this.tasteArtistSearchClear) this.tasteArtistSearchClear.style.display = 'none';
      this.renderTasteArtists('');
    });
    this.btnTasteAddCustomArtist?.addEventListener('click', () => {
      const customName = this.tasteArtistSearchInput ? this.tasteArtistSearchInput.value.trim() : '';
      if (customName) {
        this.selectedTasteArtists.add(customName);
        this.tasteArtistsList.unshift({
          id: `custom_${Date.now()}`,
          name: customName,
          tag: 'Your Pick',
          img: 'icon.png'
        });
        if (this.tasteArtistSearchInput) this.tasteArtistSearchInput.value = '';
        if (this.tasteArtistSearchClear) this.tasteArtistSearchClear.style.display = 'none';
        this.renderTasteArtists('');
        this.updateTasteFooterState();
        this.triggerHaptic(25);
      }
    });

    // Render step items
    this.renderTasteLanguages();
    this.renderTasteMoods();
    this.renderTasteArtists();

    // Show Home banner if taste is not yet set
    this.checkTasteBannerVisibility();

    // Only auto-open taste modal if user is ALREADY signed in and has no taste profile yet, AND auth gateway is not active
    if (this.isUserLoggedIn() && !this.tasteProfile) {
      setTimeout(() => {
        const gateway = document.getElementById('view-auth-onboarding');
        const isGateOpen = gateway && (gateway.style.display === 'flex' || gateway.classList.contains('visible') || document.documentElement.classList.contains('needs-auth'));
        if (!isGateOpen) {
          this.openTasteModal(1, true);
        }
      }, 450);
    }
  }

  checkTasteBannerVisibility() {
    if (!this.homeTasteBanner) return;
    const hasProfile = !!localStorage.getItem('musiqora_taste_profile');
    this.homeTasteBanner.style.display = hasProfile ? 'none' : 'flex';
  }

  openTasteModal(step = 1, isFirstTime = false) {
    this.isFirstTimeTaste = isFirstTime;
    this.triggerHaptic(20);
    if (!this.modalTasteOnboarding) return;
    this.modalTasteOnboarding.style.display = 'flex';
    this.setTasteStep(step);
  }

  closeTasteModal() {
    this.triggerHaptic(15);
    if (!this.modalTasteOnboarding) return;
    if (this.isFirstTimeTaste && !this.tasteProfile) {
      if (!this._skippedFirstTimePrompt) {
        this._skippedFirstTimePrompt = true;
        this.showToast('Select your interests to personalize your music, or tap ✕ again to skip with defaults');
        return;
      }
      // User pressed ✕ again: apply standard popular defaults
      this.selectedTasteLanguages = new Set(['Tamil', 'English']);
      this.selectedTasteMoods = new Set(['Vibe & Chill', 'Romance & Love']);
      this.selectedTasteArtists = new Set(['Anirudh Ravichander', 'A.R. Rahman', 'Sid Sriram']);
      this.saveTasteProfileAndPersonalize();
      return;
    }
    this.modalTasteOnboarding.style.display = 'none';
  }

  setTasteStep(step) {
    this.currentTasteStep = step;
    this.triggerHaptic(15);

    // Update Progress Bar
    const pct = step === 1 ? '33.33%' : step === 2 ? '66.66%' : '100%';
    if (this.tasteProgressBar) this.tasteProgressBar.style.width = pct;
    if (this.tasteStepNumber) this.tasteStepNumber.innerText = `Step ${step} of 3`;

    // Back button visibility
    if (this.tasteBtnBack) {
      this.tasteBtnBack.style.visibility = step > 1 ? 'visible' : 'hidden';
    }

    // Step Tabs Active
    this.tasteTabs.forEach((tab, idx) => {
      const tabStep = idx + 1;
      tab?.classList.toggle('active', tabStep === step);
      tab?.classList.toggle('completed', tabStep < step);
    });

    // Step View Visibility
    this.tasteStepViews.forEach((view, idx) => {
      const viewStep = idx + 1;
      if (view) {
        if (viewStep === step) {
          view.style.display = 'block';
          view.classList.add('active');
        } else {
          view.style.display = 'none';
          view.classList.remove('active');
        }
      }
    });

    // Scroll to top of body
    const body = document.getElementById('taste-sheet-body');
    if (body) body.scrollTop = 0;

    this.updateTasteFooterState();
  }

  renderTasteLanguages() {
    if (!this.tasteLanguagesGrid) return;
    this.tasteLanguagesGrid.innerHTML = this.tasteLanguagesList.map(l => {
      const isSelected = this.selectedTasteLanguages.has(l.name);
      return `
        <div class="taste-lang-card ${isSelected ? 'selected' : ''}" data-name="${escapeHtml(l.name)}">
          <div class="taste-lang-top">
            <span class="taste-lang-script">${l.script}</span>
            <span class="taste-lang-tick">✓</span>
          </div>
          <div class="taste-lang-bottom">
            <div class="taste-lang-name">${escapeHtml(l.name)}</div>
            <div class="taste-lang-sub">${l.sub}</div>
          </div>
        </div>
      `;
    }).join('');

    this.tasteLanguagesGrid.querySelectorAll('.taste-lang-card').forEach(card => {
      card.addEventListener('click', () => {
        const name = card.dataset.name;
        if (this.selectedTasteLanguages.has(name)) {
          this.selectedTasteLanguages.delete(name);
          card.classList.remove('selected');
        } else {
          this.selectedTasteLanguages.add(name);
          card.classList.add('selected');
        }
        this.triggerHaptic(20);
        this.updateTasteFooterState();
      });
    });
  }

  renderTasteMoods() {
    if (!this.tasteMoodsGrid) return;
    this.tasteMoodsGrid.innerHTML = this.tasteMoodsList.map(m => {
      const isSelected = this.selectedTasteMoods.has(m.title);
      return `
        <div class="taste-mood-card ${isSelected ? 'selected' : ''}" data-title="${escapeHtml(m.title)}">
          <div class="taste-mood-top">
            <span class="taste-mood-emoji">${m.emoji}</span>
            <span class="taste-mood-tick">✓</span>
          </div>
          <div class="taste-mood-bottom">
            <div class="taste-mood-title">${escapeHtml(m.title)}</div>
            <div class="taste-mood-desc">${m.desc}</div>
          </div>
        </div>
      `;
    }).join('');

    this.tasteMoodsGrid.querySelectorAll('.taste-mood-card').forEach(card => {
      card.addEventListener('click', () => {
        const title = card.dataset.title;
        if (this.selectedTasteMoods.has(title)) {
          this.selectedTasteMoods.delete(title);
          card.classList.remove('selected');
        } else {
          this.selectedTasteMoods.add(title);
          card.classList.add('selected');
        }
        this.triggerHaptic(20);
        this.updateTasteFooterState();
      });
    });
  }

  renderTasteArtists(filterQuery = '') {
    if (!this.tasteArtistsGrid) return;
    const q = filterQuery.toLowerCase().trim();

    const filtered = this.tasteArtistsList.filter(a => {
      if (!q) return true;
      return a.name.toLowerCase().includes(q) || (a.tag && a.tag.toLowerCase().includes(q));
    });

    if (this.tasteCustomArtistBox && this.tasteCustomArtistName) {
      if (q && filtered.length === 0) {
        this.tasteCustomArtistName.innerText = `Add "${filterQuery}" to favorites`;
        this.tasteCustomArtistBox.style.display = 'flex';
      } else {
        this.tasteCustomArtistBox.style.display = 'none';
      }
    }

    this.tasteArtistsGrid.innerHTML = filtered.map(a => {
      const isSelected = this.selectedTasteArtists.has(a.name);
      return `
        <div class="taste-artist-card ${isSelected ? 'selected' : ''}" data-name="${escapeHtml(a.name)}">
          <div class="taste-artist-avatar-wrap">
            <img class="taste-artist-img" src="${escapeHtml(a.img || 'icon.png')}" alt="${escapeHtml(a.name)}" data-artist="${escapeHtml(a.name)}" loading="lazy" onerror="window.musiqoraArtistImageFallback ? window.musiqoraArtistImageFallback(this) : (this.src='icon.png')">
            <span class="taste-artist-tick-badge">✓</span>
          </div>
          <div class="taste-artist-name">${escapeHtml(a.name)}</div>
          <div class="taste-artist-tag">${a.tag || ''}</div>
        </div>
      `;
    }).join('');

    this.tasteArtistsGrid.querySelectorAll('.taste-artist-card').forEach(card => {
      card.addEventListener('click', () => {
        const name = card.dataset.name;
        if (this.selectedTasteArtists.has(name)) {
          this.selectedTasteArtists.delete(name);
          card.classList.remove('selected');
        } else {
          this.selectedTasteArtists.add(name);
          card.classList.add('selected');
        }
        this.triggerHaptic(20);
        this.updateTasteFooterState();
      });
    });
  }

  updateTasteFooterState() {
    if (this.currentTasteStep === 1) {
      const count = this.selectedTasteLanguages.size;
      if (this.tasteSelectionPill) {
        this.tasteSelectionPill.innerText = count === 0 ? 'Select 1 or more languages' : `${count} language${count === 1 ? '' : 's'} selected`;
      }
      if (this.tasteBtnNextText) {
        this.tasteBtnNextText.innerText = 'Next: Vibes & Moods';
      }
      if (this.tasteBtnNext) {
        this.tasteBtnNext.classList.toggle('disabled', count === 0);
      }
    } else if (this.currentTasteStep === 2) {
      const count = this.selectedTasteMoods.size;
      if (this.tasteSelectionPill) {
        this.tasteSelectionPill.innerText = count === 0 ? 'Select 1 or more vibes' : `${count} vibe${count === 1 ? '' : 's'} selected`;
      }
      if (this.tasteBtnNextText) {
        this.tasteBtnNextText.innerText = 'Next: Favorite Artists';
      }
      if (this.tasteBtnNext) {
        this.tasteBtnNext.classList.toggle('disabled', count === 0);
      }
    } else if (this.currentTasteStep === 3) {
      const count = this.selectedTasteArtists.size;
      if (this.tasteSelectionPill) {
        this.tasteSelectionPill.innerText = count < 3 ? `Select at least 3 artists (${count} selected)` : `${count} artists selected`;
      }
      if (this.tasteBtnNextText) {
        this.tasteBtnNextText.innerText = '✨ Complete & Tune Feed';
      }
      if (this.tasteBtnNext) {
        this.tasteBtnNext.classList.toggle('disabled', count < 3);
      }
    }
  }

  saveTasteProfileAndPersonalize() {
    this.triggerHaptic(40);
    const profile = {
      languages: [...this.selectedTasteLanguages],
      moods: [...this.selectedTasteMoods],
      artists: [...this.selectedTasteArtists],
      updatedAt: Date.now()
    };

    localStorage.setItem('musiqora_taste_profile', JSON.stringify(profile));
    this.tasteProfile = profile;
    window.MusiqoraHome?.refresh();

    // Automatically sync chosen artists into followed artists in Library
    if (!this.followedArtists) this.followedArtists = [];
    this.selectedTasteArtists.forEach(artistName => {
      if (!this.followedArtists.some(fa => fa.name === artistName)) {
        const found = this.tasteArtistsList.find(a => a.name === artistName);
        this.followedArtists.push({
          id: found ? found.id : `artist_${Date.now()}`,
          name: artistName,
          cover_url: found ? found.img : 'icon.png'
        });
      }
    });
    localStorage.setItem('musiqora_followed_artists', JSON.stringify(this.followedArtists));

    this.checkTasteBannerVisibility();
    this.updateLibraryPinnedCounts();
    if (this.currentLibraryFilter === 'artists') {
      this.renderLibrary();
    }

    this.closeTasteModal();

    // Immediately fetch & tune recommendations based on the filled taste profile
    this.showToast('✨ Personalizing your feed based on your interests...');
    this.renderSpotlightDiscovery(true);
    this.refreshOfflineRecommendationPool();
    this.loadInterestBasedRecommendations(true).then(() => {
      this.renderDailyMixesShelf(true);
      this.renderTimeContextShelf(true);
      // Smoothly scroll down to recommendations after onboarding completes
      setTimeout(() => {
        const recoSection = document.getElementById('taste-recommendations-section');
        if (recoSection) {
          recoSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 400);
    });
  }

  // ================= INTEREST-BASED RECOMMENDATIONS ENGINE =================

  async loadInterestBasedRecommendations(forceRefresh = false) {
    const tasteSection = document.getElementById('taste-recommendations-section');
    const tasteRecoRow = document.getElementById('taste-reco-scroll-row');
    const tasteMoodsSection = document.getElementById('taste-moods-section');
    const tasteMoodRow = document.getElementById('taste-mood-scroll-row');
    const tasteMoodChips = document.getElementById('taste-mood-filter-chips');
    const tasteArtistsSection = document.getElementById('taste-artists-section');
    const tasteArtistsRow = document.getElementById('taste-artists-scroll-row');
    const tasteShelfSubtitle = document.getElementById('taste-shelf-subtitle');
    const btnPlayAll = document.getElementById('btn-taste-shelf-play-all');

    const profile = this.tasteProfile || JSON.parse(localStorage.getItem('musiqora_taste_profile') || 'null');
    if (!profile) {
      // User has not filled their 3 interest pages yet: keep shelves hidden until completed
      if (tasteSection) tasteSection.style.display = 'none';
      if (tasteMoodsSection) tasteMoodsSection.style.display = 'none';
      if (tasteArtistsSection) tasteArtistsSection.style.display = 'none';
      return;
    }

    const languages = (profile.languages && profile.languages.length > 0) ? profile.languages : ['Tamil'];
    const moods = (profile.moods && profile.moods.length > 0) ? profile.moods : ['Vibe & Chill', 'Romance & Love', 'Sad & Emotional'];
    const primaryLang = languages[0] || 'Tamil';
    const artists = (profile.artists && profile.artists.length > 0) ? profile.artists : this.defaultArtistsForLanguage(primaryLang, 3);

    // 1. Render Favorite Artists shelf immediately
    if (tasteArtistsSection && tasteArtistsRow) {
      tasteArtistsSection.style.display = 'block';
      const allKnownArtists = this.tasteArtistsList || [];
      tasteArtistsRow.innerHTML = artists.map(name => {
        const found = allKnownArtists.find(a => a.name === name);
        const img = found ? found.img : 'icon.png';
        const tag = found ? found.tag : 'Artist';
        return `
          <div class="taste-artist-circle-card" data-artist="${escapeHtml(name)}">
            <img src="${escapeHtml(img)}" alt="${escapeHtml(name)}" loading="lazy" onerror="this.src='icon.png'">
            <div class="taste-artist-circle-name">${escapeHtml(name)}</div>
            <div class="taste-artist-circle-sub">${tag}</div>
          </div>
        `;
      }).join('');

      tasteArtistsRow.querySelectorAll('.taste-artist-circle-card').forEach(card => {
        card.addEventListener('click', async () => {
          const artistName = card.dataset.artist;
          this.triggerHaptic(20);
          this.showToast(`Playing hits by ${artistName}...`);
          try {
            const res = await fetch(`/api/online/search?q=${encodeURIComponent(artistName + ' ' + primaryLang)}&n=20`);
            const songs = await res.json();
            if (songs && songs.length > 0) {
              this.currentPlaylistSongs = songs;
              this.currentPlaylistName = `${artistName} Radio`;
              this.currentCustomPlaylistId = null;
              this.currentOnlinePlaylistId = null;
              this.playTrackAtIndex(0);
            }
          } catch (e) {
            console.warn('Artist radio error:', e);
          }
        });
      });
    }

    // 2. Check Cache for recommendations (12h TTL, includes moods & language)
    const cacheKey = `musiqora_taste_reco_${primaryLang}_${artists.slice(0, 3).join('_')}_${moods.slice(0, 3).join('_')}`;
    let cached = null;
    if (!forceRefresh) {
      try {
        const parsed = JSON.parse(localStorage.getItem(cacheKey) || 'null');
        if (parsed && parsed.timestamp && (Date.now() - parsed.timestamp) < 12 * 3600 * 1000) {
          cached = parsed;
        }
      } catch (e) { }
    }

    let recommendedSongs = cached?.songs || [];
    let moodSongsMap = cached?.moodSongs || {};

    if (!cached || forceRefresh || recommendedSongs.length === 0) {
      try {
        // Fetch language-aware recommendations for top artists
        const artistPromises = artists.slice(0, 3).map(artist =>
          fetch(`/api/online/search?q=${encodeURIComponent(artist + ' ' + primaryLang)}&n=6`).then(r => r.json()).catch(() => [])
        );

        // Fetch recommendations for selected moods
        const moodPromises = moods.slice(0, 4).map(mood => {
          let cleanMood = mood.replace(/&.*/, '').trim();
          let q = `${primaryLang} ${cleanMood} Songs`;
          return fetch(`/api/online/search?q=${encodeURIComponent(q)}&n=6`)
            .then(r => r.json())
            .then(data => ({ mood, songs: data }))
            .catch(() => ({ mood, songs: [] }));
        });

        const [artistResults, moodResults] = await Promise.all([
          Promise.all(artistPromises),
          Promise.all(moodPromises)
        ]);

        const seenIds = new Set();
        recommendedSongs = [];

        // Interleave artist songs
        const maxLen = Math.max(...artistResults.map(r => r.length), 0);
        for (let i = 0; i < maxLen; i++) {
          for (const list of artistResults) {
            if (list[i] && !seenIds.has(list[i].id) && list[i].stream_url) {
              seenIds.add(list[i].id);
              recommendedSongs.push(list[i]);
            }
          }
        }

        // Populate mood songs map
        moodSongsMap = {};
        for (const item of moodResults) {
          moodSongsMap[item.mood] = (item.songs || []).filter(s => s.stream_url);
        }

        // Cache results
        localStorage.setItem(cacheKey, JSON.stringify({
          songs: recommendedSongs,
          moodSongs: moodSongsMap,
          timestamp: Date.now()
        }));
      } catch (e) {
        console.warn('Failed to fetch recommendations based on interest:', e);
      }
    }

    this.interestRecommendedSongs = recommendedSongs.filter(s => this.isTrackAllowed(s));
    this.interestMoodSongsMap = moodSongsMap;

    // Update Quick Grid shortcut for Taste Mix
    this.renderQuickPlaylistsGrid();

    // 3. Render "Made For Your Taste" shelf
    if (tasteSection && tasteRecoRow && recommendedSongs.length > 0) {
      tasteSection.style.display = 'block';
      if (tasteShelfSubtitle) {
        tasteShelfSubtitle.innerText = `Curated for you • ${artists.slice(0, 3).join(', ')}`;
      }

      tasteRecoRow.innerHTML = recommendedSongs.map((song, idx) => `
        <div class="recent-card taste-reco-card" data-idx="${idx}">
          <div style="position: relative;">
            <img class="recent-card-thumb" src="${escapeHtml(song.cover_url || 'icon.png')}" alt="${escapeHtml(song.title)}" loading="lazy" onerror="this.src='icon.png'">
            <div class="recent-play-hover-btn">▶</div>
          </div>
          <div class="recent-card-title">${escapeHtml(song.title)}</div>
          <div class="recent-card-artist">${escapeHtml(song.artist)}</div>
        </div>
      `).join('');

      tasteRecoRow.querySelectorAll('.taste-reco-card').forEach(card => {
        card.addEventListener('click', () => {
          const idx = parseInt(card.dataset.idx, 10);
          this.triggerHaptic(20);
          this.currentPlaylistSongs = [...this.interestRecommendedSongs];
          this.currentPlaylistName = 'Made For Your Taste';
          this.currentCustomPlaylistId = 'taste_mix';
          this.currentOnlinePlaylistId = null;
          this.playTrackAtIndex(idx);
        });
      });

      if (btnPlayAll) {
        btnPlayAll.onclick = () => {
          this.triggerHaptic(25);
          if (this.interestRecommendedSongs.length > 0) {
            this.currentPlaylistSongs = [...this.interestRecommendedSongs];
            this.currentPlaylistName = 'Made For Your Taste';
            this.currentCustomPlaylistId = 'taste_mix';
            this.currentOnlinePlaylistId = null;
            this.playTrackAtIndex(0);
          }
        };
      }
    }

    // 4. Render "Your Vibe & Mood Mix" shelf
    if (tasteMoodsSection && tasteMoodRow && tasteMoodChips) {
      const activeMoods = Object.keys(moodSongsMap).filter(m => (moodSongsMap[m] || []).length > 0);
      if (activeMoods.length > 0) {
        tasteMoodsSection.style.display = 'block';
        let currentMood = activeMoods[0];

        const renderMoodSongs = (moodName) => {
          currentMood = moodName;
          const songs = moodSongsMap[moodName] || [];
          tasteMoodRow.innerHTML = songs.map((song, idx) => `
            <div class="recent-card taste-mood-song-card" data-idx="${idx}">
              <div style="position: relative;">
                <img class="recent-card-thumb" src="${escapeHtml(song.cover_url || 'icon.png')}" alt="${escapeHtml(song.title)}" loading="lazy" onerror="this.src='icon.png'">
                <div class="recent-play-hover-btn">▶</div>
              </div>
              <div class="recent-card-title">${escapeHtml(song.title)}</div>
              <div class="recent-card-artist">${escapeHtml(song.artist)}</div>
            </div>
          `).join('');

          tasteMoodRow.querySelectorAll('.taste-mood-song-card').forEach(card => {
            card.addEventListener('click', () => {
              const idx = parseInt(card.dataset.idx, 10);
              this.triggerHaptic(20);
              this.currentPlaylistSongs = [...songs];
              this.currentPlaylistName = `${moodName} Mix`;
              this.currentCustomPlaylistId = null;
              this.currentOnlinePlaylistId = null;
              this.playTrackAtIndex(idx);
            });
          });
        };

        // Render mood chips
        tasteMoodChips.innerHTML = activeMoods.map((m, idx) => `
          <button class="taste-mood-chip ${idx === 0 ? 'active' : ''}" data-mood="${m}">${m}</button>
        `).join('');

        tasteMoodChips.querySelectorAll('.taste-mood-chip').forEach(chip => {
          chip.addEventListener('click', () => {
            tasteMoodChips.querySelectorAll('.taste-mood-chip').forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            this.triggerHaptic(15);
            renderMoodSongs(chip.dataset.mood);
          });
        });

        renderMoodSongs(currentMood);
      }
    }
  }

  openTasteMixPlaylistView(autoPlay = false) {
    if (!this.interestRecommendedSongs || this.interestRecommendedSongs.length === 0) {
      this.showToast('Generating your taste mix...');
      this.loadInterestBasedRecommendations(true).then(() => {
        this.openTasteMixPlaylistView(autoPlay);
      });
      return;
    }

    this.currentPlaylistSongs = [...this.interestRecommendedSongs];
    this.currentPlaylistName = 'My Taste Mix';
    this.currentCustomPlaylistId = 'taste_mix';
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;

    // Render into playlist view
    if (this.playlistHeroTitle) this.playlistHeroTitle.innerText = 'My Taste Mix';
    if (this.playlistHeroDesc) {
      const p = this.tasteProfile;
      const desc = p ? `Personalized for your taste in ${p.languages?.join(', ')} • ${p.artists?.slice(0, 3).join(', ')} • ${p.moods?.slice(0, 2).join(', ')}` : 'Personalized songs based on your interests';
      this.playlistHeroDesc.innerText = desc;
    }
    if (this.playlistHeroThumb) {
      this.playlistHeroThumb.src = this.interestRecommendedSongs[0]?.cover_url || 'icon.png';
    }
    if (this.playlistTrackCount) {
      this.playlistTrackCount.innerText = `${this.interestRecommendedSongs.length} songs tailored for you`;
    }

    this.renderPlaylistTracklist();
    this.switchTab('playlist');

    if (autoPlay && this.interestRecommendedSongs.length > 0) {
      this.playTrackAtIndex(0);
    }
  }

  // ================= OPTION B: FAMILY MULTI-PROFILE SWITCHER =================

  initFamilyProfiles() {
    this.btnFamilyPill = document.getElementById('btn-open-family-profiles');
    this.modalFamilyProfiles = document.getElementById('modal-family-profiles');
    this.familyProfilesGrid = document.getElementById('family-profiles-grid');
    this.btnAddFamilyProfile = document.getElementById('btn-add-family-profile');
    this.headerProfileAvatar = document.getElementById('header-profile-avatar');
    this.headerProfileName = document.getElementById('header-profile-name');

    const defaultProfiles = [
      { id: 'shiva', name: 'Me', avatar: '🎧', role: 'Main', color: '#00FFA3' },
      { id: 'mom', name: 'Mom', avatar: '🌸', role: 'Melodies & Classics', color: '#FF69B4' },
      { id: 'dad', name: 'Dad', avatar: '👔', role: 'Retro & Oldies', color: '#4DA8DA' },
      { id: 'kids', name: 'Kids', avatar: '🧒', role: 'Soundtracks & Pop', color: '#FFD700' },
      { id: 'living_room', name: 'Living Room', avatar: '🏠', role: 'Shared TV / Soundbar', color: '#A855F7' }
    ];

    this.familyProfiles = JSON.parse(localStorage.getItem('musiqora_family_profiles') || 'null') || defaultProfiles;
    this.activeProfileId = localStorage.getItem('musiqora_active_profile') || 'shiva';

    if (this.btnFamilyPill) {
      this.btnFamilyPill.addEventListener('click', () => {
        this.renderFamilyProfilesModal();
        this.openModal(this.modalFamilyProfiles);
      });
    }

    const btnProfileFamily = document.getElementById('btn-profile-family');
    if (btnProfileFamily) {
      btnProfileFamily.addEventListener('click', () => {
        this.closeModal(this.modalAuth);
        this.renderFamilyProfilesModal();
        this.openModal(this.modalFamilyProfiles);
      });
    }

    if (this.btnAddFamilyProfile) {
      this.btnAddFamilyProfile.addEventListener('click', () => {
        const name = prompt('Enter family member name (e.g. Sister, Grandma):');
        if (!name || !name.trim()) return;
        const emojis = ['🎵', '🎸', '🎹', '✨', '🌟', '🌺', '👑', '🎉'];
        const avatar = emojis[Math.floor(Math.random() * emojis.length)];
        const newProf = {
          id: `member_${Date.now()}`,
          name: name.trim(),
          avatar: avatar,
          role: 'Family Member',
          color: '#00FFA3'
        };
        this.familyProfiles.push(newProf);
        localStorage.setItem('musiqora_family_profiles', JSON.stringify(this.familyProfiles));
        this.renderFamilyProfilesModal();
        this.switchFamilyProfile(newProf.id);
      });
    }

    this.updateHeaderProfilePill();
  }

  getActiveProfile() {
    return this.familyProfiles.find(p => p.id === this.activeProfileId) || this.familyProfiles[0];
  }

  updateHeaderProfilePill() {
    const prof = this.getActiveProfile();
    if (this.headerProfileAvatar) this.headerProfileAvatar.innerText = prof.avatar;
    if (this.headerProfileName) this.headerProfileName.innerText = prof.name;
  }

  renderFamilyProfilesModal() {
    if (!this.familyProfilesGrid) return;
    this.familyProfilesGrid.innerHTML = this.familyProfiles.map(p => {
      const isActive = p.id === this.activeProfileId;
      return `
        <div class="family-profile-card ${isActive ? 'active' : ''}" data-profile-id="${escapeHtml(p.id)}">
          <span class="family-profile-active-badge">Active</span>
          <div class="family-profile-avatar-wrap" style="background: ${p.color}22; border: 2px solid ${p.color}66;">
            <span>${p.avatar}</span>
          </div>
          <div class="family-profile-name">${escapeHtml(p.name)}</div>
          <div class="family-profile-role">${p.role}</div>
        </div>
      `;
    }).join('');

    this.familyProfilesGrid.querySelectorAll('.family-profile-card').forEach(card => {
      card.addEventListener('click', () => {
        const pid = card.dataset.profileId;
        this.switchFamilyProfile(pid);
        this.closeModal(this.modalFamilyProfiles);
      });
    });
  }

  /** Only the main profile's likes belong to the signed-in account; the others stay on this device. */
  usesAccountLikes() {
    return !this.activeProfileId || this.activeProfileId === 'shiva';
  }

  /** Back to the main profile, forgetting its stored copy: used when the account changes. */
  resetToMainProfile() {
    if (!this.usesAccountLikes()) this.keepProfileData(this.activeProfileId);
    this.activeProfileId = 'shiva';
    localStorage.setItem('musiqora_active_profile', 'shiva');
    localStorage.removeItem('musiqora_profile_data_shiva');
    if (this.familyProfiles) this.updateHeaderProfilePill();
  }

  keepProfileData(profileId) {
    return this.saveLocal(`musiqora_profile_data_${profileId}`, JSON.stringify({
      liked: [...this.likedSongs],
      tracks: this.getLikedTracksList(),
      recent: this.recentlyPlayed || [],
      taste: this.tasteProfile || null
    }));
  }

  switchFamilyProfile(profileId) {
    if (this.activeProfileId === profileId) return;
    if (!this.keepProfileData(this.activeProfileId)) return; // storage full: do not lose this profile's songs
    this.activeProfileId = profileId;
    localStorage.setItem('musiqora_active_profile', profileId);

    const prof = this.getActiveProfile();
    this.updateHeaderProfilePill();

    // Each profile has its own liked songs, history and taste
    const own = JSON.parse(localStorage.getItem(`musiqora_profile_data_${profileId}`) || '{}');
    this.likedSongs = new Set(own.liked || []);
    this.likedTracksCache = Object.fromEntries((own.tracks || []).map(t => [t.id, t]));
    this.recentlyPlayed = own.recent || [];
    this.tasteProfile = own.taste || null;
    this.storageSet('spotify_liked', [...this.likedSongs]);
    this.storageSet('musiqora_liked_tracks_cache', this.likedTracksCache);
    this.saveLocal('musiqora_recently_played', JSON.stringify(this.recentlyPlayed));
    if (this.tasteProfile) localStorage.setItem('musiqora_taste_profile', JSON.stringify(this.tasteProfile));
    else localStorage.removeItem('musiqora_taste_profile');
    this.updateLibraryPinnedCounts();
    if (this.currentTrack) this.updateTrackInfoUI(this.currentTrack);
    if (this.isUserLoggedIn() && this.usesAccountLikes()) this.syncCloudLibrary();

    this.renderRecentlyPlayedHome();
    this.renderQuickPlaylistsGrid();
    this.checkTasteBannerVisibility();
    this.renderSpotlightDiscovery(true);
    this.refreshOfflineRecommendationPool();
    this.loadInterestBasedRecommendations(true);
    this.renderDailyMixesShelf(true);
    this.renderTimeContextShelf(true);
    this.renderFamilyBlends();

    this.triggerHaptic(30);
    this.showToast(`Switched to ${prof.name}'s profile ${prof.avatar}`);
  }

  // ================= OPTION C: FAMILY BLENDS & SHARED PLAYLISTS =================

  initFamilyBlends() {
    this.familyBlendsRow = document.getElementById('family-blends-scroll-row');
    this.renderFamilyBlends();
  }

  renderFamilyBlends() {
    if (!this.familyBlendsRow) return;

    const blends = [
      {
        id: 'blend_roadtrip',
        title: 'Family Road Trip Mix',
        sub: 'Upbeat sing-alongs for the car 🚗',
        color1: '#FF5722',
        color2: '#FF9800',
        icon: '🚗',
        badge: 'Family Favorite',
        tracks: [
          { id: 'b_1', title: 'Arabic Kuthu', artist: 'Anirudh Ravichander', cover_url: 'https://c.saavncdn.com/710/Beast-Tamil-2022-20220504183057-500x500.jpg', stream_url: '' },
          { id: 'b_2', title: 'Roja Janeman', artist: 'A.R. Rahman, S.P. Balasubrahmanyam', cover_url: 'https://c.saavncdn.com/832/Roja-Hindi-1992-500x500.jpg', stream_url: '' },
          { id: 'b_3', title: 'Tum Se Hi', artist: 'Pritam, Mohit Chauhan', cover_url: 'https://c.saavncdn.com/391/Jab-We-Met-Hindi-2007-500x500.jpg', stream_url: '' },
          { id: 'b_4', title: 'Halamithi Habibo', artist: 'Anirudh Ravichander', cover_url: 'https://c.saavncdn.com/710/Beast-Tamil-2022-20220504183057-500x500.jpg', stream_url: '' },
          { id: 'b_5', title: 'Enna Sona', artist: 'A.R. Rahman, Arijit Singh', cover_url: 'https://c.saavncdn.com/599/OK-Jaanu-Hindi-2016-500x500.jpg', stream_url: '' }
        ]
      },
      {
        id: 'blend_dinner',
        title: 'Dinner Chill Blend',
        sub: 'Gentle melodies & acoustic vibes 🍽️',
        color1: '#673AB7',
        color2: '#9C27B0',
        icon: '🍽️',
        badge: 'Dinner Relax',
        tracks: [
          { id: 'd_1', title: 'Kannazhaga', artist: 'Anirudh Ravichander, Dhanush', cover_url: 'https://c.saavncdn.com/181/3-Tamil-2011-500x500.jpg', stream_url: '' },
          { id: 'd_2', title: 'Agar Tum Saath Ho', artist: 'A.R. Rahman, Alka Yagnik', cover_url: 'https://c.saavncdn.com/898/Tamasha-Hindi-2015-500x500.jpg', stream_url: '' },
          { id: 'd_3', title: 'Pehla Nasha', artist: 'Jatin-Lalit, Udit Narayan', cover_url: 'https://c.saavncdn.com/078/Jo-Jeeta-Wohi-Sikandar-Hindi-1992-500x500.jpg', stream_url: '' },
          { id: 'd_4', title: 'Channa Mereya', artist: 'Pritam, Arijit Singh', cover_url: 'https://c.saavncdn.com/823/Ae-Dil-Hai-Mushkil-Hindi-2016-500x500.jpg', stream_url: '' }
        ]
      },
      {
        id: 'blend_weekend',
        title: 'Sunday Morning Relax',
        sub: 'Devotional & peaceful flutes ☀️',
        color1: '#009688',
        color2: '#4CAF50',
        icon: '☀️',
        badge: 'Morning Peace',
        tracks: [
          { id: 'm_1', title: 'Dil Se Re', artist: 'A.R. Rahman', cover_url: 'https://c.saavncdn.com/042/Dil-Se-Hindi-1998-500x500.jpg', stream_url: '' },
          { id: 'm_2', title: 'Kabira', artist: 'Pritam, Tochi Raina', cover_url: 'https://c.saavncdn.com/893/Yeh-Jawaani-Hai-Deewani-Hindi-2013-500x500.jpg', stream_url: '' }
        ]
      }
    ];

    this.familyBlendsRow.innerHTML = blends.map(b => `
      <div class="family-blend-card" data-blend-id="${escapeHtml(b.id)}">
        <div class="family-blend-art-wrap" style="background: linear-gradient(135deg, ${b.color1}, ${b.color2});">
          <span style="font-size: 42px;">${b.icon}</span>
        </div>
        <div class="family-blend-title">${escapeHtml(b.title)}</div>
        <div class="family-blend-sub">${b.sub}</div>
      </div>
    `).join('');

    this.familyBlendsRow.querySelectorAll('.family-blend-card').forEach(card => {
      card.addEventListener('click', () => {
        const bid = card.dataset.blendId;
        const found = blends.find(b => b.id === bid);
        if (found) {
          this.playCustomPlaylist(found);
          this.showToast(`Playing ${found.title} 🎵`);
        }
      });
    });
  }

  playCustomPlaylist(playlist) {
    if (!playlist) return;
    const songs = playlist.tracks || playlist.songs || [];
    if (songs.length === 0) {
      this.showToast('No songs found in this blend');
      return;
    }
    this.currentPlaylistName = playlist.title || playlist.name || 'Custom Playlist';
    this.currentPlaylistSongs = [...songs];
    this.currentCustomPlaylistId = playlist.id || null;
    this.currentOnlinePlaylistId = null;
    this.currentAlbumId = null;
    this.renderPlaylistTracklist(this.currentPlaylistSongs);
    this.switchTab('playlist');
    this.playTrackAtIndex(0);
  }

  // ================= OPTION A: MUSIQORA WI-FI JAM SESSION =================

  initJamSession() {
    this.btnOpenJam = document.getElementById('btn-open-jam');
    this.modalJam = document.getElementById('modal-jam-session');
    this.jamActiveDot = document.getElementById('jam-active-dot');
    this.tabJamHost = document.getElementById('tab-jam-host');
    this.tabJamGuest = document.getElementById('tab-jam-guest');
    this.jamViewHost = document.getElementById('jam-view-host');
    this.jamViewGuest = document.getElementById('jam-view-guest');

    this.jamHostPin = document.getElementById('jam-host-pin');
    this.btnJamCopyLink = document.getElementById('btn-jam-copy-link');
    this.btnJamShowQr = document.getElementById('btn-jam-show-qr');
    this.jamQrContainer = document.getElementById('jam-qr-container');
    this.jamQrImg = document.getElementById('jam-qr-img');
    this.jamParticipantCount = document.getElementById('jam-participant-count');
    this.jamParticipantsRow = document.getElementById('jam-participants-row');
    this.jamSharedQueueList = document.getElementById('jam-shared-queue-list');
    this.btnJamHostAddSong = document.getElementById('btn-jam-host-add-song');
    this.btnJamHostSkip = document.getElementById('btn-jam-host-skip');
    this.btnJamEndSession = document.getElementById('btn-jam-end-session');

    // Guest elements
    this.jamGuestDisconnected = document.getElementById('jam-guest-disconnected');
    this.jamGuestConnected = document.getElementById('jam-guest-connected');
    this.inputJamGuestPin = document.getElementById('input-jam-guest-pin');
    this.btnJamJoinSubmit = document.getElementById('btn-jam-join-submit');
    this.btnJamGuestLeave = document.getElementById('btn-jam-guest-leave');
    this.jamGuestTrackThumb = document.getElementById('jam-guest-track-thumb');
    this.jamGuestTrackTitle = document.getElementById('jam-guest-track-title');
    this.jamGuestTrackArtist = document.getElementById('jam-guest-track-artist');
    this.btnJamGuestAddSong = document.getElementById('btn-jam-guest-add-song');
    this.btnJamGuestVoteSkip = document.getElementById('btn-jam-guest-vote-skip');
    this.jamVoteCount = document.getElementById('jam-vote-count');
    this.jamReactionsStage = document.getElementById('jam-reactions-stage');

    this.jamState = {
      isHost: false,
      isGuest: false,
      roomCode: null,
      hostId: null,
      userId: null,
      memberToken: '',
      ws: null,
      queue: [],
      participants: []
    };

    const openJamButtons = [
      this.btnOpenJam,
      document.getElementById('btn-profile-jam'),
      document.getElementById('btn-sheet-jam')
    ];

    openJamButtons.forEach(btn => {
      btn?.addEventListener('click', () => {
        this.openModal(this.modalJam);
        if (!this.jamState.isGuest) {
          this.createOrRestoreHostJam();
        }
      });
    });

    if (this.tabJamHost && this.tabJamGuest) {
      this.tabJamHost.addEventListener('click', () => {
        this.tabJamHost.classList.add('active');
        this.tabJamGuest.classList.remove('active');
        if (this.jamViewHost) this.jamViewHost.style.display = 'block';
        if (this.jamViewGuest) this.jamViewGuest.style.display = 'none';
        this.createOrRestoreHostJam();
      });

      this.tabJamGuest.addEventListener('click', () => {
        this.tabJamGuest.classList.add('active');
        this.tabJamHost.classList.remove('active');
        if (this.jamViewHost) this.jamViewHost.style.display = 'none';
        if (this.jamViewGuest) this.jamViewGuest.style.display = 'block';
      });
    }

    if (this.btnJamCopyLink) {
      this.btnJamCopyLink.addEventListener('click', () => {
        const url = this.jamState.joinUrl || `${window.location.origin}/?jam=${this.jamState.roomCode}`;
        navigator.clipboard?.writeText(url);
        this.showToast('Jam link copied to clipboard! 📋');
      });
    }

    if (this.btnJamShowQr) {
      this.btnJamShowQr.addEventListener('click', () => {
        if (!this.jamQrContainer) return;
        const isHidden = this.jamQrContainer.style.display === 'none';
        this.jamQrContainer.style.display = isHidden ? 'block' : 'none';
        if (isHidden) {
          const url = this.jamState.joinUrl || `${window.location.origin}/?jam=${this.jamState.roomCode}`;
          this.renderJamQr(url);
        }
      });
    }

    if (this.btnJamJoinSubmit) {
      this.btnJamJoinSubmit.addEventListener('click', () => {
        const pin = this.inputJamGuestPin?.value?.trim();
        if (!pin || pin.length < 4) {
          this.showToast('Please enter a 4-digit PIN');
          return;
        }
        this.joinJamAsGuest(pin);
      });
    }

    if (this.btnJamGuestLeave) {
      this.btnJamGuestLeave.addEventListener('click', () => {
        this.leaveJamSession();
      });
    }

    if (this.btnJamEndSession) {
      this.btnJamEndSession.addEventListener('click', () => {
        this.endJamSession();
      });
    }

    if (this.btnJamHostSkip) {
      this.btnJamHostSkip.addEventListener('click', () => {
        this.hostSkipJam();
      });
    }

    if (this.btnJamGuestVoteSkip) {
      this.btnJamGuestVoteSkip.addEventListener('click', () => {
        this.voteSkipJam();
      });
    }

    if (this.btnJamHostAddSong) {
      this.btnJamHostAddSong.addEventListener('click', () => {
        this.closeModal(this.modalJam);
        this.switchTab('search');
        this.showToast('🔍 Search and swipe or tap "..." to add songs to Jam');
      });
    }

    if (this.btnJamGuestAddSong) {
      this.btnJamGuestAddSong.addEventListener('click', () => {
        this.closeModal(this.modalJam);
        this.switchTab('search');
        this.showToast('🔍 Search and swipe or tap "..." to add songs to Jam');
      });
    }

    // Reaction emojis bar
    document.querySelectorAll('.jam-reaction-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const emoji = btn.innerText;
        this.sendJamReaction(emoji);
        this.spawnFloatingReaction(emoji, 'You');
      });
    });
  }

  setJamActiveDots(active) {
    document.querySelectorAll('.jam-active-dot').forEach(el => {
      el.style.display = active ? 'inline-block' : 'none';
    });
  }

  getJamServerHost() {
    const base = this.getServerBaseUrl();
    if (base) {
      return base.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    }
    return window.location.host || '192.168.29.78:8080';
  }

  getJamApiBase() {
    const base = this.getServerBaseUrl();
    if (base) {
      return base.replace(/\/+$/, '');
    }
    return 'http://192.168.29.78:8080';
  }

  renderJamQr(text) {
    const wrap = document.getElementById('jam-qr-canvas-wrap');
    if (!wrap) return;
    wrap.innerHTML = '';
    if (typeof QRCode !== 'undefined') {
      try {
        new QRCode(wrap, {
          text: text,
          width: 140,
          height: 140,
          colorDark: "#000000",
          colorLight: "#ffffff",
          correctLevel: QRCode.CorrectLevel.M
        });
        return;
      } catch (err) {
        console.warn('QRCode JS rendering error:', err);
      }
    }
    const img = document.createElement('img');
    img.style.width = '140px';
    img.style.height = '140px';
    img.style.display = 'block';
    img.src = `/api/qr?text=${encodeURIComponent(text)}`;
    wrap.appendChild(img);
  }

  async createOrRestoreHostJam() {
    try {
      const prof = this.getActiveProfile();
      const currentTrack = this.currentTrack ? {
        id: this.currentTrack.id,
        title: this.currentTrack.title,
        artist: this.currentTrack.artist,
        cover_url: this.currentTrack.cover_url
      } : null;

      if (!this.jamState.roomCode) {
        const localPin = String(Math.floor(1000 + Math.random() * 9000));
        this.jamState.isHost = true;
        this.jamState.roomCode = localPin;
        this.jamState.hostId = 'host_' + Math.random().toString(36).substring(2, 9);
        if (this.jamHostPin) this.jamHostPin.innerText = localPin;
        this.setJamActiveDots(true);

        const hostIp = (window.AndroidBridge && typeof window.AndroidBridge.getDeviceIp === 'function')
          ? window.AndroidBridge.getDeviceIp()
          : (window.location.hostname !== 'appassets.androidplatform.net' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1' ? window.location.host : '192.168.29.78:8080');

        this.jamState.joinUrl = `http://${hostIp.includes(':') ? hostIp : hostIp + ':8080'}/?jam=${localPin}`;
        this.renderJamQr(this.jamState.joinUrl);
      }

      const apiBase = this.getJamApiBase();
      const res = await fetch(`${apiBase}/api/jam/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host_id: this.jamState.hostId,
          host_name: prof.name,
          host_avatar: prof.avatar,
          current_track: currentTrack,
          is_playing: !this.audio?.paused
        })
      });
      const data = await res.json();
      if (data.success && data.room) {
        this.jamState.isHost = true;
        this.jamState.roomCode = data.room.code;
        this.jamState.hostId = data.host_id || data.room.host_id;
        this.jamState.userId = this.jamState.hostId;
        this.jamState.memberToken = data.member_token || '';
        this.jamState.joinUrl = data.join_url || this.jamState.joinUrl;
        if (this.jamHostPin) this.jamHostPin.innerText = data.room.code;
        this.setJamActiveDots(true);

        const rawUrl = data.join_url || `${window.location.origin}/?jam=${data.room.code}`;
        this.renderJamQr(rawUrl);

        this.connectJamWebSocket(data.room.code, this.jamState.hostId);
        this.renderJamHostState(data.room);
      }
    } catch (err) {
      console.warn('Backend jam server not reachable, running local session:', err);
    }
  }

  async joinJamAsGuest(pin) {
    try {
      const prof = this.getActiveProfile();
      const apiBase = this.getJamApiBase();
      const res = await fetch(`${apiBase}/api/jam/${pin}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_name: prof.name,
          user_avatar: prof.avatar
        })
      });
      const data = await res.json();
      if (data.success && data.room) {
        this.jamState.isGuest = true;
        this.jamState.roomCode = pin;
        this.jamState.userId = data.user_id;
        this.jamState.memberToken = data.member_token || '';

        if (this.jamGuestDisconnected) this.jamGuestDisconnected.style.display = 'none';
        if (this.jamGuestConnected) this.jamGuestConnected.style.display = 'block';
        this.setJamActiveDots(true);

        this.connectJamWebSocket(pin, data.user_id);
        this.renderJamGuestState(data.room);
        this.showToast(`Joined ${data.room.host_name}'s Jam! ⚡`);
      } else if (window.musicRooms && typeof window.musicRooms.joinRoomByCode === 'function') {
        this.closeModal(this.modalJam);
        await window.musicRooms.joinRoomByCode(pin);
      } else {
        this.showToast('Jam room not found or ended');
      }
    } catch (err) {
      this.showToast('Could not connect to Jam room');
    }
  }

  connectJamWebSocket(code, clientId) {
    if (this.jamState.ws) {
      try { this.jamState.ws.close(); } catch(e){}
    }
    const host = this.getJamServerHost();
    // Use wss:// whenever the server is HTTPS (the cloud server only accepts secure sockets).
    // Inside the Android app the page itself is https://appassets..., which says nothing
    // about the server, so look at the server URL.
    const base = this.getServerBaseUrl() || '';
    const isSsl = base
      ? base.startsWith('https://')
      : window.location.protocol === 'https:' && window.location.hostname !== 'appassets.androidplatform.net';
    const proto = isSsl ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${host}/ws/jam/${code}/${clientId}?token=${encodeURIComponent(this.jamState.memberToken || '')}`;

    try {
      const ws = new WebSocket(wsUrl);
      this.jamState.ws = ws;
      ws.onopen = () => { this.jamState.reconnectAttempts = 0; };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          this.handleJamMessage(msg);
        } catch(e){}
      };

      ws.onclose = () => {
        if (this.jamState.ws !== ws) return; // replaced on purpose
        this.jamState.ws = null;
        // Still in the session (not ended or left): reconnect with backoff, waiting for
        // the network to come back if the phone is offline.
        if (!this.jamState.roomCode || !(this.jamState.isHost || this.jamState.isGuest)) return;
        const attempts = (this.jamState.reconnectAttempts || 0) + 1;
        this.jamState.reconnectAttempts = attempts;
        if (attempts > 20) {
          this.showToast('Lost connection to the Jam. Please rejoin.');
          return;
        }
        const retry = () => {
          if (this.jamState.roomCode === code && !this.jamState.ws) this.connectJamWebSocket(code, clientId);
        };
        if (!navigator.onLine) {
          window.addEventListener('online', retry, { once: true });
        } else {
          clearTimeout(this.jamState.reconnectTimer);
          this.jamState.reconnectTimer = setTimeout(retry, Math.min(1000 * attempts, 10000));
        }
      };
    } catch (e) {
      console.warn('WebSocket connect error:', e);
    }
  }

  handleJamMessage(msg) {
    if (msg.type === 'init_state' || msg.type === 'room_update') {
      if (this.jamState.isHost) this.renderJamHostState(msg.room);
      if (this.jamState.isGuest) this.renderJamGuestState(msg.room);
    } else if (msg.type === 'reaction') {
      this.spawnFloatingReaction(msg.emoji, msg.sender_name);
    } else if (msg.type === 'queue_updated') {
      if (this.jamState.isHost) {
        this.renderJamHostState(msg.room);
        if (msg.added_song && !this.upNextQueue.some(s => s.id === msg.added_song.id)) {
          this.upNextQueue.push(msg.added_song);
          this.updateQueueBadge();
        }
      }
      if (this.jamState.isGuest) {
        this.renderJamGuestState(msg.room);
      }
      const addedBy = msg.added_song?.added_by;
      if (addedBy && addedBy.id !== this.jamState.userId) {
        this.showToast(`🎵 ${addedBy.name} added "${msg.added_song.title}"`);
      }
    } else if (msg.type === 'track_changed' || msg.type === 'track_skipped') {
      if (this.jamState.isHost) {
        if (msg.current_track) this.playTrack(msg.current_track);
        this.renderJamHostState(msg.room);
      }
      if (this.jamState.isGuest) {
        this.renderJamGuestState(msg.room);
      }
    } else if (msg.type === 'vote_skip_updated') {
      if (this.jamVoteCount) this.jamVoteCount.innerText = `${msg.votes}/${msg.needed}`;
    }
  }

  renderJamHostState(room) {
    if (!room) return;
    if (this.jamParticipantCount) {
      this.jamParticipantCount.innerText = (room.participants ? room.participants.length : 1);
    }
    if (this.jamParticipantsRow && room.participants) {
      this.jamParticipantsRow.innerHTML = room.participants.map(p => `
        <div class="jam-participant-pill" title="${escapeHtml(p.name)}">
          <span>${escapeHtml(p.avatar || '🎧')}</span>
          <span>${escapeHtml(p.name)}</span>
        </div>
      `).join('');
    }
    if (this.jamSharedQueueList && room.queue) {
      if (room.queue.length === 0) {
        this.jamSharedQueueList.innerHTML = '<div style="padding: 16px; text-align: center; color: rgba(255,255,255,0.4); font-size: 13px;">No upcoming tracks in Jam queue</div>';
      } else {
        this.jamSharedQueueList.innerHTML = room.queue.map((song, i) => `
          <div class="jam-queue-item">
            <span style="font-size: 12px; color: var(--gold-primary, var(--accent-green)); font-weight: 700; width: 20px;">#${i + 1}</span>
            <div style="flex: 1; min-width: 0;">
              <div style="font-size: 13px; font-weight: 600; color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(song.title)}</div>
              <div style="font-size: 11px; color: rgba(255,255,255,0.6);">${escapeHtml(song.artist)}</div>
            </div>
            <span style="font-size: 11px; color: rgba(255,255,255,0.4);">${escapeHtml(song.added_by?.name || '')}</span>
          </div>
        `).join('');
      }
    }
  }

  renderJamGuestState(room) {
    if (!room) return;
    if (this.jamGuestTrackTitle) {
      this.jamGuestTrackTitle.innerText = room.current_track ? room.current_track.title : 'Waiting for music...';
    }
    if (this.jamGuestTrackArtist) {
      this.jamGuestTrackArtist.innerText = room.current_track ? room.current_track.artist : 'Host will start playing soon';
    }
    if (this.jamGuestTrackThumb && room.current_track) {
      this.jamGuestTrackThumb.src = room.current_track.cover_url || 'icon.png';
    }
    if (this.jamVoteCount) {
      this.jamVoteCount.innerText = `${room.vote_skip_count || 0}/${room.votes_needed || 1}`;
    }
  }

  spawnFloatingReaction(emoji, sender) {
    const stage = document.getElementById('jam-reactions-stage');
    if (!stage) return;
    const el = document.createElement('div');
    el.className = 'floating-reaction-emoji';
    el.innerText = emoji;
    el.style.left = `${15 + Math.random() * 70}%`;
    stage.appendChild(el);
    setTimeout(() => { el.remove(); }, 2200);
  }

  async sendJamReaction(emoji) {
    if (!this.jamState.roomCode) return;
    const prof = this.getActiveProfile();
    const apiBase = this.getJamApiBase();
    fetch(`${apiBase}/api/jam/${this.jamState.roomCode}/reaction`, {
      method: 'POST',
      headers: this.jamHeaders(),
      body: JSON.stringify({ emoji, user_id: this.jamState.userId, sender_name: prof.name })
    }).catch(()=>{});
  }

  async sendTrackToJamQueue(track) {
    try {
      const res = await fetch(`${this.getJamApiBase()}/api/rooms/${this.jamState.roomCode}/queue/add`, {
        method: 'POST',
        headers: this.jamHeaders(),
        body: JSON.stringify({ track, added_by: { id: this.jamState.userId } })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (this.jamState.isGuest) this.showToast(`➕ Added to the Jam: "${track.title}"`);
    } catch (e) {
      console.warn('Jam queue add failed', e);
      if (this.jamState.isGuest) this.showToast('Could not add the song to the Jam');
    }
  }

  // Tell the server we left, so the Jam doesn't linger with us in it.
  notifyJamLeft() {
    if (!this.jamState.roomCode) return;
    fetch(`${this.getJamApiBase()}/api/rooms/${this.jamState.roomCode}/leave`, {
      method: 'POST',
      headers: this.jamHeaders(),
      body: JSON.stringify({ user_id: this.jamState.userId })
    }).catch(() => { });
  }

  async voteSkipJam() {
    if (!this.jamState.roomCode) return;
    const apiBase = this.getJamApiBase();
    fetch(`${apiBase}/api/jam/${this.jamState.roomCode}/vote-skip`, {
      method: 'POST',
      headers: this.jamHeaders(),
      body: JSON.stringify({ user_id: this.jamState.userId })
    }).then(r => r.json()).then(data => {
      this.showToast(data.skipped ? '⏭️ Track skipped by family vote!' : 'Voted to skip ⏭️');
    }).catch(()=>{});
  }

  // The server checks this token; a member ID alone is not proof of identity.
  jamHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.jamState.memberToken) headers['X-Room-Token'] = this.jamState.memberToken;
    return headers;
  }

  async hostSkipJam() {
    if (!this.jamState.roomCode) return;
    const apiBase = this.getJamApiBase();
    // The server decides host rights from the verified user ID, not from a client flag.
    fetch(`${apiBase}/api/jam/${this.jamState.roomCode}/vote-skip`, {
      method: 'POST',
      headers: this.jamHeaders(),
      body: JSON.stringify({ user_id: this.jamState.hostId })
    }).catch(()=>{});
  }

  endJamSession() {
    this.notifyJamLeft();
    if (this.jamState.ws) {
      try { this.jamState.ws.close(); } catch(e){}
    }
    this.jamState.isHost = false;
    this.jamState.roomCode = null;
    this.setJamActiveDots(false);
    this.closeModal(this.modalJam);
    this.showToast('Jam session ended');
  }

  leaveJamSession() {
    this.notifyJamLeft();
    if (this.jamState.ws) {
      try { this.jamState.ws.close(); } catch(e){}
    }
    this.jamState.isGuest = false;
    this.jamState.roomCode = null;
    if (this.jamGuestDisconnected) this.jamGuestDisconnected.style.display = 'block';
    if (this.jamGuestConnected) this.jamGuestConnected.style.display = 'none';
    this.setJamActiveDots(false);
    this.closeModal(this.modalJam);
    this.showToast('Left Jam session');
  }

  // ================= OPTION D: ZERO-CONFIG WI-FI & LOCAL NETWORK =================

  initNetworkInfo() {
    this.btnOpenNet = document.getElementById('btn-open-network-info');
    this.modalNet = document.getElementById('modal-network-info');
    this.netQrImg = document.getElementById('network-qr-img');
    this.netMdnsUrl = document.getElementById('net-mdns-url');
    this.netIpUrl = document.getElementById('net-ip-url');
    this.btnCopyMdns = document.getElementById('btn-copy-mdns');
    this.btnCopyIp = document.getElementById('btn-copy-ip');
    this.btnDiscoverServer = document.getElementById('btn-discover-server');

    if (this.btnOpenNet) {
      this.btnOpenNet.addEventListener('click', () => {
        this.fetchAndShowNetworkInfo();
        this.openModal(this.modalNet);
      });
    }

    if (this.btnDiscoverServer) {
      this.btnDiscoverServer.addEventListener('click', () => {
        this.autoDiscoverServer(true);
      });
    }

    if (this.btnCopyMdns) {
      this.btnCopyMdns.addEventListener('click', () => {
        if (this.netMdnsUrl) {
          navigator.clipboard?.writeText(this.netMdnsUrl.innerText);
          this.showToast('Address copied: musiqora.local 📋');
        }
      });
    }

    if (this.btnCopyIp) {
      this.btnCopyIp.addEventListener('click', () => {
        if (this.netIpUrl) {
          navigator.clipboard?.writeText(this.netIpUrl.innerText);
          this.showToast('IP address copied 📋');
        }
      });
    }
  }

  async autoDiscoverServer(showToasts = false) {
    if (showToasts) this.showToast('Scanning Wi-Fi for Musiqora Server...');
    if (window.AndroidBridge && typeof window.AndroidBridge.discoverServer === 'function') {
      window.AndroidBridge.discoverServer();
      return;
    }

    const currentSaved = localStorage.getItem('musiqora_server_url') || '';
    const candidates = [
      currentSaved,
      window.location ? window.location.origin : '',
      'http://192.168.29.78:8080',
      'http://192.168.29.78:8080',
      'https://latitude-vote-visible-urge.trycloudflare.com',
      'http://musiqora.local:8080',
      'http://localhost:8080'
    ].filter(Boolean);

    for (const base of candidates) {
      const clean = base.replace(/\/+$/, '');
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 1200);
        const res = await fetch(`${clean}/api/ping`, { credentials: 'omit', signal: ctrl.signal });
        clearTimeout(tid);
        if (res.ok) {
          const data = await res.json();
          if (data && data.app === 'musiqora') {
            localStorage.setItem('musiqora_server_url', clean);
            if (showToasts) this.showToast(`Connected to server: ${clean}`);
            this.fetchAndShowNetworkInfo();
            return clean;
          }
        }
      } catch (err) {}
    }
  }

  async fetchAndShowNetworkInfo() {
    try {
      const apiBase = this.getServerBaseUrl();
      const res = await fetch(`${apiBase}/api/network/info`);
      if (!res.ok) throw new Error('Status ' + res.status);
      const data = await res.json();
      if (this.netMdnsUrl) this.netMdnsUrl.innerText = data.mDNS_url || 'http://musiqora.local:8080/';
      if (this.netIpUrl) this.netIpUrl.innerText = data.ip_url || `http://${data.local_ip}:8080/`;

      if (this.netQrImg) {
        const qrUrl = data.ip_url || `http://${data.local_ip}:8080/`;
        this.netQrImg.src = `${apiBase}/api/qr?text=${encodeURIComponent(qrUrl)}`;
      }
    } catch (e) {
      console.warn('Network info error:', e);
      this.autoDiscoverServer(false);
    }
  }
}

// Global server discovery handler for AndroidBridge callbacks
window.onServerUrlDiscovered = function(url) {
  if (!url) return;
  const clean = url.trim().replace(/\/+$/, '');
  localStorage.setItem('musiqora_server_url', clean);
  if (window.musicRooms) {
    window.musicRooms.activeServerUrl = clean;
  }
  console.log('[Musiqora Discovery] Discovered active backend:', clean);
  const appRef = window.app || window.player;
  if (appRef) {
    appRef.showToast(`Connected to server: ${clean}`);
    if (typeof appRef.fetchAndShowNetworkInfo === 'function') {
      appRef.fetchAndShowNetworkInfo();
    }
  }
};

// Server connection status from the Android app (MainActivity.notifyServerStatus):
//   'waking'      the cloud server is starting up (free plan sleeps when idle; up to ~1 min)
//   'online'      the server answers
//   'unreachable' the server could not be reached
window.musiqoraServerStatus = 'unknown';
window.onServerStatus = function(status) {
  const previous = window.musiqoraServerStatus;
  if (status === previous) return;
  window.musiqoraServerStatus = status;
  document.body.classList.toggle('server-waking', status === 'waking');
  document.body.classList.toggle('server-unreachable', status === 'unreachable');
  const appRef = window.app || window.player;
  if (!appRef || typeof appRef.showToast !== 'function') return;

  if (status === 'waking') {
    appRef.showToast('☁️ Connecting to the Musiqora server… after a break this can take up to a minute');
  } else if (status === 'unreachable') {
    // The browser's own 'offline' event already explains a lost connection.
    if (navigator.onLine) {
      appRef.showToast("⚠️ Can't reach the Musiqora server • Downloads still play • Retrying automatically");
    }
  } else if (status === 'online' && (previous === 'waking' || previous === 'unreachable')) {
    appRef.showToast('✅ Connected to the Musiqora server');
    // Reload home rows that may have failed while the server was asleep.
    try {
      if (!appRef.onlineFeaturedPlaylists || appRef.onlineFeaturedPlaylists.length === 0) {
        appRef.loadOnlineFeatured?.('tamil,hindi,english,telugu');
      }
      appRef.loadHomeRecommendations?.();
    } catch (e) {
      console.warn('Home refresh after reconnect failed', e);
    }
  }
};

// Initialize on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  new SpotifyApp();
});
