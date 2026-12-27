# Musiqora 🎵

> **Next-Generation High-Fidelity Music Streaming Platform & Native Android Experience**  
> *A feature-complete, Spotify-inspired audio streaming ecosystem featuring 320 kbps streaming, real-time synced lyrics, a system-wide Dynamic Floating Island overlay, an Android Home Screen Widget, a 5-band studio equalizer, and an offline download engine.*

---

## 🌟 Overview

**Musiqora** is a hybrid music streaming application designed to offer a premium, subscription-free audio experience rivaling Spotify. It combines a **Python FastAPI** streaming backend, a **Vanilla HTML5/CSS3/JavaScript** progressive web application, and a **Native Android (Java/ExoPlayer/WebView)** application package.

---

## 🚀 Key Features

### 🎧 High-Fidelity Audio & Streaming
- **320 kbps HD Audio**: Seamless playback powered by high-bitrate streaming endpoints and universal fallback resolution.
- **Dynamic Spotify Shortcuts (6-Card Grid)**:
  - **Liked Songs Anchor**: Pinned in slot 1 with Spotify's signature purple gradient and white heart badge.
  - **Recency + Frequency Hybrid Ranking**: Sorts playlists and albums by combining recency timestamps with repeat play bonuses (`Score = lastPlayed + (playCount × 24h)`).
  - **Adaptive 2-Line Box Clamping**: Displays full playlist titles without harsh truncations on narrow mobile screens.
  - **Instant One-Tap Playback**: Floating play button on shortcuts starts immediate music playback.
- **Offline Download Manager**: Download tracks with embedded metadata, ID3 tags, and high-resolution album artwork for offline listening.

### 👨‍👩‍👧‍👦 Musiqora Family & Home Network Suite
- **⚡ Local Wi-Fi Jam Session (Option A)**:
  - **Living Room Host Screen**: Displays a 4-digit PIN (e.g. `8560`), QR code, and real-time participant bubbles.
  - **Collaborative Shared Queue**: Anyone on the home Wi-Fi can search and add songs with attribution tags (*e.g., "Added by Mom"*).
  - **Democratic Vote to Skip**: Automatic track skip when 50%+ of participants vote skip.
  - **Live Floating Reactions**: Animated emojis (`❤️`, `🔥`, `🎉`, `👏`, `😂`) that float across the host screen via WebSockets.
- **👤 Family Multi-Profile Switcher (Option B)**:
  - Netflix-style 1-tap profile switcher on the home header:
    - 🎧 **Shiva** (Admin / Modern Indie & Hip-Hop)
    - 🌸 **Mom** (Melodies & 80s/90s Classics)
    - 👔 **Dad** (Ilaiyaraaja, SPB, Retro Oldies)
    - 🧒 **Kids** (Soundtracks & Pop with automatic **🛡️ Clean Mode Filter**)
    - 🏠 **Living Room** (Shared TV / Soundbar)
  - Isolated Liked Songs, Listening History, and Interest Recommendations per profile.
- **🚗 Family Blend & Collaborative Playlists (Option C)**:
  - **Family Road Trip Mix**: High-energy sing-alongs blended from everyone's tastes.
  - **Dinner Chill Blend**: Soothing acoustic and instrumental melodies.
  - **Sunday Morning Relax**: Devotional and morning flute music.
- **📶 Zero-Config Wi-Fi (`musiqora.local`) & Bedtime Sleep Timer (Option D)**:
  - **mDNS / Bonjour Broadcast**: Server automatically broadcasts `http://musiqora.local:8080/` on the home Wi-Fi—no need to type IP addresses.
  - **Bedtime Sleep Timer**: 5m, 15m, 30m, 45m, 60m, or end of track with **45-second linear volume fade-out** so audio fades gently to silence.

