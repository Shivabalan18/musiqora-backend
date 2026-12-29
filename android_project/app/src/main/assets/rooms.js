/**
 * ============================================================================
 * FEATURE: ROOM INVITE – HIGH-PRECISION REAL-TIME SOCIAL MUSIC LISTENING
 * WITH SUB-50MS NTP CLOCK CALIBRATION & PHASE-LOCKED DRIFT CORRECTION
 * ============================================================================
 */

// Escapes text from the server or other room members before it goes into innerHTML.
// Everything users can type (names, titles, chat) must pass through this.
function roomEscapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

class MusicRoomManager {
  constructor(app) {
    this._app = app || null;
    this.activeRoom = null;
    this.clientId = this.getOrCreateClientId();
    this.userName = this.getUserDisplayName();
    this.userAvatar = this.getUserAvatar();
    this.ws = null;
    this.wsReconnectTimer = null;
    this.wsReconnectAttempts = 0;
    this.pingInterval = null;
    this.activeMoodFilter = 'all';

    // High-Precision NTP Clock Sync & Latency Calibration
    this.clockOffset = 0;             // server_time - client_time (seconds)
    this.rtt = 0;                     // Round-trip time (seconds)
    this.ntpSamples = [];
    this.ntpInterval = null;
    this.driftCheckInterval = null;
    this.isCalibrated = false;
    this.pendingPlayTimeout = null;

    // Canvas & Animation state
    this.floatingParticles = [];
    this.animFrameId = null;
    this.visualizerCanvas = null;
    this.visualizerCtx = null;
    this.reactionsCanvas = null;
    this.reactionsCtx = null;

    // Search state for in-room search drawer
    this.searchDebounceTimer = null;

    // Active Battle state
    this.activeBattle = null;
  }

  // Dynamic getter so this.app is never stale or undefined
  get app() {
    return this._app || window.app || window.player || null;
  }

  set app(val) {
    this._app = val;
  }

  // Secret token the server issues on create/join. It proves this device owns
  // its client ID, so other members cannot act as us (or as the host).
  getRoomToken(roomKey) {
    if (!roomKey) return '';
    try {
      const map = JSON.parse(localStorage.getItem('musiqora_room_tokens') || '{}');
      const k = String(roomKey).toUpperCase();
      return map[k] || map[k.replace(/^RM-/, '')] || map['RM-' + k.replace(/^RM-/, '')] || '';
    } catch (_) {
      return '';
    }
  }

  setRoomToken(room, token) {
    if (!room || !token) return;
    try {
      const map = JSON.parse(localStorage.getItem('musiqora_room_tokens') || '{}');
      if (room.id) map[String(room.id).toUpperCase()] = token;
      if (room.code) map[String(room.code).toUpperCase()] = token;
      localStorage.setItem('musiqora_room_tokens', JSON.stringify(map));
    } catch (_) { }
  }

  roomHeaders(roomKey) {
    const headers = { 'Content-Type': 'application/json' };
    const token = this.getRoomToken(roomKey || this.activeRoom?.id);
    if (token) headers['X-Room-Token'] = token;
    return headers;
  }

  getOrCreateClientId() {
    let id = localStorage.getItem('musiqora_room_client_id');
    if (!id) {
      id = 'usr_' + Math.random().toString(36).substring(2, 9);
      localStorage.setItem('musiqora_room_client_id', id);
    }
    return id;
  }

  getUserDisplayName() {
    try {
      const sess = JSON.parse(localStorage.getItem('musiqora_user_session') || '{}');
      if (sess && sess.username) return sess.username;
    } catch (e) { }
    let saved = localStorage.getItem('musiqora_room_user_name');
    if (!saved) {
      const adjectives = ['Electric', 'Cosmic', 'Midnight', 'Velvet', 'Cyber', 'Neon', 'Golden', 'Groovy'];
      const nouns = ['Panda', 'Falcon', 'Rider', 'Voyager', 'DJ', 'Melody', 'Vibe', 'Echo'];
      saved = adjectives[Math.floor(Math.random() * adjectives.length)] + ' ' + nouns[Math.floor(Math.random() * nouns.length)];
      localStorage.setItem('musiqora_room_user_name', saved);
    }
    return saved;
  }

  getUserAvatar() {
    const avatars = ['🎧', '🎵', '✨', '🔥', '💫', '💜', '⚡', '🌙', '🌸', '🚀'];
    let saved = localStorage.getItem('musiqora_room_avatar');
    if (!saved) {
      saved = avatars[Math.floor(Math.random() * avatars.length)];
      localStorage.setItem('musiqora_room_avatar', saved);
    }
    return saved;
  }

  init() {
    this.cacheDOMElements();
    this.bindEvents();
    this.checkUrlForRoomInvite();
    this.loadDiscovery();
  }

  cacheDOMElements() {
    this.viewRooms = document.getElementById('view-rooms');
    this.viewActiveRoom = document.getElementById('view-active-room');
    this.navTabRooms = document.getElementById('nav-tab-rooms');

    // Discovery Elements
    this.fastJoinInput = document.getElementById('fast-join-code-input');
    this.fastJoinBtn = document.getElementById('btn-fast-join-room');
    this.btnOpenCreateRoom = document.getElementById('btn-open-create-room');

    // Modals
    this.modalCreateRoom = document.getElementById('modal-create-room');
    this.modalRoomInvite = document.getElementById('modal-room-invite');
    this.modalRoomHistory = document.getElementById('modal-room-history');
    this.modalRoomSearch = document.getElementById('modal-room-song-search');
    this.modalRoomMoodPicker = document.getElementById('modal-room-mood-picker');
    this.modalRoomSongBattle = document.getElementById('modal-room-song-battle');

    // Active Room Elements
    this.roomTitleEl = document.getElementById('room-current-title');
    this.roomCodeEl = document.getElementById('room-current-code');
    this.roomPrivacyBadge = document.getElementById('room-privacy-badge');
    this.roomMoodBadge = document.getElementById('room-mood-badge');
    this.roomMemberCountEl = document.getElementById('room-member-count');
    this.roomMembersRow = document.getElementById('room-members-row');
    this.roomArtImg = document.getElementById('room-player-artwork');
    this.roomTrackTitle = document.getElementById('room-player-title');
    this.roomTrackArtist = document.getElementById('room-player-artist');
    this.roomProgressFill = document.getElementById('room-progress-fill');
    this.roomTimeElapsed = document.getElementById('room-time-elapsed');
    this.roomTimeTotal = document.getElementById('room-time-total');
    this.btnRoomPlayPause = document.getElementById('btn-room-play-pause');
    this.btnRoomPrev = document.getElementById('btn-room-prev');
    this.btnRoomNext = document.getElementById('btn-room-next');
    this.btnRoomLike = document.getElementById('btn-room-like');
    this.btnRoomQuickAdd = document.getElementById('btn-room-quick-add');
    this.btnRoomLeave = document.getElementById('btn-room-leave');
    this.btnRoomInvite = document.getElementById('btn-room-invite-friends');

    // Tabs inside Active Room
    this.tabBtnQueue = document.getElementById('room-tab-btn-queue');
    this.tabBtnChat = document.getElementById('room-tab-btn-chat');
    this.tabContentQueue = document.getElementById('room-tab-content-queue');
    this.tabContentChat = document.getElementById('room-tab-content-chat');
    this.roomQueueList = document.getElementById('room-queue-list');
    this.roomChatStream = document.getElementById('room-chat-stream');
    this.roomChatInput = document.getElementById('room-chat-input');
    this.btnRoomChatSend = document.getElementById('btn-room-chat-send');
    this.btnVoteSkip = document.getElementById('btn-room-vote-skip');
    this.voteSkipCountEl = document.getElementById('vote-skip-count-text');

    // Special Features
    this.btnMysteryDj = document.getElementById('btn-room-mystery-dj');
    this.btnSongBattle = document.getElementById('btn-room-song-battle');
    this.btnRoomMemories = document.getElementById('btn-room-save-memories');
    this.btnRoomHistory = document.getElementById('btn-room-history');
    this.roomBattleBanner = document.getElementById('room-battle-banner');
    this.btnSongBattle?.addEventListener('click', () => this.openBattlePicker());

    // Search input inside Search Drawer
    this.inputRoomSongSearch = document.getElementById('input-room-song-search');
    this.roomSongSearchResults = document.getElementById('room-song-search-results');

    // Canvases
    this.reactionsCanvas = document.getElementById('floating-reactions-canvas');
    if (this.reactionsCanvas) {
      this.reactionsCtx = this.reactionsCanvas.getContext('2d');
    }
    this.visualizerCanvas = document.getElementById('room-visualizer-canvas');
    if (this.visualizerCanvas) {
      this.visualizerCtx = this.visualizerCanvas.getContext('2d');
    }
  }

