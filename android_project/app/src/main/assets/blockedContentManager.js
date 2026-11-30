/**
 * Musiqora Blocked Content Manager Module
 * Manages permanent artist blacklists, hidden songs, and their interactive settings UI.
 */

(function(window) {
  'use strict';

  class BlockedContentManager {
    constructor(appContext) {
      this.app = appContext;
      this.blacklistedArtists = new Set(JSON.parse(localStorage.getItem('musiqora_blacklisted_artists') || '[]'));
      this.hiddenSongs = new Set(JSON.parse(localStorage.getItem('musiqora_hidden_songs') || '[]'));
      this.hiddenSongsMeta = JSON.parse(localStorage.getItem('musiqora_hidden_songs_meta') || '{}');
    }

    isArtistBlocked(artistRaw) {
      if (!artistRaw || this.blacklistedArtists.size === 0) return false;
      const lower = artistRaw.toLowerCase();
      for (const blocked of this.blacklistedArtists) {
        if (blocked && lower.includes(blocked.toLowerCase())) return true;
      }
      return false;
    }

    isSongHidden(trackId) {
      return this.hiddenSongs.has(trackId);
    }

    blockArtist(artistRaw) {
      if (!artistRaw) return;
      const primary = artistRaw.split(',')[0].trim();
      if (!primary) return;

      this.blacklistedArtists.add(primary);
      this.save();

      // If active song is by this artist, auto-skip
      if (this.app.currentTrack && (this.app.currentTrack.artist || '').toLowerCase().includes(primary.toLowerCase())) {
        this.app.playNext(true);
      }

      // Filter out from current playlist
      if (this.app.currentPlaylistSongs) {
        this.app.currentPlaylistSongs = this.app.currentPlaylistSongs.filter(s =>
          !(s.artist || '').toLowerCase().includes(primary.toLowerCase())
        );
        this.app.renderPlaylistTracklist(this.app.currentPlaylistSongs);
      }

      this.app.renderDailyMixesShelf(true);
      this.app.renderSpotlightDiscovery(true);
      this.app.renderTimeContextShelf(true);
      this.renderUI();
      this.app.showToast(`🚫 Blocked "${primary}". They won't be recommended again.`);
    }

    unblockArtist(artist) {
      if (!artist) return;
      this.blacklistedArtists.delete(artist);
      if (this.app.sessionSkippedArtists) {
        this.app.sessionSkippedArtists.delete(artist);
      }
      this.save();

      this.app.renderDailyMixesShelf(true);
      this.app.renderSpotlightDiscovery(true);
      this.app.renderTimeContextShelf(true);
      this.renderUI();
      this.app.showToast(`✓ Unblocked "${artist}"`);
    }

    hideSong(track) {
      if (!track) return;
      const trackId = track.id;

      this.hiddenSongs.add(trackId);
      this.hiddenSongsMeta[trackId] = {
        title: track.title || 'Unknown Title',
        artist: track.artist || 'Unknown Artist',
        cover_url: track.cover_url || 'icon.png'
      };
      this.save();

      // If playing this song, auto-skip immediately
      if (this.app.currentTrack && this.app.currentTrack.id === trackId) {
        this.app.playNext(true);
      }

      if (this.app.currentPlaylistSongs) {
        this.app.currentPlaylistSongs = this.app.currentPlaylistSongs.filter(s => s.id !== trackId);
        this.app.renderPlaylistTracklist(this.app.currentPlaylistSongs);
      }

      this.renderUI();
      this.app.showToast(`⛔ Hidden "${track.title}". You won't hear this in mixes.`);
    }

    unhideSong(trackId) {
      if (!trackId) return;
      const meta = this.hiddenSongsMeta[trackId];
      const title = meta ? meta.title : 'Song';

      this.hiddenSongs.delete(trackId);
      delete this.hiddenSongsMeta[trackId];
      this.save();

      this.renderUI();
      this.app.showToast(`✓ Unhid "${title}"`);
    }

    clearAll() {
      const total = this.blacklistedArtists.size + this.hiddenSongs.size;
      if (total === 0) return;

      this.blacklistedArtists.clear();
      this.hiddenSongs.clear();
      this.hiddenSongsMeta = {};
      if (this.app.sessionSkippedArtists) {
        this.app.sessionSkippedArtists.clear();
      }
      this.save();

      this.app.renderDailyMixesShelf(true);
      this.app.renderSpotlightDiscovery(true);
      this.app.renderTimeContextShelf(true);
      this.renderUI();
      this.app.showToast(`Cleared all ${total} blocked restrictions`);
    }

    save() {
      try {
        localStorage.setItem('musiqora_blacklisted_artists', JSON.stringify([...this.blacklistedArtists]));
        localStorage.setItem('musiqora_hidden_songs', JSON.stringify([...this.hiddenSongs]));
        localStorage.setItem('musiqora_hidden_songs_meta', JSON.stringify(this.hiddenSongsMeta));
      } catch (e) {}

      // Keep app properties synchronized
      this.app.blacklistedArtists = this.blacklistedArtists;
      this.app.hiddenSongs = this.hiddenSongs;
      this.updateBadges();
    }

    updateBadges() {
      const total = this.blacklistedArtists.size + this.hiddenSongs.size;
      const badge = document.getElementById('blocked-items-badge');
      if (badge) badge.innerText = total.toString();

      const artistsCount = document.getElementById('blocked-artists-count');
      if (artistsCount) artistsCount.innerText = this.blacklistedArtists.size.toString();

      const songsCount = document.getElementById('hidden-songs-count');
      if (songsCount) songsCount.innerText = this.hiddenSongs.size.toString();
    }

    renderUI() {
      this.updateBadges();

      const artistsListEl = document.getElementById('blocked-artists-list');
      const songsListEl = document.getElementById('hidden-songs-list');

      if (artistsListEl) {
        if (this.blacklistedArtists.size === 0) {
          artistsListEl.innerHTML = `
            <div class="blocked-empty-state">
              ✨ No blocked artists. Choose "Don't play this artist" on any song to blacklist them here.
            </div>
          `;
        } else {
          artistsListEl.innerHTML = Array.from(this.blacklistedArtists).map(artist => `
            <div class="blocked-item-row" data-artist="${artist}">
              <div class="blocked-item-left">
                <div class="blocked-item-avatar">👤</div>
                <div class="blocked-item-text">
                  <div class="blocked-item-name">${artist}</div>
                  <div class="blocked-item-sub">Excluded from mixes & radio</div>
                </div>
              </div>
              <button class="blocked-action-btn btn-unblock-artist" data-artist="${artist}">Unblock</button>
            </div>
          `).join('');

          artistsListEl.querySelectorAll('.btn-unblock-artist').forEach(btn => {
            btn.addEventListener('click', (e) => {
              e.stopPropagation();
              const artist = btn.dataset.artist;
              this.app.triggerHaptic(25);
              this.unblockArtist(artist);
            });
          });
        }
      }

      if (songsListEl) {
        if (this.hiddenSongs.size === 0) {
          songsListEl.innerHTML = `
            <div class="blocked-empty-state">
              ✨ No hidden songs. Choose "I don't like this song" on any track to hide it from mixes.
            </div>
          `;
        } else {
          songsListEl.innerHTML = Array.from(this.hiddenSongs).map(id => {
            const meta = this.hiddenSongsMeta[id] || { title: 'Hidden Track', artist: 'Unknown Artist' };
            return `
              <div class="blocked-item-row" data-id="${id}">
                <div class="blocked-item-left">
                  <div class="blocked-item-avatar song">🎵</div>
                  <div class="blocked-item-text">
                    <div class="blocked-item-name">${meta.title}</div>
                    <div class="blocked-item-sub">${meta.artist}</div>
                  </div>
                </div>
                <button class="blocked-action-btn btn-unhide-song" data-id="${id}">Unhide</button>
              </div>
            `;
          }).join('');

          songsListEl.querySelectorAll('.btn-unhide-song').forEach(btn => {
            btn.addEventListener('click', (e) => {
              e.stopPropagation();
              const id = btn.dataset.id;
              this.app.triggerHaptic(25);
              this.unhideSong(id);
            });
          });
        }
      }
    }
  }

  window.BlockedContentManager = BlockedContentManager;
})(window);