### 🏝️ System-Wide Floating Island (Android Overlay)
- **Live Elapsed Playback Ticker**: Displays live minutes and seconds synchronized with native `SystemClock.elapsedRealtime()`.
- **Mini Scrubber & Controls**: Real-time progress bar, play/pause toggles, next/previous track triggers, and expand/collapse animations.
- **True System Overlay**: Floats on top of all other Android apps using `SYSTEM_ALERT_WINDOW` and foreground playback services.

### 🎛️ Studio Audio Engine
- **5-Band Equalizer**: Web Audio API-driven 5-band EQ (60 Hz, 230 Hz, 910 Hz, 3.6 kHz, 14 kHz) with presets (Bass Boost, Vocal Pop, Rock, Electronic, Flat).
- **Sleep Timer**: Auto-fade-out audio stop timer (15m, 30m, 45m, 60m, or end of song).
- **Haptic Feedback**: Micro-vibrations across play/pause, scrubbing, liking, and navigation actions.

### 📝 Real-Time Synced Lyrics
- **Karaoke-Style Scrolling**: Displays synchronized LRC lyrics that highlight line-by-line in real time as the song plays.
- **Offline Lyrics Caching**: Lyrics are cached locally for downloaded tracks.

### 🔎 Language-Aware Search
- The search language chip defaults to the first language in the user's taste preferences; changing preferences or switching family profiles updates the chip.
- Online and offline song results use the selected language, while autocomplete song suggestions respect the same preference.

### 🧠 Smart Recommendations & Spotify Daily Mixes
- **📅 "Discover Weekly" & "Release Radar" Shelves**:
  - **Discover Weekly**: 30 fresh tracks refreshed every Monday, filtering out previously listened tracks while matching user taste profile and language preferences.
  - **Release Radar**: Automatically pulls the newest singles, EPs, and drops from the user's followed and favorite artists.
- **🚫 Explicit "Don't Recommend This Artist" & "Hide Song"**:
  - Accessible via the 3-dot options menu (`•••`) on any track:
    - *"Don't play this artist"*: Permanently blacklists the artist from algorithmic mixes, recalculates shelves, and skips immediately if currently playing.
    - *"I don't like this song"*: Hides the track from Daily Mixes, Autoplay, and Radio.
  - **Blocked & Hidden Content Manager Screen**: Accessible via the Audio Studio Settings modal (tab 3) and Storage & Cache manager. Users can view all blacklisted artists and hidden songs with 1-tap unblock/unhide and "Clear All" controls.
- **⚡ High-Performance Server-Side LRU / TTL Caching**:
  - Dual in-memory LRU caches (`SEARCH_LRU_CACHE` and `RECO_LRU_CACHE`) with TTL expiration (1h - 2h) in `server.py`.
  - Cuts upstream latency from ~1.2s down to < 5ms for repeated searches, Discover Weekly, and Daily Mixes while eliminating upstream rate-limiting.
- **🏗️ Modular Architecture**:
  - Encapsulated into decoupled modules (`static/recommendationEngine.js` and `static/blockedContentManager.js`) loaded by Service Worker and Android WebView.
- **🎚️ DJ-Style Tempo & Energy Matching (Harmonic BPM Transition)**:
  - Autoplay and Song Radio classify acoustic mood (`high`, `mellow`, `medium`) and sort candidate tracks by minimal energy distance to prevent jarring tempo/mood whiplash.
  - Dynamic DJ crossfade blending: punchy 2.0s transitions for high-energy tracks, gentle 4.0s transitions for mellow acoustics.
- **📶 Offline Recommendation Pre-Caching**:
  - Automatically pre-caches a 20-to-50 track recommendation pool in LocalStorage / IndexedDB so Daily Mixes and Radio continue uninterrupted in airplane mode or spotty Wi-Fi.