  bindEvents() {
    // Nav Tab switch
    if (this.navTabRooms) {
      this.navTabRooms.addEventListener('click', () => {
        if (this.app && typeof this.app.switchTab === 'function') {
          this.app.switchTab('rooms');
        }
      });
    }

    // Browsers may refuse to start a room's music until the listener taps something.
    // Outside a room this must not touch the player: it would fight the play button.
    const unlockEvents = ['click', 'touchstart', 'keydown'];
    const unlockRoomAudio = () => {
      const audio = this.app?.audio;
      if (!audio || !audio.paused || !this.activeRoom?.is_playing) return;
      Promise.resolve(audio.play()).then(() => {
        this.hideTuneInBanner();
        unlockEvents.forEach(ev => window.removeEventListener(ev, unlockRoomAudio, true));
      }).catch(() => { });
    };
    unlockEvents.forEach(ev => window.addEventListener(ev, unlockRoomAudio, true));

    // Auto-reconnect & re-align on mobile tab resume/wake
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.activeRoom) {
        // Leave a socket that is still connecting alone; replacing it restarts the handshake.
        if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
          this.setupWebSocket(this.activeRoom.id);
        } else {
          this.measureClockOffset();
        }
        setTimeout(() => {
          this.alignPlaybackDrift();
          this.updateRoomProgress();
        }, 350);
      }
    });

    // Network back (Wi-Fi <-> mobile data, tunnel, flight mode): reconnect at once with a fresh budget.
    window.addEventListener('online', () => {
      if (!this.activeRoom) return;
      this.wsReconnectAttempts = 0;
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
        clearTimeout(this.wsReconnectTimer);
        // Keep activeServerUrl: the room only exists on the server that created it.
        this.setupWebSocket(this.activeRoom.id);
      }
    });

    // Fast Join by Code
    if (this.fastJoinBtn && this.fastJoinInput) {
      const handleJoin = () => {
        unlockUserAudio();
        const code = this.fastJoinInput.value.trim();
        if (code) this.joinRoomByCode(code);
      };
      this.fastJoinBtn.addEventListener('click', handleJoin);
      this.fastJoinInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleJoin();
      });
    }

    // Open Create Room Modal
    if (this.btnOpenCreateRoom) {
      this.btnOpenCreateRoom.addEventListener('click', () => {
        this.openCreateRoomModal();
      });
    }

    // Submit Create Room Button
    const btnSubmitRoom = document.getElementById('btn-submit-create-room');
    if (btnSubmitRoom) {
      btnSubmitRoom.addEventListener('click', () => {
        this.submitCreateRoom();
      });
    }

    // Leave Room
    if (this.btnRoomLeave) {
      this.btnRoomLeave.addEventListener('click', () => {
        if (confirm('Leave this music room?')) {
          this.leaveRoom();
        }
      });
    }

    // Invite Friends
    if (this.btnRoomInvite) {
      this.btnRoomInvite.addEventListener('click', () => {
        this.openInviteModal();
      });
    }

    // Playback Controls
    if (this.btnRoomPlayPause) {
      this.btnRoomPlayPause.addEventListener('click', () => {
        this.toggleRoomPlayback();
      });
    }
    if (this.btnRoomPrev) {
      this.btnRoomPrev.addEventListener('click', () => {
        this.playPreviousTrack();
      });
    }
    if (this.btnRoomNext) {
      this.btnRoomNext.addEventListener('click', () => {
        this.voteSkip();
      });
    }
    if (this.btnVoteSkip) {
      this.btnVoteSkip.addEventListener('click', () => {
        this.voteSkip();
      });
    }
    if (this.btnRoomLike) {
      this.btnRoomLike.addEventListener('click', () => {
        this.toggleCurrentTrackLike();
      });
    }
    if (this.btnRoomQuickAdd) {
      this.btnRoomQuickAdd.addEventListener('click', () => {
        this.openRoomSearchModal();
      });
    }

    // Tabs inside Active Room
    if (this.tabBtnQueue && this.tabBtnChat) {
      this.tabBtnQueue.addEventListener('click', () => {
        this.tabBtnQueue.classList.add('active');
        this.tabBtnChat.classList.remove('active');
        this.tabContentQueue.classList.add('active');
        this.tabContentChat.classList.remove('active');
      });
      this.tabBtnChat.addEventListener('click', () => {
        this.tabBtnChat.classList.add('active');
        this.tabBtnQueue.classList.remove('active');
        this.tabContentChat.classList.add('active');
        this.tabContentQueue.classList.remove('active');
      });
    }

    // Chat Send
    if (this.btnRoomChatSend && this.roomChatInput) {
      const sendMsg = () => {
        const text = this.roomChatInput.value.trim();
        if (text) {
          this.sendChatMessage(text);
          this.roomChatInput.value = '';
        }
      };
      this.btnRoomChatSend.addEventListener('click', sendMsg);
      this.roomChatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') sendMsg();
      });
    }

    // Scrubber seek interaction (touch and click)
    const scrubberWrap = document.getElementById('room-progress-bar-wrap');
    if (scrubberWrap) {
      const handleSeek = (e) => {
        if (!this.canControlPlayback()) {
          this.app?.showToast?.('🎧 Only the Host or Active DJ can seek.');
          return;
        }
        const clientX = (e.touches && e.touches.length) ? e.touches[0].clientX : e.clientX;
        if (clientX === undefined) return;
        const rect = scrubberWrap.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const audio = this.app?.audio;
        let dur = (audio && audio.duration && isFinite(audio.duration) && audio.duration > 0) ? audio.duration : (this.app?.getActiveDuration?.() || 210);
        if (audio && dur > 0) {
          const targetSec = dur * pct;
          const posMs = Math.round(targetSec * 1000);
          try { audio.currentTime = targetSec; } catch (err) { }
          if (this.activeRoom) {
            this.activeRoom.position_ms = posMs;
          }
          this.updateRoomProgress();
          const serverTime = this.getServerTime();
          const scheduledStart = audio.paused ? serverTime : (serverTime + 0.12);
          this.sendPlaybackSync(posMs, !audio.paused, scheduledStart);
        }
      };

      scrubberWrap.addEventListener('click', handleSeek);
      scrubberWrap.addEventListener('touchstart', handleSeek, { passive: true });
    }

    // Hook audio element for real-time room progress updates
    const hookAudioEvents = () => {
      const audio = this.app?.audio;
      if (audio && !this._audioHooked) {
        this._audioHooked = true;
        ['timeupdate', 'loadedmetadata', 'durationchange', 'seeked', 'seeking'].forEach(ev => {
          audio.addEventListener(ev, () => {
            if (this.activeRoom) this.updateRoomProgress();
          });
        });
      }
    };
    hookAudioEvents();
    setTimeout(hookAudioEvents, 1000);
    setTimeout(hookAudioEvents, 2500);

    // In-Room Search Input live debounce
    if (this.inputRoomSongSearch) {
      this.inputRoomSongSearch.addEventListener('input', (e) => {
        const q = e.target.value.trim();
        clearTimeout(this.searchDebounceTimer);
        if (!q) {
          if (this.roomSongSearchResults) {
            this.roomSongSearchResults.innerHTML = '<div style="text-align: center; color: rgba(255,255,255,0.4); padding: 30px; font-size: 13px;">Type a song title or artist to search</div>';
          }
          return;
        }
        this.searchDebounceTimer = setTimeout(() => {
          this.executeRoomSongSearch(q);
        }, 320);
      });
    }
  }

  checkUrlForRoomInvite() {
    try {
      const params = new URLSearchParams(window.location.search);
      const roomCode = params.get('room') || params.get('jam') || params.get('invite');
      if (roomCode) {
        setTimeout(() => {
          this.showInvitation(roomCode);
        }, 300);
      }
    } catch (e) { }
  }

  /** Greets someone who opened an invite link. Their tap on Join also lets the browser play sound. */
  async showInvitation(code) {
    const clean = String(code || '').trim().toUpperCase().replace(/^#/, '');
    const sheet = document.getElementById('modal-room-welcome');
    if (!clean || !sheet) return;
    const bare = c => String(c || '').toUpperCase().replace(/^RM-/, '');
    if (this.activeRoom && bare(this.activeRoom.id) === bare(clean)) return;
    // Someone returning to a room they're already in needs no introduction
    if (!this.activeRoom && this.getRoomToken(clean)) {
      if (await this.joinRoomByCode(clean)) return;
    }

    const $ = id => document.getElementById(id);
    const visit = this.invitationVisit = (this.invitationVisit || 0) + 1;
    const current = () => visit === this.invitationVisit && sheet.classList.contains('open');
    const show = (state, title, detail) => {
      sheet.dataset.state = state;
      $('room-welcome-title').textContent = title;
      $('room-welcome-detail').textContent = detail;
    };
    $('btn-room-welcome-close').onclick = () => sheet.classList.remove('open');
    $('btn-room-welcome-retry').onclick = () => this.showInvitation(clean);
    $('btn-room-welcome-own').onclick = () => {
      sheet.classList.remove('open');
      this.openCreateRoomModal();
    };
    show('loading', "You're invited to listen together", 'Finding the room...');
    sheet.classList.add('open');

    // A sleeping server can take half a minute to wake up
    let match = null;
    const giveUp = Date.now() + 45000;
    while (current()) {
      match = await this.resolveRoomServer(clean);
      if (match?.room || this.roomMissing || Date.now() > giveUp) break;
      await new Promise(done => setTimeout(done, 1500));
    }
    if (!current()) return;
    if (!match?.room) {
      if (this.roomMissing) show('ended', 'This room has ended', 'Ask your friend for a new link, or start your own room.');
      else show('offline', "Couldn't reach the room", 'Check your internet connection, then try again.');
      return;
    }

    const room = match.room;
    const count = room.member_count || 0;
    show('ready', "You're invited to listen together",
      `Hosted by ${room.host_name}${count ? ` · ${count} listening` : ''}`);
    $('room-welcome-name').textContent = room.name;
    const track = room.current_track;
    $('room-welcome-song').hidden = !track?.title;
    if (track?.title) {
      $('room-welcome-song-title').textContent = track.title;
      $('room-welcome-song-artist').textContent = track.artist || '';
      const cover = $('room-welcome-cover');
      cover.onerror = () => { cover.hidden = true; };
      cover.hidden = !track.cover_url;
      if (track.cover_url) cover.src = track.cover_url;
    }

    let signedIn = false;
    try { signedIn = !!JSON.parse(localStorage.getItem('musiqora_user_session') || '{}')?.username; } catch (e) { }
    const nameInput = $('input-room-welcome-name');
    $('room-welcome-name-field').hidden = signedIn;
    nameInput.value = this.userName;

    const join = $('btn-room-welcome-join');
    join.onclick = async () => {
      const name = nameInput.value.trim().slice(0, 40);
      if (!signedIn && name) {
        this.userName = name;
        localStorage.setItem('musiqora_room_user_name', name);
      }
      join.disabled = true;
      join.textContent = 'Joining...';
      if (this.activeRoom) this.leaveRoom();
      const joined = await this.joinRoomByCode(clean, match);
      join.disabled = false;
      join.textContent = 'Join and listen';
      if (joined) sheet.classList.remove('open');
    };
  }

  // ================= 1. NTP TIME SYNCHRONIZATION =================
  measureClockOffset() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const t0 = Date.now() / 1000;
    this.ws.send(JSON.stringify({
      type: 'ntp_ping',
      t0: t0
    }));
  }

  handleNtpPong(msg) {
    const t3 = Date.now() / 1000;
    const t0 = msg.t0;
    const t1 = msg.t1;
    const t2 = msg.t2;

    const rtt = (t3 - t0) - (t2 - t1);
    const offset = ((t1 - t0) + (t2 - t3)) / 2;

    this.ntpSamples.push({ offset, rtt });
    if (this.ntpSamples.length > 8) this.ntpSamples.shift();

    // Use lowest-RTT median filter for highest precision
    const sorted = [...this.ntpSamples].sort((a, b) => a.rtt - b.rtt);
    const best = sorted.slice(0, Math.min(3, sorted.length));
    const avgOffset = best.reduce((sum, s) => sum + s.offset, 0) / best.length;

    this.clockOffset = avgOffset;
    this.rtt = best[0].rtt;
    this.isCalibrated = true;
  }

  getServerTime() {
    return (Date.now() / 1000) + this.clockOffset;
  }

  getExpectedAudioPosition(state) {
    if (!state || !state.current_track) return 0;
    if (!state.is_playing) {
      return (state.position_ms || 0) / 1000;
    }

    const currentServerTime = this.getServerTime();
    const serverTimestamp = state.server_timestamp || currentServerTime;
    const scheduledStart = state.scheduled_start || serverTimestamp;

    // If future scheduled, track has not begun moving yet
    if (currentServerTime < scheduledStart) {
      return (state.position_ms || 0) / 1000;
    }

    const elapsedPlayingSec = Math.max(0, currentServerTime - scheduledStart);
    return ((state.position_ms || 0) / 1000) + elapsedPlayingSec;
  }

  // Phase-Locked Loop (PLL) Audio Alignment Engine (runs periodically)
  alignPlaybackDrift() {
    if (!this.activeRoom || !this.activeRoom.is_playing) return;
    const audio = this.app?.audio;
    if (!audio || !audio.duration || audio.paused || audio.seeking || audio.readyState < 3) return;

    // 1. Host or Active DJ is the master clock: NEVER alter speed or seek on host!
    if (this.isMasterClock()) {
      if (audio.playbackRate !== 1.0) audio.playbackRate = 1.0;
      return;
    }

    const expectedSec = this.getExpectedAudioPosition(this.activeRoom);
    const curSec = audio.currentTime;
    const drift = curSec - expectedSec; // positive = ahead, negative = behind
    const absDrift = Math.abs(drift);

    // 2. Large gap only (> 1.5 seconds, e.g. user scrubbed or skipped): hard seek
    if (absDrift > 1.5) {
      try {
        audio.currentTime = expectedSec;
        audio.playbackRate = 1.0;
      } catch (e) { }
      return;
    }

    // 3. Seamless PLL micro-pitch adjustment (80ms to 1500ms):
    // Smoothly eliminates echo by gently warping speed (+3% / -3%)
    // Completely avoids audio clicks, pops, decoder flushes, and dropouts!
    if (absDrift > 0.08) {
      if (drift < 0) {
        // Behind: catch up gently by +3%
        audio.playbackRate = 1.03;
      } else {
        // Ahead: ease back gently by -3%
        audio.playbackRate = 0.97;
      }
    } else {
      // In tight sync (< 80ms): lock at standard 1.0x speed
      if (audio.playbackRate !== 1.0) {
        audio.playbackRate = 1.0;
      }
    }
  }

  schedulePlayAt(targetServerTime, startPosMs) {
    clearTimeout(this.pendingPlayTimeout);
    const audio = this.app?.audio;
    if (!audio) return;

    // Only set currentTime if audio is currently paused (initial start)
    if (typeof startPosMs === 'number' && audio.paused) {
      try {
        const targetSec = startPosMs / 1000;
        if (Math.abs(audio.currentTime - targetSec) > 0.25) {
          audio.currentTime = targetSec;
        }
      } catch (e) { }
    }

    const waitMs = Math.max(0, (targetServerTime - this.getServerTime()) * 1000);
    this.pendingPlayTimeout = setTimeout(() => {
      audio.play().then(() => this.hideTuneInBanner()).catch(err => this.showTuneInBanner(err));
      if (this.app) this.app.isPlaying = true;
      this.updatePlayPauseBtnIcon(true);
    }, waitMs);
  }

  // ================= 2. ROOM DISCOVERY =================
  async loadDiscovery() {
    const listEl = document.getElementById('rooms-public-list');
    if (!listEl) return;

    const escapeHtml = roomEscapeHtml;

    try {
      const baseUrl = await this.getFastestServerUrl().catch(() => 'https://musiqora-backend.onrender.com');
      const res = await fetch(`${baseUrl}/api/rooms/list`, { signal: AbortSignal.timeout(20000) });
      const data = await res.json();
      const rooms = Array.isArray(data?.rooms) ? data.rooms : [];
      const publicRooms = rooms
        .filter(r => r && r.privacy !== 'private')
        .sort((a, b) => (b.member_count || 0) - (a.member_count || 0) || (b.created_at || 0) - (a.created_at || 0))
        .slice(0, 6);

      if (!publicRooms.length) {
        listEl.innerHTML = '<div class="rooms-empty-card">No public rooms live right now — tap <strong>Start Hosting</strong> to go live!</div>';
        return;
      }

      listEl.innerHTML = publicRooms.map((room) => {
        const name = escapeHtml(room.name || 'Music Room');
        const host = escapeHtml(room.host_name || 'Host');
        const count = Number(room.member_count || 1);
        const trackTitle = room.current_track?.title ? escapeHtml(room.current_track.title) : '';
        const cover = room.current_track?.cover_url || room.cover_url || '';
        const mood = escapeHtml((room.mood || 'chill').toUpperCase());
        const code = escapeHtml(room.code || room.id || '');
        const sub = trackTitle
          ? `♪ ${trackTitle} · ${count} listening`
          : `Hosted by ${host} · ${mood} · ${count} online`;

        return `
          <div class="public-room-row" onclick="window.musicRooms?.joinRoomByCode?.('${code}')">
            <div class="public-room-thumb">
              ${cover ? `<img src="${escapeHtml(cover)}" alt="" loading="lazy">` : mood.slice(0, 2)}
            </div>
            <div class="public-room-info">
              <div class="public-room-name">${name}</div>
              <div class="public-room-meta">${sub}</div>
            </div>
            <span class="public-room-join-pill">Join</span>
          </div>
        `;
      }).join('');
    } catch (err) {
      listEl.innerHTML = '<div class="rooms-empty-card">Could not load live rooms. Tap <strong>Refresh</strong> to retry.</div>';
    }
  }

  // ================= 3. CREATE ROOM FLOW =================
  openCreateRoomModal(defaultMood = 'chill') {
    if (!this.modalCreateRoom) {
      this.modalCreateRoom = document.getElementById('modal-create-room');
    }
    if (!this.modalCreateRoom) return;
    this.modalCreateRoom.classList.add('open');
    // The form keeps what was chosen last time, so start clean: what is shown is what is created
    const privateBox = document.getElementById('chk-room-private');
    const passInput = document.getElementById('input-create-room-passcode');
    const passWrap = document.getElementById('room-passcode-wrap');
    if (privateBox) privateBox.checked = false;
    if (passInput) passInput.value = '';
    if (passWrap) passWrap.style.display = 'none';
    document.querySelectorAll('.room-type-btn').forEach(b => b.classList.toggle('selected', b.dataset.type === 'collaborative'));
    const initialMood = (typeof defaultMood === 'string' && defaultMood) ? defaultMood : 'chill';
    this.selectedMood = initialMood;
    this.selectedRoomType = 'collaborative';
    this.selectedPrivacy = 'public';

    document.querySelectorAll('.mood-select-pill').forEach(p => {
      p.classList.toggle('selected', p.dataset.mood === initialMood);
      p.onclick = () => {
        document.querySelectorAll('.mood-select-pill').forEach(el => el.classList.remove('selected'));
        p.classList.add('selected');
        this.selectedMood = p.dataset.mood;
      };
    });

    document.querySelectorAll('.room-type-btn').forEach(b => {
      b.onclick = () => {
        document.querySelectorAll('.room-type-btn').forEach(el => el.classList.remove('selected'));
        b.classList.add('selected');
        this.selectedRoomType = b.dataset.type;
      };
    });

    const chkPrivate = document.getElementById('chk-room-private');
    const passcodeWrap = document.getElementById('room-passcode-wrap');
    if (chkPrivate && passcodeWrap) {
      chkPrivate.onchange = () => {
        this.selectedPrivacy = chkPrivate.checked ? 'private' : 'public';
        passcodeWrap.style.display = chkPrivate.checked ? 'block' : 'none';
      };
    }

    const btnSubmit = document.getElementById('btn-submit-create-room');
    if (btnSubmit) {
      btnSubmit.onclick = () => this.submitCreateRoom();
    }
  }

  closeCreateRoomModal() {
    if (!this.modalCreateRoom) {
      this.modalCreateRoom = document.getElementById('modal-create-room');
    }
    if (this.modalCreateRoom) this.modalCreateRoom.classList.remove('open');
  }

  /** Asks the server for a new room, trying again if the network has changed. */
  async requestNewRoom(payload) {
    const doCreate = async (url) => {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(`${url}/api/rooms/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      clearTimeout(tid);
      return r;
    };

    let baseUrl = await this.getFastestServerUrl();
    let res;
    try {
      res = await doCreate(baseUrl);
    } catch (firstErr) {
      // Network switched (e.g. Wi-Fi -> 4G/5G): clear cached server and re-discover
      this.activeServerUrl = null;
      baseUrl = await this.getFastestServerUrl();
      res = await doCreate(baseUrl);
    }
    return { data: await res.json(), baseUrl };
  }

  /** One tap: opens a room only people with the link can find, then WhatsApp with the invite ready. */
  async inviteOnWhatsApp() {
    if (this.creatingInvite) return;
    if (this.activeRoom) {
      this.openWhatsApp(this.inviteText());
      return;
    }
    this.creatingInvite = true;
    const btn = document.getElementById('btn-whatsapp-room');
    if (btn) btn.disabled = true;
    // Browsers only allow a new tab during the tap itself, so open it now and fill it in later
    const tab = window.AndroidBridge ? null : window.open('', '_blank');
    try {
      const { data, baseUrl } = await this.requestNewRoom({
        name: `${this.userName}'s Music Room`,
        host_id: this.clientId,
        host_name: this.userName,
        host_avatar: this.userAvatar,
        privacy: 'private',
        mood: 'chill',
        room_type: 'collaborative',
        passcode: '',
        current_track: this.app?.currentTrack || null,
        is_playing: this.app?.isPlaying || false,
        position_ms: Math.round((this.app?.audio?.currentTime || 0) * 1000)
      });
      if (!data.success) throw new Error(data.detail || 'Could not create room');
      this.activeServerUrl = baseUrl;
      this.setRoomToken(data.room, data.member_token);
      this.enterRoom(data.room);
      this.openWhatsApp(this.inviteText(), tab);
    } catch (e) {
      tab?.close();
      console.error('WhatsApp invite error:', e);
      this.app?.showToast?.("Couldn't start the room. Check your connection and try again.");
    } finally {
      this.creatingInvite = false;
      if (btn) btn.disabled = false;
    }
  }

  inviteText() {
    const track = this.app?.currentTrack;
    const song = track?.title ? `I'm playing "${track.title}". ` : '';
    return `${song}Listen with me on Musiqora: ${this.inviteLink()}`;
  }

  openWhatsApp(text, tab = null) {
    const url = `https://wa.me/?text=${encodeURIComponent(text)}`;
    if (window.AndroidBridge) {
      window.location.href = url; // the app hands outside links to Android, which opens WhatsApp
      return;
    }
    const target = tab && !tab.closed ? tab : window.open('', '_blank');
    if (target) {
      target.opener = null;
      target.location.href = url;
    } else {
      this.openInviteModal(); // new tabs are blocked: the button there works with a fresh tap
    }
  }

  async submitCreateRoom() {
    const btnSubmit = document.getElementById('btn-submit-create-room');
    const origText = btnSubmit ? btnSubmit.innerText : 'Create & Start Listening';
    if (btnSubmit) {
      btnSubmit.disabled = true;
      btnSubmit.innerText = 'Creating room...';
    }

    const nameInput = document.getElementById('input-create-room-name');
    const passInput = document.getElementById('input-create-room-passcode');
    const roomName = nameInput ? nameInput.value.trim() : '';
    const passcode = passInput ? passInput.value.trim() : '';

    const currentTrack = this.app?.currentTrack || null;
    const isPlaying = this.app?.isPlaying || false;
    const posMs = Math.round((this.app?.audio?.currentTime || 0) * 1000);

    const payload = {
      name: roomName || `${this.userName}'s Music Room`,
      host_id: this.clientId,
      host_name: this.userName,
      host_avatar: this.userAvatar,
      privacy: this.selectedPrivacy || 'public',
      mood: this.selectedMood || 'chill',
      room_type: this.selectedRoomType || 'collaborative',
      passcode: passcode,
      current_track: currentTrack,
      is_playing: isPlaying,
      position_ms: posMs
    };

    try {
      const { data, baseUrl } = await this.requestNewRoom(payload);
      if (!data.success) {
        this.app?.showToast?.(data.detail || 'Could not create room');
        return;
      }

      this.activeServerUrl = baseUrl;
      this.setRoomToken(data.room, data.member_token);
      this.closeCreateRoomModal();
      this.enterRoom(data.room);
      this.app?.showToast?.(`🎉 Room "${data.room.name}" created!`);
    } catch (e) {
      console.error('Room creation error:', e);
      const msg = (e.name === 'AbortError') ? 'Request timed out. Check connection.' : e.message;
      this.app?.showToast?.('Error creating room: ' + msg);
    } finally {
      if (btnSubmit) {
        btnSubmit.disabled = false;
        btnSubmit.innerText = origText;
      }
    }
  }

  // ================= 3. JOINING & ENTERING ROOM =================
  getServerCandidates() {
    const list = [];
    const isAndroidApp = (typeof window !== 'undefined' && window.location && window.location.hostname === 'appassets.androidplatform.net') ||
                         (window.AndroidBridge && typeof window.AndroidBridge.isAndroid === 'function' && window.AndroidBridge.isAndroid());
    const isHttps = typeof window !== 'undefined' && window.location && window.location.protocol === 'https:' && !isAndroidApp;
    const add = (u) => {
      if (!u) return;
      const clean = u.trim().replace(/\/+$/, '');
      if (!clean || clean.includes('appassets.androidplatform.net')) return;
      // If browser page is on public HTTPS, skip insecure http: URLs to prevent Mixed Content blocking
      if (isHttps && clean.startsWith('http://') && !clean.includes('localhost') && !clean.includes('127.0.0.1')) {
        return;
      }
      if (!list.includes(clean)) {
        list.push(clean);
      }
    };

    if (this.activeServerUrl) add(this.activeServerUrl);
    if (typeof window !== 'undefined' && window.location && window.location.hostname) {
      const hn = window.location.hostname;
      if (hn !== 'appassets.androidplatform.net' && hn !== '') {
        add(window.location.origin);
      }
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.getServerUrl === 'function') {
      try { add(window.AndroidBridge.getServerUrl()); } catch (e) { }
    }
    try { add(localStorage.getItem('musiqora_server_url')); } catch (e) { }
    try { add(this.getServerBaseUrl()); } catch (e) { }
    try { add(localStorage.getItem('musiqora_public_tunnel_url')); } catch (e) { }
    add('https://musiqora-backend.onrender.com');
    if (!isHttps) {
      add('http://192.168.29.78:8080');
      add('http://localhost:8080');
    }

    return list;
  }

  async resolveRoomServer(code) {
    this.roomMissing = false;
    const candidates = this.getServerCandidates();
    const cleanCode = code.trim().toUpperCase().replace(/^#/, '');

    const pubUrl = (localStorage.getItem('musiqora_public_tunnel_url') || 'https://musiqora-backend.onrender.com').replace(/\/+$/, '');
    let mainSaysMissing = false;

    const promises = candidates.map(async (base) => {
      const ctrl = new AbortController();
      // A computer on the same Wi-Fi answers at once; do not hold everyone up waiting for one that is not there
      const atHome = base !== window.location.origin && /^http:\/\/(192\.168\.|10\.|localhost|127\.)/.test(base);
      const tid = setTimeout(() => ctrl.abort(), atHome ? 1500 : 5500);
      try {
        const res = await fetch(`${base}/api/rooms/${encodeURIComponent(cleanCode)}`, { signal: ctrl.signal });
        clearTimeout(tid);
        if (res.ok) {
          const data = await res.json();
          if (data && data.success && data.room) {
            return { baseUrl: base, room: data.room };
          }
        }
        if (res.status === 404 && (base === window.location.origin || base === pubUrl)) mainSaysMissing = true;
      } catch (err) {
        clearTimeout(tid);
      }
      throw new Error(`Room not found at ${base}`);
    });

    try {
      return await Promise.any(promises);
    } catch (allErr) {
      if (mainSaysMissing) {
        this.roomMissing = true;
        return null;
      }
      // Final fallback: try live public tunnel directly with generous 8s cellular timeout
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 8000);
        const res = await fetch(`${pubUrl}/api/rooms/${encodeURIComponent(cleanCode)}`, { signal: ctrl.signal });
        clearTimeout(tid);
        this.roomMissing = res.status === 404;
        if (res.ok) {
          const data = await res.json();
          if (data && data.success && data.room) {
            return { baseUrl: pubUrl, room: data.room };
          }
        }
      } catch (_) { }
      return null;
    }
  }

  async getFastestServerUrl() {
    if (this.activeServerUrl) return this.activeServerUrl;
    // In web browser (not Android asset origin), window.location.origin is already the active server!
    if (typeof window !== 'undefined' && window.location && window.location.hostname) {
      const hn = window.location.hostname;
      if (hn !== 'appassets.androidplatform.net' && hn !== '') {
        const origin = (hn === 'localhost' || hn === '127.0.0.1') ? '' : window.location.origin;
        this.activeServerUrl = origin;
        return origin;
      }
    }
    const candidates = this.getServerCandidates();
    if (candidates.length === 1) {
      this.activeServerUrl = candidates[0];
      return candidates[0];
    }
    const promises = candidates.map(async (base) => {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 2500);
      try {
        const res = await fetch(`${base}/api/ping`, { signal: ctrl.signal });
        clearTimeout(tid);
        if (res.ok) {
          try {
            const pdata = await res.clone().json();
            if (pdata && pdata.public_url) {
              localStorage.setItem('musiqora_public_tunnel_url', pdata.public_url);
            }
          } catch (_) { }
          return base;
        }
      } catch (err) {
        clearTimeout(tid);
      }
      throw new Error(`Ping failed for ${base}`);
    });

    try {
      const winner = await Promise.any(promises);
      this.activeServerUrl = winner;
      return winner;
    } catch (e) {
      return this.getServerBaseUrl();
    }
  }

  async joinRoomByCode(code, knownMatch = null) {
    if (!code) return;
    const cleanCode = code.trim().toUpperCase().replace(/^#/, '');
    if (!cleanCode) return;

    if (this.fastJoinBtn) {
      this.fastJoinBtn.disabled = true;
      this.fastJoinBtn.innerText = 'Joining...';
    }
    this.app?.showToast?.(`🔍 Connecting to room ${cleanCode}...`);

    try {
      const match = knownMatch || await this.resolveRoomServer(cleanCode);
      if (!match || match.baseUrl === null || match.baseUrl === undefined || !match.room) {
        this.app?.showToast?.(`❌ Room "${cleanCode}" not found or session ended.`);
        return;
      }

      this.activeServerUrl = match.baseUrl;
      const r = match.room;

      let passcode = '';
      if (r.has_passcode && r.host_id !== this.clientId) {
        passcode = prompt(`🔒 "${r.name}" is Private. Please enter the Room Passcode:`);
        if (passcode === null) return;
      }

      const jCtrl = new AbortController();
      const jTid = setTimeout(() => jCtrl.abort(), 8000);
      const joinRes = await fetch(`${this.activeServerUrl}/api/rooms/${encodeURIComponent(cleanCode)}/join`, {
        method: 'POST',
        headers: this.roomHeaders(r.id || cleanCode),
        body: JSON.stringify({
          user_id: this.clientId,
          user_name: this.userName,
          user_avatar: this.userAvatar,
          passcode: passcode
        }),
        signal: jCtrl.signal
      });
      clearTimeout(jTid);

      if (!joinRes.ok) {
        const err = await joinRes.json().catch(() => ({}));
        this.app?.showToast?.(err.detail || 'Could not join room');
        return;
      }

      const data = await joinRes.json();
      this.setRoomToken(data.room, data.member_token);
      if (this.fastJoinInput) this.fastJoinInput.value = '';
      this.enterRoom(data.room);
      this.app?.showToast?.(`🎧 Joined "${data.room.name}"!`);
      return true;
    } catch (e) {
      console.error('Room join error:', e);
      this.app?.showToast?.('Failed to connect to room: ' + e.message);
    } finally {
      if (this.fastJoinBtn) {
        this.fastJoinBtn.disabled = false;
        this.fastJoinBtn.innerText = 'Join';
      }
    }
  }

  enterRoom(roomData) {
    this.app?.resetSpeed?.();
    this.activeRoom = roomData;
    if (!this.viewActiveRoom) {
      this.viewActiveRoom = document.getElementById('view-active-room');
    }
    if (this.viewActiveRoom) {
      this.viewActiveRoom.classList.add('active');
    }

    // Hide overlapping mini-player and bottom navigation for full immersion
    const miniPlayer = document.getElementById('mini-player');
    if (miniPlayer) miniPlayer.style.display = 'none';
    const bottomNav = document.getElementById('bottom-nav');
    if (bottomNav) bottomNav.style.display = 'none';

    this.wsReconnectAttempts = 0;
    this.updateActiveRoomUI(roomData);
    this.setupWebSocket(roomData.id);
    this.startCanvasLoops();

    // Start periodic high-precision drift monitor (every 750ms)
    clearInterval(this.driftCheckInterval);
    this.driftCheckInterval = setInterval(() => {
      this.alignPlaybackDrift();
    }, 2000);

    // If room is playing audio, sync and play locally
    if (roomData.current_track) {
      this.syncPlaybackState(roomData, true);
    }
  }

  leaveRoom() {
    if (!this.activeRoom) return;
    const roomId = this.activeRoom.id;
    clearTimeout(this.wsReconnectTimer);

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    clearInterval(this.pingInterval);
    clearInterval(this.ntpInterval);
    clearInterval(this.driftCheckInterval);
    clearTimeout(this.pendingPlayTimeout);
    cancelAnimationFrame(this.animFrameId);

    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    fetch(`${baseUrl}/api/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: 'POST',
      headers: this.roomHeaders(roomId),
      body: JSON.stringify({ user_id: this.clientId })
    }).catch(() => { });

    this.activeRoom = null;
    this.showBattle(null);
    this.modalRoomSongBattle?.classList.remove('open');
    if (!this.viewActiveRoom) {
      this.viewActiveRoom = document.getElementById('view-active-room');
    }
    if (this.viewActiveRoom) {
      this.viewActiveRoom.classList.remove('active');
    }

    // Reset audio playbackRate back to standard 1.0x
    const audio = this.app?.audio;
    if (audio) audio.playbackRate = 1.0;

    // Restore mini player and navigation bar
    const miniPlayer = document.getElementById('mini-player');
    if (miniPlayer && this.app?.currentTrack) miniPlayer.style.display = '';
    const bottomNav = document.getElementById('bottom-nav');
    if (bottomNav) bottomNav.style.display = '';

    this.app?.showToast?.('Left music room.');
  }

  // ================= 4. REAL-TIME WEBSOCKET & SYNC =================
  setupWebSocket(roomId) {
    // Remember which server this room lives on (rooms are not shared between servers), so a
    // reconnect that picked another server can come back instead of reporting the room gone.
    if (this.activeServerUrl && (!this.roomHomeServer || this.roomHomeServer.roomId !== roomId)) {
      this.roomHomeServer = { roomId, url: this.activeServerUrl };
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    clearInterval(this.pingInterval);
    clearInterval(this.ntpInterval);
    clearInterval(this.httpFallbackInterval);

    let wsProto = 'ws:';
    let wsHost = '';

    if (this.activeServerUrl) {
      wsProto = this.activeServerUrl.startsWith('https') ? 'wss:' : 'ws:';
      wsHost = this.activeServerUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    } else if (typeof window !== 'undefined' && window.location && window.location.hostname) {
      const hn = window.location.hostname;
      if (hn !== 'appassets.androidplatform.net' && hn !== '') {
        wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        wsHost = window.location.host;
      }
    }

    if (!wsHost) {
      let baseUrl = this.getServerBaseUrl();
      if (!baseUrl || baseUrl.includes('appassets.androidplatform.net')) {
        baseUrl = 'https://musiqora-backend.onrender.com';
      }
      wsProto = baseUrl.startsWith('https') ? 'wss:' : 'ws:';
      wsHost = baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    }

    const wsUrl = `${wsProto}//${wsHost}/ws/room/${encodeURIComponent(roomId)}/${encodeURIComponent(this.clientId)}?token=${encodeURIComponent(this.getRoomToken(roomId))}`;

    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      this.ws.onopen = () => {
        this.wsReconnectAttempts = 0; // Reset on successful connect
        // 1. Initial burst NTP calibration: send 5 rapid sync pings to lock clock offset
        this.ntpSamples = [];
        for (let i = 0; i < 5; i++) {
          setTimeout(() => this.measureClockOffset(), i * 120);
        }

        // 2. Continuous NTP sync every 10 seconds to maintain sub-50ms accuracy
        this.ntpInterval = setInterval(() => {
          this.measureClockOffset();
        }, 10000);

        // 3. Heartbeat ping every 25 seconds to keep tunnel alive
        this.pingInterval = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };

      this.ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          this.handleWebSocketMessage(msg);
        } catch (pe) {
          console.error('Error handling room ws message:', pe);
        }
      };

      this.ws.onclose = (event) => {
        // A socket we replaced on purpose: its close must not schedule another reconnect,
        // which would close the new socket and loop.
        if (this.ws !== socket) return;
        clearInterval(this.pingInterval);
        clearInterval(this.ntpInterval);
        if (this.activeRoom && this.activeRoom.id === roomId && !navigator.onLine) {
          // No network: don't use up reconnect attempts; the 'online' listener reconnects.
          return;
        }
        if (this.activeRoom && this.activeRoom.id === roomId) {
          this.wsReconnectAttempts++;
          // Stop reconnecting after 15 attempts to prevent infinite loop
          if (this.wsReconnectAttempts > 15) {
            console.warn('WebSocket reconnect limit reached for room', roomId);
            this.app?.showToast?.('Lost connection to room. Please rejoin.');
            this.leaveRoom();
            return;
          }
          // Exponential backoff: 2s, 3s, 4s... capped at 10s
          const delay = Math.min(2000 + (this.wsReconnectAttempts * 1000), 10000);
          clearTimeout(this.wsReconnectTimer);
          this.wsReconnectTimer = setTimeout(async () => {
            // Re-resolve active server in case user switched between Wi-Fi and Mobile Data
            if (this.wsReconnectAttempts >= 2) {
              this.activeServerUrl = null;
              try { await this.getFastestServerUrl(); } catch (_) { }
            }
            this.setupWebSocket(roomId);
          }, delay);
        }
      };
    } catch (e) {
      console.warn('WebSocket connection error:', e);
    }
  }

  handleWebSocketMessage(msg) {
    if (!msg || !msg.type) return;

    switch (msg.type) {
      case 'error':
        console.error('Room WS error:', msg.message);
        if (msg.message && msg.message.includes('not found')) {
          const home = this.roomHomeServer;
          if (this.activeRoom && home && home.roomId === this.activeRoom.id && home.url !== this.activeServerUrl) {
            // We reconnected to a different server; the room is on its original one.
            this.activeServerUrl = home.url;
            this.setupWebSocket(this.activeRoom.id);
            break;
          }
          this.leaveRoom(); // also closes the room screen and stops reconnecting
          this.app?.showToast?.('Room no longer exists');
        }
        break;

      case 'ntp_pong':
        this.handleNtpPong(msg);
        break;

      case 'init_state':
        this.activeRoom = msg.room;
        this.updateActiveRoomUI(msg.room);
        if (msg.room && msg.room.current_track) {
          this.syncPlaybackState(msg.room, true);
        }
        break;

      case 'playback_synced':
        if (this.activeRoom) {
          this.activeRoom.current_track = msg.current_track || this.activeRoom.current_track;
          this.activeRoom.is_playing = msg.is_playing;
          this.activeRoom.position_ms = msg.position_ms;
          this.activeRoom.server_timestamp = msg.server_timestamp;
          this.activeRoom.scheduled_start = msg.scheduled_start;
          if (msg.queue) this.activeRoom.queue = msg.queue;
          if (msg.current_dj_id) this.activeRoom.current_dj_id = msg.current_dj_id;
        }
        this.updatePlayerCard(this.activeRoom);
        this.syncPlaybackState(msg, false);
        break;

      case 'member_joined':
      case 'member_left':
        if (this.activeRoom) {
          this.activeRoom.member_count = msg.member_count;
          if (msg.room) {
            const wasHost = this.clientId === this.activeRoom.host_id;
            // The host or DJ may have changed because the old one left
            for (const key of ['participants', 'host_id', 'host_name', 'host_avatar', 'current_dj_id',
              'current_dj_name', 'current_dj_avatar', 'dj_remaining_tracks']) {
              this.activeRoom[key] = msg.room[key];
            }
            if (!wasHost && this.clientId === this.activeRoom.host_id) {
              this.app?.showToast?.('👑 You are the host now');
              // The song ended while nobody was in charge: move on
              if (this.app?.audio?.ended) this.handleTrackEnded();
            }
          }
        }
        this.updateHeaderAndMembers(this.activeRoom);
        if (msg.system_message) {
          this.appendChatMessage(msg.system_message);
        }
        break;

      case 'queue_updated':
        if (this.activeRoom) {
          this.activeRoom.queue = msg.queue || [];
          if (msg.current_track) {
            if (msg.current_track.id !== this.activeRoom.current_track?.id) {
              // A new song started: count its position from now, not from the previous song.
              this.activeRoom.position_ms = 0;
              if (msg.server_timestamp) this.activeRoom.server_timestamp = msg.server_timestamp;
              if (msg.scheduled_start) this.activeRoom.scheduled_start = msg.scheduled_start;
            }
            this.activeRoom.current_track = msg.current_track;
          }
          this.activeRoom.is_playing = msg.is_playing ?? true;
        }
        this.renderQueueList(this.activeRoom?.queue || []);
        this.updatePlayerCard(this.activeRoom);
        if (msg.system_message) this.appendChatMessage(msg.system_message);

        if (this.activeRoom && this.activeRoom.current_track) {
          const isDiff = !this.app?.currentTrack || this.app.currentTrack.id !== this.activeRoom.current_track.id;
          this.syncPlaybackState(this.activeRoom, isDiff);
        }
        break;

      case 'track_skipped':
        if (this.activeRoom) {
          this.activeRoom.current_track = msg.current_track;
          this.activeRoom.queue = msg.queue || [];
          this.activeRoom.vote_skip_count = 0;
          // The new song starts at its beginning, not where the last one was
          this.activeRoom.position_ms = 0;
          this.activeRoom.is_playing = !!msg.current_track;
          this.activeRoom.server_timestamp = msg.server_timestamp || this.getServerTime();
          this.activeRoom.scheduled_start = msg.scheduled_start || this.activeRoom.server_timestamp;
        }
        this.updatePlayerCard(this.activeRoom);
        this.renderQueueList(this.activeRoom?.queue || []);
        if (msg.system_message) this.appendChatMessage(msg.system_message);
        if (msg.current_track) {
          this.syncPlaybackState(this.activeRoom, true);
        } else {
          // Queue is empty: stop local audio
          const audio = this.app?.audio;
          if (audio) {
            audio.pause();
            audio.playbackRate = 1.0;
          }
        }
        break;

      case 'vote_skip_updated':
        if (this.voteSkipCountEl) {
          this.voteSkipCountEl.innerText = `${msg.votes}/${msg.needed} votes to skip`;
        }
        break;

      case 'dj_changed':
      case 'mystery_dj_selected':
        if (this.activeRoom) {
          this.activeRoom.current_dj_id = msg.current_dj_id;
          this.activeRoom.current_dj_name = msg.current_dj_name;
          this.activeRoom.current_dj_avatar = msg.current_dj_avatar;
          this.activeRoom.dj_remaining_tracks = msg.dj_remaining_tracks || 0;
        }
        this.updateHeaderAndMembers(this.activeRoom);
        if (msg.system_message) this.appendChatMessage(msg.system_message);
        this.app?.showToast?.(`🎧 DJ changed to ${msg.current_dj_name}!`);
        break;

      case 'mood_changed':
        if (this.activeRoom) {
          this.activeRoom.mood = msg.mood;
        }
        this.applyRoomMoodTheme(msg.mood);
        if (msg.system_message) this.appendChatMessage(msg.system_message);
        break;

      case 'chat_message':
        this.appendChatMessage(msg.message);
        break;

      case 'reaction':
        this.spawnFloatingReaction(msg.emoji, msg.sender_name);
        break;

      case 'battle_voted':
        this.showBattle(msg.battle);
        break;

      case 'battle_ended':
        this.showBattle(msg.battle, msg.winner || 'none');
        break;

      case 'battle_started':
        this.showBattle(msg.battle);
        if (msg.system_message) this.appendChatMessage(msg.system_message);
        break;

    }
  }

  // ================= SONG BATTLE =================

  // Songs to choose from: the room's queue first, then what this person played lately.
  openBattlePicker() {
    if (!this.modalRoomSongBattle) return;
    if (this.activeBattle) {
      this.app?.showToast?.('A song battle is already running');
      return;
    }
    const playing = this.activeRoom?.current_track?.id;
    const seen = new Set([playing]);
    const songs = [...(this.activeRoom?.queue || []), ...(this.app?.recentlyPlayed || [])]
      .filter(t => t && t.id && !seen.has(t.id) && seen.add(t.id)).slice(0, 40);
    const esc = roomEscapeHtml;
    const list = document.getElementById('battle-picker-list');
    const start = document.getElementById('btn-battle-start');
    const picked = [];
    list.innerHTML = songs.length < 2
      ? '<div class="battle-picker-hint">Add at least two songs to the queue first.</div>'
      : songs.map((t, i) => `
        <button type="button" class="battle-pick" data-i="${i}" aria-pressed="false">
          <img src="${esc(t.cover_url || 'icon.png')}" alt="" onerror="this.onerror=null;this.src='icon.png'">
          <span class="battle-pick-meta"><b>${esc(t.title)}</b><span>${esc(t.artist || 'Unknown')}</span></span>
          <span class="battle-pick-mark"></span>
        </button>`).join('');
    const refresh = () => {
      list.querySelectorAll('.battle-pick').forEach(el => {
        const at = picked.indexOf(Number(el.dataset.i));
        el.setAttribute('aria-pressed', String(at !== -1));
        el.querySelector('.battle-pick-mark').textContent = at === -1 ? '' : 'AB'[at];
      });
      start.disabled = picked.length !== 2;
      start.textContent = picked.length === 2 ? 'Start battle' : `Pick ${2 - picked.length} song${picked.length ? '' : 's'}`;
    };
    list.querySelectorAll('.battle-pick').forEach(el => el.addEventListener('click', () => {
      const i = Number(el.dataset.i);
      const at = picked.indexOf(i);
      if (at !== -1) picked.splice(at, 1);
      else {
        if (picked.length === 2) picked.pop();
        picked.push(i);
      }
      refresh();
    }));
    start.onclick = async () => {
      start.disabled = true;
      const ok = await this.battleRequest('start', { caller_id: this.clientId, track_a: songs[picked[0]], track_b: songs[picked[1]] });
      if (ok) this.modalRoomSongBattle.classList.remove('open');
      else refresh();
    };
    refresh();
    this.modalRoomSongBattle.classList.add('open');
  }

  async battleRequest(action, body) {
    if (!this.activeRoom) return false;
    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    try {
      const res = await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/battle/${action}`, {
        method: 'POST', headers: this.roomHeaders(), body: JSON.stringify(body)
      });
      if (res.ok) return true;
      const err = await res.json().catch(() => ({}));
      this.app?.showToast?.(err.detail || 'The song battle request failed');
    } catch (e) {
      this.app?.showToast?.('Could not reach the room');
    }
    return false;
  }

  // Draws the battle for everyone in the room. winner: 'a', 'b' or 'none' once it's over.
  showBattle(battle, winner = null) {
    const box = this.roomBattleBanner;
    if (!box) return;
    clearInterval(this.battleTimer);
    clearTimeout(this.battleHideTimer);
    const left = () => Math.ceil(battle.created_at + battle.duration_seconds - this.getServerTime());
    if (!battle || !battle.track_a || !battle.track_b || (!winner && left() <= -5)) {
      this.activeBattle = null;
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    this.activeBattle = winner ? null : battle;
    const votes = { a: battle.votes_a || [], b: battle.votes_b || [] };
    const total = votes.a.length + votes.b.length;
    const esc = roomEscapeHtml;
    const side = (key) => {
      const track = battle[`track_${key}`];
      const pct = total ? Math.round(votes[key].length / total * 100) : 0;
      const mine = votes[key].includes(this.clientId);
      return `
        <button type="button" class="battle-track-choice ${mine ? 'voted' : ''} ${winner === key ? 'won' : ''}" data-choice="${key}" aria-pressed="${mine}" ${winner ? 'disabled' : ''}>
          <span class="battle-fill" style="transform: scaleX(${pct / 100})"></span>
          <img src="${esc(track.cover_url || 'icon.png')}" alt="" onerror="this.onerror=null;this.src='icon.png'">
          <span class="battle-choice-title">${esc(track.title)}</span>
          <span class="battle-choice-pct">${winner === key ? '🏆 ' : ''}${votes[key].length} vote${votes[key].length === 1 ? '' : 's'}</span>
        </button>`;
    };
    box.innerHTML = `
      <div class="battle-header-title"><span>Song battle</span><span class="battle-time"></span></div>
      <div class="battle-matchup-row">${side('a')}<span class="battle-vs">VS</span>${side('b')}</div>`;
    box.hidden = false;
    const time = box.querySelector('.battle-time');
    if (winner) {
      time.textContent = winner === 'none' ? 'No votes' : 'Plays next';
      this.battleHideTimer = setTimeout(() => this.showBattle(null), 6000);
      return;
    }
    const tick = () => {
      if (left() <= -5) return this.showBattle(null); // the result never arrived
      time.textContent = left() > 0 ? `${left()}s left` : 'Counting votes…';
    };
    tick();
    this.battleTimer = setInterval(tick, 500);
    box.querySelectorAll('[data-choice]').forEach(el => el.addEventListener('click', () => {
      this.battleRequest('vote', { user_id: this.clientId, choice: el.dataset.choice });
    }));
  }

  spawnFloatingReaction(emoji) {
    const stage = document.getElementById('floating-reactions-canvas')?.parentElement;
    if (!stage || !emoji) return;
    const el = document.createElement('div');
    el.className = 'floating-reaction-emoji';
    el.textContent = emoji;
    el.style.left = `${15 + Math.random() * 70}%`;
    stage.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }

  isMasterClock() {
    if (!this.activeRoom) return true;
    return this.clientId === this.activeRoom.host_id || this.clientId === this.activeRoom.current_dj_id;
  }

  canControlPlayback() {
    if (!this.activeRoom) return true;
    if (this.activeRoom.room_type === 'collaborative') return true;
    return this.clientId === this.activeRoom.host_id || this.clientId === this.activeRoom.current_dj_id;
  }

  syncPlaybackState(state, forceTrackReload = false) {
    const audio = this.app?.audio;
    if (!audio) return;
    const targetTrack = state.current_track;
    if (!targetTrack) return;

    const isCurrentTrackDifferent = !this.app?.currentTrack || this.app.currentTrack.id !== targetTrack.id;

    // 1. Resolve sanitized stream URL
    const streamBase = this.activeServerUrl || this.getServerBaseUrl();
    let streamUrl = targetTrack.stream_url || targetTrack.preview_url || '';
    if (!streamUrl || streamUrl.startsWith('blob:') || streamUrl.includes('/api/offline/') || streamUrl.includes('/api/resolve/audio')) {
      streamUrl = `${streamBase}/api/resolve/stream?title=${encodeURIComponent(targetTrack.title || '')}&artist=${encodeURIComponent(targetTrack.artist || '')}`;
    } else if (streamUrl.startsWith('/')) {
      streamUrl = `${streamBase}${streamUrl}`;
    } else if (streamUrl.includes('localhost:8080') || streamUrl.includes('127.0.0.1:8080')) {
      streamUrl = streamUrl.replace(/^https?:\/\/(localhost|127\.0\.0\.1):8080/, streamBase);
    } else if (streamUrl.includes('192.168.29.78:8080')) {
      streamUrl = streamUrl.replace('http://192.168.29.78:8080', streamBase);
    }

    const needsReload = isCurrentTrackDifferent || forceTrackReload || !audio.src || audio.src === '' || audio.src === window.location.href;

    if (needsReload) {
      if (this.app) {
        this.app.currentTrack = targetTrack;
        this.app.fetchLyrics?.(targetTrack);
        try {
          if (typeof this.app.updateTrackInfoUI === 'function') this.app.updateTrackInfoUI(targetTrack);
          if (typeof this.app.updateMediaSession === 'function') this.app.updateMediaSession(targetTrack);
          if (typeof this.app.updatePlayStateUI === 'function') this.app.updatePlayStateUI(state.is_playing);
        } catch (e) { }
      }
      if (window.AndroidBridge && typeof window.AndroidBridge.updatePlaybackState === 'function') {
        try {
          window.AndroidBridge.updatePlaybackState(!!state.is_playing, targetTrack.title || 'Room Song', targetTrack.artist || 'Musiqora Room', targetTrack.cover_url || '');
        } catch (e) { }
      }

      // Detach any previous metadata handler
      if (this._onLoadedMetaHandler) {
        audio.removeEventListener('loadedmetadata', this._onLoadedMetaHandler);
        audio.removeEventListener('canplay', this._onLoadedMetaHandler);
        this._onLoadedMetaHandler = null;
      }

      let started = false;
      this._onLoadedMetaHandler = () => {
        if (started || !this.activeRoom) return;
        started = true;
        if (this._onLoadedMetaHandler) {
          audio.removeEventListener('loadedmetadata', this._onLoadedMetaHandler);
          audio.removeEventListener('canplay', this._onLoadedMetaHandler);
        }

        this.updateRoomProgress();
        if (this.activeRoom.is_playing) {
          const expectedSec = this.getExpectedAudioPosition(this.activeRoom);
          try {
            if (expectedSec > 0 && Math.abs(audio.currentTime - expectedSec) > 0.08) {
              audio.currentTime = expectedSec;
            }
          } catch (e) { }
          const p = audio.play();
          if (p && typeof p.catch === 'function') {
            p.then(() => this.hideTuneInBanner()).catch(err => this.showTuneInBanner(err));
          }
          if (this.app) this.app.isPlaying = true;
          this.updatePlayPauseBtnIcon(true);
        }
      };

      audio.addEventListener('loadedmetadata', this._onLoadedMetaHandler, { once: true });
      audio.addEventListener('canplay', this._onLoadedMetaHandler, { once: true });

      // Safety timeout: if loadedmetadata or canplay is delayed/missed on mobile, trigger audio play
      setTimeout(() => {
        if (!started && this.activeRoom && this._onLoadedMetaHandler) {
          this._onLoadedMetaHandler();
        }
      }, 1800);

      audio.preload = 'auto';
      audio.src = streamUrl;
      audio.load();

      // If audio already has metadata cached, start right away!
      if (audio.readyState >= 1) {
        this._onLoadedMetaHandler();
        return;
      }

      // Return here so audio.load() can cleanly acquire metadata before play() is called.
      // This prevents the DOMException play() abort race condition on participants' devices!
      this.updatePlayPauseBtnIcon(state.is_playing);
      this.updateLikeButtonState(targetTrack);
      this.updateRoomProgress();
      return;
    }

    // 2. Synchronized playback positioning (stutter-free)
    if (state.is_playing) {
      const scheduledStart = state.scheduled_start || state.server_timestamp || this.getServerTime();
      const currentServerTime = this.getServerTime();

      if (currentServerTime < scheduledStart) {
        this.schedulePlayAt(scheduledStart, state.position_ms);
      } else {
        // If already playing smoothly, do NOT seek currentTime! Pitch engine handles alignment.
        if (audio.paused) {
          if (audio.readyState >= 1) {
            const expectedSec = this.getExpectedAudioPosition(state);
            try {
              audio.currentTime = expectedSec;
            } catch (e) { }
          }
          const p = audio.play();
          if (p && typeof p.catch === 'function') {
            p.then(() => this.hideTuneInBanner()).catch(err => this.showTuneInBanner(err));
          }
        }
        if (this.app) this.app.isPlaying = true;
      }
    } else {
      clearTimeout(this.pendingPlayTimeout);
      audio.pause();
      audio.playbackRate = 1.0;
      if (this.app) this.app.isPlaying = false;
      const targetSec = (state.position_ms || 0) / 1000;
      // Stutter-free pause: do NOT seek if already near the pause position!
      // Seeking while audio is pausing drops decoder buffers and causes audio pop/crack/breaking.
      if (Math.abs(audio.currentTime - targetSec) > 1.2) {
        try {
          audio.currentTime = targetSec;
        } catch (e) { }
      }
      this.hideTuneInBanner();
      this.updateRoomProgress();
    }

    if (this.app) {
      this.app.isPlaying = !!state.is_playing;
      try {
        if (typeof this.app.updatePlayStateUI === 'function') this.app.updatePlayStateUI(state.is_playing);
      } catch (e) { }
    }
    this.updatePlayPauseBtnIcon(state.is_playing);
    this.updateLikeButtonState(targetTrack);
    this.updateRoomProgress();
  }

  showTuneInBanner(err) {
    console.warn('Autoplay blocked or play caught:', err);
    let banner = document.getElementById('room-tune-in-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'room-tune-in-banner';
      banner.style.cssText = `
        position: fixed;
        bottom: 84px;
        left: 50%;
        transform: translateX(-50%);
        background: var(--accent-green);
        color: #fff;
        padding: 12px 24px;
        border-radius: 50px;
        font-size: 14px;
        font-weight: 700;
        cursor: pointer;
        z-index: 9999;
        box-shadow: 0 8px 30px rgba(0, 0, 0, 0.5);
        display: flex;
        align-items: center;
        gap: 10px;
      `;
      banner.innerHTML = `<span>▶️ Tap to Tune In (Listen Live)</span>`;
      banner.onclick = () => {
        const audio = this.app?.audio;
        if (audio && this.activeRoom) {
          audio.play().then(() => {
            this.hideTuneInBanner();
            this.syncPlaybackState(this.activeRoom, false);
          }).catch(() => { });
        }
      };
      document.body.appendChild(banner);
    }
    banner.style.display = 'flex';
  }

  hideTuneInBanner() {
    const banner = document.getElementById('room-tune-in-banner');
    if (banner) banner.style.display = 'none';
  }

  syncTrackFromPlayer(track) {
    if (!this.activeRoom || !track) return;
    this.activeRoom.current_track = track;
    this.activeRoom.is_playing = true;
    this.activeRoom.position_ms = 0;
    this.updatePlayerCard(this.activeRoom);
    this.sendPlaybackSync(0, true, this.getServerTime() + 0.18);
  }

  sendPlaybackSync(posMs = null, isPlaying = null, scheduledStart = null) {
    if (!this.activeRoom) return;
    const audio = this.app?.audio;
    const finalPosMs = typeof posMs === 'number' ? posMs : Math.round((audio?.currentTime || 0) * 1000);
    const finalIsPlaying = typeof isPlaying === 'boolean' ? isPlaying : (audio ? !audio.paused : false);
    const serverTime = this.getServerTime();
    const finalScheduled = typeof scheduledStart === 'number' ? scheduledStart : (finalIsPlaying ? (serverTime + 0.18) : serverTime);

    // Update activeRoom on caller immediately so local state stays in lockstep
    this.activeRoom.is_playing = finalIsPlaying;
    this.activeRoom.position_ms = finalPosMs;
    this.activeRoom.scheduled_start = finalScheduled;
    this.activeRoom.server_timestamp = serverTime;

    const payload = {
      caller_id: this.clientId,
      current_track: this.app?.currentTrack || this.activeRoom.current_track,
      is_playing: finalIsPlaying,
      position_ms: finalPosMs,
      scheduled_start: finalScheduled,
      queue: this.activeRoom.queue
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        type: 'sync_position',
        current_track: payload.current_track,
        position_ms: finalPosMs,
        is_playing: finalIsPlaying,
        scheduled_start: finalScheduled,
        queue: this.activeRoom.queue
      }));
    }

    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/sync`, {
      method: 'POST',
      headers: this.roomHeaders(),
      body: JSON.stringify(payload)
    }).catch(() => { });
  }

  toggleRoomPlayback() {
    if (!this.canControlPlayback()) {
      this.app?.showToast?.('🎧 Only the Host or Active DJ has playback control.');
      return;
    }
    const audio = this.app?.audio;
    if (!audio) return;

    const willPlay = audio.paused;

    if (willPlay && (!audio.src || audio.src === '' || audio.src === window.location.href)) {
      if (this.activeRoom?.current_track) {
        this.activeRoom.is_playing = true;
        this.syncPlaybackState(this.activeRoom, true);
        this.sendPlaybackSync(0, true);
        return;
      }
    }

    const curMs = Math.round((audio.currentTime || 0) * 1000);
    const serverTime = this.getServerTime();
    // Schedule synchronized start 180ms in the future so all devices hit play at the exact same millisecond
    const scheduledStart = willPlay ? (serverTime + 0.18) : serverTime;

    if (willPlay) {
      this.schedulePlayAt(scheduledStart, curMs);
    } else {
      clearTimeout(this.pendingPlayTimeout);
      audio.pause();
      audio.playbackRate = 1.0;
      if (this.app) this.app.isPlaying = false;
    }

    if (this.activeRoom) {
      this.activeRoom.is_playing = willPlay;
      this.activeRoom.position_ms = curMs;
      this.activeRoom.scheduled_start = scheduledStart;
      this.activeRoom.server_timestamp = serverTime;
    }

    this.sendPlaybackSync(curMs, willPlay, scheduledStart);
    this.updatePlayPauseBtnIcon(willPlay);
    if (this.app && typeof this.app.updatePlayStateUI === 'function') {
      this.app.updatePlayStateUI(willPlay);
    }
    this.updateRoomProgress();
  }

  // Called when audio finishes playing while in an active room
  handleTrackEnded(isUserInitiated = false) {
    if (!this.activeRoom) return;
    const isHostOrDj = (this.clientId === this.activeRoom.host_id) || (this.clientId === this.activeRoom.current_dj_id);
    if (isHostOrDj || (isUserInitiated && this.canControlPlayback())) {
      // Name the song that ended, so two phones reporting the same ending skip only once
      this.voteSkip(true, isUserInitiated ? null : this.app?.currentTrack?.id || this.activeRoom.current_track?.id);
    }
  }

  playPreviousTrack() {
    if (!this.canControlPlayback()) {
      this.app?.showToast?.('🎧 Only the Host or Active DJ can rewind.');
      return;
    }
    const audio = this.app?.audio;
    if (audio && audio.currentTime > 3.0) {
      audio.currentTime = 0;
      const serverTime = this.getServerTime();
      this.sendPlaybackSync(0, !audio.paused, serverTime + 0.12);
      this.app?.showToast?.('⏮️ Rewound to start.');
      return;
    }

    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/queue/prev`, {
      method: 'POST',
      headers: this.roomHeaders(),
      body: JSON.stringify({ caller_id: this.clientId })
    }).then(r => r.json()).then(data => {
      if (data.current_track) {
        this.app?.showToast?.(`⏮️ Replaying "${data.current_track.title}"`);
      }
    }).catch(() => { });
  }

  toggleCurrentTrackLike() {
    const track = this.activeRoom?.current_track || this.app?.currentTrack;
    if (!track) return;

    if (this.app && this.app.toggleLike) {
      this.app.toggleLike(track);
      this.updateLikeButtonState(track);
    } else {
      this.app?.showToast?.(`❤️ Liked "${track.title}"`);
    }
  }

  updateLikeButtonState(track) {
    if (!this.btnRoomLike) return;
    const isLiked = this.app?.likedSongs?.has?.(track?.id) ?? false;
    const svg = document.getElementById('room-like-icon');
    if (svg) {
      svg.setAttribute('fill', isLiked ? '#f43f5e' : 'none');
      svg.setAttribute('stroke', isLiked ? '#f43f5e' : 'currentColor');
    }
  }

  // ================= 5. ACTIVE ROOM UI UPDATES =================
  updateActiveRoomUI(room) {
    if (!room) return;
    this.applyRoomMoodTheme(room.mood);
    this.updateHeaderAndMembers(room);
    this.updatePlayerCard(room);
    this.renderQueueList(room.queue || []);
    this.renderChatMessages(room.chat_messages || []);
    this.showBattle(room.active_battle || null);
  }

  applyRoomMoodTheme(mood) {
    const validMoods = ['mood-chill', 'mood-party', 'mood-romantic', 'mood-focus', 'mood-sad'];
    if (this.viewActiveRoom) {
      validMoods.forEach(m => this.viewActiveRoom.classList.remove(m));
      this.viewActiveRoom.classList.add(`mood-${(mood || 'chill').toLowerCase()}`);
    }
    if (this.roomMoodBadge) {
      this.roomMoodBadge.innerHTML = `${this.getMoodEmoji(mood)} ${(mood || 'Chill').toUpperCase()} ▾`;
    }
  }

  updateHeaderAndMembers(room) {
    if (this.btnSongBattle) this.btnSongBattle.hidden = !this.canControlPlayback();
    if (this.roomTitleEl) this.roomTitleEl.innerText = room.name || 'Music Room';
    if (this.roomCodeEl) this.roomCodeEl.innerText = room.id || room.code;
    if (this.roomPrivacyBadge) {
      this.roomPrivacyBadge.innerText = room.privacy === 'private' ? '🔒 Private' : '🌐 Public';
    }
    if (this.roomMemberCountEl) {
      this.roomMemberCountEl.innerText = `${room.member_count || 1} online`;
    }

    if (this.roomMembersRow && room.participants) {
      const parts = Array.isArray(room.participants) ? room.participants : Object.values(room.participants);
      const esc = roomEscapeHtml;
      this.roomMembersRow.innerHTML = parts.map((p, idx) => {
        const isHost = p.id === room.host_id;
        const isDj = p.id === room.current_dj_id;
        const isYou = p.id === this.clientId;
        return `
          <div class="room-member-avatar-chip" title="${esc(p.name)}" data-member-index="${idx}">
            <div class="member-circle-wrap">
              <span>${esc(p.avatar || '🎧')}</span>
              ${isHost ? '<span class="member-role-badge" title="Host"><svg width="12" height="12" viewBox="0 0 24 24" fill="#ffc93c" aria-label="Host"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z"/></svg></span>' : ''}
            </div>
            <span>${esc(p.name)}${isYou ? ' (You)' : ''}</span>
            ${isDj ? '<span class="dj-active-indicator">DJ</span>' : ''}
          </div>
        `;
      }).join('');
      // Attach click handlers in JS instead of inline onclick strings, so a
      // member name containing quotes cannot break out into script.
      this.roomMembersRow.querySelectorAll('[data-member-index]').forEach((el) => {
        const p = parts[Number(el.dataset.memberIndex)];
        if (p) el.addEventListener('click', () => this.promptMemberAction(p.id, p.name));
      });
    }
  }

  promptMemberAction(memberId, memberName) {
    if (this.clientId !== this.activeRoom?.host_id) return;
    if (memberId === this.clientId) return;

    const action = confirm(`👑 Host Action:\nMake "${memberName}" the Active DJ?`);
    if (action) {
      this.makeGuestDJ(memberId);
    }
  }

  async makeGuestDJ(targetUserId) {
    if (!this.activeRoom) return;
    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    try {
      await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/control/dj`, {
        method: 'POST',
        headers: this.roomHeaders(),
        body: JSON.stringify({
          caller_id: this.clientId,
          target_id: targetUserId,
          duration_tracks: 0
        })
      });
    } catch (e) {
      alert('Could not update DJ: ' + e.message);
    }
  }

  updatePlayerCard(room) {
    const t = room?.current_track;
    if (t) {
      if (this.roomTrackTitle) this.roomTrackTitle.innerText = t.title || 'Untitled';
      if (this.roomTrackArtist) this.roomTrackArtist.innerText = t.artist || 'Unknown Artist';
      if (this.roomArtImg) this.roomArtImg.src = t.cover_url || 'icon.png';
      if (this.roomTimeTotal) {
        this.roomTimeTotal.innerText = t.duration || this.app?.formatTime?.(t.duration_seconds || 210) || '3:30';
      }
      this.updateLikeButtonState(t);
    } else {
      if (this.roomTrackTitle) this.roomTrackTitle.innerText = 'Queue is Empty';
      if (this.roomTrackArtist) this.roomTrackArtist.innerText = 'Tap "+ Add Song" below to start listening!';
      if (this.roomArtImg) this.roomArtImg.src = 'icon.png';
      if (this.roomTimeTotal) this.roomTimeTotal.innerText = '0:00';
    }
    this.updatePlayPauseBtnIcon(room?.is_playing);
    this.updateRoomProgress();
  }

  updatePlayPauseBtnIcon(isPlaying) {
    if (!this.btnRoomPlayPause) return;
    this.btnRoomPlayPause.innerHTML = isPlaying ? `
      <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor">
        <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>
      </svg>
    ` : `
      <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" style="margin-left: 3px;">
        <path d="M8 5v14l11-7z"/>
      </svg>
    `;
  }

  // ================= 6. SHARED QUEUE & VOTE TO SKIP =================
  renderQueueList(queue) {
    if (!this.roomQueueList) return;
    if (!queue || queue.length === 0) {
      this.roomQueueList.innerHTML = `
        <div style="padding: 30px; text-align: center; color: rgba(255,255,255,0.45); font-size: 13px;">
          No upcoming songs. Tap "+ Add Song" to queue music!
        </div>
      `;
      return;
    }

    const canReorder = this.canControlPlayback();

    const esc = roomEscapeHtml;
    this.roomQueueList.innerHTML = queue.map((t, idx) => {
      const addedBy = esc(t.added_by?.name || 'Member');
      const isMyTrack = t.added_by?.id === this.clientId;
      const canDelete = canReorder || isMyTrack;

      return `
        <div class="room-queue-item" data-index="${idx}">
          <img class="room-queue-thumb" src="${esc(t.cover_url || 'icon.png')}" onerror="this.src='icon.png'">
          <div class="room-queue-meta">
            <div class="room-queue-title">${esc(t.title)}</div>
            <div class="room-queue-sub">
              <span>${esc(t.artist || 'Unknown')}</span>
              <span>•</span>
              <span class="queue-added-by">added by ${addedBy}</span>
            </div>
          </div>
          <div class="room-queue-actions-row">
            ${canReorder && idx > 0 ? `<button class="btn-room-q-act" title="Move Up" onclick="window.musicRooms.reorderQueue(${idx}, ${idx - 1})"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z"/></svg></button>` : ''}
            ${canReorder && idx < queue.length - 1 ? `<button class="btn-room-q-act" title="Move Down" onclick="window.musicRooms.reorderQueue(${idx}, ${idx + 1})"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z"/></svg></button>` : ''}
            ${canDelete ? `<button class="btn-room-q-act btn-q-del" title="Remove" onclick="window.musicRooms.removeFromQueue(${idx})"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg></button>` : ''}
          </div>
        </div>
      `;
    }).join('');
  }

  async reorderQueue(fromIdx, toIdx) {
    if (!this.activeRoom) return;
    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    try {
      await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/queue/reorder`, {
        method: 'POST',
        headers: this.roomHeaders(),
        body: JSON.stringify({
          from_index: fromIdx,
          to_index: toIdx,
          caller_id: this.clientId
        })
      });
    } catch (e) {
      console.warn('Queue reorder failed:', e);
    }
  }

  async removeFromQueue(index) {
    if (!this.activeRoom) return;
    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    try {
      await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/queue/remove`, {
        method: 'POST',
        headers: this.roomHeaders(),
        body: JSON.stringify({
          index: index,
          caller_id: this.clientId
        })
      });
      this.app?.showToast?.('Removed from room queue');
    } catch (e) {
      console.warn('Queue remove failed:', e);
    }
  }

  async voteSkip(forcedHostSkip = false, endedTrackId = null) {
    if (!this.activeRoom) return;
    const isHost = forcedHostSkip || (this.clientId === this.activeRoom.host_id) || (this.clientId === this.activeRoom.current_dj_id);
    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();

    try {
      const res = await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/queue/vote-skip`, {
        method: 'POST',
        headers: this.roomHeaders(),
        body: JSON.stringify({
          user_id: this.clientId,
          is_host: isHost,
          track_id: endedTrackId || undefined
        })
      });
      const data = await res.json();
      if (endedTrackId) return; // an ordinary song change, nothing to announce
      if (data.skipped) {
        this.app?.showToast?.('⏭️ Track skipped!');
      } else {
        this.app?.showToast?.(`🗳️ Voted to skip (${data.votes} votes)`);
      }
    } catch (e) {
      console.warn('Vote skip error:', e);
    }
  }

  // ================= 7. IN-ROOM SEARCH & ADD TO QUEUE =================
  openRoomSearchModal() {
    if (!this.modalRoomSearch) return;
    this.modalRoomSearch.classList.add('open');
    if (this.inputRoomSongSearch) {
      this.inputRoomSongSearch.value = '';
      setTimeout(() => this.inputRoomSongSearch.focus(), 150);
    }
    this.quickSearchTag('Trending Hits');
  }

  quickSearchTag(tag) {
    if (this.inputRoomSongSearch) {
      this.inputRoomSongSearch.value = tag;
    }
    this.executeRoomSongSearch(tag);
  }

  async executeRoomSongSearch(query) {
    if (!query || !this.roomSongSearchResults) return;
    this.roomSongSearchResults.innerHTML = '<div style="text-align: center; color: rgba(255,255,255,0.5); padding: 25px;"><span class="pulse-dot"></span> Searching online & local catalog...</div>';

    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    try {
      // 1. Direct URL check (Spotify / YouTube link)
      const isUrl = /https?:\/\/(www\.)?(youtube\.com|youtu\.be|spotify\.com)/i.test(query);
      if (isUrl) {
        this.roomSongSearchResults.innerHTML = '<div style="text-align: center; color: rgba(255,255,255,0.7); padding: 25px;"><span class="pulse-dot"></span> Resolving stream from link...</div>';
        const resolveRes = await fetch(`${baseUrl}/api/resolve/audio?query=${encodeURIComponent(query)}`);
        const resolveData = await resolveRes.json();
        if (resolveData.found && resolveData.stream_url) {
          const urlTrack = {
            id: 'url_' + Math.random().toString(36).substring(2, 9),
            title: resolveData.title || 'Track from Link',
            artist: resolveData.artist || 'Web Stream',
            cover_url: resolveData.cover_url || 'icon.png',
            stream_url: resolveData.stream_url,
            duration: resolveData.duration || '3:30',
            duration_seconds: resolveData.duration_seconds || 210
          };
          this.cachedSearchTracks = [urlTrack];
          this.roomSongSearchResults.innerHTML = `
            <div class="room-search-item">
              <img class="room-search-thumb" src="${roomEscapeHtml(urlTrack.cover_url)}" onerror="this.src='icon.png'">
              <div class="room-search-meta">
                <div class="room-search-title">${roomEscapeHtml(urlTrack.title)}</div>
                <div class="room-search-artist">${roomEscapeHtml(urlTrack.artist)} • Direct Stream</div>
              </div>
              <button class="btn-room-q-add" onclick="window.musicRooms.addToRoomQueueFromSearch(0, this)">+ Queue</button>
            </div>
          `;
          return;
        }
      }

      // 2. Query /api/online/search/all (primary high-res catalog)
      let songs = [];
      try {
        const onlineRes = await fetch(`${baseUrl}/api/online/search/all?q=${encodeURIComponent(query)}&n=20`);
        if (onlineRes.ok) {
          const data = await onlineRes.json();
          songs = (data.songs && data.songs.length) ? data.songs : (data.yt_songs || []);
        }
      } catch (oe) { }

      // 3. Fallback to /api/search if online search returned empty
      if (!songs || songs.length === 0) {
        try {
          const localRes = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(query)}&n=20`);
          if (localRes.ok) {
            const lData = await localRes.json();
            songs = lData.songs || [];
          }
        } catch (le) { }
      }

      if (!songs || songs.length === 0) {
        this.roomSongSearchResults.innerHTML = '<div style="text-align: center; color: rgba(255,255,255,0.4); padding: 25px;">No songs found for that search. Try another title or artist.</div>';
        return;
      }

      this.cachedSearchTracks = songs;
      this.roomSongSearchResults.innerHTML = songs.map((s, idx) => {
        const dur = s.duration || (s.duration_seconds ? this.app?.formatTime?.(s.duration_seconds) : '') || '';
        return `
          <div class="room-search-item">
            <img class="room-search-thumb" src="${roomEscapeHtml(s.cover_url || 'icon.png')}" onerror="this.src='icon.png'">
            <div class="room-search-meta">
              <div class="room-search-title">${roomEscapeHtml(s.title)}</div>
              <div class="room-search-artist">${roomEscapeHtml(s.artist || 'Unknown')}${dur ? ` • ${roomEscapeHtml(dur)}` : ''}</div>
            </div>
            <button class="btn-room-q-add" onclick="window.musicRooms.addToRoomQueueFromSearch(${idx}, this)">+ Queue</button>
          </div>
        `;
      }).join('');
    } catch (e) {
      this.roomSongSearchResults.innerHTML = `<div style="text-align: center; color: #f43f5e; padding: 20px;">Search error: ${roomEscapeHtml(e.message)}</div>`;
    }
  }

  async addToRoomQueueFromSearch(trackOrIndex, btnEl) {
    const track = typeof trackOrIndex === 'number' ? (this.cachedSearchTracks && this.cachedSearchTracks[trackOrIndex]) : trackOrIndex;
    if (!track) return;
    await this.addToRoomQueue(track);
    if (btnEl) {
      btnEl.innerText = '✓ Added';
      btnEl.style.background = '#10b981';
      btnEl.style.color = '#fff';
      setTimeout(() => {
        btnEl.innerText = '+ Queue';
        btnEl.style.background = '';
        btnEl.style.color = '';
      }, 1800);
    }
  }

  promptAddSongToRoomQueue() {
    this.openRoomSearchModal();
  }

  async addToRoomQueue(track) {
    if (!this.activeRoom || !track) return;
    const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
    try {
      await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/queue/add`, {
        method: 'POST',
        headers: this.roomHeaders(),
        body: JSON.stringify({
          track: track,
          caller_id: this.clientId,
          added_by: {
            id: this.clientId,
            name: this.userName,
            avatar: this.userAvatar
          }
        })
      });
      this.app?.showToast?.(`🎶 Queued "${track.title}"!`);
    } catch (e) {
      alert('Could not add to queue: ' + e.message);
    }
  }

  // ================= 8. LIVE CHAT =================
  renderChatMessages(messages) {
    if (!this.roomChatStream) return;
    this.roomChatStream.innerHTML = '';
    (messages || []).forEach(m => this.appendChatMessage(m, false));
    this.roomChatStream.scrollTop = this.roomChatStream.scrollHeight;
  }

  appendChatMessage(msg, autoScroll = true) {
    if (!this.roomChatStream || !msg) return;

    const isSystem = msg.type === 'system' || msg.type === 'battle';
    const bubble = document.createElement('div');
    bubble.className = `chat-bubble ${isSystem ? 'system-msg' : ''}`;

    const dateStr = new Date((msg.timestamp || Date.now() / 1000) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const esc = roomEscapeHtml;
    let recCard = '';
    if (msg.type === 'recommendation' && msg.song) {
      recCard = `
        <div class="chat-recommendation-card">
          <img src="${esc(msg.song.cover_url || 'icon.png')}" style="width: 38px; height: 38px; border-radius: 8px;">
          <div style="flex:1; min-width: 0;">
            <div style="font-size: 12.5px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(msg.song.title)}</div>
            <div style="font-size: 11px; color: rgba(255,255,255,0.6);">${esc(msg.song.artist || '')}</div>
          </div>
          <button class="chat-rec-btn-add">+ Queue</button>
        </div>
      `;
    }

    bubble.innerHTML = `
      <div class="chat-author-avatar">${esc(msg.user_avatar || '🎧')}</div>
      <div class="chat-content-wrap">
        <div class="chat-header-row">
          <span class="chat-author-name">${esc(msg.user_name || 'Member')}</span>
          <span class="chat-time">${esc(dateStr)}</span>
        </div>
        <div class="chat-text">
          ${esc(isSystem ? String(msg.text || '').replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+\s*/u, '') : msg.text)}
          ${recCard}
        </div>
      </div>
    `;
    const recBtn = recCard ? bubble.querySelector('.chat-rec-btn-add') : null;
    if (recBtn) recBtn.addEventListener('click', () => this.addToRoomQueue(msg.song));

    this.roomChatStream.appendChild(bubble);
    if (autoScroll) {
      this.roomChatStream.scrollTop = this.roomChatStream.scrollHeight;
    }
  }

  async sendChatMessage(text) {
    if (!this.activeRoom || !text) return;
    const payload = {
      user_id: this.clientId,
      user_name: this.userName,
      user_avatar: this.userAvatar,
      text: text,
      type: 'message'
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ ...payload, type: 'chat', message_type: payload.type }));
    } else {
      const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
      fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/chat`, {
        method: 'POST',
        headers: this.roomHeaders(),
        body: JSON.stringify(payload)
      }).catch(() => { });
    }
  }

  recommendCurrentSongToRoom() {
    const trk = this.app?.currentTrack;
    if (!trk) {
      alert('Play a song first to recommend it to the room!');
      return;
    }
    const text = `💡 I recommend: "${trk.title}" by ${trk.artist}!`;

    const payload = {
      user_id: this.clientId,
      user_name: this.userName,
      user_avatar: this.userAvatar,
      text: text,
      type: 'recommendation',
      song: trk
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ ...payload, type: 'chat', message_type: payload.type }));
    } else {
      const baseUrl = this.activeServerUrl || this.getServerBaseUrl();
      fetch(`${baseUrl}/api/rooms/${encodeURIComponent(this.activeRoom.id)}/chat`, {
        method: 'POST',
        headers: this.roomHeaders(),
        body: JSON.stringify(payload)
      }).catch(() => { });
    }
    this.app?.showToast?.('💡 Shared recommendation in chat!');
  }

  startCanvasLoops() {
    cancelAnimationFrame(this.animFrameId);

    const updateLoop = () => {
      // 1. Audio Visualizer Canvas
      if (this.visualizerCanvas && this.visualizerCtx) {
        const vc = this.visualizerCanvas;
        const vctx = this.visualizerCtx;

        if (vc.width !== vc.clientWidth || vc.height !== vc.clientHeight) {
          vc.width = vc.clientWidth;
          vc.height = vc.clientHeight;
        }
        vctx.clearRect(0, 0, vc.width, vc.height);

        const isPlaying = this.activeRoom?.is_playing && this.app?.audio && !this.app.audio.paused;
        const barCount = 36;
        const barWidth = Math.max(2, vc.width / barCount - 2.5);
        const now = Date.now() / 150;

        for (let i = 0; i < barCount; i++) {
          let h = 4;
          if (isPlaying) {
            h = Math.sin(now + i * 0.35) * 16 + Math.cos(now * 0.8 + i * 0.2) * 12 + 20;
            h = Math.max(4, Math.min(vc.height - 4, h));
          }
          const x = i * (barWidth + 2.5);
          const y = (vc.height - h) / 2;

          vctx.fillStyle = i % 2 === 0 ? '#8b5cf6' : '#06b6d4';
          vctx.beginPath();
          if (typeof vctx.roundRect === 'function') {
            vctx.roundRect(x, y, barWidth, h, 2);
          } else {
            vctx.rect(x, y, barWidth, h);
          }
          vctx.fill();
        }
      }

      // 3. Scrubber & completion time bar tick (runs continuously whether playing or paused)
      this.updateRoomProgress();

      this.animFrameId = requestAnimationFrame(updateLoop);
    };

    this.animFrameId = requestAnimationFrame(updateLoop);
  }

  // The line being sung and the one after it, for songs with timed lyrics.
  updateRoomLyrics(seconds) {
    const box = document.getElementById('room-lyrics');
    if (!box) return;
    const lines = this.app?.hasSyncedLyrics ? this.app.lyricsLines : [];
    box.hidden = lines.length === 0;
    if (box.hidden) return;
    let i = -1;
    while (i + 1 < lines.length && lines[i + 1].time <= seconds) i++;
    const text = (line) => line ? (this.app.isRomanScriptActive ? this.app.transliterateToRoman(line.text) : line.text) || '♪' : '';
    const show = (id, value) => {
      const el = document.getElementById(id);
      if (el.textContent !== value) el.textContent = value;
    };
    show('room-lyric-now', i < 0 ? '♪' : text(lines[i]));
    show('room-lyric-next', text(lines[i + 1]));
  }

  updateRoomProgress() {
    const audio = this.app?.audio;
    if (!this.activeRoom || !audio) return;

    const cur = audio.currentTime || 0;
    this.updateRoomLyrics(cur);
    let dur = 0;
    if (audio.duration && !isNaN(audio.duration) && isFinite(audio.duration) && audio.duration > 0) {
      dur = audio.duration;
    } else if (this.app && typeof this.app.getActiveDuration === 'function') {
      dur = this.app.getActiveDuration();
    } else if (this.activeRoom.current_track) {
      dur = this.app?.getTrackDurationSeconds?.(this.activeRoom.current_track) || this.activeRoom.current_track.duration_seconds || 0;
    }

    if (!dur || dur <= 0) {
      const durStr = this.activeRoom.current_track?.duration;
      if (durStr && typeof durStr === 'string' && durStr.includes(':')) {
        const parts = durStr.split(':').map(p => parseInt(p, 10));
        if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
          dur = parts[0] * 60 + parts[1];
        }
      }
    }

    if (!dur || dur <= 0) dur = 210;

    const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
    if (this.roomProgressFill) {
      this.roomProgressFill.style.width = `${pct}%`;
    }
    if (this.roomTimeElapsed) {
      this.roomTimeElapsed.innerText = this.app?.formatTime?.(cur) || this.formatDuration(cur);
    }
    if (this.roomTimeTotal) {
      this.roomTimeTotal.innerText = this.app?.formatTime?.(dur) || this.formatDuration(dur);
    }
  }

  formatDuration(seconds) {
    if (!seconds || isNaN(seconds) || seconds < 0) return '0:00';
    const total = Math.round(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  // ================= 10. INVITE FRIENDS MODAL & CLIPBOARD =================
  inviteLink() {
    let inviteOrigin = window.location.origin;
    if (inviteOrigin && !inviteOrigin.includes('localhost') && !inviteOrigin.includes('127.0.0.1') && !inviteOrigin.includes('appassets.androidplatform.net') && !inviteOrigin.includes('192.168.')) {
      // Current origin is public cloud URL
    } else {
      inviteOrigin = localStorage.getItem('musiqora_public_tunnel_url') || 'https://musiqora-backend.onrender.com';
    }
    // /r/ links open the Android app when it's installed, and the website otherwise
    return `${inviteOrigin}/r/${encodeURIComponent(this.activeRoom.id)}`;
  }

  openInviteModal() {
    if (!this.activeRoom || !this.modalRoomInvite) return;
    this.modalRoomInvite.classList.add('open');

    const codeEl = document.getElementById('invite-modal-room-code');
    const linkEl = document.getElementById('invite-modal-room-link');
    const qrContainer = document.getElementById('invite-modal-qr-container');

    const fullUrl = this.inviteLink();
    if (codeEl) codeEl.innerText = this.activeRoom.id || this.activeRoom.code;
    if (linkEl) linkEl.value = fullUrl;

    if (qrContainer && window.QRCode) {
      qrContainer.innerHTML = '';
      try {
        new QRCode(qrContainer, {
          text: fullUrl,
          width: 170,
          height: 170,
          colorDark: '#0a0714',
          colorLight: '#ffffff',
          correctLevel: QRCode.CorrectLevel.M
        });
      } catch (e) { }
    }

    const btnCopyCode = document.getElementById('btn-copy-invite-code');
    if (btnCopyCode) {
      btnCopyCode.onclick = () => this.copyRoomCode();
    }

    const btnCopyLink = document.getElementById('btn-copy-invite-link');
    if (btnCopyLink) {
      btnCopyLink.onclick = () => this.copyToClipboard(fullUrl, '🔗 Copied Room Invite link!');
    }
  }

  copyRoomCode() {
    const code = this.activeRoom?.code || this.activeRoom?.id || '';
    if (code) {
      this.copyToClipboard(code, `📋 Copied Room Code "${code}"!`);
    }
  }

  copyToClipboard(text, successMsg) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        this.app?.showToast?.(successMsg);
      }).catch(() => {
        this.fallbackCopy(text, successMsg);
      });
    } else {
      this.fallbackCopy(text, successMsg);
    }
  }

  fallbackCopy(text, successMsg) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      this.app?.showToast?.(successMsg);
    } catch (e) {
      prompt('Copy this link/code manually:', text);
    }
  }

  getServerBaseUrl() {
    // 1. If running in a web browser context on a valid hostname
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
    // 3. User configured custom server URL in localStorage
    try {
      const customUrl = localStorage.getItem('musiqora_server_url');
      if (customUrl && customUrl.trim()) {
        return customUrl.trim().replace(/\/+$/, '');
      }
    } catch (e) { }
    // 4. Delegate to player app
    if (this.app && typeof this.app.getServerBaseUrl === 'function') {
      const appBase = this.app.getServerBaseUrl();
      if (appBase && !appBase.includes('appassets.androidplatform.net')) {
        return appBase.replace(/\/+$/, '');
      }
    }
    // 5. Fallback LAN IP or Cloud Tunnel
    return 'https://musiqora-backend.onrender.com';
  }

  getMoodEmoji(mood) {
    const map = {
      chill: '🌙',
      party: '🎉',
      romantic: '💖',
      focus: '🧠',
      sad: '🌧️',
      custom: '✨'
    };
    return map[(mood || '').toLowerCase()] || '🎵';
  }
}

// Global initialization
if (typeof window !== 'undefined') {
  window.musicRooms = new MusicRoomManager(window.app || window.player);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => window.musicRooms.init());
  } else {
    window.musicRooms.init();
  }
}
