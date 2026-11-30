/**
 * Musiqora Recommendation Engine Module
 * Encapsulates DJ Harmonic Tempo/Vibe Matching, Discover Weekly, Release Radar,
 * and Offline Recommendation Pool Logic.
 */

(function(window) {
  'use strict';

  const RecommendationEngine = {
    /**
     * Infers acoustic mood and energy score (0.0 to 1.0)
     */
    inferTrackVibe(track) {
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
    },

    /**
     * Checks if a track is allowed (not hidden and artist not blacklisted)
     */
    isTrackAllowed(track, hiddenSongs, blacklistedArtists) {
      if (!track) return false;
      if (hiddenSongs && hiddenSongs.has(track.id)) return false;
      if (blacklistedArtists && blacklistedArtists.size > 0) {
        const artist = (track.artist || '').toLowerCase();
        for (const blocked of blacklistedArtists) {
          if (blocked && artist.includes(blocked.toLowerCase())) return false;
        }
      }
      return true;
    },

    /**
     * Sorts candidate tracks by minimal harmonic energy distance from reference vibe
     */
    sortHarmonicVibe(candidates, refVibe) {
      if (!candidates || candidates.length === 0) return [];
      const sorted = [...candidates];
      sorted.sort((a, b) => {
        const distA = Math.abs(this.inferTrackVibe(a).score - refVibe.score);
        const distB = Math.abs(this.inferTrackVibe(b).score - refVibe.score);
        return distA - distB;
      });
      return sorted;
    },

    /**
     * Calculates adaptive crossfade duration for DJ transition
     */
    getAdaptiveCrossfade(curVibe, nextVibe) {
      if (curVibe.class === 'mellow' && nextVibe.class === 'mellow') {
        return 4.0; // gentle acoustic blend
      } else if (curVibe.class === 'high' && nextVibe.class === 'high') {
        return 2.0; // tight punchy beat blend
      }
      return 3.0; // standard balanced crossfade
    },

    /**
     * Fetches Discover Weekly mixtape
     */
    async fetchDiscoverWeekly({ favoriteArtists = [], playedIds = [], blockedArtists = [], language = 'Tamil', limit = 30 }) {
      try {
        const baseUrl = (window.app && typeof window.app.getServerBaseUrl === 'function') ? window.app.getServerBaseUrl() : '';
        const res = await fetch(`${baseUrl}/api/online/discover-weekly`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            favorite_artists: favoriteArtists,
            played_song_ids: playedIds,
            blocked_artists: blockedArtists,
            language: language,
            limit: limit
          })
        });
        if (res.ok) {
          const data = await res.json();
          return data.tracks || [];
        }
      } catch (e) {
        console.warn('[RecoEngine] Discover Weekly fetch error', e);
      }
      return [];
    },

    /**
     * Fetches Release Radar new drops
     */
    async fetchReleaseRadar({ favoriteArtists = [], blockedArtists = [], language = 'Tamil', limit = 25 }) {
      try {
        const baseUrl = (window.app && typeof window.app.getServerBaseUrl === 'function') ? window.app.getServerBaseUrl() : '';
        const res = await fetch(`${baseUrl}/api/online/release-radar`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            favorite_artists: favoriteArtists,
            blocked_artists: blockedArtists,
            language: language,
            limit: limit
          })
        });
        if (res.ok) {
          const data = await res.json();
          return data.tracks || [];
        }
      } catch (e) {
        console.warn('[RecoEngine] Release Radar fetch error', e);
      }
      return [];
    }
  };

  window.RecommendationEngine = RecommendationEngine;
})(window);