- **Spotify-Style Daily Mixes (1 through 6)**: 6 personalized Daily Mixes blending familiar favorites with new discovery, tailored around distinct artist clusters and moods.
- **Time-of-Day Contextual Vibe Shelf**: Dynamic contextual shelf adapting to morning (wake-up acoustic), afternoon (focus beats), evening (sunset groove / party beats), and late night (mellow soulful melodies).
- **In-Session Skip & Like Feedback Loop**:
  - Rapidly skipped tracks (< 15s) penalize artist affinity and add artists to the session blacklist.
  - Full plays (> 30s) and likes boost artist affinity scores (+1 to +3).
- **Anti-Monopoly & Diversity Guardrails**: Limits artists to a maximum of 2 songs in any recommended sequence to guarantee rich playlist variety.
- **In-Playlist Recommendations & Autoplay Radio**: 8 similar songs recommended at the foot of any playlist with 1-tap add, and continuous autoplay radio when songs end.

### 🔗 Multi-Platform Playlist Importer
- Import and convert playlists from **Spotify**, **Apple Music**, **YouTube**, and **JioSaavn** by simply pasting a link.

### 📱 Native Android Integration
- **Lockscreen & Notification Media Controls**: Full `MediaSessionCompat` integration with Bluetooth AVRCP metadata and car headunit sync.
- **Android Home Screen Widget**: 4×1 and 4×2 home screen widget showing track artwork, title, artist, and playback controls (`MusiqoraAppWidgetProvider`).
- **Bidirectional AndroidBridge**: Communication between WebView JavaScript and native Java code.

---

## 🏗️ Architecture & Technology Stack

```mermaid
graph TD
    subgraph Client["Frontend Client (WebView / Browser)"]
        UI["Vanilla HTML5 / Modern CSS Glassmorphism"]
        AudioEng["Audio Engine (Web Audio API & 5-Band EQ)"]
        Shortcuts["Spotify Shortcuts Grid (Recency + Frequency)"]
        Lyrics["Synced Karaoke Lyrics Renderer"]
        Cache["IndexedDB / LocalStorage Cache"]
    end

    subgraph Native["Android Native Container"]
        Bridge["AndroidBridge Interface"]
        MediaSession["MediaSessionCompat & Notification Service"]
        Island["DynamicIslandService (Floating Overlay)"]
        Widget["MusiqoraAppWidgetProvider (Home Screen Widget)"]
    end

    subgraph Server["FastAPI Streaming Server (Python)"]
        API["FastAPI Endpoints (Uvicorn)"]
        SearchEng["Search Ranking & Validation Engine"]
        StreamEng["Audio Stream Resolvers & DES Decryption"]
        LyricsAPI["Synced Lyrics Fetcher"]
    end

    Client <-->|Javascript Interface| Native
    Client <-->|REST API / HTTP Streaming| Server
    Native <-->|Direct Downloads / Media Sync| Server
```

### Stack Breakdown

| Component | Technology | Description |
|---|---|---|
| **Backend** | Python 3.10+, FastAPI, Uvicorn | High-performance asynchronous streaming API, DES decryption, and metadata parser. |
| **Frontend** | Vanilla JavaScript (ES6+), HTML5, CSS3 | Pure native web standards, zero-dependency glassmorphism design system. |
| **Audio** | HTML5 Audio, Web Audio API | 5-band biquad filtering, gain control, and frequency analysis. |
| **Android** | Java, Android SDK 34, AndroidX Media | WebView bridge, `DynamicIslandService`, `MediaSessionCompat`, foreground services. |
| **Metadata** | Mutagen, yt-dlp, ytmusicapi | ID3 tagging, artwork injection, and multi-source track resolver. |

---

## 📁 Project Directory Structure

```text
spotify/
├── server.py                  # FastAPI server, search, streaming, lyrics & download APIs
├── Musiqora.apk               # Compiled release Android APK
│
├── static/                    # Web application frontend assets
│   ├── index.html             # Main Single Page App HTML structure
│   ├── styles.css             # Glassmorphism design system & Spotify UI styling
│   ├── app.js                 # Core client logic, audio engine, shortcuts & lyrics
│   ├── sw.js                  # Service Worker for PWA caching & offline playback
│   ├── manifest.json          # Web app manifest for standalone installation
│   └── icon.png               # Application branding assets
│
└── android_project/           # Native Android Studio Project
    ├── build.gradle           # Root Gradle configuration
    └── app/
        ├── build.gradle       # App-level build config (SDK 34, dependencies)
        ├── src/main/
        │   ├── AndroidManifest.xml # Permissions, activities, services & widget receiver
        │   ├── assets/        # Synchronized web assets (HTML, CSS, JS)
        │   ├── java/com/spotify/offline/
        │   │   ├── MainActivity.java            # Primary WebView container & bridge
        │   │   ├── DynamicIslandService.java    # Floating pill overlay with live ticker
        │   │   └── MusiqoraAppWidgetProvider.java # Home screen playback widget
        │   └── res/
        │       ├── layout/    # XML layouts for Island, Widget, and Notifications
        │       ├── values/    # Colors, styles, strings
        │       └── xml/       # Widget provider info metadata
        └── build/outputs/apk/release/
            └── app-release.apk # Production-signed Android APK
```

---

## 🔌 API Reference

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/search?q={query}&lang={language}&pref_lang={language}` | Search local songs using the selected or preferred language, with online fallback. |
| `GET` | `/api/online/search/all?q={query}&pref_lang={language}&lang={language}&p={page}` | Search online catalogs; song results are filtered to the preference unless a language is explicitly selected or queried. |
| `GET` | `/api/online/search/autocomplete?q={query}&pref_lang={language}&lang={language}` | Language-aware autocomplete suggestions. |
| `GET` | `/api/online/featured?languages={langs}` | Curated trending playlists and hit charts. |
| `GET` | `/api/online/playlist/{id}` | Fetches tracks, metadata, and artwork for a playlist. |
| `GET` | `/api/online/album/{id}` | Fetches tracklist and metadata for an album. |
| `GET` | `/api/online/recommendations?song_id={id}&title={t}&artist={a}` | Algorithmic song recommendations with fallback search. |
| `POST` / `GET` | `/api/online/smart-recommendations` | Multi-seed AI recommendation engine with anti-monopoly & mood awareness. |
| `POST` / `GET` | `/api/online/discover-weekly` | 30-track weekly discovery mixtape personalized to user taste profile. |
| `POST` / `GET` | `/api/online/release-radar` | Brand new singles and EP releases from followed & favorite artists. |
| `GET` | `/api/stream/{id}` | 320 kbps audio stream with HTTP byte-range support. |
| `GET` | `/api/download/{id}` | MP3 download with embedded ID3 metadata and album art. |
| `GET` | `/api/cache/stats` | Real-time cache performance metrics (hits, misses, hit ratio). |
| `POST` | `/api/cache/clear` | Flushes all in-memory search and recommendation caches. |
| `GET` | `/Musiqora.apk` | Serves the latest compiled Android Release APK. |

---

## 🛠️ Setup & Running

### 1. Prerequisites
- **Python**: 3.10 or higher
- **Android Studio / SDK**: Android SDK 34 (API 34) for compiling the Android wrapper
- **Node.js**: (Optional) for linting and asset validation

### 2. Running the Backend Server
```bash
# Clone or navigate to the repository
cd /path/to/spotify

# Install Python dependencies
pip install fastapi uvicorn mutagen yt-dlp ytmusicapi pycryptodomex httpx

# Launch the FastAPI server on port 8080
python3 -m uvicorn server:app --host 0.0.0.0 --port 8080 --reload
```
Once running, access the web client at `http://localhost:8080`.

### 3. Building the Android Release APK
```bash
cd android_project

# Compile the release APK
./gradlew assembleRelease

# The resulting APK will be generated at:
# app/build/outputs/apk/release/app-release.apk
```
On Windows, run `.\gradlew.bat assembleRelease` from `android_project`. Android asset changes are bundled into the APK, so install the newly generated APK to see them in the app; editing files alone does not update an already installed copy.

### 4. Configuration

Settings are read from environment variables or a `.env` file next to `server.py`:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string. **Use this in production.** When set, accounts, libraries, preferences and rooms are stored in PostgreSQL. A free database from [Neon](https://neon.tech) or [Supabase](https://supabase.com) works. When unset, a local SQLite file is used. |
| `MUSIQORA_DATA_DIR` | Folder for the SQLite file when `DATABASE_URL` is not set. Defaults to the code folder. On Render's free plan this folder is wiped on every restart, so don't rely on SQLite there. |
| `DATABASE_POOL_SIZE` | Maximum PostgreSQL connections (default 10). Free database tiers often allow only a few dozen. |
| `MUSIQORA_ADMIN_TOKEN` | Lets you call `POST /api/cache/clear` and `POST /api/admin/password-reset-code` remotely with an `X-Admin-Token` header. Without it, they only work from the server machine. |
| `BREVO_API_KEY` / `MUSIQORA_MAIL_FROM` | Optional. A [Brevo](https://www.brevo.com) API key and a sender address verified there. When both are set, new accounts must enter a 6-digit code sent to their email, and forgotten passwords can be reset by email. |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | Optional, for more accurate Spotify playlist imports. |

### Moving to PostgreSQL

1. Create a free database on Neon or Supabase and copy its connection string.
2. Copy existing accounts from your SQLite file (safe to re-run, the SQLite file is only read):
   ```bash
   DATABASE_URL="postgresql://..." python scripts/migrate_sqlite_to_postgres.py musiqora_auth.db
   ```
3. Set `DATABASE_URL` in the Render dashboard and redeploy. Tables are created automatically on startup.

Older `musiqora_preferences.json` and `musiqora_rooms.json` files are imported into the database automatically the first time the server starts, then renamed to `*.imported`.

### 5. Running the Tests

```bash
pip install -r requirements-dev.txt
python -m unittest discover -s tests

# Same tests against PostgreSQL:
DATABASE_URL="postgresql://..." python -m unittest discover -s tests
```

GitHub Actions runs the same tests (plus a JavaScript syntax check) on every push; see `.github/workflows/tests.yml`.

### Security notes

- **Room permissions:** creating or joining a room returns a `member_token`. The app stores it and sends it as an `X-Room-Token` header (and as `?token=` on the room WebSocket). Every room action checks it, so knowing someone's member ID is not enough to act as them. Server and app must be updated together: older app builds cannot use rooms on a newer server.
- **Sessions:** send `Authorization: Bearer <token>`. Tokens in the URL are not accepted.
- **Untrusted text:** song titles, names and chat are inserted with `escapeHtml()` in the web app. Use it for any new `innerHTML` that includes data from the server or other users.

---

## 📱 Installing on Android

1. Connect your Android device to the same Wi-Fi network as your host computer.
2. Visit `http://<HOST_IP>:8080/Musiqora.apk` in your mobile browser, or scan the in-app QR code.
3. Open the downloaded `.apk` and allow installation from unknown sources.
4. Grant the **Display over other apps** permission when prompted to activate the Dynamic Floating Island.

---

## 📄 License
This project is for educational and personal use only. Audio streams and metadata are fetched through publicly available media providers.

## Forgotten passwords

When email is set up (`BREVO_API_KEY`), people can get a code themselves in the app. Without it, a forgotten password is reset with a one-time code that the server owner makes:

```bash
python scripts/password_reset_code.py someone@gmail.com              # reads the database directly (local SQLite, or DATABASE_URL in .env)
python scripts/password_reset_code.py someone@gmail.com --server https://musiqora-backend.onrender.com   # needs MUSIQORA_ADMIN_TOKEN in .env and on the server
```

In the app: Sign in → **Forgot password?** → enter the email, the code and a new password. A code works once, for about an hour, and signs the account out everywhere else.
